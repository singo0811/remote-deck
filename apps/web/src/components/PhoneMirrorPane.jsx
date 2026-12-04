import React, { useCallback, useEffect, useRef, useState } from 'react';
import { FRAME_KIND, MSG, decodeBinaryEnvelope } from '../lib/protocol.js';
import { H264Player } from '../lib/video.js';
import { RemoteAudioPlayer } from '../lib/audio.js';

function sanitizePhoneError(raw) {
  const msg = String(raw || '').trim();
  if (!msg) return '';
  if (/ECONNREFUSED/i.test(msg)) {
    return '请在手机端点击「开始共享」';
  }
  if (/ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|超时/i.test(msg)) {
    return '暂时无法连接手机共享画面，请确认手机与电脑在同一网络并已点击「开始共享」';
  }
  if (/ECONNRESET|EPIPE/i.test(msg)) {
    return '手机端共享已停止，等待重新开启';
  }
  const cleaned = msg
    .replace(/\bconnect\s+E[A-Z0-9_]+\s*/gi, '')
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?\b/g, '')
    .replace(/(?:\[[0-9a-f:]+\]|(?:[0-9a-f]{0,4}:){2,7}[0-9a-f]{0,4}):\d+/gi, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
  if (!cleaned || /^(read|write)\s+E[A-Z0-9_]+$/i.test(cleaned)) {
    return '请在手机端点击「开始共享」';
  }
  return cleaned;
}

function classifyClientPhoneMessage(raw, explicitWaiting = false) {
  const str = String(raw || '').trim();
  const waiting = Boolean(explicitWaiting)
    || /ECONNREFUSED|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|ECONNRESET|EPIPE|开始共享|等待/i.test(str);
  return {
    waiting,
    text: sanitizePhoneError(str) || '请在手机端点击「开始共享」',
  };
}

