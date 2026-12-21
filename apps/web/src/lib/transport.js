import {
  FRAME_KIND,
  MSG,
  computeChallengeProof,
  decodeBinaryEnvelope,
  encodeBinaryEnvelope,
} from './protocol.js';
import {
  DC_CHUNK_KIND,
  DC_CHUNK_PAYLOAD_BYTES,
  DcMessageAssembler,
  RTC_VIDEO_CHANNEL,
  RTC_VIDEO_READY,
  RtcVideoAssembler,
  packetizeDcMessage,
} from '@remote-deck/shared/rtc-video';
import { getToken as getAccountToken, isCapacitorNative } from './account.js';

function isAuthFailure(err) {
  const m = String(err?.message || '');
  return m.includes('密码') || m.includes('配对码') || m.includes('PIN') || m.includes('拒绝');
}

const DOMESTIC_STUN_SERVERS = [
  'stun:stun.miwifi.com:3478',
  'stun:stun.chat.bilibili.com:3478',
  'stun:stun.qq.com:3478',
  'stun:stun.cloudflare.com:3478',
];

function preferDomesticIceServers(iceServers) {
  const raw = Array.isArray(iceServers) ? iceServers : [];
  const turnOnly = raw.filter((item) => {
    const list = Array.isArray(item?.urls) ? item.urls : (item?.urls ? [item.urls] : []);
    return list.some((u) => /^turns?:/i.test(String(u)));
  });
  return [{ urls: DOMESTIC_STUN_SERVERS }, ...turnOnly];
}

function makeP2pError(message) {
  const err = new Error(message);
  err.code = 'P2P_FAILED';
  return err;
}

export function toWsUrl(inputUrl) {
  const raw = String(inputUrl || '').trim();
  if (!raw) {
    if (typeof window === 'undefined') return '';
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${proto}//${window.location.host}/ws`;
  }
  if (raw.startsWith('ws://') || raw.startsWith('wss://')) {
    return raw.endsWith('/ws') ? raw : `${raw.replace(/\/+$/, '')}/ws`;
  }
  const normalized = raw.startsWith('http://') || raw.startsWith('https://') ? raw : `http://${raw}`;
  const u = new URL(normalized);
  u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:';
  u.pathname = '/ws';
  u.search = '';
  return u.toString();
}

export function toHttpBase(inputUrl) {
  const raw = String(inputUrl || '').trim();
  if (!raw) return typeof window !== 'undefined' ? window.location.origin : '';
  if (raw.startsWith('ws://')) return `http://${raw.slice(5).replace(/\/ws$/, '')}`;
  if (raw.startsWith('wss://')) return `https://${raw.slice(6).replace(/\/ws$/, '')}`;
  const normalized = raw.startsWith('http://') || raw.startsWith('https://') ? raw : `http://${raw}`;
  return normalized.replace(/\/+$/, '');
}

export function filterUsableLanCandidates(candidates, { isPageHttps } = {}) {
  if (!Array.isArray(candidates) || candidates.length === 0) return [];
  const defaultIsPageHttps =
    typeof window !== 'undefined' &&
    window.location?.protocol === 'https:' &&
    !isCapacitorNative();
  const blockInsecureWs = typeof isPageHttps === 'boolean' ? isPageHttps : defaultIsPageHttps;
  const seen = new Set();
  return candidates
    .map((c) => {
      if (typeof c === 'string') return { wsUrl: toWsUrl(c), ip: c, kind: 'lan' };
      const wsUrl = c?.wsUrl ? toWsUrl(c.wsUrl) : (c?.httpUrl ? toWsUrl(c.httpUrl) : '');
      return { ...c, wsUrl };
    })
    .filter((c) => {
      if (!c?.wsUrl || seen.has(c.wsUrl)) return false;
      if (blockInsecureWs && c.wsUrl.startsWith('ws://')) return false;
      seen.add(c.wsUrl);
      return true;
    });
}

/**
 * Unified multi-path client transport supporting:
 * 1. Direct LAN / Tunnel WebSocket
 * 2. Relay Server with automatic LAN-first race -> WebRTC DataChannel P2P -> Relay WS fallback
 */
export class RemoteTransport {
  constructor(handlers = {}) {
    this.handlers = handlers;
    this.activeChannel = null; // { kind: 'lan' | 'tailscale' | 'webrtc' | 'relay', sendText, sendBinary, close }
    this.signalingWs = null;
    this.rtcPc = null;
    this.rtcDc = null;
    this.pingTimer = null;
    this.closed = false;
    this.lastConnectArgs = null;
    this.sessionInfo = null;
    this.bytesThisWindow = 0;
    this.framesThisWindow = 0;
    this.statsTimer = null;
    this.rttMs = null;
    this.wasAuthenticated = false;
    this.reconnectTimer = null;
    this.reconnectAttempt = 0;
    this.lastScreenSeq = -1;
    this.relayBackupChannel = null;
    this.signalingKeepaliveTimer = null;
    this.lastRxAt = 0;
  }

