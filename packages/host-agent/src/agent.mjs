import http from 'node:http';
import https from 'node:https';
import crypto from 'node:crypto';
import net from 'node:net';
import dgram from 'node:dgram';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import { Worker } from 'node:worker_threads';
import os from 'node:os';
import path from 'node:path';
import { WebSocketServer, WebSocket } from 'ws';
import { RTCPeerConnection, RTCSessionDescription, RTCIceCandidate } from 'werift';
import {
  FRAME_KIND,
  MSG,
  PERMISSIONS,
  RTC_VIDEO_CHANNEL,
  RTC_VIDEO_MAX_FRAME,
  RTC_VIDEO_READY,
  DC_CHUNK_KIND,
  DC_CHUNK_PAYLOAD_BYTES,
  DC_MAX_MESSAGE_BYTES,
  DcMessageAssembler,
  packetizeDcMessage,
  packetizeRtcVideo,
  collectLocalAddresses,
  decodeBinaryEnvelope,
  encodeBinaryEnvelope,
  generateDeviceId,
  generateNonce,
  generatePairingPin,
  getPrimaryMacAddress,
  pickShareableEndpoints,
  sendWakeOnLan,
  verifyChallengeProof,
} from '@remote-deck/shared';
import {
  capturePhoneFrame,
  classifyPhoneStreamError,
  connectPhoneH264Stream,
  connectWirelessPhone,
  listConnectedPhones,
  sendPhoneInput,
  validatePhoneTarget,
} from './phone-bridge.mjs';
import { NativeBridge, resolveStunBinaryPath } from './native-bridge.mjs';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HOST_AGENT_VERSION = (() => {
  try {
    const pkgPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../package.json');
    return String(JSON.parse(fsSync.readFileSync(pkgPath, 'utf8')).version || '0.0.0');
  } catch {
    return '0.0.0';
  }
})();
import { FileService } from './file-service.mjs';
import { QuickTunnel } from './tunnel.mjs';
import { TsnetBridge } from './tsnet-bridge.mjs';

export { FileService };

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

/**
 * Proxies capture calls to a worker so the main thread never parses frame
 * pipes. Enable with REMOTEDECK_WORKER_CAPTURE=1 (measured before defaulting on).
 */
class WorkerCaptureBridge {
  constructor(binaryPath) {
    this.pending = new Map();
    this.nextId = 1;
    this.failed = null;
    this.worker = null;
    this.ready = false;
    this.videoListeners = new Set();
    this.jsonListeners = new Set();
    try {
      const url = new URL('./capture-worker.mjs', import.meta.url);
      this.worker = new Worker(url, { type: 'module', workerData: { binaryPath } });
      this.worker.on('message', (msg) => {
        if (!msg) return;
        if (msg.type === 'ready') {
          this.ready = true;
          return;
        }
        if (msg.type === 'video_packet') {
          const buf = msg.data ? Buffer.from(msg.data) : Buffer.alloc(0);
          for (const cb of this.videoListeners) {
            try { cb({ meta: msg.meta, data: buf }); } catch {}
          }
          return;
        }
        if (msg.type === 'json_event') {
          for (const cb of this.jsonListeners) {
            try { cb(msg.msg); } catch {}
          }
          return;
        }
        if (msg.type === 'frame' || msg.type === 'error') {
          const entry = this.pending.get(msg.id);
          if (!entry) return;
          this.pending.delete(msg.id);
          if (msg.type === 'error') {
            entry.reject(new Error(msg.message));
            return;
          }
          const frames = Array.isArray(msg.frames) && msg.frames.length > 0
            ? msg.frames.map((f) => ({
                meta: f.meta,
                jpeg: f.jpeg ? Buffer.from(f.jpeg) : Buffer.alloc(0),
              }))
            : [{ meta: msg.meta, jpeg: msg.jpeg ? Buffer.from(msg.jpeg) : Buffer.alloc(0) }];
          const last = frames[frames.length - 1];
          entry.resolve({ meta: last.meta, jpeg: last.jpeg, frames });
        }
      });
      this.worker.on('error', (err) => {
        this.failed = err;
        for (const [, entry] of this.pending) entry.reject(err);
        this.pending.clear();
      });
    } catch (err) {
      this.failed = err;
      this.worker = null;
    }
  }

  get available() {
    return Boolean(this.worker) && !this.failed;
  }

  captureFrame(req = {}) {
    if (!this.available) return Promise.reject(new Error('capture worker unavailable'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('Screen capture timed out (worker)'));
      }, 5000);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      try {
        this.worker.postMessage({ type: 'capture', id, req });
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(err);
      }
    });
  }

  stopVideo() {
    try {
      this.worker?.postMessage({ type: 'stopVideo' });
    } catch {}
  }

  onVideoPacket(cb) {
    if (typeof cb === 'function') this.videoListeners.add(cb);
    return () => this.videoListeners.delete(cb);
  }

  onJsonEvent(cb) {
    if (typeof cb === 'function') this.jsonListeners.add(cb);
    return () => this.jsonListeners.delete(cb);
  }

  dispose() {
    this.videoListeners.clear();
    try {
      this.worker?.postMessage({ type: 'dispose' });
    } catch {}
    try {
      this.worker?.terminate();
    } catch {}
    this.worker = null;
  }
}

const MAX_BUFFERED_BYTES = 4 * 1024 * 1024; // 4 MiB backpressure limit

/**
 * How much video we are willing to have queued in the socket before dropping
 * frames. This is a *latency* budget, not a bandwidth one: 4 MiB at 8 Mbps is
 * four seconds of stale picture, which is exactly what "外网太卡" feels like.
 * Kept small so a slow link shows a lower frame rate instead of an ever-growing
 * delay.
 */
const VIDEO_LATENCY_BUDGET_BYTES = 768 * 1024;
const VIDEO_RELAY_LATENCY_BUDGET_BYTES = 1024 * 1024;

/** Read a small JSON request body. */
function readJsonBody(req, maxBytes = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let raw = '';
    let settled = false;
    const finishErr = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    req.on('data', (chunk) => {
      if (settled) return;
      raw += chunk;
      if (Buffer.byteLength(raw, 'utf8') > maxBytes) {
        const err = new Error('body too large');
        err.statusCode = 413;
        settled = true;
        req.destroy();
        reject(err);
      }
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch (err) {
        reject(err);
      }
    });
    req.on('close', () => {
      if (!settled && !req.complete) {
        finishErr(new Error('request aborted'));
      }
    });
    req.on('error', finishErr);
  });
}

/** Channel classes: how much we trust a transport path for realtime video. */
function channelProfile(channel) {
  switch (channel) {
    case 'relay':
      // A relayed stream used to lose half its quality the moment it started,
      // which reads as "刚连上很模糊". ABR already steps down on real
      // congestion, so start close to native quality and let it adapt.
      return { qualityFactor: 0.82, maxWidthCap: 1920, fpsCap: 24 };
    case 'tunnel':
      return { qualityFactor: 0.9, maxWidthCap: 2048, fpsCap: 24 };
    case 'tailscale':
      return { qualityFactor: 0.9, maxWidthCap: 0, fpsCap: 0 };
    case 'webrtc':
      return { qualityFactor: 1, maxWidthCap: 0, fpsCap: 0 };
    default:
      return { qualityFactor: 1, maxWidthCap: 0, fpsCap: 0 };
  }
}

/**
 * Resolve the stream parameters actually used for capture, from the client's
 * requested preset, the current ABR level and the transport in use.
 *
 * Consumes latency, not just bandwidth: on a relay/tunnel path the bitrate is
 * scaled back (which our encoder maps to CRF/bitrate) and the resolution/fps are
 * capped, so a WAN client gets a steady low-latency picture instead of a sharp
 * one that keeps stalling.
 */
export function effectiveStreamParams(streamConfig, { abrLevel = 0, channel = 'lan' } = {}) {
  const isVideo = streamConfig.codec === 'h264' || streamConfig.codec === 'hevc';
  const tiers = isVideo
    ? [
        { fps: 30, scale: 1.0, quality: 90, maxWidth: 3840 },
        { fps: 24, scale: 1.0, quality: 82, maxWidth: 2560 },
        { fps: 20, scale: 1.0, quality: 72, maxWidth: 1920 },
        { fps: 15, scale: 1.0, quality: 58, maxWidth: 1280 },
      ]
    : [
        { fps: 30, scale: 0.9, quality: 84, maxWidth: 2560 },
        { fps: 24, scale: 0.78, quality: 76, maxWidth: 1920 },
        { fps: 18, scale: 0.65, quality: 68, maxWidth: 1440 },
        { fps: 12, scale: 0.5, quality: 58, maxWidth: 1024 },
      ];
  const clientMaxW = streamConfig.maxWidth > 0 ? streamConfig.maxWidth : 0;
  const bypassCap = Boolean(streamConfig.bypassChannelCap);
  const reqKbps = Number.isFinite(streamConfig.targetKbps) && streamConfig.targetKbps > 0
    ? Math.max(500, Math.min(60000, Math.round(streamConfig.targetKbps)))
    : 0;
  const level = Math.max(0, Math.min(3, abrLevel));
  const base = streamConfig.auto
    ? tiers[level]
    : { fps: streamConfig.fps, scale: streamConfig.scale, quality: streamConfig.quality, maxWidth: clientMaxW };

  if (streamConfig.hiRes) {
    // Client is zoomed in: full resolution beats bandwidth savings.
    return {
      fps: Math.min(30, base.fps),
      scale: 1.0,
      quality: Math.max(92, base.quality),
      maxWidth: 0,
      targetKbps: reqKbps,
    };
  }

  const profile = channelProfile(channel);
  let maxWidth = clientMaxW > 0 && base.maxWidth > 0
    ? Math.min(clientMaxW, base.maxWidth)
    : (clientMaxW || base.maxWidth || 0);
  if (
    streamConfig.auto &&
    Number.isFinite(streamConfig.clientMaxWidth) &&
    streamConfig.clientMaxWidth >= 640
  ) {
    const viewportCap = Math.max(1280, Math.min(3840, Math.round(streamConfig.clientMaxWidth)));
    maxWidth = maxWidth > 0 ? Math.min(maxWidth, viewportCap) : viewportCap;
  }
  let fps = base.fps;
  let quality = base.quality;
  let targetKbps = reqKbps;

  // Congestion lowers the bitrate even when the user pinned a preset: keeping
  // the resolution but spending fewer bits degrades gracefully instead of
  // stalling. The encoder turns `quality` + `targetKbps` into crf + bitrate.
  if (!streamConfig.auto && level > 0) {
    quality -= [0, 10, 20, 30][level];
    if (targetKbps > 0) {
      targetKbps = Math.max(800, Math.round(targetKbps * [1, 0.72, 0.5, 0.32][level]));
    }
  }
  if (!bypassCap) {
    quality = Math.round(quality * profile.qualityFactor);
    // While the link is healthy keep text crisp: CRF above ~24 makes small UI
    // text mush, which is what "刚远程过去好模糊" looks like.
    if (level === 0 && !streamConfig.hiRes) quality = Math.max(quality, 72);
    if (profile.maxWidthCap > 0 && (maxWidth === 0 || maxWidth > profile.maxWidthCap)) {
      maxWidth = profile.maxWidthCap;
      // A width cap must not be wider than what the preset asked for either.
      if (clientMaxW > 0) maxWidth = Math.min(maxWidth, clientMaxW);
    }
    if (profile.fpsCap > 0) fps = Math.min(fps, profile.fpsCap);
  }

  fps = Math.max(5, Math.min(60, Math.round(fps || 24)));
  quality = Math.max(30, Math.min(100, Math.round(quality)));
  return { fps, scale: base.scale, quality, maxWidth, targetKbps };
}

// Dirty-rect patches cannot self-heal, so periodically resend a full frame.
const FULL_FRAME_REFRESH_FRAMES = 120;
// Per-frame timing trace for diagnosing pacing: set REMOTEDECK_TIMING_LOG to a
// file path and every frame appends one JSON line.
const TIMING_LOG = process.env.REMOTEDECK_TIMING_LOG || '';
let timingStream = null;
function timingLog(rec) {
  if (!TIMING_LOG) return;
  try {
    if (!timingStream) {
      timingStream = fsSync.createWriteStream(TIMING_LOG, { flags: 'a' });
    }
    timingStream.write(`${JSON.stringify(rec)}\n`);
  } catch {}
}

/**
 * Users paste the public site address (https://host) into the relay field. The
 * relay speaks WebSocket at /ws, so accept http(s), ws(s) and bare hostnames
 * instead of failing the whole relay connection on an invalid scheme.
 */
export function normalizeRelayWsUrl(input) {
  const raw = String(input || '').trim();
  if (!raw) return '';
  let url;
  try {
    url = new URL(raw.includes('://') ? raw : `https://${raw}`);
  } catch {
    return raw;
  }
  if (url.protocol === 'https:') url.protocol = 'wss:';
  else if (url.protocol === 'http:') url.protocol = 'ws:';
  if (url.pathname === '/' || url.pathname === '') url.pathname = '/ws';
  return url.toString();
}

function wrapWsTransport(ws, channelName, remoteAddress = '') {
  try {
    ws._socket?.setNoDelay?.(true);
  } catch {}
  return {
    channelName,
    remoteAddress: remoteAddress || ws._socket?.remoteAddress || '',
    isOpen: () => ws.readyState === WebSocket.OPEN,
    getBufferedAmount: () => ws.bufferedAmount || 0,
    sendText: (text) => {
      if (ws.readyState !== WebSocket.OPEN) return false;
      try {
        ws.send(text);
        return true;
      } catch {
        return false;
      }
    },
    sendBinary: (u8) => {
      if (ws.readyState !== WebSocket.OPEN) return false;
      try {
        ws.send(u8, { binary: true });
        return true;
      } catch {
        return false;
      }
    },
    close: (code = 1000, reason = '') => {
      try {
        ws.close(code, reason);
      } catch {}
    },
  };
}

function wrapDataChannelTransport(dc, remoteAddress = '') {
  let peerChunking = false;
  let nextMsgId = 1;
  const getMaxMessageSize = () => (
    peerChunking
      ? DC_MAX_MESSAGE_BYTES
      : Math.max(16384, Math.min(dc.sctp?.remoteMaxMessageSize || 65536, 262144) - 512)
  );
  return {
    channelName: 'webrtc',
    remoteAddress: String(remoteAddress || ''),
    isOpen: () => dc.readyState === 'open',
    getBufferedAmount: () => dc.bufferedAmount || 0,
    setChunking: (enabled) => {
      peerChunking = Boolean(enabled);
    },
    isChunkingEnabled: () => peerChunking,
    getMaxMessageSize,
    sendText: (text) => {
      if (dc.readyState !== 'open') return false;
      try {
        dc.send(text);
        return true;
      } catch {
        return false;
      }
    },
    sendBinary: (u8) => {
      if (dc.readyState !== 'open') return false;
      if (!u8 || u8.byteLength > DC_MAX_MESSAGE_BYTES) return false;
      try {
        if (peerChunking && u8.byteLength > DC_CHUNK_PAYLOAD_BYTES) {
          const msgId = nextMsgId;
          nextMsgId = (nextMsgId + 1) >>> 0 || 1;
          let sent = 0;
          for (const packet of packetizeDcMessage(msgId, u8)) {
            dc.send(Buffer.from(packet));
            sent += 1;
          }
          return sent > 0;
        }
        if (u8.byteLength > getMaxMessageSize()) {
          return false;
        }
        dc.send(Buffer.from(u8));
        return true;
      } catch {
        return false;
      }
    },
    close: () => {
      try {
        dc.close();
      } catch {}
    },
  };
}

function wrapVideoDataChannel(dc, onNeedKey) {
  let seq = 0;
  let needsKey = true;
  return {
    isOpen: () => dc.readyState === 'open',
    markKeyDelivered: () => {
      needsKey = false;
    },
    sendFrame: (frame, key) => {
      seq += 1;
      if (frame.byteLength > RTC_VIDEO_MAX_FRAME) {
        needsKey = true;
        onNeedKey?.();
        return;
      }
      if (needsKey && !key) {
        onNeedKey?.();
        return;
      }
      if (!key && (dc.bufferedAmount || 0) > VIDEO_LATENCY_BUDGET_BYTES) {
        needsKey = true;
        onNeedKey?.();
        return;
      }
      try {
        for (const packet of packetizeRtcVideo(seq, frame)) dc.send(Buffer.from(packet));
        needsKey = false;
      } catch {
        needsKey = true;
        onNeedKey?.();
      }
    },
    close: () => dc.close(),
  };
}

export async function loadOrCreateIdentity(configPath, overrides = {}) {
  let saved = {};
  if (configPath) {
    try {
      const raw = await fs.readFile(configPath, 'utf8');
      saved = JSON.parse(raw);
    } catch {}
  }

  const deviceId = overrides.deviceId || saved.deviceId || generateDeviceId();
  const pin = overrides.pin || saved.pin || generatePairingPin(8);
  const deviceName = overrides.deviceName || saved.deviceName || os.hostname();
  const permanentPin = overrides.permanentPin ?? saved.permanentPin ?? '';
  const agentKey = overrides.agentKey || saved.agentKey || crypto.randomBytes(24).toString('hex');
  const passwordMode = ['both', 'temp', 'permanent'].includes(overrides.passwordMode || saved.passwordMode)
    ? (overrides.passwordMode || saved.passwordMode)
    : 'both';

  if (configPath && (!saved.deviceId || !saved.pin || !saved.agentKey || overrides.persist)) {
    try {
      await fs.mkdir(path.dirname(configPath), { recursive: true });
      await fs.writeFile(
        configPath,
        JSON.stringify({ ...saved, deviceId, pin, deviceName, permanentPin, passwordMode, agentKey }, null, 2),
        { encoding: 'utf8', mode: 0o600 },
      );
    } catch (err) {
      if ((err?.code === 'EACCES' || err?.code === 'EPERM') && !overrides.strictPersist) {
        console.warn(`[remote-deck] identity path not writable (${configPath}): ${err.message}`);
      } else {
        throw err;
      }
    }
  }

  return { deviceId, pin, deviceName, permanentPin, passwordMode, agentKey };
}

