import React, { useCallback, useEffect, useRef, useState } from 'react';
import { FRAME_KIND, MSG } from '../lib/protocol.js';
import { RemoteTransport } from '../lib/transport.js';
import { RemoteAudioPlayer } from '../lib/audio.js';
import { H264Player } from '../lib/video.js';
import { captureCanvasThumbnail, saveDeviceThumbnail } from '../lib/addressbook.js';
import { SessionToolbar } from './SessionToolbar.jsx';
import { RemoteCanvas } from './RemoteCanvas.jsx';
import { TerminalPanel } from './TerminalPanel.jsx';
import { FilePanel } from './FilePanel.jsx';
import { ChatDrawer } from './ChatDrawer.jsx';
import {
  QUALITY_TIER_MAP,
  RESOLUTION_OPTIONS,
  SCENE_PRESETS,
  loadStreamPrefs,
  normalizeQualityKey,
  saveStreamPrefs,
} from '../lib/presets.js';

export function SessionWorkspace({
  tabId,
  config,
  tier,
  isTouch,
  desktopApi,
  isActiveTab,
  onGoHome,
  onCloseSelf,
  onStateChange,
  onThumbnailSaved,
}) {
  const [connState, setConnState] = useState('connecting');
  const [sessionInfo, setSessionInfo] = useState(null);
  const [errorMsg, setErrorMsg] = useState('');
  const [p2pFailed, setP2pFailed] = useState(false);
  const allowRelayOnceRef = useRef(false);
  const [toast, setToast] = useState('');
  const [reconnectMsg, setReconnectMsg] = useState('');

  const initialPrefsRef = useRef(null);
  if (!initialPrefsRef.current) {
    initialPrefsRef.current = loadStreamPrefs();
  }
  const initialPrefs = initialPrefsRef.current;

  const [activeTab, setActiveTab] = useState(config.initialTab || 'screen');
  const [filesOpened, setFilesOpened] = useState(() => (config.initialTab || 'screen') === 'files');
  const [terminalOpened, setTerminalOpened] = useState(() => (config.initialTab || 'screen') === 'terminal' || (config.initialTab || 'screen') === 'split');
  const [displays, setDisplays] = useState([]);
  const [activeDisplayId, setActiveDisplayId] = useState(0);
  const [remoteWindows, setRemoteWindows] = useState([]);
  const [activeWindowId, setActiveWindowId] = useState(0);
  const [qualityPreset, setQualityPreset] = useState(initialPrefs.qualityKey);
  const [resolutionKey, setResolutionKey] = useState(initialPrefs.resolutionKey);
  const [targetFps, setTargetFps] = useState(initialPrefs.fps);
  const [customBitrateKbps, setCustomBitrateKbps] = useState(initialPrefs.customBitrateKbps);
  const [viewMode, setViewMode] = useState('fit');
  const [hudPinned, setHudPinned] = useState(true);
  const [audioEnabled, setAudioEnabled] = useState(false);
  const [privacyEnabled, setPrivacyEnabled] = useState(false);
  const [immersive, setImmersive] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [clipSync, setClipSync] = useState(false);
  const [codecMode, setCodecMode] = useState('jpeg');
  const [h264Ready, setH264Ready] = useState(false);
  const [clientCaps, setClientCaps] = useState({ h264: false, h264_444: false, hevc: false, hevc_444: false, hevcCodec: '' });
  const [hostCaps, setHostCaps] = useState({ h264: false, hevc: false, chroma444: false });
  const [chroma444, setChroma444] = useState(initialPrefs.chroma444);
  const [idleRefine, setIdleRefine] = useState(initialPrefs.idleRefine);
  const [sharpenLevel, setSharpenLevel] = useState(initialPrefs.sharpenLevel);
  const [matchDisplay, setMatchDisplay] = useState(false);
  const [streamState, setStreamState] = useState(null);
  const [telemetry, setTelemetry] = useState({ rttMs: null, fps: 0, kbps: 0, channel: null });

  const [chatOpen, setChatOpen] = useState(false);
  const [chatMessages, setChatMessages] = useState([]);
  const [unreadChat, setUnreadChat] = useState(0);
  const chatOpenRef = useRef(false);

  const [pointerLocked, setPointerLocked] = useState(false);
  const [pointerLockTrigger, setPointerLockTrigger] = useState(0);
  const [dropUploadProgress, setDropUploadProgress] = useState(null);
  const [reconnectNonce, setReconnectNonce] = useState(0);
  const [recording, setRecording] = useState(false);
  const [transportInst, setTransportInst] = useState(null);
  const [authSeq, setAuthSeq] = useState(0);

  const recorderRef = useRef(null);
  const recordedChunksRef = useRef([]);

  const latestFrameRef = useRef(null);
  const frameQueueRef = useRef([]);
  const [frameTick, setFrameTick] = useState(0);
  const framePaintRafRef = useRef(0);
  const canvasElRef = useRef(null);
  const lastThumbAtRef = useRef(0);

  const ptyEventsRef = useRef([]);
  const [ptyTick, setPtyTick] = useState(0);
  const fsEventsRef = useRef([]);
  const [fsTick, setFsTick] = useState(0);
  const fsRootsRef = useRef([]);
  const dropRootsWaitersRef = useRef([]);
  const dropUploadAckRef = useRef(new Map());
  const dropUploadCancelRef = useRef(false);
  const downloadsRef = useRef(new Map());

  const transportRef = useRef(null);
  const audioRef = useRef(null);
  const videoRef = useRef(null);
  if (!videoRef.current && typeof window !== 'undefined') {
    videoRef.current = new H264Player();
  }

  const audioEnabledRef = useRef(false);
  const qualityPresetRef = useRef(initialPrefs.qualityKey);
  const resolutionKeyRef = useRef(initialPrefs.resolutionKey);
  const targetFpsRef = useRef(initialPrefs.fps);
  const customBitrateKbpsRef = useRef(initialPrefs.customBitrateKbps);
  const activeDisplayIdRef = useRef(0);
  const clipSyncRef = useRef(false);
  const codecModeRef = useRef('jpeg');
  const h264ReadyRef = useRef(false);
  const hostVideoRef = useRef(false);
  const codecTouchedRef = useRef(false);
  const clientCapsRef = useRef({ h264: false, h264_444: false, hevc: false, hevc_444: false, hevcCodec: '' });
  const hostCapsRef = useRef({ h264: false, hevc: false, chroma444: false });
  const chroma444Ref = useRef(initialPrefs.chroma444);
  const idleRefineRef = useRef(initialPrefs.idleRefine);
  const sharpenLevelRef = useRef(initialPrefs.sharpenLevel);
  const viewModeRef = useRef('fit');
  const viewportPhysicalRef = useRef({ width: 0, height: 0 });
  const resyncTimerRef = useRef(0);
  const h264WatchdogRef = useRef(0);
  const thumbTimerRef = useRef(0);
  const lastKeyReqAtRef = useRef(0);
  const lastVideoRxAtRef = useRef(0);
  const videoStallSinceRef = useRef(0);
  const hiResRef = useRef(false);
  const pointerLockedRef = useRef(false);
  const canControlRef = useRef(!config.viewOnly);
  const tierRef = useRef(tier);
  const isTouchRef = useRef(isTouch);
  const deviceIdRef = useRef(config.deviceId || '');
  const displaysRef = useRef([]);
  const privacyEnabledRef = useRef(false);
  const stageShellRef = useRef(null);
  const utf8Decoder = useRef(new TextDecoder());

  useEffect(() => { audioEnabledRef.current = audioEnabled; }, [audioEnabled]);
  useEffect(() => { qualityPresetRef.current = qualityPreset; }, [qualityPreset]);
  useEffect(() => { resolutionKeyRef.current = resolutionKey; }, [resolutionKey]);
  useEffect(() => { targetFpsRef.current = targetFps; }, [targetFps]);
  useEffect(() => { customBitrateKbpsRef.current = customBitrateKbps; }, [customBitrateKbps]);
  useEffect(() => { activeDisplayIdRef.current = activeDisplayId; }, [activeDisplayId]);
  useEffect(() => { clipSyncRef.current = clipSync; }, [clipSync]);
  useEffect(() => { codecModeRef.current = codecMode; }, [codecMode]);
  useEffect(() => { chroma444Ref.current = chroma444; }, [chroma444]);
  useEffect(() => { idleRefineRef.current = idleRefine; }, [idleRefine]);
  useEffect(() => { sharpenLevelRef.current = sharpenLevel; }, [sharpenLevel]);
  useEffect(() => { viewModeRef.current = viewMode; }, [viewMode]);
  useEffect(() => { pointerLockedRef.current = pointerLocked; }, [pointerLocked]);
  useEffect(() => { tierRef.current = tier; }, [tier]);
  useEffect(() => { isTouchRef.current = isTouch; }, [isTouch]);
  useEffect(() => { deviceIdRef.current = sessionInfo?.deviceId || config.deviceId || ''; }, [sessionInfo?.deviceId, config.deviceId]);
  useEffect(() => { displaysRef.current = displays; }, [displays]);
  useEffect(() => { privacyEnabledRef.current = privacyEnabled; }, [privacyEnabled]);
  useEffect(() => { canControlRef.current = sessionInfo?.permissions?.control !== false && !config.viewOnly; }, [sessionInfo, config.viewOnly]);
  useEffect(() => {
    chatOpenRef.current = chatOpen;
    if (chatOpen) setUnreadChat(0);
  }, [chatOpen]);

  const notify = (msg) => {
    setToast(msg);
    setTimeout(() => setToast((cur) => (cur === msg ? '' : cur)), 2600);
  };

  const captureThumbnailNow = (force = false) => {
    const devId = deviceIdRef.current || config.deviceId;
    if (!devId || !canvasElRef.current) return;
    const now = Date.now();
    if (!force && now - lastThumbAtRef.current < 60000) return;
    const url = captureCanvasThumbnail(canvasElRef.current);
    if (url) {
      lastThumbAtRef.current = now;
      saveDeviceThumbnail(devId, url);
      onThumbnailSaved?.();
    }
  };

  const scheduleFramePaint = () => {
    if (framePaintRafRef.current) return;
    framePaintRafRef.current = window.requestAnimationFrame(() => {
      framePaintRafRef.current = 0;
      setFrameTick((n) => n + 1);
      if (!thumbTimerRef.current && Date.now() - lastThumbAtRef.current > 60000) {
        thumbTimerRef.current = window.setTimeout(() => {
          thumbTimerRef.current = 0;
          captureThumbnailNow(false);
        }, 120);
      }
    });
  };

  const requestKeyFrame = useCallback(() => {
    const now = Date.now();
    if (now - lastKeyReqAtRef.current < 900) return;
    lastKeyReqAtRef.current = now;
    transportRef.current?.sendJson({ type: MSG.SCREEN_CONFIG, forceKey: true });
  }, []);

  const handleZoomChange = useCallback((z) => {
    hiResRef.current = z > 1.8;
  }, []);

  const fallbackVideoCodec = (reason = 'timeout') => {
    if (chroma444Ref.current) {
      chroma444Ref.current = false;
      setChroma444(false);
      videoRef.current?.reset();
      transportRef.current?.sendJson({ type: MSG.SCREEN_CONFIG, chroma444: false, forceKey: true });
      armH264Watchdog();
      notify('当前环境不支持 4:4:4 解码，已切回 4:2:0 + 静止无损补强');
      return;
    }
    if (codecModeRef.current === 'hevc') {
      const next = (clientCapsRef.current.h264 && hostCapsRef.current.h264) ? 'h264' : 'jpeg';
      codecModeRef.current = next;
      setCodecMode(next);
      videoRef.current?.reset();
      transportRef.current?.sendJson({ type: MSG.SCREEN_CONFIG, codec: next });
      if (next === 'h264') armH264Watchdog();
      notify(next === 'h264' ? 'HEVC 无画面或解码失败，已切回 H.264' : 'HEVC 不可用，已切回 JPEG');
      return;
    }
    if (codecModeRef.current === 'h264') {
      codecModeRef.current = 'jpeg';
      setCodecMode('jpeg');
      videoRef.current?.reset();
      transportRef.current?.sendJson({ type: MSG.SCREEN_CONFIG, codec: 'jpeg' });
      notify(reason === 'error' ? 'H.264 解码失败，已自动切回 JPEG' : 'H.264 无画面，已自动切回 JPEG');
    }
  };

  const armH264Watchdog = () => {
    window.clearTimeout(h264WatchdogRef.current);
    const startDecoded = videoRef.current?.decoded || 0;
    h264WatchdogRef.current = window.setTimeout(() => {
      h264WatchdogRef.current = 0;
      if (codecModeRef.current !== 'h264' && codecModeRef.current !== 'hevc') return;
      if ((videoRef.current?.decoded || 0) > startDecoded) return;
      fallbackVideoCodec('timeout');
    }, 3500);
  };

  const maybeAutoCodec = () => {
    if (codecTouchedRef.current) return;
    if (!h264ReadyRef.current || !hostVideoRef.current) return;
    if (codecModeRef.current === 'h264' || codecModeRef.current === 'hevc') return;
    codecModeRef.current = 'h264';
    setCodecMode('h264');
    transportRef.current?.sendJson({ type: MSG.SCREEN_CONFIG, codec: 'h264' });
    armH264Watchdog();
  };

  useEffect(() => {
    let alive = true;
    H264Player.capabilities().then((caps) => {
      if (!alive) return;
      clientCapsRef.current = caps;
      setClientCaps(caps);
      if (videoRef.current) {
        if (caps.hevcCodec) videoRef.current.hevcCodec = caps.hevcCodec;
        if (caps.hevc444Codec) videoRef.current.hevc444Codec = caps.hevc444Codec;
      }
      const ok = Boolean(caps.h264);
      h264ReadyRef.current = ok;
      setH264Ready(ok);
      if (ok) maybeAutoCodec();
    });
    if (videoRef.current) {
      videoRef.current.onError = () => {
        fallbackVideoCodec('error');
      };
      videoRef.current.onNeedKeyFrame = () => {
        requestKeyFrame();
      };
    }
    return () => { alive = false; };
  }, []);

  // Runtime video stall watchdog: recovers if H.264/HEVC decoder gets stuck waiting
  // for an IDR or wedged mid-session (not just at initial startup).
  useEffect(() => {
    videoStallSinceRef.current = 0;
    if (connState !== 'connected') return undefined;
    const timer = window.setInterval(() => {
      if (codecModeRef.current !== 'h264' && codecModeRef.current !== 'hevc') {
        videoStallSinceRef.current = 0;
        return;
      }
      const player = videoRef.current;
      if (!player) return;
      const now = Date.now();
      const lastRx = lastVideoRxAtRef.current;
      if (!lastRx) {
        videoStallSinceRef.current = 0;
        return;
      }
      const lastDec = player.lastDecodedAt || 0;
      const receivingButNotDecoding = lastRx > lastDec && (now - lastRx < 4000);
      if (receivingButNotDecoding) {
        if (!videoStallSinceRef.current) {
          videoStallSinceRef.current = now;
          return;
        }
        const stallMs = now - videoStallSinceRef.current;
        if (stallMs >= 6500) {
          videoStallSinceRef.current = 0;
          player.reset();
          fallbackVideoCodec('timeout');
          return;
        }
        if (stallMs >= 2500) {
          requestKeyFrame();
        }
      } else {
        videoStallSinceRef.current = 0;
        if (player.waitingForKey && now - lastRx < 4000) {
          requestKeyFrame();
        }
      }
    }, 2000);
    return () => window.clearInterval(timer);
  }, [connState, requestKeyFrame]);

  const writeImageToLocalClipboard = async (base64, silent) => {
    try {
      const bin = atob(base64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
      const blob = new Blob([bytes], { type: 'image/png' });
      if (navigator.clipboard?.write && typeof ClipboardItem !== 'undefined') {
        await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
        if (!silent) notify('已把远端图片复制到本机剪贴板');
        return;
      }
    } catch {}
    if (!silent) notify('远端剪贴板是一张图片（当前环境无法写入本机剪贴板）');
  };

  useEffect(() => {
    const t = new RemoteTransport({
      onStatus: ({ status, detail, channel }) => {
        if (status === 'reconnecting') {
          setConnState('reconnecting');
          setReconnectMsg(detail || '正在自动重连...');
          onStateChange?.(tabId, { status: 'reconnecting', channel });
        } else if (status === 'connected') {
          setReconnectMsg('');
          setConnState('connected');
          onStateChange?.(tabId, { status: 'connected', channel });
        } else if (status === 'disconnected') {
          setReconnectMsg('');
          setConnState('disconnected');
          setErrorMsg(detail || '连接已断开');
          onStateChange?.(tabId, { status: 'disconnected' });
        }
      },
      onTelemetry: (stats) => {
        setTelemetry(stats);
        onStateChange?.(tabId, { rttMs: stats.rttMs, channel: stats.channel });
      },
      onChannelUpgrade: () => {},
      onVideoDiscontinuity: () => {
        videoRef.current?.reset();
        requestKeyFrame();
      },
      onAuthenticated: (authInfo, channel) => {
        setReconnectMsg('');
        setConnState('connected');
        setSessionInfo({ ...authInfo, channel });
        setDisplays(authInfo.displays || []);
        const targetDisplay = authInfo.displays?.some((d) => d.id === activeDisplayIdRef.current)
          ? activeDisplayIdRef.current
          : (authInfo.displays?.[0]?.id ?? 0);
        setActiveDisplayId(targetDisplay);
        setPrivacyEnabled(Boolean(authInfo.privacyEnabled));
        setErrorMsg('');
        setP2pFailed(false);
        hostVideoRef.current = Boolean(authInfo.videoEncoder);
        const hCaps = authInfo.videoCapabilities || {
          h264: Boolean(authInfo.videoEncoder),
          hevc: false,
          chroma444: false,
        };
        hostCapsRef.current = hCaps;
        setHostCaps(hCaps);
        setMatchDisplay(false);

        onStateChange?.(tabId, {
          status: 'connected',
          channel,
          title: config.alias || authInfo.deviceName || config.deviceId || '远程主机',
          deviceId: authInfo.deviceId,
          deviceName: authInfo.deviceName,
          mac: authInfo.mac || config.mac || '',
          platform: authInfo.platform,
          tunnelUrl: authInfo.tunnelUrl,
        });

        const resolvedMaxWidth = (rKey, vpW) => {
          if (rKey === 'fit_window') return vpW || 0;
          if (rKey === 'native') return 0;
          const found = RESOLUTION_OPTIONS.find((o) => o.key === rKey);
          return found && found.maxWidth > 0 ? found.maxWidth : 0;
        };
        const tierObj = QUALITY_TIER_MAP[normalizeQualityKey(qualityPresetRef.current)] || QUALITY_TIER_MAP.auto;
        const rKey = resolutionKeyRef.current;
        const fitWidth = (rKey === 'fit_window' && viewModeRef.current !== 'original')
          ? (viewportPhysicalRef.current.width || 0)
          : 0;
        const reqMaxW = resolvedMaxWidth(rKey, fitWidth);
        const reqFps = targetFpsRef.current || tierObj.fps;
        const customKbps = customBitrateKbpsRef.current || 0;
        const bypassCap = Boolean(
          tierObj.bypassChannelCap ||
          customKbps > 0 ||
          reqFps > 30 ||
          (!tierObj.auto && rKey !== 'fit_window' && (rKey === 'native' || reqMaxW >= 1920)),
        );
        if (authInfo.permissions?.view !== false) {
          t.sendJson({
            type: MSG.SCREEN_START,
            displayId: targetDisplay,
            allowDirty: true,
            separateCursor: true,
            codec: codecModeRef.current === 'hevc' ? 'hevc' : codecModeRef.current === 'h264' ? 'h264' : 'jpeg',
            chroma444: chroma444Ref.current,
            idleRefine: idleRefineRef.current,
            clientMaxWidth: fitWidth,
            maxWidth: reqMaxW,
            fps: reqFps,
            scale: 1.0,
            quality: tierObj.quality,
            auto: Boolean(tierObj.auto),
            targetKbps: customKbps > 0 ? customKbps : (tierObj.targetKbps || 0),
            bypassChannelCap: bypassCap,
          });
        }
        if (audioEnabledRef.current && authInfo.permissions?.audio !== false) {
          Promise.resolve(audioRef.current?.start?.())
            .then(() => RemoteAudioPlayer.supportedOpus())
            .then((opusOk) => {
              if (transportRef.current === t && !t.closed && audioEnabledRef.current) {
                t.sendJson({ type: MSG.AUDIO_START, codec: opusOk ? 'opus' : 'ima_adpcm' });
              }
            })
            .catch(() => {
              if (transportRef.current === t && !t.closed && audioEnabledRef.current) {
                t.sendJson({ type: MSG.AUDIO_START });
              }
            });
        }
        if (clipSyncRef.current && authInfo.permissions?.control !== false && !config.viewOnly) {
          t.sendJson({ type: MSG.CLIPBOARD_WATCH, enabled: true });
        }
        if (config.viewOnly) {
          notify('已进入只读观看模式（键鼠控制已禁用）');
        }
        maybeAutoCodec();
        setAuthSeq((n) => n + 1);
      },
      onScreenFrame: (meta, jpegBytes) => {
        const carryCursorShape = (dropped, target) => {
          if (!Array.isArray(dropped) || dropped.length === 0 || !target || target.meta?.cursorShape?.png) return;
          for (let i = dropped.length - 1; i >= 0; i -= 1) {
            const shape = dropped[i]?.meta?.cursorShape;
            if (shape?.png) {
              target.meta = { ...target.meta, cursorShape: shape };
              break;
            }
          }
        };
        if (meta?.video || meta?.unchanged) {
          if (latestFrameRef.current && !meta?.cursorShape && !isTouchRef.current && tierRef.current === 'desktop' && !pointerLockedRef.current && canControlRef.current) {
            return;
          }
          const item = { meta, jpegBytes: null };
          if (!latestFrameRef.current) latestFrameRef.current = item;
          frameQueueRef.current.push(item);
          if (frameQueueRef.current.length > 24) {
            const dropped = frameQueueRef.current.splice(0, frameQueueRef.current.length - 24);
            carryCursorShape(dropped, frameQueueRef.current[0]);
          }
          scheduleFramePaint();
          return;
        }
        const frame = { meta, jpegBytes };
        latestFrameRef.current = frame;
        if (!meta?.dirty) {
          const dropped = frameQueueRef.current;
          carryCursorShape(dropped, frame);
          frameQueueRef.current = [frame];
        } else {
          frameQueueRef.current.push(frame);
          if (frameQueueRef.current.length > 48) {
            const dropped = frameQueueRef.current.splice(0, frameQueueRef.current.length - 48);
            carryCursorShape(dropped, frameQueueRef.current[0]);
            if (!resyncTimerRef.current) {
              resyncTimerRef.current = window.setTimeout(() => {
                resyncTimerRef.current = 0;
                transportRef.current?.sendJson({ type: MSG.SCREEN_CONFIG, forceKey: true });
              }, 500);
            }
          }
        }
        scheduleFramePaint();
      },
      onAudioFrame: (meta, pcmBytes) => audioRef.current?.pushPcm16(meta, pcmBytes),
      onVideoFrame: (meta, data) => {
        lastVideoRxAtRef.current = Date.now();
        videoRef.current?.push(meta, data);
      },
      onPtyOutput: (id, payload) => {
        const text = utf8Decoder.current.decode(payload, { stream: true });
        ptyEventsRef.current.push({ kind: 'output', id, text });
        setPtyTick((n) => n + 1);
      },
      onFileDownloadChunk: (meta, payload) => {
        const { transferId, fileName, done } = meta;
        if (String(transferId || '').startsWith('dual-')) {
          fsEventsRef.current.push({ kind: 'download_chunk', meta, payload });
          setFsTick((n) => n + 1);
          return;
        }
        let rec = downloadsRef.current.get(transferId);
        if (!rec) {
          rec = { fileName: fileName || 'download.bin', chunks: [] };
          downloadsRef.current.set(transferId, rec);
        }
        if (payload.byteLength > 0) rec.chunks.push(new Uint8Array(payload));
        if (done) {
          downloadsRef.current.delete(transferId);
          const blob = new Blob(rec.chunks);
          const url = URL.createObjectURL(blob);
          const a = document.createElement('a');
          a.href = url;
          a.download = rec.fileName;
          a.click();
          window.setTimeout(() => URL.revokeObjectURL(url), 1000);
          notify(`已下载: ${rec.fileName}`);
        }
      },
      onMessage: (msg) => {
        if (msg.type === MSG.DISPLAYS_INFO) {
          setDisplays(msg.displays || []);
        } else if (msg.type === MSG.WINDOWS_INFO) {
          setRemoteWindows(Array.isArray(msg.windows) ? msg.windows : []);
        } else if (msg.type === MSG.DISPLAY_MODE) {
          if (msg.ok) {
            const restored = Boolean(msg.restored);
            setMatchDisplay(!restored);
            notify(restored ? '已恢复远端显示器原始分辨率' : `远端已切换为 ${msg.width}×${msg.height}`);
          } else if (msg.error) {
            notify(`分辨率适配失败: ${msg.error}`);
          }
        } else if (msg.type === MSG.SCREEN_CONFIG && msg.streamState) {
          setStreamState(msg.streamState);
        } else if (msg.type === MSG.SCREEN_CONFIG && msg.videoError) {
          hostVideoRef.current = false;
          chroma444Ref.current = false;
          setChroma444(false);
          codecModeRef.current = 'jpeg';
          setCodecMode('jpeg');
          setStreamState(null);
          notify('视频编码器不可用，已切换为 JPEG');
        } else if (msg.type === MSG.PRIVACY_SET) {
          if (msg.ok === false) {
            setPrivacyEnabled(Boolean(msg.enabled));
            notify(`防窥黑屏切换失败: ${msg.error || '远端未响应'}`);
          } else {
            const on = Boolean(msg.enabled);
            setPrivacyEnabled(on);
            notify(on ? '已开启远端防窥黑屏' : '已关闭远端防窥黑屏');
          }
        } else if (msg.type === MSG.PTY_OPENED) {
          ptyEventsRef.current.push({ kind: 'opened', id: msg.id, mode: msg.mode });
          setPtyTick((n) => n + 1);
        } else if (msg.type === MSG.PTY_EXIT) {
          ptyEventsRef.current.push({ kind: 'exit', id: msg.id, code: msg.code });
          setPtyTick((n) => n + 1);
        } else if (msg.type === MSG.FS_RESULT || msg.type === MSG.FS_ERROR) {
          if (msg.op === 'roots' && Array.isArray(msg.roots)) {
            fsRootsRef.current = msg.roots;
            dropRootsWaitersRef.current.splice(0).forEach((fn) => fn(msg.roots));
          }
          if ((msg.op === 'upload_ack' || msg.op === 'upload_done') && msg.transferId && dropUploadAckRef.current.has(msg.transferId)) {
            const resolve = dropUploadAckRef.current.get(msg.transferId);
            dropUploadAckRef.current.delete(msg.transferId);
            resolve(msg);
          }
          if (msg.type === MSG.FS_ERROR && dropUploadAckRef.current.size > 0) {
            const pending = [...dropUploadAckRef.current.values()];
            dropUploadAckRef.current.clear();
            for (const resolve of pending) resolve({ ok: false, error: msg.error || '远端写入失败' });
          }
          if (!(typeof msg.transferId === 'string' && msg.transferId.startsWith('drop-'))) {
            fsEventsRef.current.push(msg);
            setFsTick((n) => n + 1);
          }
        } else if (msg.type === MSG.CLIPBOARD_DATA) {
          if (msg.watch) return;
          const text = msg.text || '';
          if (msg.imageBase64) {
            void writeImageToLocalClipboard(msg.imageBase64, Boolean(msg.auto));
            return;
          }
          if (text) {
            const capClip = typeof window !== 'undefined' ? window.Capacitor?.Plugins?.Clipboard : null;
            if (navigator.clipboard?.writeText) {
              navigator.clipboard.writeText(text).catch(() => {
                capClip?.write?.({ string: text }).catch(() => {});
              });
              if (!msg.auto) notify('已拉取远端剪贴板到本地');
              return;
            }
            if (capClip?.write) {
              capClip.write({ string: text }).then(() => {
                if (!msg.auto) notify('已拉取远端剪贴板到本地');
              }).catch(() => {
                if (!msg.auto) notify(`远端剪贴板: ${text.slice(0, 40)}`);
              });
              return;
            }
          }
          if (!msg.auto) notify(text ? `远端剪贴板: ${text.slice(0, 40)}` : '远端剪贴板为空');
        } else if (msg.type === MSG.CHAT_MESSAGE) {
          const item = {
            id: msg.id || `c-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
            text: msg.text || '',
            sender: msg.sender || '对方',
            mine: msg.from !== 'host',
            ts: msg.ts || Date.now(),
          };
          setChatMessages((prev) => {
            if (prev.some((x) => x.id === item.id)) return prev;
            return [...prev.slice(-199), item];
          });
          if (!chatOpenRef.current && msg.from === 'host') {
            setUnreadChat((n) => n + 1);
            notify(`新消息: ${item.text.slice(0, 32)}`);
          }
        }
      },
    });
    transportRef.current = t;
    setTransportInst(t);

    t.connect({
      mode: config.mode || 'auto',
      serverUrl: config.serverUrl || '',
      deviceId: config.deviceId || '',
      pin: config.pin,
      fallbackUrl: config.fallbackUrl || '',
      lanCandidates: config.lanCandidates || [],
      tunnelUrl: config.tunnelUrl || '',
      relayUrl: config.relayUrl || '',
      allowRelayFallback: allowRelayOnceRef.current,
    }).catch((err) => {
      setConnState('disconnected');
      setP2pFailed(err?.code === 'P2P_FAILED');
      setErrorMsg(err?.message || '连接失败');
      onStateChange?.(tabId, { status: 'disconnected' });
    });

    return () => {
      if (resyncTimerRef.current) {
        window.clearTimeout(resyncTimerRef.current);
        resyncTimerRef.current = 0;
      }
      if (thumbTimerRef.current) {
        window.clearTimeout(thumbTimerRef.current);
        thumbTimerRef.current = 0;
      }
      if (h264WatchdogRef.current) {
        window.clearTimeout(h264WatchdogRef.current);
        h264WatchdogRef.current = 0;
      }
      if (framePaintRafRef.current) {
        window.cancelAnimationFrame(framePaintRafRef.current);
        framePaintRafRef.current = 0;
      }
      dropUploadCancelRef.current = true;
      for (const resolveFn of dropUploadAckRef.current.values()) {
        try { resolveFn({ ok: false, error: '会话已关闭' }); } catch {}
      }
      dropUploadAckRef.current.clear();
      for (const resolveFn of dropRootsWaitersRef.current.splice(0)) {
        try { resolveFn([]); } catch {}
      }
      downloadsRef.current.clear();
      frameQueueRef.current = [];
      captureThumbnailNow(true);
      try {
        if (recorderRef.current && recorderRef.current.state !== 'inactive') {
          recorderRef.current.stop();
        }
      } catch {}
      t.disconnect(true);
      if (transportRef.current === t) {
        transportRef.current = null;
        setTransportInst(null);
      }
      audioRef.current?.destroy();
      videoRef.current?.reset();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reconnectNonce]);

  useEffect(() => {
    const onFsChange = () => {
      setIsFullscreen(Boolean(document.fullscreenElement));
    };
    document.addEventListener('fullscreenchange', onFsChange);
    return () => document.removeEventListener('fullscreenchange', onFsChange);
  }, []);

  useEffect(() => {
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible' && transportRef.current?.activeChannel) {
        if (typeof performance !== 'undefined') {
          transportRef.current.lastRxAt = performance.now();
        }
        transportRef.current.sendJson({ type: MSG.SCREEN_CONFIG, forceKey: true });
      }
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => document.removeEventListener('visibilitychange', onVisibilityChange);
  }, []);

  // Advertised local control shortcuts (documented in Settings -> 键盘)
  useEffect(() => {
    if (!isActiveTab || connState !== 'connected') return undefined;
    const onKeyDown = (e) => {
      if (e.repeat) return;
      const target = e.target;
      if (target && typeof target.closest === 'function') {
        if (target.closest('.xterm, .chat-panel, .modal-card, .file-panel')) return;
      }
      const code = e.code || '';
      const key = e.key || '';

      // Ctrl+\ : toggle HUD pin / visibility
      if (e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey && (code === 'Backslash' || key === '\\')) {
        e.preventDefault();
        e.stopPropagation();
        setHudPinned((v) => !v);
        return;
      }

      if (!e.ctrlKey || !e.altKey || e.metaKey) return;

      // Ctrl+Alt+Enter : toggle pointer lock
      if (code === 'Enter' || key === 'Enter') {
        e.preventDefault();
        e.stopPropagation();
        if (canControlRef.current) setPointerLockTrigger((n) => n + 1);
        return;
      }
      // Ctrl+Alt+F : toggle fullscreen
      if (code === 'KeyF' || key === 'f' || key === 'F') {
        e.preventDefault();
        e.stopPropagation();
        const el = stageShellRef.current;
        if (!el) return;
        if (document.fullscreenElement) document.exitFullscreen?.().catch(() => {});
        else el.requestFullscreen?.().catch(() => {});
        return;
      }
      // Ctrl+Alt+ArrowLeft / ArrowRight : switch display
      if (code === 'ArrowLeft' || code === 'ArrowRight') {
        const list = displaysRef.current || [];
        if (list.length <= 1) return;
        e.preventDefault();
        e.stopPropagation();
        const curIdx = Math.max(0, list.findIndex((d) => d.id === activeDisplayIdRef.current));
        const delta = code === 'ArrowLeft' ? -1 : 1;
        const nextDisp = list[(curIdx + delta + list.length) % list.length];
        if (nextDisp) {
          setActiveDisplayId(nextDisp.id);
          setActiveWindowId(0);
          transportRef.current?.sendJson({ type: MSG.SCREEN_CONFIG, displayId: nextDisp.id, windowId: 0 });
        }
        return;
      }
      // Ctrl+Alt+P : toggle privacy screen
      if (code === 'KeyP' || key === 'p' || key === 'P') {
        e.preventDefault();
        e.stopPropagation();
        if (!canControlRef.current) return;
        const next = !privacyEnabledRef.current;
        transportRef.current?.sendJson({ type: MSG.PRIVACY_SET, enabled: next });
        setPrivacyEnabled(next);
        return;
      }
      // Ctrl+Alt+Delete : send CAD hotkey
      if (code === 'Delete' || key === 'Delete') {
        e.preventDefault();
        e.stopPropagation();
        if (!canControlRef.current) return;
        transportRef.current?.sendJson({
          type: MSG.INPUT_KEY,
          action: 'tap',
          vk: 0x2e,
          ctrl: true,
          alt: true,
          shift: false,
          meta: false,
        });
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [isActiveTab, connState]);

  const handleToggleAudio = async () => {
    if (!audioRef.current) audioRef.current = new RemoteAudioPlayer();
    if (!audioEnabled) {
      const ok = await audioRef.current.start();
      if (!ok) { notify('当前环境不支持音频播放'); return; }
      const opusOk = await RemoteAudioPlayer.supportedOpus();
      transportRef.current?.sendJson({ type: MSG.AUDIO_START, codec: opusOk ? 'opus' : 'ima_adpcm' });
      setAudioEnabled(true);
    } else {
      audioRef.current.stop();
      transportRef.current?.sendJson({ type: MSG.AUDIO_STOP });
      setAudioEnabled(false);
    }
  };

  const handleDropFiles = async (fileList) => {
    const t = transportRef.current;
    if (!t || !fileList?.length) return;
    let roots = fsRootsRef.current;
    if (!roots || roots.length === 0) {
      roots = await new Promise((resolve) => {
        const timer = setTimeout(() => resolve([]), 4000);
        dropRootsWaitersRef.current.push((r) => { clearTimeout(timer); resolve(r); });
        t.sendJson({ type: MSG.FS_ROOTS, reqId: `drop-${Date.now()}` });
      });
    }
    const targetDir = (roots.find((r) => /desktop|桌面/i.test(r.name || '')) || roots[0])?.path;
    if (!targetDir) { notify('未能获取远端目标目录'); return; }

    const CHUNK = 256 * 1024;
    const filesArr = Array.from(fileList);
    dropUploadCancelRef.current = false;
    try {
      for (let idx = 0; idx < filesArr.length; idx += 1) {
        if (dropUploadCancelRef.current) break;
        const file = filesArr[idx];
        const transferId = `drop-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
        setDropUploadProgress({ fileName: file.name, sent: 0, total: file.size, index: idx + 1, count: filesArr.length });
        const ackPromise = new Promise((resolve) => {
          dropUploadAckRef.current.set(transferId, resolve);
          setTimeout(() => {
            if (dropUploadAckRef.current.has(transferId)) {
              dropUploadAckRef.current.delete(transferId);
              resolve(null);
            }
          }, 5000);
        });
        t.sendJson({ type: MSG.FS_UPLOAD_START, transferId, dirPath: targetDir, fileName: file.name, total: file.size, offset: 0 });
        const ack = await ackPromise;
        if (!ack || ack.ok === false) {
          notify(`上传 ${file.name} 失败: ${ack?.error || '远端未响应确认'}`);
          continue;
        }
        let offset = Number.isFinite(ack.offset) ? ack.offset : 0;
        let doneTimer = null;
        const donePromise = new Promise((resolve) => {
          dropUploadAckRef.current.set(transferId, (res) => {
            clearTimeout(doneTimer);
            resolve(res);
          });
        });
        while (offset < file.size || file.size === 0) {
          if (dropUploadCancelRef.current) {
            t.sendBinary(FRAME_KIND.FILE_UP, { transferId, cancel: true }, new Uint8Array(0));
            dropUploadAckRef.current.delete(transferId);
            return;
          }
          const buf = new Uint8Array(await file.slice(offset, offset + CHUNK).arrayBuffer());
          offset += buf.byteLength;
          const done = offset >= file.size;
          const sent = t.sendBinary(FRAME_KIND.FILE_UP, { transferId, done }, buf);
          if (!sent) {
            dropUploadAckRef.current.delete(transferId);
            throw new Error(`上传 ${file.name} 中断：连接已断开`);
          }
          setDropUploadProgress({ fileName: file.name, sent: offset, total: file.size, index: idx + 1, count: filesArr.length });
          if (done) break;
          while (t.bufferedAmount() > 4 * 1024 * 1024 && !dropUploadCancelRef.current) {
            await new Promise((r) => setTimeout(r, 8));
          }
        }
        const doneRes = await Promise.race([
          donePromise,
          new Promise((r) => {
            doneTimer = setTimeout(() => {
              dropUploadAckRef.current.delete(transferId);
              r(null);
            }, 15000);
          }),
        ]);
        clearTimeout(doneTimer);
        if (!doneRes || doneRes.ok === false) {
          notify(`上传 ${file.name} 失败: ${doneRes?.error || '远端确认超时'}`);
          continue;
        }
        notify(`已上传 ${file.name}`);
      }
    } finally {
      setDropUploadProgress(null);
    }
  };

  const handleSyncClipboard = async () => {
    try {
      if (navigator.clipboard?.readText) {
        const local = await navigator.clipboard.readText();
        if (local) {
          transportRef.current?.sendJson({ type: MSG.CLIPBOARD_SET, text: local });
          notify('已推送剪贴板到远端');
          return;
        }
      }
    } catch {}
    try {
      const capClip = typeof window !== 'undefined' ? window.Capacitor?.Plugins?.Clipboard : null;
      if (capClip?.read) {
        const res = await capClip.read();
        const local = typeof res?.value === 'string' ? res.value : '';
        if (local) {
          transportRef.current?.sendJson({ type: MSG.CLIPBOARD_SET, text: local });
          notify('已推送剪贴板到远端');
          return;
        }
      }
    } catch {}
    transportRef.current?.sendJson({ type: MSG.CLIPBOARD_GET });
  };

  const handleScreenshot = () => {
    const canvas = canvasElRef.current;
    if (!canvas || !canvas.width) {
      notify('当前暂无画面可截图');
      return;
    }
    try {
      const a = document.createElement('a');
      a.href = canvas.toDataURL('image/png');
      a.download = `RemoteDeck-${sessionInfo?.deviceId || 'screen'}-${Date.now()}.png`;
      a.click();
      captureThumbnailNow(true);
      notify('已保存 PNG 截图');
    } catch {
      notify('截图生成失败');
    }
  };

  const handleToggleRecord = () => {
    if (recorderRef.current && recorderRef.current.state !== 'inactive') {
      try {
        recorderRef.current.stop();
      } catch {
        setRecording(false);
      }
      return;
    }
    const canvas = canvasElRef.current;
    if (!canvas || !canvas.width || typeof canvas.captureStream !== 'function' || typeof MediaRecorder === 'undefined') {
      notify('当前环境或画面暂不支持本地录屏');
      return;
    }
    try {
      const stream = canvas.captureStream(30);
      const mimeType = MediaRecorder.isTypeSupported('video/webm;codecs=vp9')
        ? 'video/webm;codecs=vp9'
        : MediaRecorder.isTypeSupported('video/webm')
          ? 'video/webm'
          : '';
      const recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
      recordedChunksRef.current = [];
      recorder.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) recordedChunksRef.current.push(ev.data);
      };
      recorder.onstop = () => {
        recorderRef.current = null;
        setRecording(false);
        for (const track of stream.getTracks()) track.stop();
        const chunks = recordedChunksRef.current.splice(0);
        if (chunks.length > 0) {
          const blob = new Blob(chunks, { type: mimeType || 'video/webm' });
          const url = URL.createObjectURL(blob);
          const a = document.createElement('a');
          a.href = url;
          a.download = `RemoteDeck-${sessionInfo?.deviceId || 'record'}-${Date.now()}.webm`;
          a.click();
          window.setTimeout(() => URL.revokeObjectURL(url), 1000);
          notify('已保存本地录屏 (.webm)');
        }
      };
      recorderRef.current = recorder;
      recorder.start(1000);
      setRecording(true);
      notify('开始录制远程画面');
    } catch {
      setRecording(false);
      notify('启动录屏失败');
    }
  };

  const handleSendChat = (text) => {
    const id = `chat-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    transportRef.current?.sendJson({ type: MSG.CHAT_SEND, id, sender: '控制端', text, ts: Date.now() });
    setChatMessages((prev) => [...prev.slice(-199), { id, text, sender: '控制端', mine: true, ts: Date.now() }]);
  };

  const handleViewportSize = useCallback((vp) => {
    if (!vp) return;
    const prevW = viewportPhysicalRef.current.width;
    const prevH = viewportPhysicalRef.current.height;
    viewportPhysicalRef.current = { width: vp.physicalWidth || 0, height: vp.physicalHeight || 0 };
    // Keep full native stream crisp at any window size; only resend when user
    // explicitly selected "适应窗口" transmission scaling.
    if (resolutionKeyRef.current !== 'fit_window' || viewModeRef.current === 'original') return;
    if (Math.abs((vp.physicalWidth || 0) - prevW) >= 48 || Math.abs((vp.physicalHeight || 0) - prevH) >= 48) {
      if (!transportRef.current) return;
      transportRef.current.sendJson({
        type: MSG.SCREEN_CONFIG,
        clientMaxWidth: vp.physicalWidth || 0,
        maxWidth: vp.physicalWidth || 0,
      });
    }
  }, []);

  const persistPrefs = (override = {}) => {
    saveStreamPrefs({
      qualityKey: override.qualityKey ?? qualityPresetRef.current,
      resolutionKey: override.resolutionKey ?? resolutionKeyRef.current,
      fps: override.fps ?? targetFpsRef.current,
      customBitrateKbps: override.customBitrateKbps ?? customBitrateKbpsRef.current,
      idleRefine: override.idleRefine ?? idleRefineRef.current,
      sharpenLevel: override.sharpenLevel ?? sharpenLevelRef.current,
      chroma444: override.chroma444 ?? chroma444Ref.current,
    });
  };

  const resolveMaxWidthForKey = (rKey, vpWidth) => {
    if (rKey === 'fit_window') return vpWidth || 0;
    if (rKey === 'native') return 0;
    const found = RESOLUTION_OPTIONS.find((o) => o.key === rKey);
    return found && found.maxWidth > 0 ? found.maxWidth : 0;
  };

  const applyStreamConfig = (patch = {}, { forceKey = true, resetVideo = false } = {}) => {
    const qKey = normalizeQualityKey(patch.qualityKey ?? qualityPresetRef.current);
    const tierObj = QUALITY_TIER_MAP[qKey] || QUALITY_TIER_MAP.auto;
    const rKey = patch.resolutionKey ?? resolutionKeyRef.current;
    const nextFps = patch.fps ?? targetFpsRef.current;
    const nextKbps = patch.customBitrateKbps !== undefined ? patch.customBitrateKbps : customBitrateKbpsRef.current;
    const nextIdle = patch.idleRefine !== undefined ? patch.idleRefine : idleRefineRef.current;
    const nextChroma = patch.chroma444 !== undefined ? patch.chroma444 : chroma444Ref.current;
    const nextCodec = patch.codec ?? codecModeRef.current;
    const nextSharpen = patch.sharpenLevel ?? sharpenLevelRef.current;

    if (patch.qualityKey !== undefined) {
      qualityPresetRef.current = qKey;
      setQualityPreset(qKey);
    }
    if (patch.resolutionKey !== undefined) {
      resolutionKeyRef.current = rKey;
      setResolutionKey(rKey);
    }
    if (patch.fps !== undefined) {
      targetFpsRef.current = nextFps;
      setTargetFps(nextFps);
    }
    if (patch.customBitrateKbps !== undefined) {
      customBitrateKbpsRef.current = nextKbps;
      setCustomBitrateKbps(nextKbps);
    }
    if (patch.idleRefine !== undefined) {
      idleRefineRef.current = nextIdle;
      setIdleRefine(nextIdle);
    }
    if (patch.chroma444 !== undefined) {
      chroma444Ref.current = nextChroma;
      setChroma444(nextChroma);
    }
    if (patch.sharpenLevel !== undefined) {
      sharpenLevelRef.current = nextSharpen;
      setSharpenLevel(nextSharpen);
    }

    persistPrefs({
      qualityKey: qKey,
      resolutionKey: rKey,
      fps: nextFps,
      customBitrateKbps: nextKbps,
      idleRefine: nextIdle,
      sharpenLevel: nextSharpen,
      chroma444: nextChroma,
    });

    const isVideo = nextCodec === 'h264' || nextCodec === 'hevc';
    if (resetVideo && isVideo) {
      videoRef.current?.reset();
      armH264Watchdog();
    }

    const vpWidth = (rKey === 'fit_window' && viewModeRef.current !== 'original')
      ? (viewportPhysicalRef.current.width || 0)
      : 0;
    const maxWidth = resolveMaxWidthForKey(rKey, vpWidth);
    const bypassCap = Boolean(
      tierObj.bypassChannelCap ||
      nextKbps > 0 ||
      nextFps > 30 ||
      (!tierObj.auto && rKey !== 'fit_window' && (rKey === 'native' || maxWidth >= 1920)),
    );

    transportRef.current?.sendJson({
      type: MSG.SCREEN_CONFIG,
      fps: nextFps,
      scale: 1.0,
      quality: tierObj.quality,
      auto: Boolean(tierObj.auto),
      maxWidth,
      clientMaxWidth: vpWidth,
      targetKbps: nextKbps > 0 ? nextKbps : (tierObj.targetKbps || 0),
      bypassChannelCap: bypassCap,
      idleRefine: Boolean(nextIdle),
      chroma444: Boolean(nextChroma),
      codec: nextCodec,
      forceKey,
    });
  };

  const handleSetRemoteDisplayMode = (width, height) => {
    const t = transportRef.current;
    if (!t) return;
    if (!width || !height) {
      t.sendJson({
        type: MSG.DISPLAY_MODE,
        displayId: activeDisplayIdRef.current,
        restore: true,
      });
      notify('正在恢复远端显示器原始分辨率...');
    } else {
      t.sendJson({
        type: MSG.DISPLAY_MODE,
        displayId: activeDisplayIdRef.current,
        width,
        height,
      });
      notify(`正在切换远端分辨率 (${width}×${height})...`);
    }
  };

  const handleApplyScene = (sceneKey) => {
    const scene = SCENE_PRESETS.find((s) => s.key === sceneKey);
    if (!scene) return;
    let nextCodec = codecModeRef.current;
    let next444 = false;
    if (nextCodec === 'jpeg') {
      if ((scene.key === 'office' || scene.key === 'original') && clientCapsRef.current.hevc && hostCapsRef.current.hevc) {
        codecTouchedRef.current = true;
        nextCodec = 'hevc';
        codecModeRef.current = 'hevc';
        setCodecMode('hevc');
      } else if (h264ReadyRef.current && hostCapsRef.current.h264) {
        nextCodec = 'h264';
        codecModeRef.current = 'h264';
        setCodecMode('h264');
      }
    }
    if (scene.prefer444) {
      if (clientCapsRef.current.hevc_444 && hostCapsRef.current.hevc) {
        codecTouchedRef.current = true;
        nextCodec = 'hevc';
        codecModeRef.current = 'hevc';
        setCodecMode('hevc');
        next444 = true;
      } else if (clientCapsRef.current.h264_444 && hostCapsRef.current.chroma444 && nextCodec !== 'jpeg') {
        nextCodec = 'h264';
        codecModeRef.current = 'h264';
        setCodecMode('h264');
        next444 = true;
      }
    }
    applyStreamConfig(
      {
        qualityKey: scene.qualityKey,
        resolutionKey: scene.resolutionKey,
        fps: scene.fps,
        customBitrateKbps: scene.customBitrateKbps,
        idleRefine: scene.idleRefine,
        sharpenLevel: scene.sharpenLevel,
        chroma444: next444,
        codec: nextCodec,
      },
      { forceKey: true, resetVideo: nextCodec === 'h264' || nextCodec === 'hevc' },
    );
    notify(`已应用方案: ${scene.label}`);
  };

  const handleToggleMatchDisplay = () => {
    const t = transportRef.current;
    if (!t) return;
    if (!matchDisplay) {
      const dpr = window.devicePixelRatio || 1;
      const screenW = Math.round((window.screen?.width || 1920) * dpr);
      const screenH = Math.round((window.screen?.height || 1080) * dpr);
      const vpW = viewportPhysicalRef.current.width;
      const vpH = viewportPhysicalRef.current.height;
      const targetW = document.fullscreenElement || vpW < 640 ? screenW : Math.max(800, Math.min(screenW, vpW));
      const targetH = document.fullscreenElement || vpH < 480 ? screenH : Math.max(600, Math.min(screenH, vpH));
      t.sendJson({
        type: MSG.DISPLAY_MODE,
        displayId: activeDisplayIdRef.current,
        width: targetW,
        height: targetH,
      });
      notify(`正在适配远端分辨率 (${targetW}×${targetH})...`);
    } else {
      t.sendJson({
        type: MSG.DISPLAY_MODE,
        displayId: activeDisplayIdRef.current,
        restore: true,
      });
    }
  };

  const permissions = sessionInfo?.permissions || { view: true, control: true, terminal: true, files: true, audio: true };
  const effectiveTab = activeTab === 'split' && tier !== 'desktop' ? 'screen' : activeTab;

  useEffect(() => {
    if (effectiveTab === 'files') {
      setFilesOpened(true);
    }
    if (effectiveTab === 'terminal' || effectiveTab === 'split') {
      setTerminalOpened(true);
    }
  }, [effectiveTab]);

  return (
    <div ref={stageShellRef} className={`session-workspace ${isActiveTab ? '' : 'hidden'}`}>
      <SessionToolbar
        tier={tier}
        pinned={hudPinned && !isFullscreen}
        onTogglePin={() => setHudPinned((v) => !v)}
        sessionInfo={sessionInfo}
        telemetry={telemetry}
        activeTab={effectiveTab}
        onChangeTab={setActiveTab}
        displays={displays}
        activeDisplayId={activeDisplayId}
        onChangeDisplay={(id) => {
          setActiveDisplayId(id);
          setActiveWindowId(0);
          transportRef.current?.sendJson({ type: MSG.SCREEN_CONFIG, displayId: id, windowId: 0 });
        }}
        windows={remoteWindows}
        activeWindowId={activeWindowId}
        onRefreshWindows={() => {
          transportRef.current?.sendJson({ type: MSG.SCREEN_WINDOWS });
        }}
        onChangeWindow={(winId) => {
          const next = Number(winId) || 0;
          setActiveWindowId(next);
          transportRef.current?.sendJson({ type: MSG.SCREEN_CONFIG, windowId: next });
        }}
        viewMode={viewMode}
        onChangeViewMode={(nextMode) => {
          viewModeRef.current = nextMode;
          setViewMode(nextMode);
          const fitW = (resolutionKeyRef.current === 'fit_window' && nextMode !== 'original')
            ? (viewportPhysicalRef.current.width || 0)
            : 0;
          const rKey = resolutionKeyRef.current;
          const nextMaxW = nextMode === 'original'
            ? 0
            : (rKey === 'fit_window' ? fitW : resolveMaxWidthForKey(rKey, fitW));
          transportRef.current?.sendJson({
            type: MSG.SCREEN_CONFIG,
            clientMaxWidth: fitW,
            maxWidth: nextMaxW,
          });
        }}
        qualityPreset={qualityPreset}
        onChangeQuality={(k) => {
          const norm = normalizeQualityKey(k);
          const tierObj = QUALITY_TIER_MAP[norm] || QUALITY_TIER_MAP.auto;
          applyStreamConfig(
            {
              qualityKey: norm,
              fps: tierObj.fps,
              customBitrateKbps: 0,
              idleRefine: tierObj.idleRefine,
            },
            { forceKey: true, resetVideo: codecModeRef.current === 'h264' || codecModeRef.current === 'hevc' },
          );
        }}
        resolutionKey={resolutionKey}
        onChangeResolution={(rKey) => {
          applyStreamConfig(
            { resolutionKey: rKey },
            { forceKey: true, resetVideo: codecModeRef.current === 'h264' || codecModeRef.current === 'hevc' },
          );
        }}
        targetFps={targetFps}
        onChangeFps={(fps) => {
          applyStreamConfig(
            { fps },
            { forceKey: true, resetVideo: codecModeRef.current === 'h264' || codecModeRef.current === 'hevc' },
          );
        }}
        customBitrateKbps={customBitrateKbps}
        onChangeBitrate={(kbps) => {
          applyStreamConfig({ customBitrateKbps: kbps }, { forceKey: true, resetVideo: false });
        }}
        onApplyScene={handleApplyScene}
        streamState={streamState}
        codecMode={codecMode}
        h264Ready={h264Ready}
        clientCaps={clientCaps}
        hostCaps={hostCaps}
        onChangeCodec={(next) => {
          codecTouchedRef.current = true;
          let m = 'jpeg';
          if (next === 'hevc' && clientCapsRef.current.hevc && hostCapsRef.current.hevc) {
            m = 'hevc';
          } else if (next === 'h264' && clientCapsRef.current.h264) {
            m = 'h264';
          }
          if (m !== 'jpeg') armH264Watchdog();
          else setStreamState(null);
          codecModeRef.current = m;
          setCodecMode(m);
          videoRef.current?.reset();
          transportRef.current?.sendJson({ type: MSG.SCREEN_CONFIG, codec: m });
        }}
        chroma444={chroma444}
        onToggleChroma444={() => {
          const next = !chroma444;
          if (next && clientCapsRef.current.hevc_444 && hostCapsRef.current.hevc) {
            codecTouchedRef.current = true;
            codecModeRef.current = 'hevc';
            setCodecMode('hevc');
            applyStreamConfig({ chroma444: true, codec: 'hevc' }, { forceKey: true, resetVideo: true });
            notify('已开启真彩 4:4:4 (HEVC 全色度)');
            return;
          }
          applyStreamConfig(
            { chroma444: next },
            { forceKey: true, resetVideo: codecModeRef.current !== 'jpeg' },
          );
        }}
        idleRefine={idleRefine}
        onToggleIdleRefine={() => {
          applyStreamConfig({ idleRefine: !idleRefine }, { forceKey: false, resetVideo: false });
        }}
        sharpenLevel={sharpenLevel}
        onChangeSharpenLevel={(lvl) => {
          sharpenLevelRef.current = lvl;
          setSharpenLevel(lvl);
          persistPrefs({ sharpenLevel: lvl });
        }}
        matchDisplay={matchDisplay}
        onToggleMatchDisplay={handleToggleMatchDisplay}
        onSetRemoteDisplayMode={handleSetRemoteDisplayMode}
        audioEnabled={audioEnabled}
        onToggleAudio={handleToggleAudio}
        privacyEnabled={privacyEnabled}
        onTogglePrivacy={() => {
          const next = !privacyEnabled;
          transportRef.current?.sendJson({ type: MSG.PRIVACY_SET, enabled: next });
          setPrivacyEnabled(next);
        }}
        clipSync={clipSync}
        onToggleClipSync={() => {
          const next = !clipSync;
          setClipSync(next);
          transportRef.current?.sendJson({ type: MSG.CLIPBOARD_WATCH, enabled: next });
        }}
        onSyncClipboard={handleSyncClipboard}
        pointerLocked={pointerLocked}
        onTogglePointerLock={() => setPointerLockTrigger((n) => n + 1)}
        onSendHotkey={(vk, mods = {}) => {
          transportRef.current?.sendJson({
            type: MSG.INPUT_KEY,
            action: 'tap',
            vk,
            ctrl: Boolean(mods.ctrl),
            alt: Boolean(mods.alt),
            shift: Boolean(mods.shift),
            meta: Boolean(mods.meta),
          });
        }}
        onScreenshot={handleScreenshot}
        recording={recording}
        onToggleRecord={handleToggleRecord}
        chatOpen={chatOpen}
        unreadChat={unreadChat}
        onToggleChat={() => setChatOpen((v) => !v)}
        onToggleFullscreen={() => {
          const el = stageShellRef.current;
          if (!el) return;
          if (document.fullscreenElement) document.exitFullscreen?.().catch(() => {});
          else el.requestFullscreen?.().catch(() => {});
        }}
        onGoHome={onGoHome}
        onDisconnect={onCloseSelf}
        permissions={permissions}
      />

      {reconnectMsg && (
        <div className="ime-mode-chip" style={{ top: '56px' }}>
          <span>{reconnectMsg}</span>
        </div>
      )}

      {toast && (
        <div className="ime-mode-chip" style={{ top: '92px' }}>
          <span>{toast}</span>
        </div>
      )}

      <div className="session-stage">
        {connState === 'disconnected' ? (
          <div className="modal-card" style={{ position: 'absolute', inset: 0, margin: 'auto', width: 'min(420px, calc(100% - 32px))', height: 'fit-content', zIndex: 28, textAlign: 'center' }}>
            <div className="modal-header">
              <span>{sessionInfo ? '远程连接已断开' : '连接未成功'}</span>
            </div>
            <div className="alert-error">{errorMsg || '与远程主机的连接已中断'}</div>
            <div className="modal-foot" style={{ flexWrap: 'wrap', justifyContent: 'center' }}>
              <button type="button" className="btn-secondary" onClick={onCloseSelf}>关闭标签页</button>
              {p2pFailed && !allowRelayOnceRef.current ? (
                <button
                  type="button"
                  className="btn-secondary"
                  onClick={() => {
                    allowRelayOnceRef.current = true;
                    setP2pFailed(false);
                    setErrorMsg('');
                    setReconnectMsg('');
                    setConnState('connecting');
                    setReconnectNonce((n) => n + 1);
                  }}
                >
                  临时走中继（较卡）
                </button>
              ) : null}
              <button
                type="button"
                className="btn-primary"
                onClick={() => {
                  allowRelayOnceRef.current = false;
                  setP2pFailed(false);
                  setErrorMsg('');
                  setReconnectMsg('');
                  setConnState('connecting');
                  setReconnectNonce((n) => n + 1);
                }}
              >
                {p2pFailed ? '重试直连' : '重新连接'}
              </button>
            </div>
          </div>
        ) : null}

        {(effectiveTab === 'screen' || effectiveTab === 'split') && (
          <div style={{ flex: 1, minWidth: 0, display: 'flex' }}>
            <RemoteCanvas
              tier={tier}
              isTouch={isTouch}
              isActiveTab={isActiveTab}
              remotePlatform={sessionInfo?.platform || ''}
              transport={transportInst}
              frameRef={latestFrameRef}
              frameQueueRef={frameQueueRef}
              frameTick={frameTick}
              videoRef={videoRef}
              canControl={permissions.control !== false && !config.viewOnly}
              viewMode={viewMode}
              sharpenLevel={sharpenLevel}
              onViewportSize={handleViewportSize}
              onRequestKeyFrame={requestKeyFrame}
              canvasRefExternal={canvasElRef}
              immersive={immersive}
              onToggleImmersive={() => setImmersive((v) => !v)}
              onDisconnect={onCloseSelf}
              onZoomChange={handleZoomChange}
              onDropFiles={handleDropFiles}
              dropUploadProgress={dropUploadProgress}
              onCancelDropUpload={() => { dropUploadCancelRef.current = true; }}
              pointerLockTrigger={pointerLockTrigger}
              onPointerLockChange={setPointerLocked}
              onNotify={notify}
            />
          </div>
        )}

        {terminalOpened && (
          <div
            style={
              effectiveTab === 'split'
                ? { width: '44%', minWidth: '320px', borderLeft: '1px solid var(--border)', display: 'flex' }
                : effectiveTab === 'terminal'
                  ? { flex: 1, minWidth: 0, display: 'flex' }
                  : { display: 'none' }
            }
          >
            <TerminalPanel
              tier={tier}
              transport={transportInst}
              authSeq={authSeq}
              ptyEventsRef={ptyEventsRef}
              ptyTick={ptyTick}
              remotePlatform={sessionInfo?.platform}
            />
          </div>
        )}

        {filesOpened && (
          <div style={{ flex: 1, minWidth: 0, display: effectiveTab === 'files' ? 'flex' : 'none' }}>
            <FilePanel
              tier={tier}
              transport={transportInst}
              authSeq={authSeq}
              fsEventsRef={fsEventsRef}
              fsTick={fsTick}
              onNotify={notify}
              desktopApi={desktopApi}
            />
          </div>
        )}

        <ChatDrawer
          open={chatOpen}
          onClose={() => setChatOpen(false)}
          messages={chatMessages}
          onSend={handleSendChat}
          remoteTitle={sessionInfo?.deviceName || config.deviceId}
        />
      </div>
    </div>
  );
}