export function PhoneMirrorPane({ transport = null, phoneHubRef = null }) {
  const [phones, setPhones] = useState([]);
  const [selectedSerial, setSelectedSerial] = useState('');
  const [streamMode, setStreamMode] = useState('h264'); // 'h264' | 'snapshot'
  const [directHost, setDirectHost] = useState(''); // Optional LAN/Tailscale IP[:9603] for USB-free 60fps view
  const [wirelessTarget, setWirelessTarget] = useState(''); // Optional ip:debugPort for hdc tconn
  const [streaming, setStreaming] = useState(true);
  const [phoneAudioEnabled, setPhoneAudioEnabled] = useState(false);
  const [reconnectTick, setReconnectTick] = useState(0);
  const [h264Connected, setH264Connected] = useState(false);
  const [frameUrl, setFrameUrl] = useState('');
  const [h264Supported, setH264Supported] = useState(true);
  const [loadingList, setLoadingList] = useState(false);
  const [connectingWireless, setConnectingWireless] = useState(false);
  const [streamHint, setStreamHint] = useState('请在手机端点击「开始共享」');
  const [actionNotice, setActionNotice] = useState('');
  const [wirelessNotice, setWirelessNotice] = useState('');
  const [phoneDims, setPhoneDims] = useState({ width: 1320, height: 2120 });
  const [videoDims, setVideoDims] = useState({ width: 0, height: 0 });
  const [debouncedDirectHost, setDebouncedDirectHost] = useState(directHost);
  const [phonePin, setPhonePin] = useState('');
  const [debouncedPhonePin, setDebouncedPhonePin] = useState('');
  useEffect(() => {
    const t = window.setTimeout(() => setDebouncedPhonePin(phonePin.trim()), 350);
    return () => window.clearTimeout(t);
  }, [phonePin]);
  const [inputText, setInputText] = useState('');
  const [sending, setSending] = useState(false);

  const imgRef = useRef(null);
  const canvasRef = useRef(null);
  const playerRef = useRef(null);
  const audioRef = useRef(null);
  const phoneAudioEnabledRef = useRef(false);
  const wsRef = useRef(null);
  const dragStartRef = useRef(null);
  const lastUrlRef = useRef('');
  const timerRef = useRef(0);
  const retryCountRef = useRef(0);
  const remoteRetryTimerRef = useRef(0);
  const actionTimerRef = useRef(0);
  const snapTimerRef = useRef(0);
  const streamingRef = useRef(streaming);
  const destroyedRef = useRef(false);
  const pendingReqsRef = useRef(new Map());

  streamingRef.current = streaming;

  const clearRemoteRetry = useCallback(() => {
    if (remoteRetryTimerRef.current) {
      clearTimeout(remoteRetryTimerRef.current);
      remoteRetryTimerRef.current = 0;
    }
  }, []);

  const showActionNotice = useCallback((msg) => {
    const clean = sanitizePhoneError(msg) || String(msg || '').trim();
    clearTimeout(actionTimerRef.current);
    setActionNotice(clean);
    if (clean) {
      actionTimerRef.current = window.setTimeout(() => {
        setActionNotice((cur) => (cur === clean ? '' : cur));
      }, 4000);
    }
  }, []);

  const scheduleRemoteRetry = useCallback(() => {
    if (!streamingRef.current || destroyedRef.current || remoteRetryTimerRef.current) return;
    const delay = Math.min(3000, 2000 + retryCountRef.current * 500);
    retryCountRef.current += 1;
    remoteRetryTimerRef.current = window.setTimeout(() => {
      remoteRetryTimerRef.current = 0;
      if (!destroyedRef.current && streamingRef.current) {
        setReconnectTick((n) => n + 1);
      }
    }, delay);
  }, []);

  const sendRemoteReq = useCallback((payload, timeoutMs = 6000) => {
    if (!transport) return Promise.reject(new Error('no active transport'));
    const reqId = `ph-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (pendingReqsRef.current.has(reqId)) {
          pendingReqsRef.current.delete(reqId);
          reject(new Error('手机指令超时'));
        }
      }, timeoutMs);
      pendingReqsRef.current.set(reqId, { resolve, reject, timer });
      transport.sendJson({ ...payload, reqId });
    });
  }, [transport]);

  useEffect(() => {
    if (!phoneHubRef) return undefined;
    phoneHubRef.current = {
      onMessage: (msg) => {
        if (msg.reqId && pendingReqsRef.current.has(msg.reqId)) {
          const entry = pendingReqsRef.current.get(msg.reqId);
          pendingReqsRef.current.delete(msg.reqId);
          clearTimeout(entry.timer);
          entry.resolve(msg);
          return;
        }
        if (msg.op === 'stream_waiting' || msg.op === 'stream_error') {
          setH264Connected(false);
          const info = classifyClientPhoneMessage(
            msg.error || msg.message,
            msg.waiting || msg.op === 'stream_waiting',
          );
          setStreamHint((prev) => (prev === info.text ? prev : info.text));
          scheduleRemoteRetry();
        } else if (msg.op === 'stream_closed') {
          setH264Connected(false);
          scheduleRemoteRetry();
        }
      },
      onVideo: (meta, payload) => {
        if (!playerRef.current) return;
        if (canvasRef.current) {
          playerRef.current.attach(canvasRef.current);
        }
        if (meta?.width > 0 && meta?.height > 0) {
          setVideoDims((prev) => (prev.width === meta.width && prev.height === meta.height ? prev : { width: meta.width, height: meta.height }));
        }
        retryCountRef.current = 0;
        clearRemoteRetry();
        playerRef.current.push(meta, payload);
        setH264Connected(true);
      },
      onAudio: (meta, payload) => {
        if (phoneAudioEnabledRef.current && audioRef.current) {
          audioRef.current.pushPcm16(meta, payload);
        }
      },
    };
    return () => {
      if (phoneHubRef) phoneHubRef.current = null;
      clearRemoteRetry();
      for (const entry of pendingReqsRef.current.values()) {
        clearTimeout(entry.timer);
      }
      pendingReqsRef.current.clear();
    };
  }, [phoneHubRef, clearRemoteRetry, scheduleRemoteRetry]);

  useEffect(() => {
    void H264Player.supported().then((ok) => {
      setH264Supported(ok);
      if (!ok) setStreamMode('snapshot');
    });
  }, []);

  useEffect(() => {
    retryCountRef.current = 0;
    setStreamHint('请在手机端点击「开始共享」');
  }, [selectedSerial, directHost]);

  const refreshDevices = useCallback(async () => {
    setLoadingList(true);
    retryCountRef.current = 0;
    try {
      const data = transport
        ? await sendRemoteReq({ type: MSG.PHONE_LIST })
        : await (async () => {
            const resp = await fetch('/api/phones', { cache: 'no-store' });
            if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
            return resp.json();
          })();
      const list = Array.isArray(data?.devices) ? data.devices : [];
      setPhones(list);
      setSelectedSerial((prev) => {
        if (prev && list.some((d) => d.serial === prev)) return prev;
        return list.length > 0 ? list[0].serial : '';
      });
      if (list.length > 0) {
        const first = list[0];
        if (first.screenWidth > 0 && first.screenHeight > 0) {
          setPhoneDims({ width: first.screenWidth, height: first.screenHeight });
        }
        setActionNotice('');
      }
    } catch (err) {
      showActionNotice(`查询手机列表失败: ${sanitizePhoneError(err?.message || err) || '请稍后重试'}`);
    } finally {
      setLoadingList(false);
    }
  }, [transport, sendRemoteReq, showActionNotice]);

  useEffect(() => {
    const dev = phones.find((d) => d.serial === selectedSerial);
    if (dev && dev.screenWidth > 0 && dev.screenHeight > 0) {
      setPhoneDims({ width: dev.screenWidth, height: dev.screenHeight });
    }
  }, [selectedSerial, phones]);

  const fetchOneFrame = useCallback(async (serial) => {
    if (!serial) return;
    try {
      if (transport) {
        const res = await sendRemoteReq({ type: MSG.PHONE_FRAME, serial });
        if (!res?.ok || !res?.jpegBase64) {
          showActionNotice(res?.error || '远端拉取手机画面失败');
          return;
        }
        if (res.width > 0 && res.height > 0) {
          setPhoneDims({ width: res.width, height: res.height });
        }
        setFrameUrl(`data:image/jpeg;base64,${res.jpegBase64}`);
        setActionNotice('');
        return;
      }

      const resp = await fetch(`/api/phones/frame?serial=${encodeURIComponent(serial)}&t=${Date.now()}`, {
        cache: 'no-store',
      });
      if (!resp.ok) {
        const err = await resp.json().catch(() => ({}));
        showActionNotice(err?.error || `画面拉取失败 (${resp.status})`);
        return;
      }
      const w = Number(resp.headers.get('x-phone-width')) || 0;
      const h = Number(resp.headers.get('x-phone-height')) || 0;
      if (w > 0 && h > 0) {
        setPhoneDims({ width: w, height: h });
      }
      const blob = await resp.blob();
      const nextUrl = URL.createObjectURL(blob);
      if (lastUrlRef.current) {
        URL.revokeObjectURL(lastUrlRef.current);
      }
      lastUrlRef.current = nextUrl;
      setFrameUrl(nextUrl);
      setActionNotice('');
    } catch (err) {
      showActionNotice(err?.message || '画面拉取中断');
    }
  }, [transport, sendRemoteReq, showActionNotice]);

  useEffect(() => {
    void refreshDevices();
  }, [refreshDevices]);

  useEffect(() => {
    const t = window.setTimeout(() => setDebouncedDirectHost(directHost), 350);
    return () => window.clearTimeout(t);
  }, [directHost]);

  useEffect(() => {
    destroyedRef.current = false;
    return () => {
      destroyedRef.current = true;
      clearTimeout(timerRef.current);
      clearTimeout(actionTimerRef.current);
      clearTimeout(snapTimerRef.current);
      clearRemoteRetry();
      if (wsRef.current) {
        try {
          wsRef.current.close();
        } catch {}
        wsRef.current = null;
      }
      if (playerRef.current) {
        playerRef.current.reset();
        playerRef.current = null;
      }
      if (audioRef.current) {
        audioRef.current.destroy();
        audioRef.current = null;
      }
      if (lastUrlRef.current) {
        URL.revokeObjectURL(lastUrlRef.current);
        lastUrlRef.current = '';
      }
    };
  }, [clearRemoteRetry]);

  // 30-60fps H.264 + audio stream (either over remote transport or local /ws/phone-stream)
  useEffect(() => {
    if (streamMode !== 'h264' || !streaming || (!selectedSerial && !debouncedDirectHost.trim())) {
      setH264Connected(false);
      clearRemoteRetry();
      if (transport) {
        transport.sendJson({ type: MSG.PHONE_STREAM_STOP });
      }
      if (wsRef.current) {
        try {
          wsRef.current.close();
        } catch {}
        wsRef.current = null;
      }
      return undefined;
    }

    if (!playerRef.current) {
      playerRef.current = new H264Player();
      playerRef.current.onError = () => {
        playerRef.current?.reset();
      };
    }
    if (canvasRef.current) {
      playerRef.current.attach(canvasRef.current);
    }

    if (transport) {
      let disposed = false;
      clearRemoteRetry();
      void sendRemoteReq({
        type: MSG.PHONE_STREAM_START,
        serial: selectedSerial,
        host: debouncedDirectHost.trim(),
        port: 9603,
        phonePin: debouncedPhonePin,
      }).then((res) => {
        if (disposed || destroyedRef.current) return;
        if (res?.ok) {
          retryCountRef.current = 0;
          setH264Connected(true);
        } else {
          setH264Connected(false);
          const info = classifyClientPhoneMessage(
            res?.error || res?.message,
            res?.waiting || res?.op === 'stream_waiting',
          );
          setStreamHint((prev) => (prev === info.text ? prev : info.text));
          scheduleRemoteRetry();
        }
      }).catch((err) => {
        if (disposed || destroyedRef.current) return;
        setH264Connected(false);
        const info = classifyClientPhoneMessage(err?.message || err);
        setStreamHint((prev) => (prev === info.text ? prev : info.text));
        scheduleRemoteRetry();
      });
      return () => {
        disposed = true;
        clearRemoteRetry();
        transport.sendJson({ type: MSG.PHONE_STREAM_STOP });
      };
    }

    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const qs = new URLSearchParams();
    if (selectedSerial) qs.set('serial', selectedSerial);
    if (debouncedDirectHost.trim()) qs.set('host', debouncedDirectHost.trim());
    if (debouncedPhonePin) qs.set('phonePin', debouncedPhonePin);
    const wsUrl = `${proto}//${window.location.host}/ws/phone-stream?${qs.toString()}`;

    const ws = new WebSocket(wsUrl);
    ws.binaryType = 'arraybuffer';
    wsRef.current = ws;

    ws.onmessage = (ev) => {
      if (typeof ev.data === 'string') {
        try {
          const msg = JSON.parse(ev.data);
          if (msg.type === 'connected') {
            retryCountRef.current = 0;
            setH264Connected(true);
          } else if (msg.type === 'waiting' || msg.type === 'error' || msg.type === 'phone_error') {
            setH264Connected(false);
            const info = classifyClientPhoneMessage(msg.message || msg.error, msg.type === 'waiting');
            setStreamHint((prev) => (prev === info.text ? prev : info.text));
          } else if (msg.type === 'closed') {
            setH264Connected(false);
          }
        } catch {}
        return;
      }
      try {
        const env = decodeBinaryEnvelope(ev.data);
        if (env.kind === FRAME_KIND.AUDIO) {
          if (phoneAudioEnabledRef.current && audioRef.current) {
            audioRef.current.pushPcm16(env.meta, env.payload);
          }
          return;
        }
        if (env.kind === FRAME_KIND.VIDEO && playerRef.current) {
          if (canvasRef.current) {
            playerRef.current.attach(canvasRef.current);
          }
          const meta = env.meta || {};
          if (meta.width > 0 && meta.height > 0) {
            setVideoDims((prev) => (prev.width === meta.width && prev.height === meta.height ? prev : { width: meta.width, height: meta.height }));
          }
          retryCountRef.current = 0;
          playerRef.current.push(meta, env.payload);
          setH264Connected(true);
        }
      } catch {}
    };

    ws.onerror = () => {
      setH264Connected(false);
    };

    let disposed = false;
    let retryTimer = 0;

    ws.onclose = () => {
      if (wsRef.current === ws) {
        wsRef.current = null;
      }
      setH264Connected(false);
      if (!disposed && !destroyedRef.current && streamingRef.current) {
        const delay = Math.min(3000, 2000 + retryCountRef.current * 500);
        retryCountRef.current += 1;
        retryTimer = window.setTimeout(() => {
          setReconnectTick((n) => n + 1);
        }, delay);
      }
    };

    return () => {
      disposed = true;
      clearTimeout(retryTimer);
      if (wsRef.current === ws) {
        wsRef.current = null;
      }
      try {
        ws.close();
      } catch {}
    };
  }, [streamMode, streaming, selectedSerial, debouncedDirectHost, debouncedPhonePin, reconnectTick, transport, sendRemoteReq, clearRemoteRetry, scheduleRemoteRetry]);

  // Legacy HDC snapshot fallback loop
  useEffect(() => {
    if (streamMode !== 'snapshot' || !selectedSerial || !streaming) return undefined;
    let active = true;
    const loop = async () => {
      await fetchOneFrame(selectedSerial);
      if (active && !destroyedRef.current) {
        timerRef.current = window.setTimeout(loop, 240);
      }
    };
    void loop();
    return () => {
      active = false;
      clearTimeout(timerRef.current);
    };
  }, [streamMode, selectedSerial, streaming, fetchOneFrame]);

  const handleTogglePhoneAudio = async () => {
    if (!audioRef.current) {
      audioRef.current = new RemoteAudioPlayer();
    }
    if (!phoneAudioEnabled) {
      const ok = await audioRef.current.start();
      if (!ok) {
        showActionNotice('当前浏览器不支持音频播放');
        return;
      }
      phoneAudioEnabledRef.current = true;
      setPhoneAudioEnabled(true);
    } else {
      phoneAudioEnabledRef.current = false;
      audioRef.current.stop();
      setPhoneAudioEnabled(false);
    }
  };

  const handleConnectWireless = async (e) => {
    e.preventDefault();
    const target = wirelessTarget.trim();
    if (!target) return;
    setConnectingWireless(true);
    setWirelessNotice('正在建立无线连接...');
    try {
      const data = transport
        ? await sendRemoteReq({ type: MSG.PHONE_CONNECT, target }, 8000)
        : await (await fetch('/api/phones/connect', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ target }),
          })).json().catch(() => ({}));
      if (data?.ok === false) {
        setWirelessNotice(sanitizePhoneError(data?.error) || '无线调试连接失败');
        return;
      }
      const list = Array.isArray(data.devices) ? data.devices : [];
      setPhones(list);
      const matched = list.find((d) => d.serial === target) || list[0];
      if (matched) setSelectedSerial(matched.serial);
      setWirelessNotice('无线调试已连接');
    } catch (err) {
      setWirelessNotice(sanitizePhoneError(err?.message || err) || '无线调试连接失败');
    } finally {
      setConnectingWireless(false);
    }
  };

  const sendAction = async (payload) => {
    if (!selectedSerial) return;
    setSending(true);
    try {
      if (transport) {
        const res = await sendRemoteReq({ type: MSG.PHONE_INPUT, serial: selectedSerial, ...payload });
        if (res?.ok === false) {
          showActionNotice(res?.error || '操作发送失败');
        } else if (streamMode === 'snapshot') {
          if (snapTimerRef.current) window.clearTimeout(snapTimerRef.current);
          snapTimerRef.current = window.setTimeout(() => {
            snapTimerRef.current = 0;
            void fetchOneFrame(selectedSerial);
          }, 180);
        }
        return;
      }
      const resp = await fetch('/api/phones/input', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ serial: selectedSerial, ...payload }),
      });
      const res = await resp.json().catch(() => ({}));
      if (!resp.ok || res?.ok === false) {
        showActionNotice(res?.error || '操作发送失败');
      } else if (streamMode === 'snapshot') {
        if (snapTimerRef.current) window.clearTimeout(snapTimerRef.current);
        snapTimerRef.current = window.setTimeout(() => {
          snapTimerRef.current = 0;
          void fetchOneFrame(selectedSerial);
        }, 180);
      }
    } catch (err) {
      showActionNotice(err?.message || '操作发送失败');
    } finally {
      setSending(false);
    }
  };

  const toPhoneCoords = (e) => {
    const el = streamMode === 'h264' ? canvasRef.current : imgRef.current;
    if (!el) return { x: 0, y: 0 };
    const rect = el.getBoundingClientRect();
    const nx = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width)));
    const ny = Math.max(0, Math.min(1, (e.clientY - rect.top) / Math.max(1, rect.height)));
    const videoLandscape = videoDims.width > 0 && videoDims.height > 0 ? videoDims.width > videoDims.height : null;
    const phoneLandscape = phoneDims.width > phoneDims.height;
    const swapped = videoLandscape !== null && videoLandscape !== phoneLandscape;
    const targetW = swapped ? phoneDims.height : phoneDims.width;
    const targetH = swapped ? phoneDims.width : phoneDims.height;
    return {
      x: Math.round(nx * targetW),
      y: Math.round(ny * targetH),
    };
  };

  const handlePointerDown = (e) => {
    if (!selectedSerial) return;
    e.currentTarget.setPointerCapture?.(e.pointerId);
    const pt = toPhoneCoords(e);
    dragStartRef.current = { clientX: e.clientX, clientY: e.clientY, x: pt.x, y: pt.y };
  };

  const handlePointerUp = (e) => {
    const start = dragStartRef.current;
    dragStartRef.current = null;
    if (!start || !selectedSerial) return;
    const end = toPhoneCoords(e);
    const dist = Math.hypot(e.clientX - start.clientX, e.clientY - start.clientY);
    if (dist < 10) {
      void sendAction({ action: 'tap', x: end.x, y: end.y });
    } else {
      void sendAction({ action: 'swipe', x1: start.x, y1: start.y, x2: end.x, y2: end.y, speed: 2400 });
    }
  };

  const handleSendText = async (e) => {
    e.preventDefault();
    const text = inputText;
    if (!text.trim() || !selectedSerial) return;
    setInputText('');
    await sendAction({ action: 'text', text });
  };

  const hasTarget = Boolean(selectedSerial || directHost.trim());
  const statusBadge = !hasTarget
    ? { tone: 'idle', dotClass: '', label: '未检测到手机' }
    : !streaming
      ? { tone: 'idle', dotClass: '', label: '已暂停' }
      : (streamMode === 'h264' ? h264Connected : Boolean(frameUrl))
        ? { tone: 'live', dotClass: 'ok', label: '投屏中' }
        : { tone: 'waiting', dotClass: 'warn', label: '等待共享' };

  return (
    <div className="rd-section-stack">
      <div className="rd-toolbar-row">
        <div className="rd-phone-title-row">
          <h2>手机投屏</h2>
          <span className={`rd-phone-status-pill is-${statusBadge.tone}`}>
            <span className={`status-dot ${statusBadge.dotClass}`} />
            <span>{statusBadge.label}</span>
          </span>
        </div>
        <div className="rd-phone-actions">
          {phones.length > 0 && (
            <select
              className="compact-select"
              value={selectedSerial}
              onChange={(e) => setSelectedSerial(e.target.value)}
            >
              {phones.map((p) => (
                <option key={p.serial} value={p.serial}>
                  {p.name}
                </option>
              ))}
            </select>
          )}
          <select
            className="compact-select"
            value={streamMode}
            onChange={(e) => setStreamMode(e.target.value)}
          >
            {h264Supported && <option value="h264">高清</option>}
            <option value="snapshot">截图</option>
          </select>
          {streamMode === 'h264' && (
            <button
              type="button"
              className={`btn-secondary btn-sm ${phoneAudioEnabled ? 'btn-active-pill' : ''}`}
              onClick={handleTogglePhoneAudio}
            >
              声音
            </button>
          )}
          <button type="button" className="btn-secondary btn-sm" onClick={refreshDevices} disabled={loadingList}>
            {loadingList ? '扫描中...' : '刷新'}
          </button>
          <button
            type="button"
            className="btn-secondary btn-sm"
            onClick={() => {
              retryCountRef.current = 0;
              setStreaming((v) => !v);
            }}
            disabled={!hasTarget}
          >
            {streaming ? '暂停' : '恢复'}
          </button>
        </div>
      </div>

      <details className="rd-phone-advanced">
        <summary>高级</summary>
        <div className="rd-phone-connect-bar">
          <label className="rd-inline-field">
            <span>手机地址</span>
            <input
              type="text"
              value={directHost}
              onChange={(e) => setDirectHost(e.target.value)}
              placeholder="自动或手动填写"
            />
          </label>
          <label className="rd-inline-field">
            <span>投屏密码</span>
            <input
              type="password"
              value={phonePin}
              onChange={(e) => setPhonePin(e.target.value)}
              placeholder="无线投屏访问密码（手机端显示）"
            />
          </label>
          <form className="rd-inline-field" onSubmit={handleConnectWireless}>
            <span>无线调试</span>
            <div className="rd-inline-input-btn">
              <input
                type="text"
                value={wirelessTarget}
                onChange={(e) => setWirelessTarget(e.target.value)}
                placeholder="地址:端口"
              />
              <button type="submit" className="btn-secondary btn-sm" disabled={connectingWireless || !wirelessTarget.trim()}>
                {connectingWireless ? '连接中...' : '连接'}
              </button>
            </div>
          </form>
        </div>
        {wirelessNotice ? <div className="rd-phone-action-note">{wirelessNotice}</div> : null}
      </details>

      <div className="rd-phone-workspace">
        <div className="rd-phone-stage">
          {streamMode === 'h264' ? (
            hasTarget ? (
              <div className="rd-phone-canvas-wrap">
                <canvas
                  ref={canvasRef}
                  className="rd-phone-screen-img"
                  onPointerDown={handlePointerDown}
                  onPointerUp={handlePointerUp}
                />
                {!h264Connected && (
                  <div className="rd-phone-hint-badge">
                    <div className="rd-phone-hint-title">
                      {streaming ? (streamHint || '请在手机端点击「开始共享」') : '投屏已暂停'}
                    </div>
                    <div className="rd-phone-hint-sub">
                      {streaming
                        ? '在手机端打开 RemoteDeck 并点击「开始共享」，画面将自动出现'
                        : '点击右上角「恢复」继续接收画面'}
                    </div>
                  </div>
                )}
              </div>
            ) : (
              <div className="rd-empty-panel">
                <p>未检测到手机</p>
                <small className="muted">在手机端开启共享后，展开高级选项填入地址或连接无线调试</small>
              </div>
            )
          ) : frameUrl ? (
            <img
              ref={imgRef}
              src={frameUrl}
              alt="HarmonyOS Phone Mirror"
              className="rd-phone-screen-img"
              draggable={false}
              onPointerDown={handlePointerDown}
              onPointerUp={handlePointerUp}
            />
          ) : (
            <div className="rd-empty-panel">
              <strong>{selectedSerial ? '正在连接...' : '没有设备'}</strong>
            </div>
          )}
        </div>

        <aside className="rd-phone-controls-card">
          <h3>快捷控制</h3>
          <div className="rd-phone-key-grid">
            <button type="button" className="btn-secondary btn-sm" disabled={!selectedSerial || sending} onClick={() => sendAction({ action: 'key', key: 'Back' })}>
              返回
            </button>
            <button type="button" className="btn-secondary btn-sm" disabled={!selectedSerial || sending} onClick={() => sendAction({ action: 'key', key: 'Home' })}>
              桌面
            </button>
            <button type="button" className="btn-secondary btn-sm" disabled={!selectedSerial || sending} onClick={() => sendAction({ action: 'key', key: 'Power' })}>
              锁屏
            </button>
            <button
              type="button"
              className="btn-secondary btn-sm"
              disabled={!selectedSerial || streamMode === 'h264'}
              onClick={() => fetchOneFrame(selectedSerial)}
            >
              刷新画面
            </button>
          </div>

          <div className="rd-phone-key-grid">
            <button
              type="button"
              className="btn-secondary btn-sm"
              disabled={!selectedSerial || sending}
              onClick={() =>
                sendAction({
                  action: 'swipe',
                  x1: Math.round(phoneDims.width * 0.5),
                  y1: Math.round(phoneDims.height * 0.72),
                  x2: Math.round(phoneDims.width * 0.5),
                  y2: Math.round(phoneDims.height * 0.22),
                  speed: 2600,
                })
              }
            >
              上滑
            </button>
            <button
              type="button"
              className="btn-secondary btn-sm"
              disabled={!selectedSerial || sending}
              onClick={() =>
                sendAction({
                  action: 'swipe',
                  x1: Math.round(phoneDims.width * 0.5),
                  y1: Math.round(phoneDims.height * 0.25),
                  x2: Math.round(phoneDims.width * 0.5),
                  y2: Math.round(phoneDims.height * 0.75),
                  speed: 2600,
                })
              }
            >
              下滑
            </button>
          </div>

          <form className="rd-phone-text-form" onSubmit={handleSendText}>
            <input
              type="text"
              value={inputText}
              onChange={(e) => setInputText(e.target.value)}
              placeholder="输入文本发送到手机..."
              disabled={!selectedSerial || sending}
            />
            <button type="submit" className="btn-primary btn-sm" disabled={!selectedSerial || sending || !inputText.trim()}>
              发送
            </button>
          </form>

          {sending ? <p className="muted" style={{ fontSize: '12px', marginTop: '4px' }}>执行中...</p> : null}
          {actionNotice ? <div className="rd-phone-action-note">{actionNotice}</div> : null}
        </aside>
      </div>
    </div>
  );
}