export class HostAgent {
  constructor(options = {}) {
    this.lanPort = Number(options.lanPort ?? 9601);
    this.lanHost = options.lanHost ?? '0.0.0.0';
    this.discoveryPort = Number(options.discoveryPort ?? 9602);
    this.relayUrl = options.relayUrl || '';
    this.relaySecret = options.relaySecret || '';
    this.webDistDir = options.webDistDir ? path.resolve(options.webDistDir) : null;
    this.hotWebAllowedRoots = Array.isArray(options.hotWebAllowedRoots)
      ? options.hotWebAllowedRoots.filter(Boolean).map((r) => path.resolve(r))
      : options.hotWebAllowedRoot
        ? [path.resolve(options.hotWebAllowedRoot)]
        : null;
    this.configPath = options.configPath || null;
    this.enableQuickTunnel = Boolean(options.quickTunnel);
    this.onStatusChange = options.onStatusChange || null;
    this.deviceId = options.deviceId || '';
    this.pin = options.pin || '';
    this.deviceName = options.deviceName || os.hostname();
    this.permissions = {
      [PERMISSIONS.VIEW]: options.permissions?.view ?? true,
      [PERMISSIONS.CONTROL]: options.permissions?.control ?? true,
      [PERMISSIONS.TERMINAL]: options.permissions?.terminal ?? true,
      [PERMISSIONS.FILES]: options.permissions?.files ?? true,
      [PERMISSIONS.AUDIO]: options.permissions?.audio ?? true,
    };
    this.requireApproval = Boolean(options.requireApproval);
    this.autoRotatePin = Boolean(options.autoRotatePin);
    this.onApproveSession = options.onApproveSession || null;
    this.privacyEnabled = false;
    this.elevated = false;
    this.nativeEngine = 'go';
    this.clipboardWatchActive = false;
    this.videoEncoderAvailable = false;
    this.videoCapabilities = { h264: false, hevc: false, chroma444: false };
    this.displayModeModified = false;
    this.displayRestoreGraceMs = Math.max(0, Number(options.displayRestoreGraceMs ?? 15_000));
    this.privacyRestoreGraceMs = Math.max(0, Number(options.privacyRestoreGraceMs ?? 8_000));
    this.displayRestoreTimer = null;
    this.privacyRestoreTimer = null;
    this.lastVideoState = null;
    this.tunnelHostname = options.tunnelHostname || '';
    this.tunnelToken = options.tunnelToken || '';
    this.permanentPin = String(options.permanentPin || '').trim();
    this.passwordModeExplicit = ['both', 'temp', 'permanent'].includes(options.passwordMode);
    this.passwordMode = this.passwordModeExplicit ? options.passwordMode : 'both';
    this.mac = options.mac || getPrimaryMacAddress();
    this.onChatMessage = typeof options.onChatMessage === 'function' ? options.onChatMessage : null;
    this.maxAuthFailures = Math.max(1, Number(options.maxAuthFailures ?? 5));
    this.authLockoutMs = Math.max(500, Number(options.authLockoutMs ?? 60_000));
    this.authFailures = new Map();
    this.tsnetEnabled = Boolean(options.tsnetEnabled);
    this.tsnetAuthKey = options.tsnetAuthKey || '';
    this.tsnetStateDir = options.tsnetStateDir || (this.configPath ? path.join(path.dirname(this.configPath), 'tsnet-state') : path.join(os.tmpdir(), 'remotedeck-tsnet'));
    this.controlToken = String(options.controlToken || '').trim();
    this.tsnetIngressServer = null;
    this.tsnetIngressPort = 0;
    this.tsnetIngressPromise = null;
    this.tsnet = new TsnetBridge();
    this.tsnetStatus = this.tsnet.getStatus();
    this.tsnet.on('status', (st) => {
      const prevIp = this.tsnetStatus?.tailscaleIp || '';
      this.tsnetStatus = st;
      if (st.tailscaleIp && st.tailscaleIp !== prevIp) {
        this.#sendHeartbeat();
      }
      this.#notifyStatus();
    });

    this.native = options.nativeBridge || new NativeBridge({ binaryPath: options.nativeBinaryPath });
    // Optional: capture through a worker so frame pipes never touch this thread.
    this.captureBridge = this.native;
    if (!options.nativeBridge && process.env.REMOTEDECK_WORKER_CAPTURE === '1') {
      const proxy = new WorkerCaptureBridge(options.nativeBinaryPath);
      if (proxy.available) this.captureBridge = proxy;
      else proxy.dispose();
    }
    this.files = options.fileService || new FileService({ allowedRoots: options.allowedRoots });

    this.httpServer = null;
    this.wss = null;
    this.udpSocket = null;
    this.quickTunnel = null;
    this.tunnelUrl = null;
    this.tunnelState = 'idle';
    this.tunnelError = '';
    this.relayWs = null;
    this.relayConnected = false;
    this.sessionBindSecret = '';
    this.iceServers = [];
    this.reconnectTimer = null;
    this.relayWatchdog = null;
    this.lastRelayError = '';
    this.relayAttemptAt = 0;
    this.relayAttempts = 0;
    this.relayBackoffMs = 0;
    this.heartbeatTimer = null;
    this.stopped = false;
    this.displays = [];

    /** @type {Set<any>} */
    this.sessions = new Set();
    this.sessionSeq = 0;
    /** @type {Set<any>} */
    this.audioSessions = new Set();
    /** @type {Set<any>} */
    this.clipboardWatchers = new Set();
    this.videoOwner = null;
    this.videoCapture = null;
    /** @type {Map<string, any>} */
    this.rtcPeers = new Map(); // sessionId -> { pc, pendingCandidates }
    /** @type {Map<string, any>} */
    this.ptyOwners = new Map(); // ptyId -> { session, clientId }
    this.zipInFlight = false;

    this.native.on('exit', () => {
      this.clipboardWatchActive = false;
      this.privacyEnabled = false;
      this.lastVideoState = null;
      const deadPtys = [...this.ptyOwners.entries()];
      this.ptyOwners.clear();
      for (const [id, owner] of deadPtys) {
        try {
          owner.session.ownedPtys?.delete?.(id);
          owner.session.sendJson?.({ type: MSG.PTY_EXIT, id: owner.clientId, code: -1 });
        } catch {}
      }
      if (!this.stopped) {
        if (this.clipboardWatchers.size > 0) this.#syncClipboardWatch();
        if (this.audioSessions.size > 0) this.#syncAudioStream();
        this.#notifyStatus();
      }
    });

    this.native.on('audio_frame', ({ meta, pcm }) => {
      if (this.audioSessions.size === 0 || !pcm || pcm.length === 0) return;
      const env = encodeBinaryEnvelope(FRAME_KIND.AUDIO, meta || {}, pcm);
      for (const sess of this.audioSessions) {
        if (sess.transport.isOpen() && sess.transport.getBufferedAmount() < MAX_BUFFERED_BYTES) {
          sess.transport.sendBinary(env);
        }
      }
    });

    // Audio capture failures used to be dropped on the floor, so the phone just
    // showed "no sound". Surface them, and tell subscribed clients why.
    this.native.on('audio_error', (msg) => {
      console.warn(`[remote-deck] audio capture error: ${msg?.error || 'unknown'}`);
      for (const sess of this.audioSessions) {
        sess.sendJson({ type: MSG.ERROR, code: 'audio_unavailable', error: msg?.error || 'audio capture failed' });
      }
    });

    const handleJsonEvent = (msg) => {
      if (msg?.op === 'video_start' && (!msg.error || msg.error === '<nil>')) {
        this.lastVideoState = {
          encoder: msg.encoder || '',
          width: Number(msg.w) || 0,
          height: Number(msg.h) || 0,
          fps: Number(msg.fps) || 0,
          kbps: Number(msg.kbps) || 0,
          crf: Number(msg.crf) || 0,
          codec: msg.codec || 'h264',
          chroma444: Boolean(msg.chroma444),
        };
        if (this.videoOwner?.transport?.isOpen?.()) {
          this.videoOwner.sendJson({ type: MSG.SCREEN_CONFIG, streamState: this.lastVideoState });
        }
      } else if (
        (msg?.op === 'video_error' || (msg?.op === 'video_exit' && msg.code !== 0)) &&
        this.videoOwner?.transport?.isOpen?.()
      ) {
        this.videoOwner.fallbackToJpeg?.(msg.error || `video encoder exited (${msg.code || 'error'})`);
      }
      if (msg?.op) console.warn(`[remote-deck] native event ${msg.op}: ${JSON.stringify(msg).slice(0, 200)}`);
    };
    this.native.on('json_event', handleJsonEvent);

    this.native.on('pty_opened', ({ id, mode }) => {
      const owner = this.ptyOwners.get(id);
      if (owner) owner.session.sendJson({ type: MSG.PTY_OPENED, id: owner.clientId, mode });
    });

    this.native.on('pty_output', ({ id, data }) => {
      const owner = this.ptyOwners.get(id);
      if (owner && owner.session.transport.isOpen()) {
        const env = encodeBinaryEnvelope(FRAME_KIND.PTY_OUT, { id: owner.clientId }, data);
        owner.session.transport.sendBinary(env);
      }
    });

    this.native.on('pty_exit', ({ id, code }) => {
      const owner = this.ptyOwners.get(id);
      this.ptyOwners.delete(id);
      if (owner) {
        owner.session.ownedPtys.delete(id);
        owner.session.sendJson({ type: MSG.PTY_EXIT, id: owner.clientId, code });
      }
    });

    const handleVideoPacket = ({ meta, data }) => {
      const sess = this.videoOwner;
      if (!sess?.transport.isOpen() || !data?.length) return;
      if (this.videoCapture && (this.videoCapture.stop || this.videoCapture.session !== sess)) return;
      const envelope = encodeBinaryEnvelope(FRAME_KIND.VIDEO, meta || {}, data);
      const key = Boolean(meta?.key);
      if (sess.videoTransport?.isOpen()) {
        // Large IDRs (e.g. 250-700 KB ultrawide/4K keyframes) tear across unreliable
        // 150ms SCTP lifetime packets; deliver them reliably over chunked control DC
        // while keeping small IDRs and all P-frames on the low-latency unreliable video DC.
        if (key && envelope.byteLength > 96 * 1024) {
          const ok = sess.transport.sendBinary(envelope);
          if (ok !== false) {
            sess.videoTransport.markKeyDelivered?.();
            return;
          }
        }
        sess.videoTransport.sendFrame(envelope, key);
      } else if (sess.transport.channelName === 'tunnel' || sess.transport.channelName === 'relay') {
        const queued = sess.transport.getBufferedAmount();
        if (!key && queued > VIDEO_RELAY_LATENCY_BUDGET_BYTES) {
          sess.waitingForVideoKey = true;
          sess.requestVideoKey?.();
          return;
        }
        if (sess.waitingForVideoKey && !key) {
          sess.requestVideoKey?.();
          return;
        }
        sess.waitingForVideoKey = false;
        sess.transport.sendBinary(envelope);
      } else {
        const queued = sess.transport.getBufferedAmount();
        if (!key && queued > VIDEO_LATENCY_BUDGET_BYTES) {
          sess.waitingForVideoKey = true;
          sess.requestVideoKey?.();
          return;
        }
        if (sess.waitingForVideoKey && !key) {
          sess.requestVideoKey?.();
          return;
        }
        sess.waitingForVideoKey = false;
        sess.transport.sendBinary(envelope);
      }
    };
    if (this.captureBridge !== this.native && typeof this.captureBridge.onVideoPacket === 'function') {
      this.captureBridge.onVideoPacket(handleVideoPacket);
      this.captureBridge.onJsonEvent?.(handleJsonEvent);
    } else {
      this.native.on('video_packet', handleVideoPacket);
    }

    this.native.on('clipboard_changed', ({ text, imageBase64 }) => {      if (this.clipboardWatchers.size === 0) return;
      if (!text && !imageBase64) return;
      for (const sess of this.clipboardWatchers) {
        if (sess.transport.isOpen()) {
          sess.sendJson({
            type: MSG.CLIPBOARD_DATA,
            text: text || '',
            imageBase64: imageBase64 || '',
            auto: true,
          });
        }
      }
    });
  }

  getLanEndpoints() {
    const endpoints = collectLocalAddresses(this.lanPort);
    const tsIp = this.tsnetStatus?.tailscaleIp || '';
    if (tsIp && !endpoints.some((e) => e.ip === tsIp)) {
      endpoints.push({
        iface: 'Tailscale (内嵌组网)',
        ip: tsIp,
        family: 4,
        kind: 'tailscale',
        virtual: false,
        wsUrl: `ws://${tsIp}:${this.lanPort}/ws`,
        httpUrl: `http://${tsIp}:${this.lanPort}`,
      });
    }
    return endpoints;
  }

  getHostStatus() {
    const lanEndpoints = this.getLanEndpoints();
    let activeSessions = 0;
    for (const s of this.sessions) {
      if (s.isAuthenticated?.() && !s.isSuperseded?.()) activeSessions += 1;
    }
    return {
      deviceId: this.deviceId,
      deviceName: this.deviceName,
      pin: this.pin,
      lanPort: this.lanPort,
      lanEndpoints,
      // Physical adapters only, for QR codes / "share this address" UIs.
      shareEndpoints: pickShareableEndpoints(lanEndpoints),
      tunnelUrl: this.tunnelUrl,
      tunnelState: this.tunnelState,
      tunnelError: this.tunnelError,
      tunnelNamed: Boolean(this.tunnelToken),
      tunnelHostname: this.tunnelHostname,
      quickTunnelEnabled: this.enableQuickTunnel,
      tsnet: this.tsnetStatus,
      relayUrl: this.relayUrl,
      relayConnected: this.relayConnected,
      displays: this.displays,
      permissions: { ...this.permissions },
      elevated: this.elevated,
      engine: this.nativeEngine || 'go',
      hostVersion: HOST_AGENT_VERSION,
      privacyEnabled: this.privacyEnabled,
      requireApproval: this.requireApproval,
      autoRotatePin: this.autoRotatePin,
      passwordMode: this.passwordMode,
      hasPermanentPin: Boolean(this.permanentPin),
      mac: this.mac || '',
      activeSessions,
    };
  }

  async setPermanentPassword(password, mode) {
    const clean = String(password ?? '').trim();
    if (password !== undefined) {
      this.permanentPin = clean;
    }
    if (mode && ['both', 'temp', 'permanent'].includes(mode)) {
      this.passwordMode = mode;
    }
    if (this.passwordMode === 'permanent' && !this.permanentPin) {
      this.passwordMode = 'both';
    }
    if (this.configPath) {
      await loadOrCreateIdentity(this.configPath, {
        deviceId: this.deviceId,
        pin: this.pin,
        deviceName: this.deviceName,
        permanentPin: this.permanentPin,
        passwordMode: this.passwordMode,
        agentKey: this.agentKey,
        persist: true,
      }).catch(() => {});
    }
    this.#notifyStatus();
    return this.getHostStatus();
  }

  async setDeviceName(name) {
    const clean = String(name || '').trim().slice(0, 64);
    if (!clean) return this.deviceName;
    this.deviceName = clean;
    if (this.configPath) {
      await loadOrCreateIdentity(this.configPath, {
        deviceId: this.deviceId,
        pin: this.pin,
        deviceName: this.deviceName,
        permanentPin: this.permanentPin,
        passwordMode: this.passwordMode,
        agentKey: this.agentKey,
        persist: true,
      }).catch(() => {});
    }
    this.#sendHeartbeat();
    this.#notifyStatus();
    return this.deviceName;
  }