  emitStatus(status, detail = '') {
    this.handlers.onStatus?.({ status, detail, channel: this.activeChannel?.kind || null });
  }

  emitLog(text) {
    this.handlers.onLog?.(text);
  }

  sendJson(obj) {
    if (!this.activeChannel) return false;
    try {
      this.activeChannel.sendText(JSON.stringify(obj));
      return true;
    } catch {
      return false;
    }
  }

  sendBinary(kind, meta, payload) {
    if (!this.activeChannel) return false;
    try {
      this.activeChannel.sendBinary(encodeBinaryEnvelope(kind, meta, payload));
      return true;
    } catch {
      return false;
    }
  }

  // Bytes queued in the underlying socket / data channel. File uploads use this
  // to apply backpressure instead of dumping a whole file into the send buffer
  // at once (which stalls or kills the tab on large files).
  bufferedAmount() {
    const ch = this.activeChannel;
    if (!ch) return 0;
    try {
      return Number(ch.bufferedAmount?.() || 0);
    } catch {
      return 0;
    }
  }

  async connect({
    mode = 'auto',
    serverUrl = '',
    deviceId = '',
    pin = '',
    relaySecret = '',
    fallbackUrl = '',
    lanCandidates = [],
    tunnelUrl = '',
    relayUrl = '',
    allowRelayFallback = true,
  }) {
    this.disconnect(false);
    this.closed = false;
    this.wasAuthenticated = false;
    this.reconnectAttempt = 0;
    clearTimeout(this.reconnectTimer);
    this.lastConnectArgs = { mode, serverUrl, deviceId, pin, relaySecret, fallbackUrl, lanCandidates, tunnelUrl, relayUrl, allowRelayFallback };
    await this.#connectAttempt(this.lastConnectArgs, false);
  }

  async #connectAttempt(args, isReconnect = false) {
    const {
      mode = 'auto',
      serverUrl = '',
      deviceId = '',
      pin = '',
      relaySecret = '',
      fallbackUrl = '',
      lanCandidates = [],
      tunnelUrl = '',
      relayUrl = '',
      allowRelayFallback = true,
    } = args;