  sendHostChat(text, sender = this.deviceName || '被控端') {
    const clean = String(text || '').trim().slice(0, 2000);
    if (!clean) return null;
    const payload = {
      type: MSG.CHAT_MESSAGE,
      id: `chat-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      from: 'host',
      sender: String(sender || '被控端').slice(0, 64),
      text: clean,
      ts: Date.now(),
    };
    for (const s of this.sessions) {
      if (s.isAuthenticated?.() && !s.isSuperseded?.() && s.transport.isOpen()) s.sendJson(payload);
    }
    return payload;
  }

  async sendWakeOnLan(mac, broadcast = '255.255.255.255', port = 9) {
    return sendWakeOnLan(mac, broadcast, port);
  }

  #ensureTsnetIngress() {
    if (this.tsnetIngressPort > 0) {
      return Promise.resolve(this.tsnetIngressPort);
    }
    if (this.tsnetIngressPromise) {
      return this.tsnetIngressPromise;
    }
    this.tsnetIngressPromise = new Promise((resolve) => {
      const srv = net.createServer((sock) => {
        sock.on('error', () => {});
        if (!this.httpServer) {
          try { sock.destroy(); } catch {}
          return;
        }
        sock.__rdViaTsnet = true;
        this.httpServer.emit('connection', sock);
      });
      srv.on('error', () => {});
      this.tsnetIngressServer = srv;
      srv.listen(0, '127.0.0.1', () => {
        const addr = srv.address();
        this.tsnetIngressPort = typeof addr === 'object' && addr ? addr.port : 0;
        resolve(this.tsnetIngressPort);
      });
    });
    return this.tsnetIngressPromise;
  }

  setTsnetConfig({ enabled, authKey } = {}) {
    if (typeof enabled === 'boolean') {
      this.tsnetEnabled = enabled;
    }
    if (typeof authKey === 'string') {
      this.tsnetAuthKey = authKey.trim();
    }
    if (this.tsnetEnabled && !this.stopped) {
      const safeName = String(this.deviceName || 'remotedeck')
        .toLowerCase()
        .replace(/[^a-z0-9-]+/g, '-')
        .replace(/^-+|-+$/g, '') || 'remotedeck';
      const hostname = `remotedeck-${safeName}`.slice(0, 48);
      const auth = this.tsnetAuthKey;
      const listenPort = this.lanPort;
      void this.#ensureTsnetIngress().then((ingressPort) => {
        if (!this.tsnetEnabled || this.stopped || !ingressPort) return;
        this.tsnet.start({
          stateDir: this.tsnetStateDir,
          hostname,
          authKey: auth,
          forwardPort: listenPort,
          targetPort: ingressPort,
        });
      });
    } else {
      this.tsnet.stop();
    }
    this.tsnetStatus = this.tsnet.getStatus();
    this.#notifyStatus();
    return this.tsnetStatus;
  }

  logoutTsnet() {
    this.tsnetEnabled = false;
    this.tsnetAuthKey = '';
    this.tsnet.logout();
    this.tsnetStatus = this.tsnet.getStatus();
    this.#notifyStatus();
    return this.tsnetStatus;
  }

  #notifyStatus() {
    this.onStatusChange?.(this.getHostStatus());
  }

  setSecurityOptions({ requireApproval, autoRotatePin } = {}) {
    if (typeof requireApproval === 'boolean') this.requireApproval = requireApproval;
    if (typeof autoRotatePin === 'boolean') this.autoRotatePin = autoRotatePin;
    this.#notifyStatus();
    return { requireApproval: this.requireApproval, autoRotatePin: this.autoRotatePin };
  }

  async getSysInfo() {
    return await this.native.getSysInfo?.();
  }

  #syncClipboardWatch() {
    const want = !this.stopped && this.clipboardWatchers.size > 0;
    if (want === this.clipboardWatchActive) return;
    this.clipboardWatchActive = want;
    void this.native.setClipboardWatch?.(want);
  }

  async setPrivacy(enabled) {
    const next = Boolean(enabled);
    try {
      const actual = await this.native.setPrivacy?.(next);
      this.privacyEnabled = Boolean(actual);
    } catch (err) {
      this.privacyEnabled = false;
      this.#notifyStatus();
      throw err;
    }
    this.#notifyStatus();
    return this.privacyEnabled;
  }

  #syncAudioStream() {
    if (this.stopped) return;
    if (this.audioSessions.size > 0 && this.permissions.audio !== false) {
      // WAN paths (relay / P2P data channel) downgrade bitrate/rate so audio
      // never competes with video frames. Use Opus only when all subscribed
      // clients advertise Opus support.
      let lowBandwidth = true;
      let preferOpus = true;
      for (const sess of this.audioSessions) {
        const ch = sess.transport?.channelName;
        if (ch === 'lan' || ch === 'tailscale') {
          lowBandwidth = false;
        }
        if (!sess.supportsOpus) {
          preferOpus = false;
        }
      }
      try {
        this.native.startAudio?.({ lowBandwidth, preferOpus });
      } catch {}
    } else {
      try {
        this.native.stopAudio?.();
      } catch {}
    }
  }

  async regeneratePin() {
    this.pin = generatePairingPin(8);
    if (this.configPath) {
      await loadOrCreateIdentity(this.configPath, {
        deviceId: this.deviceId,
        pin: this.pin,
        deviceName: this.deviceName,
        permanentPin: this.permanentPin,
        passwordMode: this.passwordMode,
        agentKey: this.agentKey,
        persist: true,
      });
    }
    this.#notifyStatus();
    return this.pin;
  }

  setPermissions(next) {
    if (!next || typeof next !== 'object') return this.permissions;
    for (const key of Object.values(PERMISSIONS)) {
      if (typeof next[key] === 'boolean') {
        this.permissions[key] = next[key];
      }
    }
    this.#notifyStatus();
    return { ...this.permissions };
  }

  setQuickTunnel(enabled) {
    this.enableQuickTunnel = Boolean(enabled);
    if (this.enableQuickTunnel) {
      if (!this.quickTunnel) {
        this.quickTunnel = new QuickTunnel({
          localPort: this.lanPort,
          token: this.tunnelToken,
          hostname: this.tunnelHostname,
          onUrl: (url) => {
            this.tunnelUrl = url;
            this.#sendHeartbeat();
            this.#notifyStatus();
          },
          onStatus: ({ state, error }) => {
            this.tunnelState = state || 'idle';
            this.tunnelError = error || '';
            this.#notifyStatus();
          },
        });
      }
      void this.quickTunnel.start();
    } else {
      if (this.quickTunnel) {
        this.quickTunnel.stop();
        this.quickTunnel = null;
      }
      this.tunnelUrl = null;
      this.tunnelState = 'idle';
      this.tunnelError = '';
      this.#sendHeartbeat();
    }
    this.#notifyStatus();
  }

  setTunnelConfig({ token = '', hostname = '' } = {}) {
    const nextToken = String(token || '').trim();
    const nextHost = String(hostname || '').trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '');
    const changed = nextToken !== this.tunnelToken || nextHost !== this.tunnelHostname;
    this.tunnelToken = nextToken;
    this.tunnelHostname = nextHost;
    if (changed && this.enableQuickTunnel) {
      // Restart the tunnel so the new mode/domain takes effect immediately.
      if (this.quickTunnel) {
        this.quickTunnel.stop();
        this.quickTunnel = null;
      }
      this.tunnelUrl = null;
      this.tunnelState = 'idle';
      this.setQuickTunnel(true);
    }
    this.#notifyStatus();
    return { token: this.tunnelToken, hostname: this.tunnelHostname, named: Boolean(nextToken) };
  }

  setRelayConfig({ relayUrl = '', relaySecret = '' } = {}) {
    const cleanUrl = String(relayUrl || '').trim();
    const cleanSecret = String(relaySecret || '').trim();
    if (this.relayUrl === cleanUrl && this.relaySecret === cleanSecret && this.relayWs) {
      return;
    }
    this.relayUrl = cleanUrl;
    this.relaySecret = cleanSecret;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    clearTimeout(this.relayHedgeTimer);
    this.relayHedgeTimer = null;
    clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
    this.relayBackoffMs = 0;
    if (!this.relayUrl) {
      clearInterval(this.relayWatchdog);
      this.relayWatchdog = null;
    }
    this.relayConnected = false;
    for (const sock of this.relaySockets || []) {
      try { sock.terminate?.(); } catch {}
    }
    this.relaySockets?.clear?.();
    if (this.relayWs) {
      try {
        this.relayWs.close();
      } catch {}
      this.relayWs = null;
    }
    if (this.relayUrl && !this.stopped) {
      this.#connectRelay();
      this.#ensureRelayWatchdog();
    }
    this.#notifyStatus();
  }

  #ensureRelayWatchdog() {
    if (this.relayWatchdog) return;
    this.relayWatchdog = setInterval(() => {
      if (this.stopped || !this.relayUrl || this.relayConnected) return;
      if (this.reconnectTimer) return;
      const age = Date.now() - (this.relayAttemptAt || 0);
      if (this.relaySockets && this.relaySockets.size > 0 && age < 8000) return;
      if (age < 3000) return;
      try { this.relayWs?.terminate?.(); } catch {}
      this.relayWs = null;
      this.#connectRelay();
    }, 5000);
    this.relayWatchdog.unref?.();
  }

  setWebDistDir(dir) {
    this.webDistDir = dir ? path.resolve(dir) : null;
  }

  async refreshDisplays() {
    try {
      this.displays = await this.native.getDisplays();
    } catch {
      this.displays = [{ id: 0, name: 'Primary', left: 0, top: 0, width: 1280, height: 720, primary: true }];
    }
    return this.displays;
  }

  async start() {
    this.stopped = false;
    const identity = await loadOrCreateIdentity(this.configPath, {
      deviceId: this.deviceId,
      pin: this.pin,
      deviceName: this.deviceName,
      permanentPin: this.permanentPin || undefined,
      passwordMode: this.passwordModeExplicit ? this.passwordMode : undefined,
    });
    this.deviceId = identity.deviceId;
    this.pin = identity.pin;
    this.deviceName = identity.deviceName;
    this.agentKey = identity.agentKey || '';
    this.permanentPin = this.permanentPin || identity.permanentPin || '';
    if (!this.passwordModeExplicit && identity.passwordMode) {
      this.passwordMode = identity.passwordMode;
    }

    await this.refreshDisplays();
    try {
      const info = await this.native.getSysInfo?.();
      this.elevated = Boolean(info?.elevated);
      this.nativeEngine = info?.engine || 'go';
      this.videoEncoderAvailable = Boolean(info?.videoEncoder);
      this.videoCapabilities = info?.videoCapabilities || {
        h264: this.videoEncoderAvailable,
        hevc: false,
        chroma444: false,
      };
    } catch {
      this.elevated = false;
      this.nativeEngine = 'go';
      this.videoEncoderAvailable = false;
      this.videoCapabilities = { h264: false, hevc: false, chroma444: false };
    }
    await this.#startLanServer();
    if (this.discoveryPort > 0) {
      await this.#startUdpBeacon();
    }
    if (this.enableQuickTunnel) {
      this.setQuickTunnel(true);
    }
    if (this.tsnetEnabled) {
      this.setTsnetConfig({ enabled: true, authKey: this.tsnetAuthKey });
    }
    if (this.relayUrl) {
      this.#connectRelay();
      this.#ensureRelayWatchdog();
    }

    this.#notifyStatus();
    return this.getHostStatus();
  }

  disconnectAllSessions() {
    let disconnected = 0;
    for (const sess of [...this.sessions]) {
      if (sess.isAuthenticated?.()) {
        disconnected += 1;
        sess.close();
      }
    }
    if (disconnected > 0) this.#notifyStatus();
    return { ok: true, disconnected };
  }

  async stop() {
    this.stopped = true;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    clearTimeout(this.relayHedgeTimer);
    this.relayHedgeTimer = null;
    clearInterval(this.relayWatchdog);
    this.relayWatchdog = null;
    this.relayBackoffMs = 0;
    for (const sock of this.relaySockets || []) {
      try { sock.terminate?.(); } catch {}
    }
    if (this.relaySockets) this.relaySockets.clear();
    this.relayConnected = false;
    clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;

    for (const sess of [...this.sessions]) {
      sess.close();
    }
    this.sessions.clear();

    for (const peer of this.rtcPeers.values()) {
      try {
        peer.pc.close();
      } catch {}
    }
    this.rtcPeers.clear();

    if (this.relayWs) {
      try {
        this.relayWs.close();
      } catch {}
      this.relayWs = null;
    }

    if (this.quickTunnel) {
      this.quickTunnel.stop();
      this.quickTunnel = null;
    }

    this.tsnet.stop();
    if (this.tsnetIngressServer) {
      await new Promise((resolve) => this.tsnetIngressServer.close(() => resolve()));
      this.tsnetIngressServer = null;
      this.tsnetIngressPort = 0;
      this.tsnetIngressPromise = null;
    }

    if (this.udpSocket) {
      await new Promise((resolve) => this.udpSocket.close(() => resolve()));
      this.udpSocket = null;
    }

    if (this.wss) {
      await new Promise((resolve) => this.wss.close(() => resolve()));
      this.wss = null;
    }

    if (this.httpServer) {
      await new Promise((resolve) => this.httpServer.close(() => resolve()));
      this.httpServer = null;
    }

    this.#clearDisconnectGraceTimers();
    this.files.closeAllUploads();
    this.audioSessions.clear();
    this.clipboardWatchers.clear();
    this.clipboardWatchActive = false;
    this.videoOwner = null;
    this.lastVideoState = null;
    this.captureBridge.stopVideo?.();
    if (this.captureBridge !== this.native) {
      this.captureBridge.dispose?.();
    }
    void this.native.setClipboardWatch?.(false);
    if (this.privacyEnabled) {
      this.privacyEnabled = false;
      await this.native.setPrivacy?.(false).catch(() => {});
    }
    if (this.displayModeModified) {
      this.displayModeModified = false;
      await this.native.restoreDisplayMode?.().catch(() => {});
    }
    this.native.stop();
  }

  #clearDisconnectGraceTimers() {
    if (this.displayRestoreTimer) {
      clearTimeout(this.displayRestoreTimer);
      this.displayRestoreTimer = null;
    }
    if (this.privacyRestoreTimer) {
      clearTimeout(this.privacyRestoreTimer);
      this.privacyRestoreTimer = null;
    }
  }

  async #serveStatic(req, res) {
    if (!this.webDistDir) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'Web UI dist not configured' }));
      return;
    }
    const url = new URL(req.url || '/', 'http://localhost');
    let relPath = '/';
    try {
      relPath = decodeURIComponent(url.pathname);
    } catch {
      res.writeHead(400);
      res.end('Bad Request');
      return;
    }
    if (relPath === '/') relPath = '/index.html';
    const baseDir = path.resolve(this.webDistDir);
    const resolved = path.resolve(baseDir, `.${relPath}`);
    const relCheck = path.relative(baseDir, resolved);
    if (relCheck === '..' || relCheck.startsWith(`..${path.sep}`) || relCheck.startsWith('../') || path.isAbsolute(relCheck)) {
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }
    let filePath = resolved;
    try {
      const st = await fs.stat(filePath);
      if (st.isDirectory()) filePath = path.join(filePath, 'index.html');
    } catch {
      if (!path.extname(relPath)) filePath = path.join(baseDir, 'index.html');
      else {
        res.writeHead(404);
        res.end('Not found');
        return;
      }
    }
    try {
      const body = await fs.readFile(filePath);
      const ext = path.extname(filePath).toLowerCase();
      res.writeHead(200, {
        'content-type': MIME_TYPES[ext] || 'application/octet-stream',
        'cache-control': /\.(html|js|css)$/i.test(filePath) ? 'no-store' : 'no-cache',
      });
      res.end(body);
    } catch {
      res.writeHead(404);
      res.end('Not found');
    }
  }

  async #startLanServer() {
    const isLoopbackHostHeader = (req) =>
      /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i.test(String(req.headers.host || '').trim());
    const hasProxyHeaders = (req) =>
      Boolean(
        req.headers['cf-ray'] ||
          req.headers['cf-connecting-ip'] ||
          req.headers['x-forwarded-for'] ||
          req.headers['forwarded'],
      );
    const isDirectLoopback = (req) => {
      if (req.socket?.__rdViaTsnet) return false;
      const remoteIp = req.socket?.remoteAddress || '';
      const loopback = remoteIp === '127.0.0.1' || remoteIp === '::1' || remoteIp === '::ffff:127.0.0.1';
      return loopback && !hasProxyHeaders(req) && isLoopbackHostHeader(req);
    };
    const isSameOriginBrowser = (req) => {
      const origin = req.headers.origin;
      if (!origin) return true;
      try {
        return new URL(origin).host === req.headers.host;
      } catch {
        return false;
      }
    };
    const sha256Equal = (a, b) => {
      const h1 = crypto.createHash('sha256').update(String(a ?? '')).digest();
      const h2 = crypto.createHash('sha256').update(String(b ?? '')).digest();
      return crypto.timingSafeEqual(h1, h2);
    };
    const hasValidControlToken = (req) => {
      if (!this.controlToken) return true;
      const got = String(req.headers['x-remotedeck-control-token'] || '').trim();
      if (!got) return false;
      return sha256Equal(got, this.controlToken);
    };
    const isJsonContentType = (req) =>
      /^application\/json(?:\s*;|$)/i.test(String(req.headers['content-type'] || '').trim());
    const getHttpClientKey = (req) => {
      const remoteIp = req.socket?.remoteAddress || 'unknown';
      const loopback = !req.socket?.__rdViaTsnet && (remoteIp === '127.0.0.1' || remoteIp === '::1' || remoteIp === '::ffff:127.0.0.1');
      if (loopback && req.headers['cf-ray']) {
        const fwd = String(req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'] || '').split(',')[0].trim();
        if (fwd) return `http:${fwd}`;
      }
      return `http:${req.socket?.__rdViaTsnet ? 'tsnet:' : ''}${remoteIp}`;
    };
    const isValidHttpPin = (candidate) => {
      if (!this.pin && !this.permanentPin) return true;
      const clean = String(candidate || '').trim();
      if (!clean) return false;
      const upper = clean.toUpperCase();
      const tempOk =
        (this.passwordMode === 'temp' || this.passwordMode === 'both') &&
        Boolean(this.pin) &&
        sha256Equal(upper, this.pin.toUpperCase());
      const permOk =
        (this.passwordMode === 'permanent' || this.passwordMode === 'both') &&
        Boolean(this.permanentPin) &&
        sha256Equal(clean, this.permanentPin);
      return tempOk || permOk;
    };
    const checkHttpPinAttempt = (req, candidate) => {
      const now = Date.now();
      const key = getHttpClientKey(req);
      const lockRec = this.authFailures.get(key);
      if (lockRec && lockRec.lockedUntil > now) {
        return { ok: false, locked: true, retryAfterMs: lockRec.lockedUntil - now };
      }
      if (isValidHttpPin(candidate)) {
        this.authFailures.delete(key);
        return { ok: true, locked: false };
      }
      const windowMs = Math.max(this.authLockoutMs * 2, 120_000);
      const prev = lockRec && (now - lockRec.lastFailAt < windowMs) ? lockRec : { count: 0, lastFailAt: now, lockedUntil: 0 };
      prev.count += 1;
      prev.lastFailAt = now;
      if (prev.count >= this.maxAuthFailures) {
        prev.lockedUntil = now + this.authLockoutMs;
        prev.count = 0;
      }
      if (this.authFailures.size > 512) {
        for (const [k, rec] of this.authFailures) {
          if (now > rec.lockedUntil && now - rec.lastFailAt >= windowMs) {
            this.authFailures.delete(k);
          }
        }
        while (this.authFailures.size > 1024) {
          const oldest = this.authFailures.keys().next().value;
          if (oldest === undefined) break;
          this.authFailures.delete(oldest);
        }
      }
      this.authFailures.set(key, prev);
      return { ok: false, locked: prev.lockedUntil > now, retryAfterMs: Math.max(0, prev.lockedUntil - now) };
    };

    this.httpServer = http.createServer(async (req, res) => {
      try {
        const sameOrigin = isSameOriginBrowser(req);
        if (req.headers.origin && sameOrigin) {
          res.setHeader('access-control-allow-origin', req.headers.origin);
          res.setHeader('vary', 'Origin');
          res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS');
          res.setHeader('access-control-allow-headers', 'Content-Type, X-RemoteDeck-Pin, X-RemoteDeck-Control-Token');
        }
        if (req.method === 'OPTIONS') {
          res.writeHead(204);
          res.end();
          return;
        }
        const url = new URL(req.url || '/', 'http://localhost');
        const directLoopback = isDirectLoopback(req);
        const allowPrivileged = ({ permKey = null, requireNoApprovalForRemote = true } = {}) => {
          if (directLoopback && sameOrigin && hasValidControlToken(req)) return { ok: true };
          const resCheck = checkHttpPinAttempt(req, req.headers['x-remotedeck-pin']);
          if (!resCheck.ok) return resCheck;
          if (requireNoApprovalForRemote && this.requireApproval) {
            return { ok: false, locked: false, error: '主机已开启弹窗确认，请使用远程桌面控制端连接' };
          }
          if (permKey && !this.permissions[permKey]) {
            return { ok: false, locked: false, error: '未授予对应远程控制权限' };
          }
          return { ok: true };
        };
        const forbidOrLocked = (check) => {
          if (check?.locked) {
            res.writeHead(429, { 'content-type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, code: 'auth_locked', error: '密码错误次数过多，请稍后再试' }));
            return;
          }
          res.writeHead(403, { 'content-type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: check?.error || 'Forbidden' }));
        };
        const forbid = () => forbidOrLocked({ locked: false });
        const requireInfoAuth = () => {
          const controlToken = String(req.headers['x-remotedeck-control-token'] || '').trim();
          const pin = String(req.headers['x-remotedeck-pin'] || '').trim();
          if (!controlToken && !pin) {
            return { ok: false, status: 401, error: 'Authentication required' };
          }
          if (directLoopback && sameOrigin && this.controlToken && hasValidControlToken(req)) {
            return { ok: true, viaControlToken: true };
          }
          const pinCheck = checkHttpPinAttempt(req, pin);
          if (pinCheck.ok) {
            return {
              ok: true,
              viaControlToken: false,
              viaLocalPin: Boolean(directLoopback && sameOrigin),
            };
          }
          if (pinCheck.locked) return { ...pinCheck, ok: false, status: 429 };
          return { ...pinCheck, ok: false, status: 403, error: 'Invalid credentials' };
        };
        const rejectInfoAuth = (auth) => {
          res.writeHead(auth?.status || 403, { 'content-type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: auth?.error || 'Forbidden' }));
        };
        const writePublicHostProbe = () => {
          // v1.2.20 clients probe /api/info before they have a PIN. Keep that
          // probe useful for identifying a host origin while withholding every
          // device or network identifier until the request is authenticated.
          res.writeHead(200, {
            'content-type': 'application/json; charset=utf-8',
            'cache-control': 'no-store',
          });
          res.end(JSON.stringify({
            ok: true,
            service: 'remote-deck-host',
            hostVersion: HOST_AGENT_VERSION,
          }));
        };
        if (url.pathname === '/api/health') {
          writePublicHostProbe();
          return;
        }
        if (url.pathname === '/api/info') {
          const hasInfoCredential = Boolean(
            String(req.headers['x-remotedeck-control-token'] || '').trim()
              || String(req.headers['x-remotedeck-pin'] || '').trim(),
          );
          if (!hasInfoCredential) {
            writePublicHostProbe();
            return;
          }
          const infoAuth = requireInfoAuth();
          if (!infoAuth.ok) {
            rejectInfoAuth(infoAuth);
            return;
          }
          const proxied = hasProxyHeaders(req);
          const baseInfo = {
            ok: true,
            service: 'remote-deck-host',
            deviceId: this.deviceId,
            deviceName: this.deviceName,
            platform: process.platform,
            engine: this.nativeEngine || 'go',
            hostVersion: HOST_AGENT_VERSION,
            permissions: this.permissions,
            displays: this.displays,
            ...(proxied ? {} : {
              lanEndpoints: this.getLanEndpoints(),
              tunnelUrl: this.tunnelUrl,
              relayUrl: this.relayUrl,
              relayConnected: Boolean(this.relayConnected),
              relayState: this.relayWs ? this.relayWs.readyState : -1,
              relayError: this.lastRelayError || '',
              mac: this.mac || '',
            }),
            passwordMode: this.passwordMode,
            hasPermanentPin: Boolean(this.permanentPin),
          };
          const localStatus = this.getHostStatus();
          if (!infoAuth.viaControlToken) delete localStatus.pin;
          const payload = infoAuth.viaControlToken || infoAuth.viaLocalPin
            ? { ...localStatus, ...baseInfo, ...(infoAuth.viaControlToken ? { pin: this.pin } : {}) }
            : baseInfo;
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify(payload));
          return;
        }
        // Control plane for a second, window-only instance on the same machine:
        // it has no agent of its own, so it drives the host that owns the port.
        if (url.pathname.startsWith('/api/host/') && req.method === 'POST') {
          if (!directLoopback || !sameOrigin || !hasValidControlToken(req) || !isJsonContentType(req)) return forbid();
          let body = {};
          try {
            body = await readJsonBody(req, 64 * 1024);
          } catch (err) {
            const status = err?.statusCode === 413 ? 413 : 400;
            res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, error: err?.message || 'Invalid JSON' }));
            return;
          }
          if (url.pathname === '/api/host/permissions') {
            const next = this.setPermissions(body.permissions || {});
            res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: true, permissions: next }));
            return;
          }
          if (url.pathname === '/api/host/pin') {
            const pin = await this.regeneratePin();
            res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: true, pin }));
            return;
          }
          if (url.pathname === '/api/host/security') {
            if (typeof body.requireApproval === 'boolean') this.requireApproval = body.requireApproval;
            if (typeof body.autoRotatePin === 'boolean') this.autoRotatePin = body.autoRotatePin;
            if (body.deviceName !== undefined) await this.setDeviceName(body.deviceName);
            if (body.permanentPassword !== undefined || body.passwordMode !== undefined) {
              await this.setPermanentPassword(body.permanentPassword, body.passwordMode);
            } else {
              this.#notifyStatus();
            }
            res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: true, status: this.getHostStatus() }));
            return;
          }
          if (url.pathname === '/api/host/chat') {
            const payload = this.sendHostChat(body.text, body.sender);
            res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: Boolean(payload), message: payload }));
            return;
          }
          if (url.pathname === '/api/host/disconnect-all') {
            const out = this.disconnectAllSessions();
            res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify(out));
            return;
          }
          if (url.pathname === '/api/host/wol') {
            try {
              const out = await this.sendWakeOnLan(body.mac, body.broadcast, body.port);
              res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify(out));
            } catch (err) {
              res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify({ ok: false, error: err?.message || 'Wake-on-LAN failed' }));
            }
            return;
          }
          if (url.pathname === '/api/host/relay') {
            this.setRelayConfig({
              relayUrl: String(body.relayUrl || ''),
              relaySecret: String(body.relaySecret || ''),
            });
            res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: true, relayUrl: this.relayUrl }));
            return;
          }
          if (url.pathname === '/api/host/tunnel') {
            const enabled = Boolean(body.enabled);
            this.setQuickTunnel(enabled);
            res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: true, tunnelUrl: this.tunnelUrl }));
            return;
          }
          if (url.pathname === '/api/host/tsnet') {
            const st = this.setTsnetConfig({
              enabled: body.enabled,
              authKey: body.authKey,
            });
            res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: true, tsnet: st }));
            return;
          }
          if (url.pathname === '/api/host/tsnet-logout') {
            const st = this.logoutTsnet();
            res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: true, tsnet: st }));
            return;
          }
          if (url.pathname === '/api/host/tunnel-config') {
            const out = this.setTunnelConfig({
              token: body.token,
              hostname: body.hostname,
            });
            res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: true, ...out }));
            return;
          }
          if (url.pathname === '/api/host/hot-web') {
            const nextDir = String(body.dir || '').trim();
            if (!nextDir) {
              res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify({ ok: false, error: 'Missing dir' }));
              return;
            }
            if (!Array.isArray(this.hotWebAllowedRoots) || this.hotWebAllowedRoots.length === 0) {
              res.writeHead(403, { 'content-type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify({ ok: false, error: 'Hot-web updates are disabled' }));
              return;
            }
            const resolvedDir = await fs.realpath(path.resolve(nextDir)).catch(() => null);
            if (!resolvedDir) {
              res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify({ ok: false, error: 'Hot-web directory not found' }));
              return;
            }
            const canonicalRoots = await Promise.all(
              this.hotWebAllowedRoots.map((root) => fs.realpath(root).catch(() => path.resolve(root))),
            );
            const insideAllowed = canonicalRoots.some((root) => {
              const relRoot = path.relative(root, resolvedDir);
              return relRoot === '' || (relRoot !== '..' && !relRoot.startsWith(`..${path.sep}`) && !relRoot.startsWith('../') && !path.isAbsolute(relRoot));
            });
            if (!insideAllowed) {
              res.writeHead(403, { 'content-type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify({ ok: false, error: 'Hot-web path outside allowed directory' }));
              return;
            }
            const stHtml = await fs.stat(path.join(resolvedDir, 'index.html')).catch(() => null);
            const stJs = await fs.stat(path.join(resolvedDir, 'app.js')).catch(() => null);
            if (!stHtml?.isFile() || !stJs?.isFile()) {
              res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify({ ok: false, error: 'Invalid hot-web bundle dir' }));
              return;
            }
            this.setWebDistDir(resolvedDir);
            res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: true, dir: this.webDistDir }));
            return;
          }
          if (url.pathname === '/api/host/privacy') {
            try {
              await this.setPrivacy(Boolean(body.enabled));
              res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify({ ok: true, status: this.getHostStatus() }));
            } catch (err) {
              res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify({ ok: false, error: err?.message || '隐私黑屏开关失败', status: this.getHostStatus() }));
            }
            return;
          }
          if (url.pathname === '/api/host/nat-probe') {
            const stunBin = resolveStunBinaryPath();
            if (!fsSync.existsSync(stunBin)) {
              res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify({ ok: false, error: 'remotedeck-stun binary not built' }));
              return;
            }
            execFile(stunBin, ['--timeout-ms', '1500'], { timeout: 6000 }, (err, stdout) => {
              if (err) {
                res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
                res.end(JSON.stringify({ ok: false, error: err.message }));
                return;
              }
              try {
                const report = JSON.parse(String(stdout || '{}').trim());
                res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
                res.end(JSON.stringify({ ok: true, report }));
              } catch {
                res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
                res.end(JSON.stringify({ ok: false, error: 'invalid STUN probe output' }));
              }
            });
            return;
          }
          res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: 'Unknown host action' }));
          return;
        }
        if (url.pathname === '/api/devices') {
          const devicesAuth = requireInfoAuth();
          if (!devicesAuth.ok) {
            rejectInfoAuth(devicesAuth);
            return;
          }
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({
            service: 'remote-deck-host',
            devices: [{
              deviceId: this.deviceId,
              deviceName: this.deviceName,
              platform: process.platform,
              displays: this.displays,
              lanEndpoints: this.getLanEndpoints(),
              tunnelUrl: this.tunnelUrl,
              mac: this.mac || '',
              online: true,
            }],
          }));
          return;
        }
        if (url.pathname === '/api/lan-devices') {
          const auth = allowPrivileged();
          if (!auth.ok) { forbidOrLocked(auth); return; }
          const now = Date.now();
          if (now - (this.lastLanScanAt || 0) < 3000) {
            res.writeHead(429, { 'content-type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, error: '扫描过于频繁，请稍后再试' }));
            return;
          }
          this.lastLanScanAt = now;
          const peers = await this.discoverOtherLanDevices(750);
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({
            service: 'remote-deck-host',
            devices: peers,
          }));
          return;
        }
        if (url.pathname === '/api/phones' && req.method === 'GET') {
          const auth = allowPrivileged({ permKey: PERMISSIONS.VIEW });
          if (!auth.ok) { forbidOrLocked(auth); return; }
          const devices = await listConnectedPhones();
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: true, devices }));
          return;
        }
        if (url.pathname === '/api/phones/frame' && req.method === 'GET') {
          const auth = allowPrivileged({ permKey: PERMISSIONS.VIEW });
          if (!auth.ok) { forbidOrLocked(auth); return; }
          try {
            const serial = url.searchParams.get('serial') || '';
            const frame = await capturePhoneFrame(serial);
            res.writeHead(200, {
              'content-type': 'image/jpeg',
              'cache-control': 'no-store',
              'x-phone-width': String(frame.width || 0),
              'x-phone-height': String(frame.height || 0),
            });
            res.end(frame.buffer);
          } catch (err) {
            res.writeHead(502, { 'content-type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, error: err?.message || 'capture failed' }));
          }
          return;
        }
        if (url.pathname === '/api/phones/connect' && req.method === 'POST') {
          const auth = allowPrivileged({ permKey: PERMISSIONS.CONTROL });
          if (!auth.ok || !isJsonContentType(req)) { forbidOrLocked(auth); return; }
          let body = {};
          try {
            body = await readJsonBody(req, 64 * 1024);
          } catch (err) {
            const status = err?.statusCode === 413 ? 413 : 400;
            res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, error: err?.message || 'Invalid JSON' }));
            return;
          }
          try {
            const result = await connectWirelessPhone(body.target || '');
            const devices = await listConnectedPhones();
            res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ...result, devices }));
          } catch (err) {
            res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, error: err?.message || 'wireless connect failed' }));
          }
          return;
        }
        if (url.pathname === '/api/phones/input' && req.method === 'POST') {
          const auth = allowPrivileged({ permKey: PERMISSIONS.CONTROL });
          if (!auth.ok || !isJsonContentType(req)) { forbidOrLocked(auth); return; }
          let body = {};
          try {
            body = await readJsonBody(req, 64 * 1024);
          } catch (err) {
            const status = err?.statusCode === 413 ? 413 : 400;
            res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, error: err?.message || 'Invalid JSON' }));
            return;
          }
          try {
            const result = await sendPhoneInput(body.serial || '', body);
            res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify(result));
          } catch (err) {
            res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, error: err?.message || 'phone input failed' }));
          }
          return;
        }
        await this.#serveStatic(req, res);
      } catch (err) {
        if (!res.headersSent) {
          res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: err?.message || 'Bad Request' }));
        } else if (!res.writableEnded) {
          res.destroy();
        }
      }
    });

    this.wss = new WebSocketServer({ noServer: true, maxPayload: 32 * 1024 * 1024 });
    this.httpServer.on('upgrade', (req, socket, head) => {
      socket.setNoDelay?.(true);
      let url;
      try {
        url = new URL(req.url || '/', 'http://localhost');
      } catch {
        socket.destroy();
        return;
      }
      if (url.pathname === '/ws/phone-stream') {
        const directLoopback = isDirectLoopback(req) && isSameOriginBrowser(req) && hasValidControlToken(req);
        const qPin = String(url.searchParams.get('pin') || '').trim();
        if (!directLoopback) {
          const pinCheck = checkHttpPinAttempt(req, qPin);
          if (!pinCheck.ok || this.requireApproval || !this.permissions.view || !this.permissions.control) {
            socket.destroy();
            return;
          }
        }
        this.wss.handleUpgrade(req, socket, head, (ws) => {
          void this.#attachPhoneStreamWs(ws, url.searchParams);
        });
        return;
      }
      if (url.pathname !== '/ws') {
        socket.destroy();
        return;
      }
      this.wss.handleUpgrade(req, socket, head, (ws) => {
        const ip = socket.remoteAddress || '';
        const localProxy = !socket.__rdViaTsnet && (ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1');
        const viaTunnel = localProxy && Boolean(req.headers['cf-ray']);
        const channel = socket.__rdViaTsnet ? 'tailscale' : (viaTunnel ? 'tunnel' : 'lan');
        const realIp = viaTunnel
          ? (String(req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'] || '').split(',')[0].trim() || ip)
          : ip;
        this.#attachSession(wrapWsTransport(ws, channel, realIp), ws);
      });
    });

    await new Promise((resolve, reject) => {
      this.httpServer.once('error', reject);
      this.httpServer.listen(this.lanPort, this.lanHost, () => {
        this.httpServer.off('error', reject);
        const addr = this.httpServer.address();
        if (typeof addr === 'object' && addr) this.lanPort = addr.port;
        resolve();
      });
    });
  }

  async discoverOtherLanDevices(timeoutMs = 750) {
    if (this.discoveryPort <= 0) return [];
    const found = new Map();
    const sock = dgram.createSocket('udp4');
    try {
      await new Promise((resolve) => {
        sock.once('error', resolve);
        sock.bind(0, () => {
          try {
            sock.setBroadcast(true);
          } catch {}
          resolve();
        });
      });

      sock.on('message', (msg) => {
        try {
          const info = JSON.parse(msg.toString('utf8'));
          if (!info?.deviceId || info.deviceId === this.deviceId || found.has(info.deviceId)) return;
          found.set(info.deviceId, {
            deviceId: info.deviceId,
            deviceName: info.deviceName || info.deviceId,
            platform: info.platform || 'win32',
            displays: info.displays || [],
            lanEndpoints: info.lanEndpoints || [],
            tunnelUrl: info.tunnelUrl || null,
            mac: info.mac || '',
            online: true,
          });
        } catch {}
      });

      const targets = new Set(['255.255.255.255']);
      for (const ep of this.getLanEndpoints()) {
        if (ep.kind === 'lan' && ep.ip) {
          const parts = ep.ip.split('.');
          if (parts.length === 4) {
            targets.add(`${parts[0]}.${parts[1]}.${parts[2]}.255`);
          }
        }
      }
      const probe = Buffer.from('REMOTEDECK_DISCOVER', 'utf8');
      for (const ip of targets) {
        try {
          sock.send(probe, this.discoveryPort, ip);
        } catch {}
      }
      await new Promise((r) => setTimeout(r, timeoutMs));
    } catch {
      // Ignore UDP discovery errors
    } finally {
      try {
        sock.close();
      } catch {}
    }
    return Array.from(found.values());
  }

  async #startUdpBeacon() {
    // SO_REUSEADDR keeps discovery alive when two host instances coexist
    // (boot-service watchdog + interactive app, or a restart overlap).
    const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    this.udpSocket = sock;
    sock.on('error', (err) => {
      // Discovery must never block startup: log once and keep serving.
      if (this.udpBeaconWarned) return;
      this.udpBeaconWarned = true;
      console.warn(
        `[remote-deck] UDP discovery unavailable on port ${this.discoveryPort}: ${err?.message || err}`,
      );
    });
    sock.on('message', (msg, rinfo) => {
      if (msg.toString('utf8').trim() !== 'REMOTEDECK_DISCOVER') return;
      const reply = Buffer.from(JSON.stringify({
        deviceId: this.deviceId,
        deviceName: this.deviceName,
        platform: process.platform,
        displays: this.displays,
        lanEndpoints: this.getLanEndpoints(),
        tunnelUrl: this.tunnelUrl,
        mac: this.mac || '',
      }), 'utf8');
      sock.send(reply, rinfo.port, rinfo.address);
    });
    await new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      sock.once('error', done);
      try {
        sock.bind(this.discoveryPort, done);
      } catch {
        done();
      }
    });
  }

  #connectRelay() {
    if (this.stopped || !this.relayUrl) return;
    // One socket at a time, retried quickly after a failed handshake: on a
    // lossy or filtered link that turns "有网却连不上" into a connection within
    // a couple of seconds.
    this.#openRelaySocket('primary');
  }


  #openRelaySocket(role) {
    if (this.stopped || !this.relayUrl) return;
    this.relayAttemptAt = Date.now();
    this.relayAttempts = (this.relayAttempts || 0) + 1;

    const target = normalizeRelayWsUrl(this.relayUrl);
    let parsedTarget;
    try {
      parsedTarget = new URL(target);
      if (parsedTarget.protocol !== 'ws:' && parsedTarget.protocol !== 'wss:') {
        throw new Error('unsupported protocol');
      }
    } catch {
      this.lastRelayError = 'Invalid relay URL';
      this.relayConnected = false;
      this.#notifyStatus();
      return;
    }
    const secure = parsedTarget.protocol === 'wss:';
    // TLS 1.2 ceiling: some networks drop the TLS 1.3 handshake outright, which
    // is exactly the "有网却连不上" symptom. Plain ws:// (local relay) has no TLS.
    if (secure && !this.relayAgent) {
      this.relayAgent = new https.Agent({ maxVersion: 'TLSv1.2', keepAlive: false });
    }
    const opts = { handshakeTimeout: 12000, ...(secure ? { agent: this.relayAgent } : {}) };
    const ws = new WebSocket(target, opts);
    ws.lastServerActivityAt = Date.now();
    if (role === 'primary' || !this.relayWs) this.relayWs = ws;
    if (!this.relaySockets) this.relaySockets = new Set();
    this.relaySockets.add(ws);

    const retire = () => {
      this.relaySockets.delete(ws);
      try { ws.terminate?.(); } catch {}
    };

    ws.on('pong', () => {
      ws.lastServerActivityAt = Date.now();
    });
    ws.on('ping', () => {
      ws.lastServerActivityAt = Date.now();
    });

    ws.on('open', () => {
      ws.lastServerActivityAt = Date.now();
      // Another socket already won: drop this one.
      if (this.relayConnected && this.relayWs !== ws) {
        retire();
        return;
      }
      this.relayWs = ws;
      this.relayBackoffMs = 0;
      clearTimeout(this.relayHedgeTimer);
      for (const other of [...this.relaySockets]) {
        if (other !== ws) {
          this.relaySockets.delete(other);
          try { other.terminate?.(); } catch {}
        }
      }
      ws.send(JSON.stringify({
        type: MSG.AGENT_REGISTER,
        deviceId: this.deviceId,
        deviceName: this.deviceName,
        platform: process.platform,
        capabilities: this.permissions,
        displays: this.displays,
        lanEndpoints: this.getLanEndpoints(),
        tunnelUrl: this.tunnelUrl,
        relaySecret: this.relaySecret,
        agentKey: this.agentKey,
      }));
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = setInterval(() => this.#sendHeartbeat(), 15000);
    });

    ws.on('message', (data, isBinary) => {
      ws.lastServerActivityAt = Date.now();
      if (isBinary) return;
      let msg;
      try {
        msg = JSON.parse(data.toString('utf8'));
      } catch {
        return;
      }
      if (!msg || typeof msg.type !== 'string') return;

      if (msg.type === MSG.AGENT_REGISTERED) {
        this.sessionBindSecret = msg.sessionBindSecret || '';
        this.iceServers = msg.iceServers || [];
        this.relayConnected = true;
        this.lastRelayError = '';
        this.#notifyStatus();
        return;
      }

      if (msg.type === MSG.CONTROLLER_CONNECT && msg.sessionId) {
        this.#handleRelaySessionRequest(msg.sessionId, msg.iceServers || this.iceServers, msg.controllerIp || '');
        return;
      }

      if (msg.type === MSG.RTC_OFFER && msg.sessionId) {
        this.#handleRtcOffer(msg.sessionId, msg.sdp);
        return;
      }

      if (msg.type === MSG.RTC_ICE && msg.sessionId) {
        this.#handleRtcIce(msg.sessionId, msg.candidate);
        return;
      }

      if (msg.type === MSG.PEER_LEFT && msg.sessionId) {
        const entry = this.rtcPeers.get(msg.sessionId);
        const rtcHealthy = Boolean(
          entry &&
          (entry.controlDc?.readyState === 'open' || entry.pc?.connectionState === 'connected')
        );
        if (!rtcHealthy) {
          this.#closeRtcPeer(msg.sessionId);
        }
      }
    });

    ws.on('close', () => {
      this.relaySockets.delete(ws);
      if (this.relayWs !== ws) return;
      clearInterval(this.heartbeatTimer);
      this.relayConnected = false;
      this.#notifyStatus();
      this.#scheduleRelayRetry();
    });

    ws.on('error', (err) => {
      this.lastRelayError = String(err?.message || err);
      console.error('[relay] socket error:', this.lastRelayError);
      this.relaySockets.delete(ws);
      // A failed handshake may never emit close; treat it as a failed attempt.
      if (this.relayWs === ws && !this.relayConnected) {
        this.#scheduleRelayRetry();
      }
    });
  }

  /** Back off 1s → 2s → 4s → 8s, and never stack timers. */
  #scheduleRelayRetry() {
    if (this.stopped || !this.relayUrl) return;
    if (this.reconnectTimer) return;
    const delay = this.relayBackoffMs || 300;
    this.relayBackoffMs = Math.min(Math.round(delay * 1.8), 4000);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.relayConnected || this.stopped) return;
      try { this.relayWs?.terminate?.(); } catch {}
      this.relayWs = null;
      this.#connectRelay();
    }, delay);
    this.reconnectTimer.unref?.();
  }

  #sendHeartbeat() {
    const ws = this.relayWs;
    if (ws && ws.readyState === WebSocket.OPEN) {
      if (Date.now() - (ws.lastServerActivityAt || 0) > 55000) {
        try {
          ws.terminate();
        } catch {}
        return;
      }
      ws.send(JSON.stringify({
        type: MSG.AGENT_HEARTBEAT,
        ts: Date.now(),
        displays: this.displays,
        lanEndpoints: this.getLanEndpoints(),
        tunnelUrl: this.tunnelUrl,
      }));
      try {
        ws.ping?.();
      } catch {}
    }
  }

  #handleRelaySessionRequest(sessionId, iceServers, controllerIp = '') {
    const approvalGate = { promise: null };

    // 1. Prepare WebRTC PeerConnection for P2P upgrade first so sessionWs open can coordinate cleanly
    const entry = this.#prepareRtcPeer(sessionId, iceServers, approvalGate, controllerIp);

    // 2. Open dedicated relay session data WebSocket for seamless fallback
    let u;
    try {
      u = new URL(normalizeRelayWsUrl(this.relayUrl));
    } catch {
      if (entry) this.#closeRtcPeer(sessionId);
      return;
    }
    u.searchParams.set('role', 'agent-session');
    u.searchParams.set('sessionId', sessionId);
    u.searchParams.set('deviceId', this.deviceId);
    u.searchParams.set('token', this.sessionBindSecret);

    const sessionUrl = u.toString();
    const secure = sessionUrl.startsWith('wss:');
    if (secure && !this.relayAgent) {
      this.relayAgent = new https.Agent({ maxVersion: 'TLSv1.2', keepAlive: false });
    }
    const sessionWs = new WebSocket(sessionUrl, {
      handshakeTimeout: 12000,
      ...(secure && this.relayAgent ? { agent: this.relayAgent } : {}),
    });
    sessionWs.on('open', () => {
      const session = this.#attachSession(wrapWsTransport(sessionWs, 'relay', controllerIp), sessionWs, {
        approvalGate,
        onAuthenticated: () => {
          if (entry?.rtcAuthed) {
            session.markSuperseded?.();
          }
        },
        onResumeFromSuperseded: () => {
          if (entry?.rtcSession) {
            const dead = entry.rtcSession;
            entry.rtcSession = null;
            dead.dispose();
          }
          this.#closeRtcPeer(sessionId);
        },
      });
      if (entry) {
        entry.relaySession = session;
        if (entry.rtcAuthed) {
          session.markSuperseded?.();
        }
      }
    });
    sessionWs.on('close', () => {
      if (entry && !entry.rtcAuthed && !entry.rtcSession && this.rtcPeers.get(sessionId) === entry) {
        this.#closeRtcPeer(sessionId);
      }
    });
    sessionWs.on('error', () => {
      if (entry && !entry.rtcAuthed && !entry.rtcSession && this.rtcPeers.get(sessionId) === entry) {
        this.#closeRtcPeer(sessionId);
      }
    });
  }

  #prepareRtcPeer(sessionId, iceServers, approvalGate = null, controllerIp = '') {
    this.#closeRtcPeer(sessionId);
    try {
      const domesticStun = [
        'stun:stun.miwifi.com:3478',
        'stun:stun.chat.bilibili.com:3478',
        'stun:stun.qq.com:3478',
        'stun:stun.cloudflare.com:3478',
      ];
      const rawIce = Array.isArray(iceServers) ? iceServers : [];
      const nonGoogle = rawIce.filter((entry) => {
        const list = Array.isArray(entry?.urls) ? entry.urls : (entry?.urls ? [entry.urls] : []);
        return list.length > 0 && !list.every((u) => String(u).includes('stun.l.google.com'));
      });
      const hasTurn = nonGoogle.some((entry) => {
        const list = Array.isArray(entry?.urls) ? entry.urls : (entry?.urls ? [entry.urls] : []);
        return list.some((u) => /^turns?:/i.test(String(u)));
      });
      const effectiveIce = [
        { urls: domesticStun },
        ...nonGoogle.filter((entry) => {
          const list = Array.isArray(entry?.urls) ? entry.urls : (entry?.urls ? [entry.urls] : []);
          return hasTurn && list.some((u) => /^turns?:/i.test(String(u)));
        }),
      ];
      const pc = new RTCPeerConnection({ iceServers: effectiveIce, maxMessageSize: 262144 });
      const entry = {
        pc,
        pendingCandidates: [],
        sessionId,
        approvalGate,
        controllerIp: String(controllerIp || ''),
        controlDc: null,
        rtcSession: null,
        rtcAuthed: false,
        relaySession: null,
      };
      this.rtcPeers.set(sessionId, entry);

      pc.onicecandidate = (ev) => {
        if (ev.candidate && this.relayWs && this.relayWs.readyState === WebSocket.OPEN) {
          this.relayWs.send(JSON.stringify({
            type: MSG.RTC_ICE,
            sessionId,
            candidate: ev.candidate,
          }));
        }
      };

      pc.ondatachannel = (ev) => {
        const dc = ev.channel;
        dc.binaryType = 'arraybuffer';
        const transport = wrapDataChannelTransport(dc, entry.controllerIp);
        let attached = false;
        const attachOnce = () => {
          if (attached) return;
          attached = true;
          this.#attachDataChannelSession(transport, dc, entry);
        };
        if (dc.readyState === 'open') {
          attachOnce();
        } else {
          dc.onopen = attachOnce;
        }
      };

      pc.onconnectionstatechange = () => {
        if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
          if (this.rtcPeers.get(sessionId) === entry) {
            this.#closeRtcPeer(sessionId);
          }
        }
      };
      return entry;
    } catch {
      // WebRTC unavailable; relay WS still serves the session
      return null;
    }
  }

  async #handleRtcOffer(sessionId, sdp) {
    const entry = this.rtcPeers.get(sessionId);
    if (!entry) return;
    try {
      await entry.pc.setRemoteDescription(new RTCSessionDescription(sdp, 'offer'));
      for (const cand of entry.pendingCandidates) {
        await entry.pc.addIceCandidate(new RTCIceCandidate(cand));
      }
      entry.pendingCandidates = [];
      const answer = await entry.pc.createAnswer();
      await entry.pc.setLocalDescription(answer);
      if (this.relayWs && this.relayWs.readyState === WebSocket.OPEN) {
        this.relayWs.send(JSON.stringify({
          type: MSG.RTC_ANSWER,
          sessionId,
          sdp: entry.pc.localDescription?.sdp || answer.sdp,
        }));
      }
    } catch {}
  }

  async #handleRtcIce(sessionId, candidate) {
    const entry = this.rtcPeers.get(sessionId);
    if (!entry || !candidate) return;
    try {
      if (entry.pc.remoteDescription) {
        await entry.pc.addIceCandidate(new RTCIceCandidate(candidate));
      } else {
        entry.pendingCandidates.push(candidate);
      }
    } catch {}
  }

  #closeRtcPeer(sessionId) {
    const entry = this.rtcPeers.get(sessionId);
    if (!entry) return;
    this.rtcPeers.delete(sessionId);
    try {
      entry.pc.close();
    } catch {}
  }

  #attachSession(transport, ws, opts = {}) {
    const session = this.#createSessionController(transport, opts);
    ws.on('message', (data, isBinary) => {
      session.handleIncoming(data, isBinary).catch(() => {});
    });
    ws.on('close', () => session.dispose());
    ws.on('error', () => session.dispose());
    session.start();
    return session;
  }

  #attachDataChannelSession(transport, dc, entry) {
    const dcAssembler = new DcMessageAssembler();
    entry.controlDc = dc;
    const session = this.#createSessionController(transport, {
      approvalGate: entry.approvalGate,
      onAuthenticated: () => {
        entry.rtcAuthed = true;
        entry.relaySession?.markSuperseded?.();
      },
    });
    entry.rtcSession = session;
    let videoDc;
    let receiverReady = false;
    const activateVideo = () => {
      if (receiverReady && transport.isOpen() && videoDc?.readyState === 'open' && !session.videoTransport) {
        session.videoTransport = wrapVideoDataChannel(videoDc, () => session.requestVideoKey?.());
      }
    };
    session.prepareVideoTransport = (ready) => {
      if (ready) {
        receiverReady = true;
        activateVideo();
      } else if (!videoDc) {
        try {
          entry.relaySession?.markSuperseded?.();
          // This werift version treats maxRetransmits: 0 as unlimited in SCTP.
          // A short packet lifetime also expires data still waiting to be sent.
          videoDc = entry.pc.createDataChannel(RTC_VIDEO_CHANNEL, { ordered: false, maxPacketLifeTime: 150 });
          videoDc.onopen = activateVideo;
        } catch {
          // The control channel can still carry the video.
        }
      }
    };
    session.closeVideoTransport = () => videoDc?.close();
    dc.onmessage = (ev) => {
      const raw = ev.data;
      if (typeof raw === 'string') {
        session.handleIncoming(raw, false).catch(() => {});
        return;
      }
      const bytes = raw instanceof Uint8Array
        ? raw
        : raw instanceof ArrayBuffer
          ? new Uint8Array(raw)
          : ArrayBuffer.isView(raw)
            ? new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
            : null;
      if (bytes && bytes.byteLength >= 1 && bytes[0] === DC_CHUNK_KIND) {
        const assembled = dcAssembler.push(bytes);
        if (assembled) session.handleIncoming(assembled, true).catch(() => {});
        return;
      }
      session.handleIncoming(raw, true).catch(() => {});
    };
    const onDcEnd = () => {
      session.dispose();
      if (this.rtcPeers.get(entry.sessionId) === entry) {
        this.#closeRtcPeer(entry.sessionId);
      }
    };
    dc.onclose = onDcEnd;
    dc.onerror = onDcEnd;
    session.start();
  }

  #createSessionController(transport, opts = {}) {
    const sessionKey = `s${++this.sessionSeq}`;
    let superseded = false;
    const nonce = generateNonce();
    let authenticated = false;
    let awaitingApproval = false;
    let failedAttempts = 0;
    let streaming = false;
    let streamTimer = null;
    let streamTimerKind = 'none';
    let capturing = false;
    let frameSeq = 0;
    let lastHash = '';
    let framesSinceFullFrame = 0;
    let clientRttMs = 30;
    let abrLevel = 0; // 0 (best) -> 3 (lowest)
    let abrStableTicks = 0;
    let abrCongestTicks = 0;
    let forceKeyPending = false;
    let videoKickFrames = 0;
    let idleVideoTrailingFrames = 0;
    let lastRecoveryKeyAt = 0;
    let lastForcedKeyAt = 0;
    let h264Congested = false;
    let lastCursorShapeId = 0;
    let lastCursorSentX = -1;
    let lastCursorSentY = -1;
    let prevContentHash = '';
    let contentStableSince = 0;
    let refinedHash = '';
    let refinePending = false;
    const streamConfig = {
      displayId: 0,
      windowId: 0,
      fps: 18,
      scale: 0.75,
      quality: 70,
      auto: false,
      allowDirty: false,
      hiRes: false, // client zoomed in -> always capture at native resolution
      maxWidth: 0,
      clientMaxWidth: 0,
      targetKbps: 0,
      bypassChannelCap: false,
      singleFrame: false,
      separateCursor: false,
      roi: null, // {x,y,w,h} normalized: only stream the visible region
      codec: 'jpeg', // 'jpeg' | 'h264' | 'hevc'
      chroma444: false,
      idleRefine: false,
    };
    const ownedPtys = new Set();
    const ownedUploads = new Set();
    const heldKeys = new Map();
    const heldButtons = new Set();
    let authTimer = null;
    let idleTimer = null;
    let lastClientRxAt = Date.now();

    const clearIdleTimer = () => {
      if (idleTimer) {
        clearInterval(idleTimer);
        idleTimer = null;
      }
    };
    const startIdleTimer = () => {
      clearIdleTimer();
      lastClientRxAt = Date.now();
      idleTimer = setInterval(() => {
        if (!authenticated || superseded || !transport.isOpen()) return;
        if (Date.now() - lastClientRxAt > 45_000) {
          try { session.close(); } catch {}
        }
      }, 10_000);
      idleTimer.unref?.();
    };

    const clearStreamTimer = () => {
      if (!streamTimer) return;
      if (streamTimerKind === 'timeout') clearTimeout(streamTimer);
      else if (streamTimerKind === 'immediate') clearImmediate(streamTimer);
      streamTimer = null;
      streamTimerKind = 'none';
    };

    const session = {
      transport,
      ownedPtys,
      isAuthenticated: () => authenticated,
      isSuperseded: () => superseded,
      markSuperseded: () => {
        if (superseded) return;
        superseded = true;
        clearTimeout(authTimer);
        authTimer = null;
        clearIdleTimer();
        session.stopScreen();
        this.audioSessions.delete(session);
        this.clipboardWatchers.delete(session);
        this.#syncAudioStream();
        this.#syncClipboardWatch();
        this.#notifyStatus();
      },
      clearSuperseded: () => {
        if (!superseded) return;
        superseded = false;
        if (authenticated) startIdleTimer();
        opts.onResumeFromSuperseded?.();
        this.#notifyStatus();
      },
      requestVideoKey: () => {
        const nowMs = Date.now();
        if (nowMs - lastRecoveryKeyAt > 900) {
          lastRecoveryKeyAt = nowMs;
          forceKeyPending = true;
          videoKickFrames = Math.max(videoKickFrames, 4);
        }
      },
      fallbackToJpeg: (reason = 'video encoder unavailable') => {
        if (streamConfig.codec !== 'h264' && streamConfig.codec !== 'hevc') return;
        streamConfig.codec = 'jpeg';
        releaseVideo();
        lastHash = '';
        refinedHash = '';
        session.sendJson({
          type: MSG.SCREEN_CONFIG,
          codec: 'jpeg',
          videoError: reason,
        });
      },
      sendJson: (obj) => {
        transport.sendText(JSON.stringify(obj));
      },
      start: () => {
        this.sessions.add(session);
        this.#notifyStatus();
        clearTimeout(authTimer);
        authTimer = setTimeout(() => {
          if (!authenticated && !awaitingApproval && transport.isOpen()) {
            try { session.close(); } catch {}
          }
        }, 20000);
        authTimer.unref?.();
        session.sendJson({
          type: MSG.AUTH_CHALLENGE,
          nonce,
          deviceId: this.deviceId,
          deviceName: this.deviceName,
          platform: process.platform,
          permissions: this.permissions,
          displays: this.displays,
          channel: transport.channelName,
          elevated: this.elevated,
        });
      },
      close: () => {
        transport.close(1000, 'session closed');
        session.dispose();
      },
      stopScreen: () => {
        streaming = false;
        clearStreamTimer();
        releaseVideo();
        streamConfig.codec = 'jpeg';
      },
      dispose: () => {
        clearTimeout(authTimer);
        authTimer = null;
        clearIdleTimer();
        session.stopScreen();
        try { session.closeVideoTransport?.(); } catch {}
        try { session.phoneStream?.close(); } catch {}
        session.phoneStream = null;
        for (const tid of ownedUploads) {
          this.files.closeUpload(tid);
        }
        ownedUploads.clear();
        // Release any held mouse buttons or keys so disconnects never leave stuck input.
        if (heldButtons.size > 0) {
          for (const btn of heldButtons) {
            try { void this.native.injectMouse({ action: 'up', x: -1, y: -1, button: btn }, false); } catch {}
          }
          heldButtons.clear();
        }
        if (heldKeys.size > 0) {
          const nonMods = [];
          const mods = [];
          for (const entry of heldKeys.values()) {
            const isMod = entry.vk === 0x10 || entry.vk === 0x11 || entry.vk === 0x12
              || entry.vk === 0x5B || entry.vk === 0x5C
              || (entry.vk >= 0xA0 && entry.vk <= 0xA5);
            if (isMod) mods.push(entry);
            else nonMods.push(entry);
          }
          for (const entry of [...nonMods, ...mods]) {
            try { this.native.injectKey({ action: 'up', vk: entry.vk, code: entry.code || '' }); } catch {}
          }
          heldKeys.clear();
        }
        if (!this.sessions.has(session)) return;
        const wasAuthed = authenticated;
        this.sessions.delete(session);
        this.audioSessions.delete(session);
        this.clipboardWatchers.delete(session);
        this.#syncClipboardWatch();
        this.#syncAudioStream();
        for (const ptyId of ownedPtys) {
          this.ptyOwners.delete(ptyId);
          try { this.native.closePty(ptyId); } catch {}
        }
        ownedPtys.clear();

        let remainingAuthed = 0;
        for (const s of this.sessions) {
          if (s.isAuthenticated?.() && !s.isSuperseded?.()) remainingAuthed += 1;
        }
        if (remainingAuthed === 0) {
          if (this.privacyEnabled) {
            if (this.privacyRestoreGraceMs <= 0) {
              this.setPrivacy(false).catch(() => {});
            } else if (!this.privacyRestoreTimer) {
              this.privacyRestoreTimer = setTimeout(() => {
                this.privacyRestoreTimer = null;
                let active = 0;
                for (const s of this.sessions) {
                  if (s.isAuthenticated?.() && !s.isSuperseded?.()) active += 1;
                }
                if (active === 0 && this.privacyEnabled) {
                  this.setPrivacy(false).catch(() => {});
                }
              }, this.privacyRestoreGraceMs);
              this.privacyRestoreTimer.unref?.();
            }
          }
          if (this.displayModeModified) {
            if (this.displayRestoreGraceMs <= 0) {
              this.displayModeModified = false;
              void this.native.restoreDisplayMode?.().catch(() => {});
            } else if (!this.displayRestoreTimer) {
              this.displayRestoreTimer = setTimeout(() => {
                this.displayRestoreTimer = null;
                let active = 0;
                for (const s of this.sessions) {
                  if (s.isAuthenticated?.() && !s.isSuperseded?.()) active += 1;
                }
                if (active === 0 && this.displayModeModified) {
                  this.displayModeModified = false;
                  void this.native.restoreDisplayMode?.().catch(() => {});
                }
              }, this.displayRestoreGraceMs);
              this.displayRestoreTimer.unref?.();
            }
          }
          if (wasAuthed && this.autoRotatePin) {
            void this.regeneratePin();
          }
        }
        this.#notifyStatus();
      },
      handleIncoming: async (data, isBinary) => {
        lastClientRxAt = Date.now();
        if (isBinary) {
          if (!authenticated) return;
          if (!this.permissions.files) return;
          try {
            const env = decodeBinaryEnvelope(data);
            if (env.kind === FRAME_KIND.FILE_UP) {
              const { transferId, done, cancel } = env.meta || {};
              const tid = String(transferId || '').trim();
              const internalTid = tid ? `${sessionKey}:${tid}` : '';
              if (!internalTid || !ownedUploads.has(internalTid)) return;
              if (cancel) {
                ownedUploads.delete(internalTid);
                await this.files.abortUpload(internalTid);
                session.sendJson({ type: MSG.FS_RESULT, op: 'upload_cancelled', transferId: tid, ok: true });
                return;
              }
              if (env.payload.byteLength > 0) {
                await this.files.appendUploadChunk(internalTid, env.payload);
              }
              if (done) {
                ownedUploads.delete(internalTid);
                // Always answer with a correlated upload_done so the client can
                // tell success from a remote write failure (disk full, perms).
                try {
                  const res = await this.files.finishUpload(internalTid);
                  session.sendJson({ type: MSG.FS_RESULT, op: 'upload_done', transferId: tid, ok: true, ...res });
                } catch (err) {
                  session.sendJson({
                    type: MSG.FS_RESULT,
                    op: 'upload_done',
                    transferId: tid,
                    ok: false,
                    error: err?.message || 'finish failed',
                  });
                }
              }
            }
          } catch (err) {
            session.sendJson({ type: MSG.FS_ERROR, error: err.message });
          }
          return;
        }

        let msg;
        try {
          msg = JSON.parse(typeof data === 'string' ? data : data.toString('utf8'));
        } catch {
          return;
        }
        if (!msg || typeof msg.type !== 'string') return;

        if (msg.type === MSG.PING) {
          if (typeof msg.rttMs === 'number' && msg.rttMs > 0) {
            clientRttMs = msg.rttMs;
          }
          session.sendJson({ type: MSG.PONG, ts: msg.ts, serverTs: Date.now() });
          return;
        }

        if (!authenticated) {
          if (msg.type === MSG.AUTH_RESPONSE) {
            if (awaitingApproval) return;
            const now = Date.now();
            const remoteKey = transport.remoteAddress || transport.channelName || 'client';
            const lockRec = this.authFailures.get(remoteKey);
            if (lockRec && lockRec.lockedUntil > now) {
              const remainSec = Math.max(1, Math.ceil((lockRec.lockedUntil - now) / 1000));
              session.sendJson({
                type: MSG.AUTH_ERROR,
                code: 'auth_locked',
                error: `密码错误次数过多，请 ${remainSec} 秒后再试`,
                retryAfterMs: lockRec.lockedUntil - now,
              });
              session.close();
              return;
            }
            const tempOk =
              (this.passwordMode === 'temp' || this.passwordMode === 'both') &&
              Boolean(this.pin) &&
              verifyChallengeProof(this.pin, nonce, this.deviceId, msg.proof);
            const permOk =
              (this.passwordMode === 'permanent' || this.passwordMode === 'both') &&
              Boolean(this.permanentPin) &&
              verifyChallengeProof(this.permanentPin, nonce, this.deviceId, msg.proof);
            if (tempOk || permOk) {
              this.authFailures.delete(remoteKey);
              if (this.requireApproval && typeof this.onApproveSession === 'function') {
                awaitingApproval = true;
                session.sendJson({ type: MSG.AUTH_PENDING, message: '等待被控端确认允许连接...' });
                let allowed = false;
                try {
                  const gate = opts.approvalGate;
                  if (gate) {
                    if (!gate.promise) {
                      gate.promise = Promise.resolve()
                        .then(() => this.onApproveSession({
                          channel: transport.channelName,
                          deviceId: this.deviceId,
                        }))
                        .then(Boolean)
                        .catch(() => false);
                    }
                    allowed = await gate.promise;
                  } else {
                    allowed = await this.onApproveSession({
                      channel: transport.channelName,
                      deviceId: this.deviceId,
                    });
                  }
                } catch {
                  allowed = false;
                }
                awaitingApproval = false;
                if (!transport.isOpen()) return;
                if (!allowed) {
                  session.sendJson({ type: MSG.AUTH_ERROR, error: '被控端已拒绝此次远程连接' });
                  session.close();
                  return;
                }
              }
              if (msg.dcChunking === true) {
                transport.setChunking?.(true);
              }
              authenticated = true;
              clearTimeout(authTimer);
              authTimer = null;
              startIdleTimer();
              this.#clearDisconnectGraceTimers();
              const displays = await this.refreshDisplays();
              if (!transport.isOpen() || !this.sessions.has(session)) return;
              session.sendJson({
                type: MSG.AUTH_OK,
                deviceId: this.deviceId,
                deviceName: this.deviceName,
                platform: process.platform,
                permissions: this.permissions,
                displays,
                channel: transport.channelName,
                elevated: this.elevated,
                engine: this.nativeEngine || 'go',
                privacyEnabled: this.privacyEnabled,
                videoEncoder: this.videoEncoderAvailable,
                videoCapabilities: this.videoCapabilities,
                inputAcknowledgements: true,
                dcChunking: true,
                lanEndpoints: this.getLanEndpoints(),
                tunnelUrl: this.tunnelUrl || '',
                mac: this.mac || '',
              });
              opts.onAuthenticated?.();
              this.#notifyStatus();
            } else {
              failedAttempts += 1;
              const windowMs = Math.max(this.authLockoutMs * 2, 120_000);
              const prev = lockRec && (now - lockRec.lastFailAt < windowMs) ? lockRec : { count: 0, lastFailAt: now, lockedUntil: 0 };
              prev.count += 1;
              prev.lastFailAt = now;
              if (prev.count >= this.maxAuthFailures) {
                prev.lockedUntil = now + this.authLockoutMs;
                prev.count = 0;
              }
              if (this.authFailures.size > 512) {
                for (const [k, rec] of this.authFailures) {
                  if (now > rec.lockedUntil && now - rec.lastFailAt >= windowMs) {
                    this.authFailures.delete(k);
                  }
                }
                while (this.authFailures.size > 1024) {
                  const oldest = this.authFailures.keys().next().value;
                  if (oldest === undefined) break;
                  this.authFailures.delete(oldest);
                }
              }
              this.authFailures.set(remoteKey, prev);
              if (prev.lockedUntil > now) {
                const remainSec = Math.max(1, Math.ceil((prev.lockedUntil - now) / 1000));
                session.sendJson({
                  type: MSG.AUTH_ERROR,
                  code: 'auth_locked',
                  error: `密码错误次数过多，请 ${remainSec} 秒后再试`,
                  retryAfterMs: prev.lockedUntil - now,
                });
                session.close();
                return;
              }
              const left = Math.max(0, this.maxAuthFailures - prev.count);
              session.sendJson({
                type: MSG.AUTH_ERROR,
                error: '配对码校验失败，请检查设备 ID 与访问码',
                attemptsRemaining: left,
              });
              if (failedAttempts >= this.maxAuthFailures) {
                session.close();
              }
            }
          } else {
            session.sendJson({ type: MSG.AUTH_ERROR, error: 'Authentication required' });
          }
          return;
        }

        // Authenticated handlers
        await handleAuthedMessage(msg);
      },
    };

    const releaseVideo = () => {
      if (this.videoOwner === session) {
        this.videoOwner = null;
        if (this.videoCapture?.session === session) {
          this.videoCapture.stop = true;
        } else {
          this.captureBridge.stopVideo?.();
        }
      }
    };

    const applyCodec = (next) => {
      const normalized = next === 'hevc' ? 'hevc' : next === 'h264' ? 'h264' : 'jpeg';
      const isVideo = normalized === 'h264' || normalized === 'hevc';
      if (isVideo && this.videoOwner && this.videoOwner !== session) {
        session.sendJson({ type: MSG.SCREEN_CONFIG, codec: 'jpeg', videoError: '视频编码器正在服务另一个会话' });
        return;
      }
      if (normalized === streamConfig.codec) return;
      streamConfig.codec = normalized;
      lastHash = '';
      prevContentHash = '';
      contentStableSince = 0;
      refinedHash = '';
      refinePending = false;
      if (isVideo) {
        this.videoOwner = session;
        forceKeyPending = true;
        videoKickFrames = Math.max(videoKickFrames, 4);
      } else {
        releaseVideo();
      }
      session.sendJson({ type: MSG.SCREEN_CONFIG, codec: streamConfig.codec });
    };

    const getEffectiveStreamParams = () => {
      return effectiveStreamParams(streamConfig, { abrLevel, channel: transport.channelName });
    };

    // Absolute-deadline pacing: the deadline advances by exactly one interval and
    // the sleep is measured against "now" only. (Subtracting the capture time a
    // second time made every frame wait a full extra interval: ~23 fps cap.)
    let nextDeadline = 0;
    let schedAt = 0;
    let schedDelay = 0;
    let timerLagEma = 0; // Electron's main loop fires timers late; compensate for it
    let captureEma = 16; // measured capture cost, used to keep sleeps deterministic
    const scheduleNextFrame = (delayMs = 0) => {
      clearStreamTimer();
      if (!streaming || !transport.isOpen()) return;
      const eff = getEffectiveStreamParams();
      const nominal = Math.max(12, Math.round(1000 / Math.max(1, Math.min(60, eff.fps))));
      // Leave at least ~10ms of sleep so timers stay on schedule instead of
      // firing back-to-back: a *steady* cadence feels much smoother than a
      // faster but jittery one.
      const targetInterval = Math.max(nominal, Math.round(captureEma + 10));
      const now = Date.now();
      if (!nextDeadline || nextDeadline < now - targetInterval) {
        nextDeadline = now + targetInterval;
      } else {
        nextDeadline += targetInterval;
      }
      if (delayMs > 0) {
        schedAt = Date.now();
        schedDelay = delayMs;
        streamTimerKind = 'timeout';
        streamTimer = setTimeout(captureAndPush, delayMs);
        return;
      }
      // Native pacing owns the clock; come straight back to ask for the next
      // frame. setImmediate keeps us off the timer queue entirely.
      schedAt = 0;
      schedDelay = 0;
      streamTimerKind = 'immediate';
      streamTimer = setImmediate(captureAndPush);
    };

    const captureAndPush = async () => {
      const wakeAt = Date.now();
      const wakeLag = schedAt ? wakeAt - schedAt - schedDelay : -1;
      if (!streaming || !transport.isOpen()) return;
      if (schedAt) {
        const lag = Date.now() - schedAt - schedDelay;
        timerLagEma = timerLagEma * 0.75 + Math.max(-5, Math.min(40, lag)) * 0.25;
        schedAt = 0;
      }
      if (capturing) {
        scheduleNextFrame(16);
        return;
      }
      const buffered = transport.getBufferedAmount();
      const h264 = streamConfig.codec === 'h264' || streamConfig.codec === 'hevc';
      if (h264 && this.videoCapture) {
        // Let the previous encoder owner finish its last native request before handoff.
        capturing = true;
        try { await this.videoCapture.request; } catch {}
        capturing = false;
        scheduleNextFrame();
        return;
      }
      const rtcVideo = h264 && session.videoTransport?.isOpen();
      const wanSocket = transport.channelName === 'tunnel' || transport.channelName === 'relay';
      const screenBudget = transport.channelName === 'lan'
        ? 1536 * 1024
        : (transport.channelName === 'webrtc' ? 1024 * 1024 : 768 * 1024);
      if (h264 && !rtcVideo && !wanSocket) {
        const dynBudget = Math.max(
          VIDEO_LATENCY_BUDGET_BYTES,
          Math.min(4 * 1024 * 1024, Math.round(((streamConfig.targetKbps || 10000) * 1000) / 8 * 0.25)),
        );
        if (buffered > dynBudget) {
          h264Congested = true;
          scheduleNextFrame(16);
          return;
        }
        if (h264Congested && buffered < 131072) {
          h264Congested = false;
          const nowMs = Date.now();
          if (nowMs - lastRecoveryKeyAt > 900) {
            lastRecoveryKeyAt = nowMs;
            forceKeyPending = true;
            videoKickFrames = Math.max(videoKickFrames, 4);
          }
        }
      }
      const congestionLimit = h264 ? MAX_BUFFERED_BYTES : screenBudget;
      if (buffered > congestionLimit) {
        if (abrLevel < 3) {
          abrLevel += 1;
          abrStableTicks = 0;
          lastHash = '';
          refinedHash = '';
        }
        scheduleNextFrame(16);
        return;
      }

      const congested = wanSocket
        ? buffered > VIDEO_RELAY_LATENCY_BUDGET_BYTES
        : (buffered > screenBudget * 0.75 || clientRttMs > 300);
      if (congested) {
        abrCongestTicks = (typeof abrCongestTicks === 'number' ? abrCongestTicks : 0) + 1;
        if ((abrCongestTicks >= 4 || buffered > screenBudget) && abrLevel < 3) {
          abrLevel += 1;
          abrCongestTicks = 0;
        }
        abrStableTicks = 0;
      } else if (buffered < 65536 && (wanSocket || clientRttMs < 120)) {
        abrCongestTicks = 0;
        abrStableTicks += 1;
        if (abrStableTicks >= 60 && abrLevel > 0) {
          abrLevel -= 1;
          abrStableTicks = 0;
        }
      } else {
        abrCongestTicks = 0;
        abrStableTicks = Math.max(0, abrStableTicks - 1);
      }

      const eff = getEffectiveStreamParams();
      const allowRefineForStream = streamConfig.idleRefine === true && (h264 || eff.quality < 95);
      const refineMaxBuffered = wanSocket ? 16384 : 65536;

      // Idle lossless PNG refinement pass once motion pauses.
      if (refinePending && allowRefineForStream && prevContentHash && buffered < refineMaxBuffered) {
        refinePending = false;
        capturing = true;
        try {
          frameSeq += 1;
          const { meta, jpeg } = await this.captureBridge.captureFrame({
            sessionId: sessionKey,
            displayId: streamConfig.displayId,
            windowId: streamConfig.windowId || 0,
            scale: eff.scale,
            maxWidth: eff.maxWidth || 0,
            singleFrame: true,
            separateCursor: Boolean(streamConfig.separateCursor),
            cursorShapeId: lastCursorShapeId,
            quality: 95,
            lastHash: '',
            seq: frameSeq,
            allowDirty: false,
            forceKey: false,
            video: false,
            videoCodec: streamConfig.codec,
            chroma444: Boolean(streamConfig.chroma444),
            refineLossless: true,
            fps: eff.fps,
            paceMs: 0,
            roiX: streamConfig.roi ? streamConfig.roi.x : 0,
            roiY: streamConfig.roi ? streamConfig.roi.y : 0,
            roiW: streamConfig.roi ? streamConfig.roi.w : 0,
            roiH: streamConfig.roi ? streamConfig.roi.h : 0,
          });
          if (streaming && meta && jpeg && jpeg.length > 0 && transport.isOpen()) {
            const sent = transport.sendBinary(encodeBinaryEnvelope(FRAME_KIND.SCREEN, {
              displayId: meta.displayId,
              width: meta.width,
              height: meta.height,
              nativeWidth: meta.nativeWidth,
              nativeHeight: meta.nativeHeight,
              fullWidth: meta.fullWidth,
              fullHeight: meta.fullHeight,
              roi: meta.roi,
              seq: meta.seq,
              cursorX: meta.cursorX,
              cursorY: meta.cursorY,
              cursorShape: meta.cursorShape || undefined,
              format: meta.format || (jpeg[0] === 0x89 && jpeg[1] === 0x50 ? 'png' : 'jpeg'),
              refined: true,
              ts: Date.now(),
            }, jpeg));
            if (sent !== false) {
              if (meta.cursorShape && meta.cursorShape.id) {
                lastCursorShapeId = meta.cursorShape.id;
              }
              const resolvedHash = meta.hash || prevContentHash;
              refinedHash = resolvedHash;
              prevContentHash = resolvedHash;
              lastHash = resolvedHash;
            } else {
              lastHash = '';
              refinedHash = '';
            }
          }
        } catch {
          // Keep regular streaming loop healthy if a refine frame fails.
        } finally {
          capturing = false;
          scheduleNextFrame();
        }
        return;
      }

      capturing = true;
      let captureFailed = false;
      const startedAt = Date.now();
      try {
        frameSeq += 1;
        const captureScale = eff.scale;
        const capStart = Date.now();
        const sendForceKey = forceKeyPending;
        forceKeyPending = false;
        const kickVideo = h264 && (videoKickFrames > 0 || idleVideoTrailingFrames > 0 || sendForceKey);
        if (videoKickFrames > 0) videoKickFrames -= 1;
        if (idleVideoTrailingFrames > 0) idleVideoTrailingFrames -= 1;
        const requestHash = kickVideo ? '' : lastHash;
        const request = this.captureBridge.captureFrame({
          sessionId: sessionKey,
          displayId: streamConfig.displayId,
          windowId: streamConfig.windowId || 0,
          scale: captureScale,
          maxWidth: eff.maxWidth || 0,
          singleFrame: Boolean(streamConfig.singleFrame),
          separateCursor: Boolean(streamConfig.separateCursor),
          cursorShapeId: lastCursorShapeId,
          quality: eff.quality,
          targetKbps: eff.targetKbps || 0,
          // Keep the GOP advancing on a static desktop so a lost keyframe can recover,
          // until the screen has already received its idle lossless refinement frame.
          lastHash: requestHash,
          seq: frameSeq,
          allowDirty: Boolean(streamConfig.allowDirty),
          forceKey: sendForceKey,
          video: h264,
          videoCodec: streamConfig.codec === 'hevc' ? 'hevc' : 'h264',
          chroma444: Boolean(streamConfig.chroma444),
          fps: eff.fps,
          // Let the native side own the pacing; this loop just asks for frames.
          paceMs: Math.max(0, Math.round(1000 / Math.max(1, Math.min(60, eff.fps)))),
          roiX: streamConfig.roi ? streamConfig.roi.x : 0,
          roiY: streamConfig.roi ? streamConfig.roi.y : 0,
          roiW: streamConfig.roi ? streamConfig.roi.w : 0,
          roiH: streamConfig.roi ? streamConfig.roi.h : 0,
        });
        if (h264) this.videoCapture = { session, request, stop: false };
        const result = await request;
        const { meta, jpeg } = result;
        if (!streaming || (h264 && this.videoCapture.stop)) return;
        const outFrames = Array.isArray(result.frames) && result.frames.length > 0
          ? result.frames
          : [{ meta, jpeg }];
        const cursorMoved =
          Math.abs((meta.cursorX ?? 0) - lastCursorSentX) > 0.001 ||
          Math.abs((meta.cursorY ?? 0) - lastCursorSentY) > 0.001;
        const updateStableState = () => {
          if (!meta.hash) return;
          if (meta.hash !== prevContentHash) {
            prevContentHash = meta.hash;
            contentStableSince = Date.now();
            refinedHash = '';
            refinePending = false;
          } else if (allowRefineForStream && refinedHash !== meta.hash) {
            const waitMs = wanSocket ? 1200 : (transport.channelName === 'webrtc' ? 500 : 320);
            if (contentStableSince > 0 && Date.now() - contentStableSince >= waitMs && transport.getBufferedAmount() < refineMaxBuffered) {
              refinePending = true;
            }
          }
        };
        if (meta.video) {
          lastHash = meta.hash || '';
          if (meta.hash && meta.hash !== prevContentHash) {
            idleVideoTrailingFrames = Math.max(idleVideoTrailingFrames, 4);
          }
          updateStableState();
          // Geometry / cursor heartbeat only; pixels arrive as VIDEO packets.
          if (transport.isOpen() && (!meta.unchanged || meta.cursorShape || cursorMoved || frameSeq % 15 === 0)) {
            const sent = transport.sendBinary(encodeBinaryEnvelope(FRAME_KIND.SCREEN, {
              displayId: meta.displayId,
              width: meta.width,
              height: meta.height,
              nativeWidth: meta.nativeWidth,
              nativeHeight: meta.nativeHeight,
              fullWidth: meta.fullWidth,
              fullHeight: meta.fullHeight,
              roi: meta.roi,
              seq: meta.seq,
              cursorX: meta.cursorX,
              cursorY: meta.cursorY,
              cursorShape: meta.cursorShape || undefined,
              ts: Date.now(),
              video: true,
            }, new Uint8Array(0)));
            if (sent !== false) {
              lastCursorSentX = meta.cursorX ?? 0.5;
              lastCursorSentY = meta.cursorY ?? 0.5;
              if (meta.cursorShape?.id) {
                lastCursorShapeId = meta.cursorShape.id;
              }
            }
          }
        } else if (meta.unchanged) {
          lastHash = meta.hash || '';
          updateStableState();
          if (streamConfig.separateCursor && transport.isOpen() && (meta.cursorShape || cursorMoved)) {
            const sent = transport.sendBinary(encodeBinaryEnvelope(FRAME_KIND.SCREEN, {
              displayId: meta.displayId,
              width: meta.width,
              height: meta.height,
              nativeWidth: meta.nativeWidth,
              nativeHeight: meta.nativeHeight,
              seq: meta.seq,
              cursorX: meta.cursorX,
              cursorY: meta.cursorY,
              cursorShape: meta.cursorShape || undefined,
              ts: Date.now(),
              unchanged: true,
            }, new Uint8Array(0)));
            if (sent !== false) {
              lastCursorSentX = meta.cursorX ?? 0.5;
              lastCursorSentY = meta.cursorY ?? 0.5;
              if (meta.cursorShape?.id) {
                lastCursorShapeId = meta.cursorShape.id;
              }
            }
          }
        } else if (transport.isOpen()) {
          // Dirty-rect patches never self-heal: send every part in order, verify
          // delivery before advancing lastHash, and force periodic full frames.
          const capCost = Date.now() - capStart;
          captureEma = captureEma * 0.85 + capCost * 0.15;
          const sentTs = Date.now();
          const curEcho = lastPointerEcho && sentTs - lastPointerEcho.ts < 4000 ? lastPointerEcho : undefined;
          let sentCount = 0;
          let sendFailed = false;
          let totalBytes = 0;
          const totalParts = outFrames.length;
          for (let idx = 0; idx < totalParts; idx += 1) {
            const part = outFrames[idx];
            const partMeta = part?.meta || meta;
            const partBytes = part?.jpeg;
            if (!partBytes || partBytes.length === 0) continue;
            const isLastPart = idx === totalParts - 1;
            const frameMeta = {
              displayId: partMeta.displayId ?? meta.displayId,
              width: partMeta.width ?? meta.width,
              height: partMeta.height ?? meta.height,
              nativeWidth: partMeta.nativeWidth ?? meta.nativeWidth,
              nativeHeight: partMeta.nativeHeight ?? meta.nativeHeight,
              seq: partMeta.seq ?? meta.seq,
              cursorX: partMeta.cursorX ?? meta.cursorX,
              cursorY: partMeta.cursorY ?? meta.cursorY,
              cursorShape: (isLastPart ? meta.cursorShape : partMeta.cursorShape) || undefined,
              ts: sentTs,
              t: partMeta.t ?? meta.t,
              fullWidth: partMeta.fullWidth ?? meta.fullWidth,
              fullHeight: partMeta.fullHeight ?? meta.fullHeight,
              roi: partMeta.roi ?? meta.roi,
              echo: isLastPart ? curEcho : undefined,
              tw: sentTs - capStart,
              bt: partMeta.bt ?? meta.bt,
              gdi: partMeta.gdi ?? meta.gdi,
              lvl: abrLevel,
              ef: eff.fps,
              es: eff.scale,
            };
            if (partMeta.dirty) {
              frameMeta.dirty = partMeta.dirty;
            }
            if (partMeta.more === true && !isLastPart) {
              frameMeta.more = true;
            }
            const encAt = Date.now();
            const envelope = encodeBinaryEnvelope(FRAME_KIND.SCREEN, frameMeta, partBytes);
            const ok = transport.sendBinary(envelope);
            if (ok === false) {
              sendFailed = true;
              break;
            }
            const sentShape = isLastPart ? meta.cursorShape : partMeta.cursorShape;
            if (sentShape?.id) {
              lastCursorShapeId = sentShape.id;
            }
            sentCount += 1;
            totalBytes += partBytes.length;
            if (isLastPart) {
              timingLog({
                wakeLag,
                capture: encAt - capStart,
                encode: Date.now() - encAt,
                native: meta.t,
                bytes: totalBytes,
                total: Date.now() - wakeAt,
                dirty: frameMeta.dirty ? 1 : 0,
                parts: totalParts,
              });
            }
          }
          if (sendFailed || sentCount === 0) {
            lastHash = '';
            refinedHash = '';
            prevContentHash = '';
            refinePending = false;
            framesSinceFullFrame = 0;
            if (sendFailed && abrLevel < 3) abrLevel += 1;
          } else {
            framesSinceFullFrame += 1;
            if (framesSinceFullFrame >= FULL_FRAME_REFRESH_FRAMES) {
              framesSinceFullFrame = 0;
              lastHash = ''; // next capture is a full frame -> heals any stale patch
            } else {
              lastHash = meta.hash || '';
            }
            updateStableState();
          }
        }
      } catch (err) {
        const msg = String(err?.message || '');
        const supersededErr = msg.toLowerCase().includes('superseded');
        if (!supersededErr) {
          captureFailed = true;
          // Video encoder unavailable (e.g. ffmpeg missing) -> fall back to JPEG silently.
          if (h264 && streaming && !this.videoCapture?.stop && (streamConfig.codec === 'h264' || streamConfig.codec === 'hevc')) {
            streamConfig.codec = 'jpeg';
            releaseVideo();
            lastHash = '';
            refinedHash = '';
            session.sendJson({
              type: MSG.SCREEN_CONFIG,
              codec: 'jpeg',
              videoError: msg || 'video encoder unavailable',
            });
          }
        }
        // Keep streaming loop alive on transient frame grab error
      } finally {
        if (h264 && this.videoCapture?.session === session) {
          if (this.videoCapture.stop) this.captureBridge.stopVideo?.();
          this.videoCapture = null;
        }
        capturing = false;
        scheduleNextFrame(captureFailed ? 250 : 0);
      }
    };

    let lastPointerEcho = null;
    const handleAuthedMessage = async (msg) => {
      switch (msg.type) {
        case RTC_VIDEO_READY: {
          if (this.permissions.view) session.prepareVideoTransport?.(msg.ready === true);
          return;
        }
        case MSG.SCREEN_DISPLAYS: {
          const displays = await this.refreshDisplays();
          session.sendJson({ type: MSG.DISPLAYS_INFO, displays });
          return;
        }
        case MSG.SCREEN_WINDOWS: {
          try {
            const windows = await (this.native.listWindows?.() || []);
            session.sendJson({ type: MSG.WINDOWS_INFO, windows: Array.isArray(windows) ? windows : [] });
          } catch {
            session.sendJson({ type: MSG.WINDOWS_INFO, windows: [] });
          }
          return;
        }
        case MSG.DISPLAY_MODE: {
          if (!this.permissions.control) {
            session.sendJson({ type: MSG.DISPLAY_MODE, ok: false, error: '未开启控制权限' });
            return;
          }
          try {
            const restore = Boolean(msg.restore) || !Number(msg.width) || !Number(msg.height);
            const res = await this.native.setDisplayMode({
              displayId: Number.isFinite(msg.displayId) ? Number(msg.displayId) : streamConfig.displayId,
              width: Number(msg.width) || 0,
              height: Number(msg.height) || 0,
              restore,
            });
            this.displayModeModified = !restore && Boolean(res?.ok);
            const displays = Array.isArray(res?.displays) && res.displays.length > 0
              ? res.displays
              : await this.refreshDisplays();
            this.displays = displays;
            lastHash = '';
            refinedHash = '';
            forceKeyPending = true;
            session.sendJson({ type: MSG.DISPLAY_MODE, ...res, ok: res?.ok !== false });
            session.sendJson({ type: MSG.DISPLAYS_INFO, displays });
          } catch (err) {
            session.sendJson({ type: MSG.DISPLAY_MODE, ok: false, error: err?.message || '分辨率切换失败' });
          }
          return;
        }
        case MSG.SCREEN_START: {
          if (!this.permissions.view) return;
          if (superseded) {
            session.clearSuperseded();
          }
          if (typeof msg.displayId === 'number') streamConfig.displayId = msg.displayId;
          if (Number.isFinite(msg.windowId)) streamConfig.windowId = Math.max(0, Math.round(msg.windowId));
          if (typeof msg.fps === 'number') streamConfig.fps = msg.fps;
          if (typeof msg.scale === 'number') streamConfig.scale = msg.scale;
          if (typeof msg.quality === 'number') streamConfig.quality = msg.quality;
          if (typeof msg.auto === 'boolean') streamConfig.auto = msg.auto;
          if (typeof msg.allowDirty === 'boolean') streamConfig.allowDirty = msg.allowDirty;
          if (typeof msg.chroma444 === 'boolean') streamConfig.chroma444 = msg.chroma444;
          streamConfig.idleRefine = msg.idleRefine === true;
          if (Number.isFinite(msg.clientMaxWidth)) {
            streamConfig.clientMaxWidth = Math.max(0, Math.min(3840, Math.round(msg.clientMaxWidth)));
          }
          if (typeof msg.codec === 'string') applyCodec(msg.codec);
          streamConfig.hiRes = Boolean(msg.hiRes);
          streamConfig.roi = null;
          streamConfig.maxWidth = Number.isFinite(msg.maxWidth) ? Math.max(0, Math.min(3840, Math.round(msg.maxWidth))) : 0;
          streamConfig.targetKbps = Number.isFinite(msg.targetKbps) && msg.targetKbps > 0
            ? Math.max(500, Math.min(60000, Math.round(msg.targetKbps)))
            : 0;
          streamConfig.bypassChannelCap = Boolean(msg.bypassChannelCap);
          streamConfig.singleFrame = Boolean(msg.singleFrame);
          streamConfig.separateCursor = Boolean(msg.separateCursor);
          lastCursorShapeId = 0;
          abrLevel = 0;
          abrStableTicks = 0;
          abrCongestTicks = 0;
          lastHash = '';
          prevContentHash = '';
          contentStableSince = 0;
          refinedHash = '';
          refinePending = false;
          forceKeyPending = true;
          videoKickFrames = Math.max(videoKickFrames, 4);
          if (!streaming) {
            streaming = true;
            captureAndPush();
          }
          return;
        }
        case MSG.SCREEN_CONFIG: {
          if (!this.permissions.view) return;
          let needsFreshFrame = false;
          if (typeof msg.displayId === 'number') {
            streamConfig.displayId = msg.displayId;
            needsFreshFrame = true;
          }
          if (Number.isFinite(msg.windowId)) {
            const nextWin = Math.max(0, Math.round(msg.windowId));
            if (nextWin !== (streamConfig.windowId || 0)) {
              streamConfig.windowId = nextWin;
              lastHash = '';
              refinedHash = '';
              forceKeyPending = true;
              needsFreshFrame = true;
            }
          }
          if (typeof msg.fps === 'number' && msg.fps !== streamConfig.fps) {
            streamConfig.fps = msg.fps;
            needsFreshFrame = true;
          }
          if (typeof msg.scale === 'number') {
            streamConfig.scale = msg.scale;
            needsFreshFrame = true;
          }
          if (typeof msg.quality === 'number') {
            streamConfig.quality = msg.quality;
            needsFreshFrame = true;
          }
          if (typeof msg.auto === 'boolean') {
            streamConfig.auto = msg.auto;
            abrLevel = 0;
            abrStableTicks = 0;
            needsFreshFrame = true;
          }
          if (typeof msg.allowDirty === 'boolean') {
            streamConfig.allowDirty = msg.allowDirty;
            lastHash = '';
          }
          if (typeof msg.chroma444 === 'boolean' && msg.chroma444 !== streamConfig.chroma444) {
            streamConfig.chroma444 = msg.chroma444;
            needsFreshFrame = true;
          }
          if (typeof msg.idleRefine === 'boolean') {
            streamConfig.idleRefine = msg.idleRefine;
            if (!streamConfig.idleRefine) refinePending = false;
          }
          if (Number.isFinite(msg.clientMaxWidth)) {
            const nextClientW = Math.max(0, Math.min(3840, Math.round(msg.clientMaxWidth)));
            if (Math.abs(nextClientW - (streamConfig.clientMaxWidth || 0)) >= 32) {
              needsFreshFrame = true;
            }
            streamConfig.clientMaxWidth = nextClientW;
          }
          if (typeof msg.codec === 'string') applyCodec(msg.codec);
          if (msg.roi && typeof msg.roi.x === 'number') {
            streamConfig.roi = { x: msg.roi.x, y: msg.roi.y, w: msg.roi.w, h: msg.roi.h };
            needsFreshFrame = true;
          } else if (msg.roi === null && streamConfig.roi !== null) {
            streamConfig.roi = null;
            needsFreshFrame = true;
          }
          if (typeof msg.hiRes === 'boolean' && msg.hiRes !== streamConfig.hiRes) {
            streamConfig.hiRes = msg.hiRes;
            needsFreshFrame = true;
          }
          if (Number.isFinite(msg.maxWidth)) {
            if (Math.max(0, Math.min(3840, Math.round(msg.maxWidth))) !== (streamConfig.maxWidth || 0)) {
              needsFreshFrame = true;
            }
            streamConfig.maxWidth = Math.max(0, Math.min(3840, Math.round(msg.maxWidth)));
          }
          if (Number.isFinite(msg.targetKbps)) {
            const nextKbps = msg.targetKbps > 0 ? Math.max(500, Math.min(60000, Math.round(msg.targetKbps))) : 0;
            if (nextKbps !== (streamConfig.targetKbps || 0)) {
              needsFreshFrame = true;
            }
            streamConfig.targetKbps = nextKbps;
          }
          if (typeof msg.bypassChannelCap === 'boolean' && msg.bypassChannelCap !== streamConfig.bypassChannelCap) {
            streamConfig.bypassChannelCap = msg.bypassChannelCap;
            needsFreshFrame = true;
          }
          if (typeof msg.singleFrame === 'boolean') {
            streamConfig.singleFrame = msg.singleFrame;
          }
          if (typeof msg.separateCursor === 'boolean' && msg.separateCursor !== streamConfig.separateCursor) {
            streamConfig.separateCursor = msg.separateCursor;
            lastCursorShapeId = 0;
            lastHash = '';
            refinedHash = '';
          }
          if (needsFreshFrame) {
            lastHash = '';
            refinedHash = '';
            forceKeyPending = true;
            videoKickFrames = Math.max(videoKickFrames, 4);
          } else if (msg.forceKey === true) {
            const nowMs = Date.now();
            if (nowMs - lastForcedKeyAt > 300) {
              lastForcedKeyAt = nowMs;
              forceKeyPending = true;
              videoKickFrames = Math.max(videoKickFrames, 4);
              lastHash = '';
              refinedHash = '';
            }
          }
          return;
        }
        case MSG.SCREEN_STOP: {
          session.stopScreen();
          return;
        }
        case MSG.AUDIO_START: {
          if (this.permissions.audio === false) return;
          session.supportsOpus = msg.codec === 'opus' || Boolean(msg.opus);
          this.audioSessions.add(session);
          this.#syncAudioStream();
          return;
        }
        case MSG.AUDIO_STOP: {
          this.audioSessions.delete(session);
          this.#syncAudioStream();
          return;
        }
        case MSG.PRIVACY_SET: {
          if (!this.permissions.control) {
            session.sendJson({ type: MSG.PRIVACY_SET, ok: false, enabled: this.privacyEnabled, error: '未开启控制权限' });
            return;
          }
          try {
            const actual = await this.setPrivacy(Boolean(msg.enabled));
            lastHash = '';
            refinedHash = '';
            forceKeyPending = true;
            videoKickFrames = Math.max(videoKickFrames, 4);
            session.sendJson({ type: MSG.PRIVACY_SET, ok: true, enabled: actual });
          } catch (err) {
            session.sendJson({
              type: MSG.PRIVACY_SET,
              ok: false,
              enabled: this.privacyEnabled,
              error: err?.message || '防窥黑屏切换失败',
            });
          }
          return;
        }

        // Input injection
        case MSG.INPUT_MOUSE: {
          const acknowledge = Number.isSafeInteger(msg.inputId) && msg.action === 'click';
          const reply = (ok, error) => session.sendJson({ type: 'input_result', inputId: msg.inputId, ok, error });
          if (!this.permissions.control) {
            if (acknowledge) reply(false, 'control_disabled');
            return;
          }
          const request = {
            action: msg.action,
            x: msg.x ?? -1,
            y: msg.y ?? -1,
            dx: msg.dx ?? 0,
            dy: msg.dy ?? 0,
            button: msg.button || 'left',
            deltaX: msg.deltaX ?? 0,
            deltaY: msg.deltaY ?? msg.delta ?? 0,
            displayId: msg.displayId ?? streamConfig.displayId,
            windowId: Number.isFinite(msg.windowId) ? Math.max(0, Math.round(msg.windowId)) : (streamConfig.windowId || 0),
          };
          if (msg.action === 'down') heldButtons.add(request.button);
          else if (msg.action === 'up') heldButtons.delete(request.button);
          try {
            await this.native.injectMouse(request, acknowledge);
            if (Number.isFinite(msg.x) && Number.isFinite(msg.y)) {
              lastPointerEcho = { x: msg.x, y: msg.y, action: msg.action, ts: Date.now() };
            }
            if (acknowledge) reply(true);
          } catch (err) {
            if (acknowledge) reply(false, err.message);
          }
          return;
        }
        case MSG.INPUT_KEY: {
          if (!this.permissions.control) return;
          try {
            const keyAction = msg.action || 'tap';
            const keyVk = Number(msg.vk || 0);
            const keyCode = msg.code || '';
            const keyId = keyCode || String(keyVk);
            if (keyAction === 'down' && keyVk > 0) heldKeys.set(keyId, { vk: keyVk, code: keyCode });
            else if (keyAction === 'up') heldKeys.delete(keyId);
            this.native.injectKey({
              action: keyAction,
              vk: keyVk,
              code: keyCode,
              mods: msg.mods || {
                ctrl: Boolean(msg.ctrl),
                alt: Boolean(msg.alt),
                shift: Boolean(msg.shift),
                meta: Boolean(msg.meta),
              },
            });
          } catch {}
          return;
        }
        case MSG.INPUT_TEXT: {
          if (!this.permissions.control) return;
          try {
            this.native.injectText(msg.text || '');
          } catch {}
          return;
        }
        case MSG.INPUT_HOTKEY: {
          if (!this.permissions.control) return;
          try {
            this.native.injectKey({
              action: 'tap',
              vk: Number(msg.vk || 0),
              code: msg.code || '',
              mods: msg.mods || {
                ctrl: Boolean(msg.ctrl),
                alt: Boolean(msg.alt),
                shift: Boolean(msg.shift),
                meta: Boolean(msg.meta),
              },
            });
          } catch {}
          return;
        }

        // Clipboard
        case MSG.CLIPBOARD_GET: {
          if (!this.permissions.control) return;
          try {
            const res = await this.native.getClipboard();
            session.sendJson({
              type: MSG.CLIPBOARD_DATA,
              text: res?.text || '',
              imageBase64: res?.imageBase64 || '',
            });
          } catch (err) {
            session.sendJson({ type: MSG.CLIPBOARD_DATA, text: '', error: err.message });
          }
          return;
        }
        case MSG.CLIPBOARD_SET: {
          if (!this.permissions.control) return;
          if (msg.imageBase64) {
            await this.native.setClipboardImage?.(msg.imageBase64).catch(() => {});
          } else {
            await this.native.setClipboard(msg.text || '').catch(() => {});
          }
          return;
        }
        case MSG.CLIPBOARD_WATCH: {
          if (!this.permissions.control) return;
          if (msg.enabled) {
            this.clipboardWatchers.add(session);
          } else {
            this.clipboardWatchers.delete(session);
          }
          this.#syncClipboardWatch();
          session.sendJson({
            type: MSG.CLIPBOARD_DATA,
            watch: true,
            enabled: this.clipboardWatchers.has(session),
          });
          return;
        }

        // Terminal (namespaced by sessionKey to prevent cross-session PTY hijacking)
        case MSG.PTY_OPEN: {
          if (!this.permissions.terminal || !msg.id) return;
          const clientId = String(msg.id);
          const internalId = `${sessionKey}:${clientId}`;
          ownedPtys.add(internalId);
          this.ptyOwners.set(internalId, { session, clientId });
          try {
            this.native.openPty({
              id: internalId,
              cols: msg.cols || 100,
              rows: msg.rows || 30,
              shell: msg.shell || 'powershell',
              cwd: msg.cwd || '',
            });
          } catch {
            ownedPtys.delete(internalId);
            this.ptyOwners.delete(internalId);
          }
          return;
        }
        case MSG.PTY_INPUT: {
          if (!this.permissions.terminal || !msg.id) return;
          const internalId = `${sessionKey}:${String(msg.id)}`;
          if (!ownedPtys.has(internalId)) return;
          try {
            this.native.writePty(internalId, msg.data || '');
          } catch {}
          return;
        }
        case MSG.PTY_RESIZE: {
          if (!this.permissions.terminal || !msg.id) return;
          const internalId = `${sessionKey}:${String(msg.id)}`;
          if (!ownedPtys.has(internalId)) return;
          try {
            this.native.resizePty(internalId, msg.cols || 100, msg.rows || 30);
          } catch {}
          return;
        }
        case MSG.PTY_CLOSE: {
          if (!msg.id) return;
          const internalId = `${sessionKey}:${String(msg.id)}`;
          if (!ownedPtys.has(internalId)) return;
          ownedPtys.delete(internalId);
          this.ptyOwners.delete(internalId);
          try {
            this.native.closePty(internalId);
          } catch {}
          return;
        }

        // Filesystem
        case MSG.FS_ROOTS:
        case MSG.FS_LIST:
        case MSG.FS_MKDIR:
        case MSG.FS_RENAME:
        case MSG.FS_DELETE:
        case MSG.FS_READ_TEXT:
        case MSG.FS_WRITE_TEXT:
        case MSG.FS_DOWNLOAD:
        case MSG.FS_ZIP_DOWNLOAD:
        case MSG.FS_UPLOAD_START:
        case MSG.FS_UPLOAD_END: {
          if (!this.permissions.files) {
            session.sendJson({ type: MSG.FS_ERROR, reqId: msg.reqId, error: 'File access disabled by host' });
            return;
          }
          try {
            if (msg.type === MSG.FS_ROOTS) {
              const roots = await this.files.listRoots();
              session.sendJson({ type: MSG.FS_RESULT, reqId: msg.reqId, op: 'roots', roots });
            } else if (msg.type === MSG.FS_LIST) {
              const listing = await this.files.listDir(msg.path);
              session.sendJson({ type: MSG.FS_RESULT, reqId: msg.reqId, op: 'list', ...listing });
            } else if (msg.type === MSG.FS_MKDIR) {
              const res = await this.files.mkdir(msg.path);
              session.sendJson({ type: MSG.FS_RESULT, reqId: msg.reqId, op: 'mkdir', ...res });
            } else if (msg.type === MSG.FS_RENAME) {
              const res = await this.files.rename(msg.oldPath, msg.newPath);
              session.sendJson({ type: MSG.FS_RESULT, reqId: msg.reqId, op: 'rename', ...res });
            } else if (msg.type === MSG.FS_DELETE) {
              const res = await this.files.remove(msg.path);
              session.sendJson({ type: MSG.FS_RESULT, reqId: msg.reqId, op: 'delete', ...res });
            } else if (msg.type === MSG.FS_READ_TEXT) {
              const res = await this.files.readText(msg.path);
              session.sendJson({ type: MSG.FS_RESULT, reqId: msg.reqId, op: 'read_text', ...res });
            } else if (msg.type === MSG.FS_WRITE_TEXT) {
              const res = await this.files.writeText(msg.path, msg.content);
              session.sendJson({ type: MSG.FS_RESULT, reqId: msg.reqId, op: 'write_text', ...res });
            } else if (msg.type === MSG.FS_DOWNLOAD || msg.type === MSG.FS_ZIP_DOWNLOAD) {
              const isZip = msg.type === MSG.FS_ZIP_DOWNLOAD;
              const transferId = msg.transferId || `${isZip ? 'zip' : 'dl'}-${Date.now()}`;
              const emitFileChunk = async (meta, chunk) => {
                let waitedMs = 0;
                while (transport.isOpen() && (transport.getBufferedAmount?.() || 0) > 1024 * 1024 && waitedMs < 15000) {
                  await new Promise((r) => setTimeout(r, 15));
                  waitedMs += 15;
                }
                if (!transport.isOpen()) return false;
                transport.sendBinary(encodeBinaryEnvelope(FRAME_KIND.FILE_DOWN, meta, chunk));
                return true;
              };
              if (isZip) {
                if (this.zipInFlight) {
                  throw new Error('已有压缩任务正在进行，请稍候');
                }
                this.zipInFlight = true;
                try {
                  await this.files.streamZip(msg.paths || [msg.path], transferId, emitFileChunk);
                } finally {
                  this.zipInFlight = false;
                }
              } else {
                await this.files.streamDownload(msg.path, transferId, emitFileChunk);
              }
            } else if (msg.type === MSG.FS_UPLOAD_START) {
              const tid = String(msg.transferId || '').trim();
              if (!tid) throw new Error('transferId is required');
              const internalTid = `${sessionKey}:${tid}`;
              if (!ownedUploads.has(internalTid) && ownedUploads.size >= 8) {
                throw new Error('单会话并发上传任务过多');
              }
              const res = await this.files.startUpload({
                transferId: internalTid,
                dirPath: msg.dirPath,
                fileName: msg.fileName,
                total: msg.total || 0,
                offset: msg.offset || 0,
              });
              ownedUploads.add(internalTid);
              // The client correlates on transferId (it sends no reqId here) and
              // needs the resume offset back, otherwise it stalls waiting for an
              // ack that never matches and re-sends bytes from 0.
              session.sendJson({
                type: MSG.FS_RESULT,
                reqId: msg.reqId,
                op: 'upload_ack',
                transferId: tid,
                ok: true,
                offset: res.offset || 0,
                path: res.path,
              });
            } else if (msg.type === MSG.FS_UPLOAD_END) {
              const tid = String(msg.transferId || '').trim();
              const internalTid = tid ? `${sessionKey}:${tid}` : '';
              if (!internalTid || !ownedUploads.has(internalTid)) throw new Error('Unknown or unauthorized upload transferId');
              ownedUploads.delete(internalTid);
              const res = await this.files.finishUpload(internalTid);
              session.sendJson({ type: MSG.FS_RESULT, reqId: msg.reqId, op: 'upload_done', transferId: tid, ...res });
            }
          } catch (err) {
            session.sendJson({ type: MSG.FS_ERROR, reqId: msg.reqId, error: err.message });
          }
          return;
        }

        // Remote Phone Mirroring Proxy
        case MSG.PHONE_LIST: {
          if (!this.permissions.view) return;
          try {
            const devices = await listConnectedPhones();
            session.sendJson({ type: MSG.PHONE_RESULT, reqId: msg.reqId, op: 'list', ok: true, devices });
          } catch (err) {
            session.sendJson({ type: MSG.PHONE_RESULT, reqId: msg.reqId, op: 'list', ok: false, error: err.message });
          }
          return;
        }
        case MSG.PHONE_CONNECT: {
          if (!this.permissions.control) return;
          try {
            const res = await connectWirelessPhone(msg.target || '');
            const devices = await listConnectedPhones();
            session.sendJson({ type: MSG.PHONE_RESULT, reqId: msg.reqId, op: 'connect', ...res, devices });
          } catch (err) {
            session.sendJson({ type: MSG.PHONE_RESULT, reqId: msg.reqId, op: 'connect', ok: false, error: err.message });
          }
          return;
        }
        case MSG.PHONE_FRAME: {
          if (!this.permissions.view) return;
          try {
            const frame = await capturePhoneFrame(msg.serial || '');
            session.sendJson({
              type: MSG.PHONE_RESULT,
              reqId: msg.reqId,
              op: 'frame',
              ok: true,
              width: frame.width,
              height: frame.height,
              jpegBase64: frame.buffer.toString('base64'),
            });
          } catch (err) {
            session.sendJson({ type: MSG.PHONE_RESULT, reqId: msg.reqId, op: 'frame', ok: false, error: err.message });
          }
          return;
        }
        case MSG.PHONE_INPUT: {
          if (!this.permissions.control) return;
          try {
            const res = await sendPhoneInput(msg.serial || '', msg);
            session.sendJson({ type: MSG.PHONE_RESULT, reqId: msg.reqId, op: 'input', ...res });
          } catch (err) {
            session.sendJson({ type: MSG.PHONE_RESULT, reqId: msg.reqId, op: 'input', ok: false, error: err.message });
          }
          return;
        }
        case MSG.PHONE_STREAM_STOP: {
          session.phoneStream?.close();
          session.phoneStream = null;
          return;
        }
        case MSG.PHONE_STREAM_START: {
          if (!this.permissions.view) return;
          session.phoneStream?.close();
          session.phoneStream = null;
          try {
            const rawSerial = String(msg.serial || '').trim();
            let host = String(msg.host || '').trim();
            let port = Number(msg.port) || 9603;
            let viaTsnet = false;
            const serialIpMatch = !host ? rawSerial.match(/^(\d{1,3}(?:\.\d{1,3}){3}):(\d+)$/) : null;
            if (host || serialIpMatch) {
              if (!this.permissions.control) {
                throw new Error('需要远程控制权限才能指定手机投屏目标地址');
              }
              const targetSpec = host || `${serialIpMatch[1]}:${port}`;
              const hp = targetSpec.match(/^\[?([^\]]+)\]?:(\d+)$/);
              const rawIp = hp ? hp[1] : targetSpec;
              const rawPort = hp ? Number(hp[2]) || port : port;
              const validated = validatePhoneTarget(rawIp, rawPort, { allowLoopbackAnyPort: false });
              host = validated.host;
              port = validated.port;
              const isTsV4 = /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d+\.\d+$/.test(host);
              if (isTsV4 && this.tsnet?.getStatus?.().enabled) {
                try {
                  port = await this.tsnet.openTunnel(host, port);
                  host = '127.0.0.1';
                  viaTsnet = true;
                } catch {}
              }
            }
            const handle = await connectPhoneH264Stream({
              serial: host ? '' : rawSerial,
              host,
              port,
              phonePin: String(msg.phonePin || ''),
              viaTsnet,
              onPacket: (pkt) => {
                if (!transport.isOpen() || session.phoneStream !== handle) return;
                if (pkt.audio) {
                  if (transport.getBufferedAmount() > MAX_BUFFERED_BYTES) return;
                  transport.sendBinary(encodeBinaryEnvelope(
                    FRAME_KIND.PHONE_AUDIO,
                    { codec: pkt.codec || 'ima_adpcm', sampleRate: pkt.sampleRate || 48000, channels: pkt.channels || 2, frames: pkt.frames || 0, ts: pkt.ptsUs },
                    pkt.payload,
                  ));
                  return;
                }
                if (transport.getBufferedAmount() > VIDEO_LATENCY_BUDGET_BYTES && !pkt.key && !pkt.codecData) return;
                transport.sendBinary(encodeBinaryEnvelope(
                  FRAME_KIND.PHONE_VIDEO,
                  { width: pkt.width, height: pkt.height, key: Boolean(pkt.key), codecData: Boolean(pkt.codecData), ts: pkt.ptsUs },
                  pkt.payload,
                ));
              },
              onError: (err) => {
                const info = err?.phoneStatus || classifyPhoneStreamError(err);
                session.sendJson({
                  type: MSG.PHONE_RESULT,
                  op: info.waiting ? 'stream_waiting' : 'stream_error',
                  ok: false,
                  waiting: Boolean(info.waiting),
                  code: info.code,
                  error: info.message,
                });
              },
              onClose: () => {
                if (session.phoneStream === handle) session.phoneStream = null;
                session.sendJson({ type: MSG.PHONE_RESULT, op: 'stream_closed', ok: true });
              },
            });
            session.phoneStream = handle;
            session.sendJson({ type: MSG.PHONE_RESULT, reqId: msg.reqId, op: 'stream_started', ok: true, target: handle.target });
          } catch (err) {
            const info = err?.phoneStatus || classifyPhoneStreamError(err);
            session.sendJson({
              type: MSG.PHONE_RESULT,
              reqId: msg.reqId,
              op: info.waiting ? 'stream_waiting' : 'stream_error',
              ok: false,
              waiting: Boolean(info.waiting),
              code: info.code,
              error: info.message,
            });
          }
          return;
        }

        case MSG.CHAT_SEND: {
          const text = String(msg.text || '').trim().slice(0, 2000);
          if (!text) return;
          const payload = {
            type: MSG.CHAT_MESSAGE,
            id: msg.id || `chat-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            from: 'remote',
            sender: String(msg.sender || '控制端').slice(0, 64),
            text,
            ts: Number(msg.ts) || Date.now(),
          };
          for (const s of this.sessions) {
            if (s.isAuthenticated?.() && !s.isSuperseded?.() && s.transport.isOpen()) s.sendJson(payload);
          }
          this.onChatMessage?.(payload);
          return;
        }
      }
    };

    return session;
  }

  async #attachPhoneStreamWs(ws, params) {
    const serial = params.get('serial') || '';
    const phonePin = String(params.get('phonePin') || '');
    let host = (params.get('host') || '').trim();
    let port = Number(params.get('port')) || 9603;

    const sendJsonSafe = (obj) => {
      if (ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(JSON.stringify(obj));
        } catch {}
      }
    };

    const isTailscaleV4 = (ip) => {
      const m = String(ip || '').match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
      if (!m) return false;
      return Number(m[1]) === 100 && Number(m[2]) >= 64 && Number(m[2]) <= 127;
    };

    let viaTsnet = false;
    const rawSerial = String(serial || '').trim();
    const serialIpMatch = !host ? rawSerial.match(/^(\d{1,3}(?:\.\d{1,3}){3}):(\d+)$/) : null;
    if (host || serialIpMatch) {
      const targetSpec = host || `${serialIpMatch[1]}:${port}`;
      const hp = targetSpec.match(/^\[?([^\]]+)\]?:(\d+)$/);
      const rawIp = hp ? hp[1] : targetSpec;
      const rawPort = hp ? Number(hp[2]) || port : port;
      let validated;
      try {
        validated = validatePhoneTarget(rawIp, rawPort, { allowLoopbackAnyPort: false });
      } catch (err) {
        sendJsonSafe({ type: 'phone_error', code: 'invalid_target', waiting: false, error: err?.message || '无效的手机地址' });
        try { ws.close(); } catch {}
        return;
      }
      host = validated.host;
      port = validated.port;
      if (isTailscaleV4(host) && this.tsnet?.getStatus?.().enabled) {
        try {
          const tunPort = await this.tsnet.openTunnel(host, port);
          host = '127.0.0.1';
          port = tunPort;
          viaTsnet = true;
        } catch {
          // Fall back to direct OS dial if tunnel helper wasn't ready
        }
      }
    }

    let streamHandle = null;
    let closed = false;
    ws.on('close', () => {
      closed = true;
      streamHandle?.close();
    });
    ws.on('error', () => {
      closed = true;
      streamHandle?.close();
    });

    try {
      streamHandle = await connectPhoneH264Stream({
        serial: host ? '' : rawSerial,
        host,
        port,
        phonePin,
        viaTsnet,
        onPacket: (pkt) => {
          if (closed || ws.readyState !== WebSocket.OPEN) return;
          if (pkt.audio) {
            if (ws.bufferedAmount > MAX_BUFFERED_BYTES) return;
            const env = encodeBinaryEnvelope(
              FRAME_KIND.AUDIO,
              {
                codec: pkt.codec || 'ima_adpcm',
                sampleRate: pkt.sampleRate || 48000,
                channels: pkt.channels || 2,
                frames: pkt.frames || 0,
                ts: pkt.ptsUs,
              },
              pkt.payload,
            );
            ws.send(env, { binary: true });
            return;
          }
          if (ws.bufferedAmount > MAX_BUFFERED_BYTES && !pkt.key && !pkt.codecData) {
            return;
          }
          const env = encodeBinaryEnvelope(
            FRAME_KIND.VIDEO,
            {
              width: pkt.width,
              height: pkt.height,
              key: Boolean(pkt.key),
              codecData: Boolean(pkt.codecData),
              ts: pkt.ptsUs,
            },
            pkt.payload,
          );
          ws.send(env, { binary: true });
        },
        onError: (err) => {
          const info = err?.phoneStatus || classifyPhoneStreamError(err);
          sendJsonSafe({
            type: info.waiting ? 'waiting' : 'error',
            code: info.code,
            message: info.message,
            error: info.message,
          });
        },
        onClose: () => {
          sendJsonSafe({ type: 'closed' });
          if (ws.readyState === WebSocket.OPEN) {
            try {
              ws.close();
            } catch {}
          }
        },
      });
      if (closed) {
        streamHandle.close();
        return;
      }
      sendJsonSafe({ type: 'connected', target: streamHandle.target });
    } catch (err) {
      const info = err?.phoneStatus || classifyPhoneStreamError(err);
      sendJsonSafe({
        type: info.waiting ? 'waiting' : 'error',
        code: info.code,
        message: info.message,
        error: info.message,
      });
      try {
        ws.close();
      } catch {}
    }
  }
}