    const wsUrl = toWsUrl(serverUrl);
    if (mode === 'direct') {
      const fbWs = fallbackUrl ? toWsUrl(fallbackUrl) : '';
      const hasFallback = fbWs && fbWs !== wsUrl;
      if (!isReconnect) {
        this.emitLog(`直连地址: ${wsUrl}`);
        this.emitStatus('connecting', '正在建立直连通道...');
      }
      try {
        await this.#connectDirectWs(
          wsUrl,
          pin,
          wsUrl.startsWith('wss://') ? 'tunnel' : 'lan',
          hasFallback ? 3000 : undefined,
        );
        return;
      } catch (err) {
        if (!hasFallback || isAuthFailure(err)) throw err;
        if (!isReconnect) {
          this.emitLog(`直连失败，切换到服务器: ${fbWs}`);
          this.emitStatus('connecting', '正在连接服务器...');
        }
        if (deviceId && relayUrl && fbWs === toWsUrl(relayUrl)) {
          await this.#connectViaRelay(fbWs, deviceId, pin, relaySecret, allowRelayFallback);
        } else {
          await this.#connectDirectWs(fbWs, pin, 'tunnel', 12000);
        }
        return;
      }
    }

    if (mode === 'relay') {
      if (!isReconnect) {
        this.emitLog(`连接服务器: ${wsUrl}`);
        this.emitStatus('connecting', allowRelayFallback ? '正在查找设备并探测最优链路...' : '正在查找设备并尝试 P2P 直连...');
      }
      await this.#connectViaRelay(wsUrl, deviceId, pin, relaySecret, allowRelayFallback);
      return;
    }

    // Unified Smart Auto-Routing ('auto'): LAN candidates -> Signaling (LAN/WebRTC P2P) -> optional Tunnel/Relay
    if (Array.isArray(lanCandidates) && lanCandidates.length > 0) {
      if (!isReconnect) {
        this.emitStatus('connecting', '正在探测局域网直连...');
      }
      const winner = await this.#raceLanCandidates(lanCandidates, pin);
      if (winner) {
        this.#activateChannel(winner);
        return;
      }
    }

    const effectiveRelay = relayUrl || (!lanCandidates?.length ? serverUrl : '');
    let relayErr = null;
    if (effectiveRelay) {
      const rWs = toWsUrl(effectiveRelay);
      try {
        if (!isReconnect) {
          this.emitLog(`连接跨网信令: ${rWs}`);
          this.emitStatus('connecting', allowRelayFallback ? '正在建立跨网连接...' : '正在尝试 P2P 直连...');
        }
        await this.#connectViaRelay(rWs, deviceId, pin, relaySecret, allowRelayFallback);
        return;
      } catch (err) {
        if (isAuthFailure(err)) throw err;
        relayErr = err;
      }
    }

    if (tunnelUrl) {
      const tWs = toWsUrl(tunnelUrl);
      try {
        if (!isReconnect) {
          this.emitStatus('connecting', '正在尝试外网直连...');
        }
        await this.#connectDirectWs(tWs, pin, 'tunnel', 10000);
        return;
      } catch (err) {
        if (isAuthFailure(err)) throw err;
        if (!relayErr) relayErr = err;
      }
    }

    throw relayErr || new Error('未在局域网找到该设备，请确认对方在线或配置连接服务器');
  }

  async #connectDirectWs(wsUrl, pin, channelKind = 'lan', timeoutMs) {
    const session = await this.#openAndAuthenticateWs(wsUrl, pin, channelKind, timeoutMs);
    this.#activateChannel(session);
  }

  #openAndAuthenticateWs(wsUrl, pin, channelKind, timeoutMs) {
    const effectiveTimeout = timeoutMs ?? (wsUrl.startsWith('wss://') ? 12000 : 4500);
    return new Promise((resolve, reject) => {
      let settled = false;
      let timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          try { ws.close(); } catch {}
          reject(new Error(`连接超时 (${wsUrl})`));
        }
      }, effectiveTimeout);

      const ws = new WebSocket(wsUrl);
      ws.binaryType = 'arraybuffer';

      ws.onmessage = (ev) => {
        if (typeof ev.data !== 'string') return;
        let msg;
        try { msg = JSON.parse(ev.data); } catch { return; }

        if (msg.type === MSG.AUTH_CHALLENGE) {
          const proof = computeChallengeProof(pin, msg.nonce, msg.deviceId);
          ws.send(JSON.stringify({ type: MSG.AUTH_RESPONSE, proof }));
          return;
        }
        if (msg.type === MSG.AUTH_PENDING && !settled) {
          clearTimeout(timer);
          timer = setTimeout(() => {
            if (!settled) {
              settled = true;
              try { ws.close(); } catch {}
              reject(new Error('等待被控端确认超时'));
            }
          }, 28000);
          this.emitStatus('connecting', msg.message || '等待被控端确认允许连接...');
          return;
        }
        if (msg.type === MSG.AUTH_OK && !settled) {
          settled = true;
          clearTimeout(timer);
          resolve({
            kind: channelKind,
            ws,
            authInfo: msg,
            sendText: (t) => ws.send(t),
            sendBinary: (u8) => ws.send(u8),
            bufferedAmount: () => ws.bufferedAmount || 0,
            close: () => ws.close(),
          });
          return;
        }
        if (msg.type === MSG.AUTH_ERROR && !settled) {
          settled = true;
          clearTimeout(timer);
          try { ws.close(); } catch {}
          reject(new Error(msg.error || '密码错误'));
        }
      };

      ws.onerror = () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error(`无法连接到 ${wsUrl}`));
        }
      };

      ws.onclose = () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error(`连接已关闭 (${wsUrl})`));
        }
      };
    });
  }

  async #raceLanCandidates(candidates, pin) {
    const usable = filterUsableLanCandidates(candidates);
    if (usable.length === 0) return null;

    this.emitLog(`探测局域网地址 (${usable.map((u) => u.ip || u.wsUrl).join(', ')})...`);
    let authError = null;
    let winnerChosen = false;
    try {
      const winner = await Promise.any(
        usable.map(async (c) => {
          const kind = c.kind === 'tailscale' ? 'tailscale' : 'lan';
          try {
            const ch = await this.#openAndAuthenticateWs(c.wsUrl, pin, kind, 1200);
            if (winnerChosen || this.closed) {
              try { ch.close(); } catch {}
              throw new Error('superseded candidate');
            }
            winnerChosen = true;
            return ch;
          } catch (err) {
            if (isAuthFailure(err) && !authError) authError = err;
            throw err;
          }
        }),
      );
      return winner;
    } catch {
      if (authError) throw authError;
      return null;
    }
  }

  #connectViaRelay(relayWsUrl, deviceId, pin, relaySecret = '', allowRelayFallback = true) {
    return new Promise((resolve, reject) => {
      let settled = false;
      let relayAuthStarted = false;
      const ws = new WebSocket(relayWsUrl);
      ws.binaryType = 'arraybuffer';
      this.signalingWs = ws;

      const clearConnectTimer = () => {
        if (connectTimer) {
          clearTimeout(connectTimer);
          connectTimer = null;
        }
      };

      const doneResolve = () => {
        if (!settled) {
          settled = true;
          clearConnectTimer();
          resolve();
        }
      };

      const cleanupPendingRtc = () => {
        if (this.activeChannel) return;
        if (this.rtcDc) {
          this.rtcDc.onclose = null;
          try { this.rtcDc.close(); } catch {}
          this.rtcDc = null;
        }
        if (this.rtcPc) {
          this.rtcPc.onconnectionstatechange = null;
          try { this.rtcPc.close(); } catch {}
          this.rtcPc = null;
        }
      };

      const fail = (err) => {
        clearConnectTimer();
        cleanupPendingRtc();
        if (!settled) {
          settled = true;
          reject(err);
        }
      };

      const armApprovalTimeout = () => {
        clearConnectTimer();
        connectTimer = setTimeout(() => {
          fail(new Error('等待被控端确认超时'));
          try { ws.close(); } catch {}
        }, 28000);
      };

      let connectTimer = setTimeout(() => {
        fail(allowRelayFallback
          ? new Error('中继连接超时')
          : makeP2pError('无法建立 P2P 直连（当前网络可能为对称型 NAT 或防火墙限制）'));
        try { ws.close(); } catch {}
      }, allowRelayFallback ? 15000 : 12000);

      ws.onopen = () => {
        if (this.closed) {
          try { ws.close(); } catch {}
          return;
        }
        const accountToken = getAccountToken();
        ws.send(JSON.stringify({
          type: MSG.CONTROLLER_CONNECT,
          deviceId,
          ...(relaySecret ? { relaySecret } : {}),
          ...(accountToken ? { accountToken } : {}),
        }));
      };

      ws.onerror = () => fail(new Error(`无法连接服务器 ${relayWsUrl}`));

      ws.onclose = () => {
        if (!settled) fail(new Error('服务器连接提前关闭'));
        if (this.relayBackupChannel?.ws === ws) {
          this.relayBackupChannel = null;
        }
        if (this.activeChannel?.ws === ws && !this.closed) {
          this.#handleUnexpectedDrop('连接已断开');
        }
      };

      ws.onmessage = async (ev) => {
        if (this.closed) return;
        if (typeof ev.data !== 'string') {
          if (this.activeChannel?.ws === ws) {
            this.#handleBinary(ev.data);
          }
          return;
        }
        let msg;
        try { msg = JSON.parse(ev.data); } catch { return; }

        if (msg.type === MSG.ERROR) {
          fail(new Error(msg.error || '设备连接失败'));
          return;
        }

        if (msg.type === MSG.ROUTE_CANDIDATES) {
          this.emitLog(`收到路由候选: LAN=${msg.lanEndpoints?.length || 0}, ICE=${msg.iceServers?.length || 0}`);

          // 1. Race LAN / Tailscale direct first
          let lanWinner = null;
          try {
            lanWinner = await this.#raceLanCandidates(msg.lanEndpoints, pin);
          } catch (err) {
            if (isAuthFailure(err)) {
              fail(err);
              try { ws.close(); } catch {}
              return;
            }
          }
          if (lanWinner) {
            if (this.closed || this.signalingWs !== ws || (this.activeChannel && this.activeChannel.kind !== 'relay')) {
              try { lanWinner.close(); } catch {}
              return;
            }
            const upgradingRelay = this.activeChannel?.kind === 'relay';
            this.emitLog(`局域网连接成功 (${lanWinner.kind})`);
            if (upgradingRelay) {
              this.handlers.onVideoDiscontinuity?.();
              if (this.rtcDc) { this.rtcDc.onclose = null; try { this.rtcDc.close(); } catch {} this.rtcDc = null; }
              if (this.rtcPc) { this.rtcPc.onconnectionstatechange = null; try { this.rtcPc.close(); } catch {} this.rtcPc = null; }
            }
            this.signalingWs = null;
            this.relayBackupChannel = null;
            try { ws.onclose = null; ws.onmessage = null; ws.close(); } catch {}
            this.#activateChannel(lanWinner, upgradingRelay);
            doneResolve();
            return;
          }

          // 2. Try WebRTC P2P using domestic-first STUN (skip relay media when allowRelayFallback is false)
          if (typeof RTCPeerConnection === 'undefined') {
            if (!allowRelayFallback) {
              fail(makeP2pError('当前环境不支持 WebRTC P2P 直连'));
              try { ws.close(); } catch {}
            }
            return;
          }
          if (this.signalingWs === ws && !this.closed) {
            this.#startWebRtcUpgrade(ws, preferDomesticIceServers(msg.iceServers), pin, {
              onConnected: () => doneResolve(),
              onAuthPending: (message) => {
                if (!this.activeChannel) {
                  armApprovalTimeout();
                  this.emitStatus('connecting', message || '等待被控端确认允许连接...');
                }
              },
              onAuthError: (err) => {
                if (!this.activeChannel) {
                  fail(err);
                  try { ws.close(); } catch {}
                }
              },
              onFailed: (err) => {
                if (!allowRelayFallback && !this.activeChannel) {
                  fail(err || makeP2pError('无法建立 P2P 直连（当前网络可能为对称型 NAT 或防火墙限制）'));
                  try { ws.close(); } catch {}
                }
              },
            });
          }
          return;
        }

        if (this.signalingWs !== ws) return;
        if (msg.type === MSG.RTC_ANSWER && this.rtcPc && msg.sdp) {
          const pc = this.rtcPc;
          const pending = this.pendingRtcIce;
          try {
            await pc.setRemoteDescription({ type: 'answer', sdp: msg.sdp });
            for (const candidate of pending.splice(0)) {
              try { await pc.addIceCandidate(candidate); } catch {}
            }
          } catch {}
          return;
        }

        if (msg.type === MSG.RTC_ICE && this.rtcPc && msg.candidate) {
          if (!this.rtcPc.remoteDescription) {
            this.pendingRtcIce.push(msg.candidate);
          } else {
            try { await this.rtcPc.addIceCandidate(msg.candidate); } catch {}
          }
          return;
        }

        if (msg.type === MSG.RELAY_READY) {
          if (!allowRelayFallback) return;
          this.emitLog('服务器就绪，正在鉴权...');
          return;
        }

        if (msg.type === MSG.AUTH_CHALLENGE && !relayAuthStarted) {
          if (!allowRelayFallback) return;
          relayAuthStarted = true;
          const proof = computeChallengeProof(pin, msg.nonce, msg.deviceId);
          ws.send(JSON.stringify({ type: MSG.AUTH_RESPONSE, proof }));
          return;
        }

        if (msg.type === MSG.AUTH_PENDING && !this.activeChannel) {
          if (!allowRelayFallback) return;
          armApprovalTimeout();
          this.emitStatus('connecting', msg.message || '等待被控端确认允许连接...');
          return;
        }

        if (msg.type === MSG.AUTH_OK) {
          if (!allowRelayFallback) return;
          if (this.closed) {
            try { ws.close(); } catch {}
            return;
          }
          const relayChannel = {
            kind: 'relay',
            ws,
            authInfo: msg,
            sendText: (t) => ws.send(t),
            sendBinary: (u8) => ws.send(u8),
            bufferedAmount: () => ws.bufferedAmount || 0,
            close: () => ws.close(),
          };
          this.relayBackupChannel = relayChannel;
          if (!this.activeChannel) {
            this.#activateChannel(relayChannel);
            doneResolve();
          }
          return;
        }

        if (msg.type === MSG.AUTH_ERROR && !this.activeChannel) {
          fail(new Error(msg.error || '密码错误'));
          try { ws.close(); } catch {}
          return;
        }

        if (msg.type === MSG.PEER_LEFT) {
          if (this.relayBackupChannel?.ws === ws) {
            this.relayBackupChannel = null;
          }
          if (!this.activeChannel && !settled) {
            fail(new Error('目标设备暂未就绪，请稍后重试'));
            try { ws.close(); } catch {}
            return;
          }
          if (this.activeChannel?.ws === ws && !this.closed) {
            this.#handleUnexpectedDrop('远端连接已中断');
          }
          return;
        }

        if (this.activeChannel?.ws === ws) {
          this.#handleControlMessage(msg);
        }
      };
    });
  }

  async #startWebRtcUpgrade(signalingWs, iceServers, pin, callbacksOrOnConnected) {
    const callbacks = typeof callbacksOrOnConnected === 'function'
      ? { onConnected: callbacksOrOnConnected }
      : (callbacksOrOnConnected || {});
    const onConnected = callbacks.onConnected || (() => {});
    let pc = null;
    let dc = null;
    try {
      pc = new RTCPeerConnection({ iceServers });
      this.rtcPc = pc;
      this.pendingRtcIce = [];
      dc = pc.createDataChannel('remotedeck', { ordered: true });
      dc.binaryType = 'arraybuffer';
      this.rtcDc = dc;
      const dcAssembler = new DcMessageAssembler();

      pc.onicecandidate = (ev) => {
        if (ev.candidate && signalingWs.readyState === WebSocket.OPEN) {
          signalingWs.send(JSON.stringify({
            type: MSG.RTC_ICE,
            candidate: ev.candidate,
          }));
        }
      };

      let disconnectGraceTimer = null;
      const clearDisconnectGrace = () => {
        if (disconnectGraceTimer) {
          clearTimeout(disconnectGraceTimer);
          disconnectGraceTimer = null;
        }
      };
      pc.onconnectionstatechange = () => {
        if (pc.connectionState === 'connected') {
          clearDisconnectGrace();
          return;
        }
        if (
          pc.connectionState === 'disconnected' &&
          this.activeChannel?.dc === dc &&
          !this.closed
        ) {
          if (!disconnectGraceTimer) {
            disconnectGraceTimer = setTimeout(() => {
              disconnectGraceTimer = null;
              if (
                this.activeChannel?.dc === dc &&
                !this.closed &&
                (pc.connectionState === 'disconnected' || pc.connectionState === 'failed' || pc.connectionState === 'closed')
              ) {
                this.#handleChannelDrop(this.activeChannel, 'P2P 连接已中断');
              }
            }, 4500);
          }
          return;
        }
        if (
          (pc.connectionState === 'failed' || pc.connectionState === 'closed') &&
          this.activeChannel?.dc === dc &&
          !this.closed
        ) {
          clearDisconnectGrace();
          this.#handleChannelDrop(this.activeChannel, 'P2P 连接已中断');
        } else if (
          pc.connectionState === 'failed' &&
          !this.activeChannel &&
          !this.closed &&
          this.rtcPc === pc
        ) {
          clearDisconnectGrace();
          if (this.rtcDc === dc) this.rtcDc = null;
          this.rtcPc = null;
          try { dc.onclose = null; dc.close(); } catch {}
          try { pc.onconnectionstatechange = null; pc.close(); } catch {}
          callbacks.onFailed?.(makeP2pError('无法建立 P2P 直连（当前网络可能为对称型 NAT 或防火墙限制）'));
        }
      };

      dc.onopen = () => {
        this.emitLog('已建立直连');
      };

      let authed = false;
      let videoReceiving = false;
      let reliableVideoKeySeen = false;
      let lastGapKeyReqAt = 0;
      pc.ondatachannel = ({ channel: video }) => {
        if (video.label !== RTC_VIDEO_CHANNEL || !authed || this.activeChannel?.dc !== dc) {
          video.close();
          return;
        }
        video.binaryType = 'arraybuffer';
        const assembler = new RtcVideoAssembler();
        video.onmessage = ({ data }) => {
          if (this.activeChannel?.dc !== dc || !(data instanceof ArrayBuffer || data instanceof Uint8Array)) return;
          const frame = assembler.push(data);
          if (!frame) return;
          let isKey = false;
          try {
            const peek = decodeBinaryEnvelope(frame.data);
            isKey = peek?.kind === FRAME_KIND.VIDEO && Boolean(peek?.meta?.key);
          } catch {}
          if ((!videoReceiving && (!reliableVideoKeySeen || isKey)) || frame.gap) {
            this.handlers.onVideoDiscontinuity?.();
            if (frame.gap) {
              const now = performance.now();
              if (now - lastGapKeyReqAt > 2500) {
                lastGapKeyReqAt = now;
                this.sendJson({ type: MSG.SCREEN_CONFIG, forceKey: true });
              }
            }
          }
          videoReceiving = true;
          this.#handleBinary(frame.data, FRAME_KIND.VIDEO);
        };
        video.onclose = () => {
          if (this.activeChannel?.dc !== dc || !videoReceiving) return;
          videoReceiving = false;
          this.handlers.onVideoDiscontinuity?.();
          this.sendJson({ type: MSG.SCREEN_CONFIG, forceKey: true });
        };
        const ready = () => {
          if (this.activeChannel?.dc === dc && dc.readyState === 'open') {
            dc.send(JSON.stringify({ type: RTC_VIDEO_READY, ready: true }));
          }
        };
        video.onopen = ready;
        if (video.readyState === 'open') ready();
      };
      dc.onmessage = (ev) => {
        if (typeof ev.data !== 'string') {
          if (!authed || this.activeChannel?.dc !== dc) return;
          let raw = ev.data;
          const bytes = raw instanceof Uint8Array
            ? raw
            : raw instanceof ArrayBuffer
              ? new Uint8Array(raw)
              : ArrayBuffer.isView(raw)
                ? new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
                : null;
          if (bytes && bytes.byteLength >= 1 && bytes[0] === DC_CHUNK_KIND) {
            const assembled = dcAssembler.push(bytes);
            if (!assembled) return;
            raw = assembled;
          }
          const delivered = this.#handleBinary(raw, undefined, videoReceiving ? FRAME_KIND.VIDEO : undefined, true);
          if (delivered?.kind === FRAME_KIND.VIDEO && delivered?.key) {
            reliableVideoKeySeen = true;
          }
          return;
        }
        let msg;
        try { msg = JSON.parse(ev.data); } catch { return; }

        if (!authed && msg.type === MSG.AUTH_CHALLENGE) {
          const proof = computeChallengeProof(pin, msg.nonce, msg.deviceId);
          dc.send(JSON.stringify({ type: MSG.AUTH_RESPONSE, proof, dcChunking: true }));
          return;
        }
        if (!authed && msg.type === MSG.AUTH_PENDING) {
          callbacks.onAuthPending?.(msg.message);
          return;
        }
        if (!authed && msg.type === MSG.AUTH_ERROR) {
          if (this.rtcDc === dc) this.rtcDc = null;
          if (this.rtcPc === pc) this.rtcPc = null;
          try { dc.onclose = null; dc.close(); } catch {}
          try { pc.onconnectionstatechange = null; pc.close(); } catch {}
          callbacks.onAuthError?.(new Error(msg.error || '密码错误'));
          return;
        }
        if (!authed && msg.type === MSG.AUTH_OK) {
          authed = true;
          if (this.rtcPc !== pc || this.signalingWs !== signalingWs || this.closed) return;
          const prevChannel = this.activeChannel;
          if (prevChannel?.kind === 'relay' && prevChannel.ws.readyState === WebSocket.OPEN) {
            prevChannel.sendText(JSON.stringify({ type: MSG.SCREEN_STOP }));
            prevChannel.sendText(JSON.stringify({ type: MSG.AUDIO_STOP }));
            prevChannel.sendText(JSON.stringify({ type: MSG.CLIPBOARD_WATCH, enabled: false }));
          }
          this.handlers.onVideoDiscontinuity?.();
          if (msg.videoEncoder && msg.permissions?.view !== false && this.handlers.onVideoFrame) {
            dc.send(JSON.stringify({ type: RTC_VIDEO_READY }));
          }
          const useChunking = Boolean(msg.dcChunking);
          let nextDcMsgId = 1;
          this.#activateChannel({
            kind: 'webrtc',
            dc,
            authInfo: msg,
            sendText: (t) => dc.send(t),
            sendBinary: (u8) => {
              const bytes = u8 instanceof Uint8Array ? u8 : new Uint8Array(u8);
              if (useChunking && bytes.byteLength > DC_CHUNK_PAYLOAD_BYTES) {
                const msgId = nextDcMsgId;
                nextDcMsgId = (nextDcMsgId + 1) >>> 0 || 1;
                for (const packet of packetizeDcMessage(msgId, bytes)) {
                  dc.send(packet);
                }
                return;
              }
              dc.send(bytes);
            },
            bufferedAmount: () => dc.bufferedAmount || 0,
            close: () => dc.close(),
          }, Boolean(prevChannel));
          onConnected();
          this.emitLog('已切换为 WebRTC 连接');
          return;
        }
        if (authed && this.activeChannel?.dc === dc) {
          this.#handleControlMessage(msg);
        }
      };

      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      if (signalingWs.readyState === WebSocket.OPEN) {
        signalingWs.send(JSON.stringify({
          type: MSG.RTC_OFFER,
          sdp: offer.sdp,
        }));
      }
    } catch (err) {
      if (dc && this.rtcDc === dc) this.rtcDc = null;
      if (pc && this.rtcPc === pc) this.rtcPc = null;
      try { if (dc) { dc.onclose = null; dc.close(); } } catch {}
      try { if (pc) { pc.onconnectionstatechange = null; pc.close(); } } catch {}
      callbacks.onFailed?.(err instanceof Error ? err : makeP2pError('无法建立 P2P 直连'));
    }
  }

  #activateChannel(channel, isUpgrade = false) {
    this.activeChannel = channel;
    this.lastScreenSeq = -1;
    this.lastRxAt = performance.now();
    this.sessionInfo = channel.authInfo;
    this.wasAuthenticated = true;
    this.reconnectAttempt = 0;
    clearTimeout(this.reconnectTimer);
    clearInterval(this.signalingKeepaliveTimer);
    this.signalingKeepaliveTimer = null;

    if (channel.ws && channel.ws !== this.signalingWs) {
      channel.ws.onmessage = (ev) => {
        if (typeof ev.data === 'string') {
          try {
            this.#handleControlMessage(JSON.parse(ev.data));
          } catch {}
        } else {
          this.#handleBinary(ev.data);
        }
      };
      channel.ws.onclose = () => {
        if (this.activeChannel === channel && !this.closed) {
          this.#handleUnexpectedDrop('连接已断开');
        }
      };
    }

    if (channel.dc) {
      channel.dc.onclose = () => {
        if (this.activeChannel === channel && !this.closed) {
          this.#handleChannelDrop(channel, '连接已断开');
        }
      };
    }

    if (channel.kind === 'webrtc' && this.signalingWs) {
      this.signalingKeepaliveTimer = setInterval(() => {
        const sws = this.signalingWs;
        if (this.closed || this.activeChannel?.kind !== 'webrtc' || !sws) {
          clearInterval(this.signalingKeepaliveTimer);
          this.signalingKeepaliveTimer = null;
          return;
        }
        if (sws.readyState === WebSocket.OPEN) {
          try {
            sws.send(JSON.stringify({ type: MSG.PING, ts: performance.now() }));
          } catch {}
        }
      }, 15000);
      this.signalingKeepaliveTimer.unref?.();
    }

    this.#startTelemetry();
    this.handlers.onAuthenticated?.(channel.authInfo, channel.kind);
    if (isUpgrade) this.handlers.onChannelUpgrade?.(channel.kind);
    this.emitStatus('connected', channel.kind);
  }

  #handleChannelDrop(channel, reason) {
    if (this.activeChannel !== channel || this.closed) return;
    if (
      this.lastConnectArgs?.allowRelayFallback !== false &&
      channel.kind === 'webrtc' &&
      this.relayBackupChannel &&
      this.relayBackupChannel.ws === this.signalingWs &&
      this.relayBackupChannel.ws?.readyState === WebSocket.OPEN
    ) {
      this.activeChannel = null;
      if (this.rtcDc) {
        this.rtcDc.onclose = null;
        try { this.rtcDc.close(); } catch {}
        this.rtcDc = null;
      }
      if (this.rtcPc) {
        this.rtcPc.onconnectionstatechange = null;
        try { this.rtcPc.close(); } catch {}
        this.rtcPc = null;
      }
      this.handlers.onVideoDiscontinuity?.();
      this.#activateChannel(this.relayBackupChannel, true);
      return;
    }
    this.#handleUnexpectedDrop(reason);
  }

  #handleUnexpectedDrop(reason) {
    if (this.closed || !this.wasAuthenticated || !this.lastConnectArgs) {
      this.emitStatus('disconnected', reason);
      return;
    }
    this.disconnect(false);
    this.#scheduleReconnect();
  }

  #scheduleReconnect() {
    if (this.closed || !this.lastConnectArgs) return;
    if (this.reconnectAttempt >= 8) {
      this.wasAuthenticated = false;
      this.emitStatus('disconnected', '多次重连失败，请重新连接');
      return;
    }
    this.reconnectAttempt += 1;
    const delay = Math.min(8000, 1200 * this.reconnectAttempt);
    this.emitStatus('reconnecting', `连接波动，正在自动重连 (${this.reconnectAttempt}/8)...`);
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(async () => {
      if (this.closed || !this.lastConnectArgs) return;
      try {
        await this.#connectAttempt(this.lastConnectArgs, true);
      } catch (err) {
        if (isAuthFailure(err)) {
          this.wasAuthenticated = false;
          this.emitStatus('disconnected', err?.message || '密码校验失败');
          return;
        }
        if (!this.closed) {
          this.#scheduleReconnect();
        }
      }
    }, delay);
  }

  #startTelemetry() {
    clearInterval(this.pingTimer);
    clearInterval(this.statsTimer);
    this.pingTimer = setInterval(() => {
      const hidden = typeof document !== 'undefined' && document.visibilityState === 'hidden';
      if (!hidden && this.activeChannel && this.lastRxAt > 0 && performance.now() - this.lastRxAt > 20000) {
        this.#handleChannelDrop(this.activeChannel, '连接心跳超时');
        return;
      }
      this.sendJson({ type: MSG.PING, ts: performance.now(), rttMs: this.rttMs });
    }, 2000);
    this.sendJson({ type: MSG.PING, ts: performance.now(), rttMs: this.rttMs });

    this.statsTimer = setInterval(() => {
      this.handlers.onTelemetry?.({
        rttMs: this.rttMs,
        fps: this.framesThisWindow,
        kbps: Math.round((this.bytesThisWindow * 8) / 1000),
        channel: this.activeChannel?.kind || null,
      });
      this.bytesThisWindow = 0;
      this.framesThisWindow = 0;
    }, 1000);
  }

  #handleControlMessage(msg) {
    this.lastRxAt = performance.now();
    if (msg.type === MSG.PONG && typeof msg.ts === 'number') {
      this.rttMs = Math.max(1, Math.round(performance.now() - msg.ts));
      return;
    }
    this.handlers.onMessage?.(msg);
  }

  #handleBinary(raw, onlyKind, ignoredKind, allowVideoKey = false) {
    this.lastRxAt = performance.now();
    try {
      const env = decodeBinaryEnvelope(raw);
      const bypassIgnored = allowVideoKey && env.kind === FRAME_KIND.VIDEO && Boolean(env.meta?.key);
      if ((onlyKind !== undefined && env.kind !== onlyKind) || (!bypassIgnored && env.kind === ignoredKind)) return null;
      this.bytesThisWindow += raw?.byteLength || 0;
      if (env.kind === FRAME_KIND.SCREEN) {
        const seq = env.meta?.seq;
        if (!env.meta?.unchanged && !env.meta?.video) {
          if (seq === undefined || seq !== this.lastScreenSeq) {
            this.framesThisWindow += 1;
            if (seq !== undefined) this.lastScreenSeq = seq;
          }
        }
        this.handlers.onScreenFrame?.(env.meta, env.payload);
      } else if (env.kind === FRAME_KIND.PTY_OUT) {
        this.handlers.onPtyOutput?.(env.meta?.id, env.payload);
      } else if (env.kind === FRAME_KIND.FILE_DOWN) {
        this.handlers.onFileDownloadChunk?.(env.meta, env.payload);
      } else if (env.kind === FRAME_KIND.AUDIO) {
        this.handlers.onAudioFrame?.(env.meta, env.payload);
      } else if (env.kind === FRAME_KIND.VIDEO) {
        this.framesThisWindow += 1;
        this.handlers.onVideoFrame?.(env.meta, env.payload);
      } else if (env.kind === FRAME_KIND.PHONE_VIDEO) {
        this.handlers.onPhoneVideoFrame?.(env.meta, env.payload);
      } else if (env.kind === FRAME_KIND.PHONE_AUDIO) {
        this.handlers.onPhoneAudioFrame?.(env.meta, env.payload);
      }
      return { kind: env.kind, key: Boolean(env.meta?.key) };
    } catch {
      return null;
    }
  }

  disconnect(userInitiated = true) {
    if (userInitiated) {
      this.closed = true;
      this.wasAuthenticated = false;
      clearTimeout(this.reconnectTimer);
    }
    clearInterval(this.pingTimer);
    clearInterval(this.statsTimer);
    clearInterval(this.signalingKeepaliveTimer);
    this.signalingKeepaliveTimer = null;
    this.relayBackupChannel = null;
    if (this.activeChannel) {
      try { this.activeChannel.close(); } catch {}
      this.activeChannel = null;
    }
    if (this.signalingWs) {
      try { this.signalingWs.close(); } catch {}
      this.signalingWs = null;
    }
    if (this.rtcPc) {
      try { this.rtcPc.close(); } catch {}
      this.rtcPc = null;
      this.rtcDc = null;
    }
    if (userInitiated) {
      this.emitStatus('idle', '');
    }
  }
}
