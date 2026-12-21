import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import { MSG } from '../lib/protocol.js';
import {
  QUICK_HOTKEYS,
  SPECIAL_KEY_VK,
  eventToVk,
  isAsciiPrintable,
  isImeEvent,
  isUnicodePacketEvent,
  modifierFamily,
  resolveEventCode,
  shouldForwardPrintableAsKey,
} from '../lib/keymap.js';

const SAFE_CSS_CURSORS = new Set([
  'default', 'text', 'pointer', 'crosshair', 'move', 'wait', 'progress',
  'ew-resize', 'ns-resize', 'nesw-resize', 'nwse-resize', 'not-allowed', 'help',
]);

export function RemoteCanvas({
  tier,
  isTouch,
  isActiveTab = true,
  remotePlatform = '',
  transport,
  frameRef,
  frameQueueRef,
  frameTick,
  videoRef,
  canControl,
  viewMode = 'fit',
  sharpenEnabled = false,
  sharpenLevel = 'off',
  onViewportSize = null,
  onRequestKeyFrame = null,
  canvasRefExternal = null,
  immersive = false,
  onToggleImmersive,
  onDisconnect,
  onZoomChange,
  onDropFiles,
  dropUploadProgress = null,
  onCancelDropUpload,
  pointerLockTrigger = 0,
  onPointerLockChange,
  onNotify,
}) {
  const containerRef = useRef(null);
  const canvasRef = useRef(null);
  const lastMoveSentRef = useRef(0);
  const virtualCursorRef = useRef({ x: 0.5, y: 0.5 });

  // Mobile/Tablet controls
  const [touchMode, setTouchMode] = useState('direct');
  const [dragLock, setDragLock] = useState(false);
  const [ripple, setRipple] = useState(null);
  const [showVirtualKeys, setShowVirtualKeys] = useState(false);
  const [showTextBridge, setShowTextBridge] = useState(false);
  const [showGuide, setShowGuide] = useState(() => {
    try {
      return isTouch && localStorage.getItem('rd_gesture_guide_seen') !== '1';
    } catch {
      return false;
    }
  });
  const [orbOpen, setOrbOpen] = useState(false);
  const [directKeyboard, setDirectKeyboard] = useState(false);
  const [textInput, setTextInput] = useState('');
  const [stickyMods, setStickyMods] = useState({ ctrl: false, alt: false, shift: false, meta: false });
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [cursorUi, setCursorUi] = useState({ x: 0.5, y: 0.5 });
  const [cursorShape, setCursorShape] = useState(null);
  const [dragOverFiles, setDragOverFiles] = useState(false);
  const [pointerLocked, setPointerLocked] = useState(false);
  const [canvasDim, setCanvasDim] = useState({ w: 0, h: 0 });
  const [stageCss, setStageCss] = useState({ w: 0, h: 0 });
  const [dpr, setDpr] = useState(() => (typeof window !== 'undefined' ? (window.devicePixelRatio || 1) : 1));
  const [imeAnchor, setImeAnchor] = useState({ x: 24, y: 24 });
  const onRequestKeyFrameRef = useRef(onRequestKeyFrame);
  onRequestKeyFrameRef.current = onRequestKeyFrame;
  const rawId = useId();
  const sharpFilterId = `rd-sharp-${String(rawId).replace(/[^a-zA-Z0-9_-]/g, '')}`;

  const stageRef = useRef(null);
  const roiTimerRef = useRef(0);
  const roiActiveRef = useRef(false);
  const lastRoiKeyRef = useRef('');
  const imeRef = useRef(null);
  const composingRef = useRef(false);
  const pressedKeysRef = useRef(new Map());
  const relFracRef = useRef({ dx: 0, dy: 0 });
  const dragButtonsRef = useRef(new Set());
  const transportRef = useRef(transport);
  transportRef.current = transport;
  const canControlRef = useRef(canControl);
  canControlRef.current = canControl;
  const isTouchRef = useRef(isTouch);
  isTouchRef.current = isTouch;
  const isActiveTabRef = useRef(isActiveTab);
  isActiveTabRef.current = isActiveTab;
  const showTextBridgeRef = useRef(false);
  showTextBridgeRef.current = showTextBridge;

  const hasTrackedMod = (family) => {
    for (const entry of pressedKeysRef.current.values()) {
      if (entry?.modFamily === family) return true;
    }
    return false;
  };

  const releaseAllPressedKeys = () => {
    const map = pressedKeysRef.current;
    if (map.size === 0) return;
    const entries = Array.from(map.values());
    map.clear();
    const nonMods = entries.filter((item) => !item.modFamily);
    const mods = entries.filter((item) => Boolean(item.modFamily));
    for (const item of [...nonMods, ...mods]) {
      if (!item?.vk) continue;
      try {
        transportRef.current?.sendJson({
          type: MSG.INPUT_KEY,
          action: 'up',
          vk: item.vk,
          ...(item.code ? { code: item.code } : null),
        });
      } catch {}
    }
  };

    const canAutoFocusIme = () => {
    if (!isActiveTabRef.current || !canControlRef.current || isTouchRef.current || showTextBridgeRef.current) {
      return false;
    }
    const ae = typeof document !== 'undefined' ? document.activeElement : null;
    if (!ae || ae === document.body || ae === document.documentElement || ae === canvasRef.current) {
      return true;
    }
    const tag = (ae.tagName || '').toUpperCase();
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || ae.isContentEditable) return false;
    if (ae.closest?.('.xterm, .chat-panel, .modal-card, .file-panel, .rd-top-popover, .hud-dropdown, .hud-more-pop, .session-float-hud, .session-docked-hud, .top-hud')) return false;
    return true;
  };

  const focusIme = (announce = true) => {
    const el = imeRef.current;
    if (!el) return;
    try {
      el.focus({ preventScroll: true });
    } catch {
      try {
        el.focus();
      } catch {}
    }
    if (announce) setDirectKeyboard(true);
  };
  const gestureRef = useRef(null);
  const longTimerRef = useRef(null);
  const rippleTimerRef = useRef(null);
  const isDrawingRef = useRef(false);
  const pendingDrawRef = useRef([]);
  const unmountedRef = useRef(false);
  const zoomRef = useRef(1);
  const panRef = useRef({ x: 0, y: 0 });
  const pendingMoveRef = useRef(null);
  const moveFlushTimerRef = useRef(0);
  const relAccumRef = useRef({ dx: 0, dy: 0 });
  const relFlushTimerRef = useRef(0);

  const useNativeDesktopCursor = Boolean(canControl && !isTouch && touchMode !== 'trackpad' && !pointerLocked);
  const useNativeCursorRef = useRef(useNativeDesktopCursor);
  useNativeCursorRef.current = useNativeDesktopCursor;

  const nativeCursorCss = useMemo(() => {
    if (!useNativeDesktopCursor || !cursorShape?.png) return '';
    const maxX = Math.max(0, (cursorShape.w || 32) - 1);
    const maxY = Math.max(0, (cursorShape.h || 32) - 1);
    const hx = Math.max(0, Math.min(maxX, Math.round(cursorShape.hx || 0)));
    const hy = Math.max(0, Math.min(maxY, Math.round(cursorShape.hy || 0)));
    const fallback = SAFE_CSS_CURSORS.has(cursorShape.css) ? cursorShape.css : 'default';
    return `url("data:image/png;base64,${cursorShape.png}") ${hx} ${hy}, ${fallback}`;
  }, [useNativeDesktopCursor, cursorShape]);

  useEffect(() => {
    zoomRef.current = zoom;
    panRef.current = pan;
    // Ask the host for native-resolution frames while zoomed in.
    onZoomChange?.(zoom);

    window.clearTimeout(roiTimerRef.current);
    if (zoom <= 1.4) {
      if (roiActiveRef.current) {
        roiActiveRef.current = false;
        lastRoiKeyRef.current = '';
        transport?.sendJson({ type: MSG.SCREEN_CONFIG, roi: null, hiRes: false });
      }
      return;
    }
    if (zoom <= 1.8) return;
    // Re-requesting the ROI while the user is still panning makes the host force
    // a keyframe every time, which shows up as stutter. Activate quickly the
    // first time, then wait for the pan to settle before moving the region.
    const settleMs = roiActiveRef.current ? 550 : 140;
    roiTimerRef.current = window.setTimeout(() => {
      const stage = stageRef.current;
      const canvas = canvasRef.current;
      if (!stage || !canvas || zoomRef.current <= 1.8) return;
      const sr = stage.getBoundingClientRect();
      const cr = canvas.getBoundingClientRect();
      if (cr.width <= 0 || cr.height <= 0) return;
      const pad = 0.08;
      const tlX = (sr.left - cr.left) / cr.width;
      const tlY = (sr.top - cr.top) / cr.height;
      const brX = (sr.right - cr.left) / cr.width;
      const brY = (sr.bottom - cr.top) / cr.height;
      // Coarser grid: a 1/25 step keeps the region stable while panning instead
      // of re-cutting a keyframe on every ~38px of movement.
      const snap = (v) => Math.round(v * 25) / 25;
      const rx = Math.max(0, Math.min(0.8, snap(tlX - pad)));
      const ry = Math.max(0, Math.min(0.8, snap(tlY - pad)));
      const rw = Math.max(0.2, Math.min(1 - rx, snap(brX - rx + pad)));
      const rh = Math.max(0.2, Math.min(1 - ry, snap(brY - ry + pad)));
      const key = `${rx.toFixed(2)}:${ry.toFixed(2)}:${rw.toFixed(2)}:${rh.toFixed(2)}`;
      if (key === lastRoiKeyRef.current) return;
      lastRoiKeyRef.current = key;
      roiActiveRef.current = true;
      transport?.sendJson({ type: MSG.SCREEN_CONFIG, roi: { x: rx, y: ry, w: rw, h: rh }, hiRes: true });
    }, settleMs);
  }, [zoom, pan, onZoomChange, transport]);

  useEffect(() => {
    setTouchMode('direct');
    setDragLock(false);
    setZoom(1);
    setPan({ x: 0, y: 0 });
  }, [tier]);

  // Hand the canvas to the H.264/HEVC decoder and track size transitions.
  useEffect(() => {
    unmountedRef.current = false;
    const player = videoRef?.current;
    if (!player) {
      return () => {
        unmountedRef.current = true;
      };
    }
    player.attach(canvasRef.current);
    player.onCanvasResize = (w, h) => {
      setCanvasDim((cur) => (cur.w === w && cur.h === h ? cur : { w, h }));
    };
    // If re-attaching onto a newly mounted canvas (e.g. after switching back from Terminal/Files),
    // request an immediate keyframe so the screen repaints right away instead of staying blank.
    if (player.decoded > 0) {
      onRequestKeyFrameRef.current?.();
    }
    return () => {
      unmountedRef.current = true;
      if (player.onCanvasResize) player.onCanvasResize = null;
      player.attach(null);
      if (roiActiveRef.current) {
        roiActiveRef.current = false;
        lastRoiKeyRef.current = '';
        transportRef.current?.sendJson({ type: MSG.SCREEN_CONFIG, roi: null, hiRes: false });
      }
    };
  }, [videoRef]);

  // Report physical stage dimensions for adaptive native-resolution capture.
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return undefined;
    let timer = 0;
    const updateStageCss = () => {
      const rect = stage.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      setStageCss((cur) => (
        Math.abs(cur.w - rect.width) < 0.25 && Math.abs(cur.h - rect.height) < 0.25
          ? cur
          : { w: rect.width, h: rect.height }
      ));
    };
    const publish = () => {
      const nextDpr = window.devicePixelRatio || 1;
      setDpr(nextDpr);
      const rect = stage.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const cssW = Math.round(rect.width);
      const cssH = Math.round(rect.height);
      setStageCss((cur) => (
        Math.abs(cur.w - rect.width) < 0.25 && Math.abs(cur.h - rect.height) < 0.25
          ? cur
          : { w: rect.width, h: rect.height }
      ));
      onViewportSize?.({
        physicalWidth: Math.round(rect.width * nextDpr),
        physicalHeight: Math.round(rect.height * nextDpr),
        cssWidth: cssW,
        cssHeight: cssH,
        dpr: nextDpr,
      });
    };
    let dprMql = null;
    const watchDpr = () => {
      if (typeof window.matchMedia !== 'function') return;
      dprMql?.removeEventListener?.('change', onDprChange);
      dprMql = window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
      dprMql.addEventListener?.('change', onDprChange);
    };
    const onDprChange = () => {
      publish();
      watchDpr();
    };
    const schedule = () => {
      updateStageCss();
      window.clearTimeout(timer);
      timer = window.setTimeout(publish, 240);
    };
    publish();
    watchDpr();
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(schedule) : null;
    ro?.observe(stage);
    window.addEventListener('resize', schedule);
    return () => {
      window.clearTimeout(timer);
      dprMql?.removeEventListener?.('change', onDprChange);
      ro?.disconnect();
      window.removeEventListener('resize', schedule);
    };
  }, [onViewportSize]);

  useEffect(() => {
    const onLockChange = () => {
      const locked = Boolean(canvasRef.current && document.pointerLockElement === canvasRef.current);
      setPointerLocked(locked);
      onPointerLockChange?.(locked);
      if (locked) {
        try {
          canvasRef.current?.focus({ preventScroll: true });
        } catch {
          try {
            canvasRef.current?.focus();
          } catch {}
        }
      } else {
        releaseAllPressedKeys();
        if (canAutoFocusIme()) focusIme(false);
      }
    };
    document.addEventListener('pointerlockchange', onLockChange);
    return () => document.removeEventListener('pointerlockchange', onLockChange);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [onPointerLockChange]);

  useEffect(() => {
    if (pointerLockTrigger <= 0) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    if (document.pointerLockElement === canvas) {
      document.exitPointerLock?.();
    } else {
      try {
        canvas.requestPointerLock?.();
      } catch {
        onNotify?.('当前浏览器不支持鼠标锁定');
      }
    }
  }, [pointerLockTrigger, onNotify]);

  // Draw incoming full or dirty-rect JPEG frames via a bounded single-in-flight pump
  // so slow createImageBitmap() calls never accumulate an unbounded promise chain.
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const queued = frameQueueRef?.current?.length
      ? frameQueueRef.current.splice(0)
      : (frameRef.current ? [frameRef.current] : []);
    if (queued.length === 0) return;

    const applyCursorMeta = (meta) => {
      if (typeof meta?.cursorX === 'number' && typeof meta?.cursorY === 'number') {
        virtualCursorRef.current = { x: meta.cursorX, y: meta.cursorY };
        if (!useNativeCursorRef.current) {
          setCursorUi({ x: meta.cursorX, y: meta.cursorY });
        }
      }
      if (meta?.cursorShape && meta.cursorShape.png) {
        setCursorShape(meta.cursorShape);
      }
    };

    const drawAt = (meta, drawable) => {
      const targetCanvas = canvasRef.current;
      if (!targetCanvas) return;
      const dirty = meta?.dirty;
      // Drop stale partial patches from an earlier resolution/scale and ask host for a full frame/IDR.
      if (dirty && meta?.width > 0 && meta?.height > 0 && (targetCanvas.width !== meta.width || targetCanvas.height !== meta.height)) {
        onRequestKeyFrameRef.current?.();
        return;
      }
      if (
        dirty &&
        meta?.width > 0 &&
        meta?.height > 0 &&
        targetCanvas.width === meta.width &&
        targetCanvas.height === meta.height
      ) {
        const ctx = targetCanvas.getContext('2d', { alpha: false });
        if (ctx) {
          ctx.imageSmoothingEnabled = true;
          ctx.imageSmoothingQuality = 'high';
          ctx.drawImage(drawable, dirty.x, dirty.y);
        }
        return;
      }
      if (meta?.roi && meta.fullWidth > 0 && meta.fullHeight > 0) {
        if (targetCanvas.width !== meta.fullWidth || targetCanvas.height !== meta.fullHeight) {
          targetCanvas.width = meta.fullWidth;
          targetCanvas.height = meta.fullHeight;
          setCanvasDim({ w: targetCanvas.width, h: targetCanvas.height });
        }
        const ctx = targetCanvas.getContext('2d', { alpha: false });
        if (ctx) {
          ctx.imageSmoothingEnabled = true;
          ctx.imageSmoothingQuality = 'high';
          ctx.drawImage(
            drawable,
            meta.roi.x * targetCanvas.width,
            meta.roi.y * targetCanvas.height,
            meta.roi.w * targetCanvas.width,
            meta.roi.h * targetCanvas.height,
          );
        }
        return;
      }
      const targetW = meta?.width || drawable.width;
      const targetH = meta?.height || drawable.height;
      if (targetCanvas.width !== targetW || targetCanvas.height !== targetH) {
        targetCanvas.width = targetW;
        targetCanvas.height = targetH;
        setCanvasDim({ w: targetCanvas.width, h: targetCanvas.height });
      }
      const ctx = targetCanvas.getContext('2d', { alpha: false });
      if (ctx) {
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(drawable, 0, 0);
      }
    };

    pendingDrawRef.current.push(...queued);
    // Keep only frames from the latest full frame onward BEFORE decoding bitmaps.
    let latestFullIdx = -1;
    for (let i = pendingDrawRef.current.length - 1; i >= 0; i -= 1) {
      const p = pendingDrawRef.current[i];
      if (p?.jpegBytes && p.jpegBytes.byteLength > 0 && !p.meta?.dirty) {
        latestFullIdx = i;
        break;
      }
    }
    if (latestFullIdx > 0) {
      const skipped = pendingDrawRef.current.splice(0, latestFullIdx);
      for (const s of skipped) applyCursorMeta(s?.meta);
    } else if (pendingDrawRef.current.length > 32) {
      const skipped = pendingDrawRef.current.splice(0, pendingDrawRef.current.length - 32);
      for (const s of skipped) applyCursorMeta(s?.meta);
    }

    if (isDrawingRef.current) return;
    isDrawingRef.current = true;

    const pump = async () => {
      try {
        while (!unmountedRef.current && pendingDrawRef.current.length > 0) {
          // Drop superseded full frames right before decoding the batch.
          let lastFull = -1;
          for (let i = pendingDrawRef.current.length - 1; i >= 0; i -= 1) {
            const p = pendingDrawRef.current[i];
            if (p?.jpegBytes && p.jpegBytes.byteLength > 0 && !p.meta?.dirty) {
              lastFull = i;
              break;
            }
          }
          if (lastFull > 0) {
            const skipped = pendingDrawRef.current.splice(0, lastFull);
            for (const s of skipped) applyCursorMeta(s?.meta);
          }
          const batch = pendingDrawRef.current.splice(0);
          if (typeof createImageBitmap === 'function') {
            const decoded = await Promise.all(
              batch.map(async (item) => {
                const { meta, jpegBytes } = item;
                if (!jpegBytes || jpegBytes.byteLength === 0) return { meta, bmp: null };
                const mime = meta?.format === 'png' ? 'image/png' : 'image/jpeg';
                try {
                  const bmp = await createImageBitmap(new Blob([jpegBytes], { type: mime }));
                  return { meta, bmp };
                } catch {
                  return { meta, bmp: null };
                }
              }),
            );
            try {
              if (unmountedRef.current) continue;
              const hasNewerFull = Boolean(
                pendingDrawRef.current.some((p) => p?.jpegBytes && !p?.meta?.dirty) ||
                frameQueueRef?.current?.some((p) => p?.jpegBytes && !p?.meta?.dirty),
              );
              const lastFullIdx = decoded.reduce((acc, e, idx) => (e.bmp && !e.meta?.dirty ? idx : acc), -1);
              for (let i = 0; i < decoded.length; i += 1) {
                const entry = decoded[i];
                applyCursorMeta(entry.meta);
                if (hasNewerFull || i < lastFullIdx) continue;
                if (entry.bmp) drawAt(entry.meta, entry.bmp);
              }
            } finally {
              for (const entry of decoded) {
                entry.bmp?.close();
              }
            }
          } else {
            for (const item of batch) {
              if (unmountedRef.current) break;
              const { meta, jpegBytes } = item;
              applyCursorMeta(meta);
              if (!jpegBytes || jpegBytes.byteLength === 0) continue;
              const mime = meta?.format === 'png' ? 'image/png' : 'image/jpeg';
              const url = URL.createObjectURL(new Blob([jpegBytes], { type: mime }));
              try {
                await new Promise((resolve) => {
                  const img = new Image();
                  img.onload = () => {
                    drawAt(meta, img);
                    resolve();
                  };
                  img.onerror = resolve;
                  img.src = url;
                });
              } finally {
                URL.revokeObjectURL(url);
              }
            }
          }
        }
      } catch {
        // Keep draw loop resilient
      } finally {
        isDrawingRef.current = false;
      }
    };
    void pump();
  }, [frameTick, frameRef, frameQueueRef]);

  const clientToNormalized = (clientX, clientY) => {
    const canvas = canvasRef.current;
    if (!canvas) return { x: 0.5, y: 0.5 };
    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return { x: 0.5, y: 0.5 };
    const x = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    const y = Math.max(0, Math.min(1, (clientY - rect.top) / rect.height));
    return { x, y };
  };

  const buttonName = (btn) => {
    if (btn === 2) return 'right';
    if (btn === 1) return 'middle';
    return 'left';
  };

  const clearPendingMouseMove = () => {
    pendingMoveRef.current = null;
    if (moveFlushTimerRef.current) {
      window.cancelAnimationFrame(moveFlushTimerRef.current);
      moveFlushTimerRef.current = 0;
    }
  };

  const flushPendingRelMove = () => {
    if (relFlushTimerRef.current) {
      window.cancelAnimationFrame(relFlushTimerRef.current);
      relFlushTimerRef.current = 0;
    }
    const { dx, dy } = relAccumRef.current;
    if (dx !== 0 || dy !== 0) {
      relAccumRef.current = { dx: 0, dy: 0 };
      transport?.sendJson({ type: MSG.INPUT_MOUSE, action: 'move_rel', dx, dy });
    }
  };

  // Desktop mouse handlers (rAF coalescing + fractional relative accumulator)
  const handleMouseMove = (e) => {
    if (!canControl || isTouch) return;
    if (document.pointerLockElement === canvasRef.current) {
      relFracRef.current.dx += Number(e.movementX || 0);
      relFracRef.current.dy += Number(e.movementY || 0);
      const dx = Math.trunc(relFracRef.current.dx);
      const dy = Math.trunc(relFracRef.current.dy);
      if (dx !== 0 || dy !== 0) {
        relFracRef.current.dx -= dx;
        relFracRef.current.dy -= dy;
        relAccumRef.current.dx += dx;
        relAccumRef.current.dy += dy;
        if (!relFlushTimerRef.current) {
          relFlushTimerRef.current = window.requestAnimationFrame(flushPendingRelMove);
        }
      }
      return;
    }
    const pos = clientToNormalized(e.clientX, e.clientY);
    pendingMoveRef.current = pos;
    if (!moveFlushTimerRef.current) {
      moveFlushTimerRef.current = window.requestAnimationFrame(() => {
        moveFlushTimerRef.current = 0;
        const latest = pendingMoveRef.current;
        pendingMoveRef.current = null;
        if (latest) {
          lastMoveSentRef.current = performance.now();
          transport?.sendJson({ type: MSG.INPUT_MOUSE, action: 'move', x: latest.x, y: latest.y });
        }
      });
    }
  };

  const updateImeAnchor = (clientX, clientY) => {
    const maxW = typeof window !== 'undefined' ? window.innerWidth : 1280;
    const maxH = typeof window !== 'undefined' ? window.innerHeight : 720;
    const x = Math.max(8, Math.min(maxW - 12, Math.round(clientX)));
    const y = Math.max(8, Math.min(maxH - 28, Math.round(clientY)));
    setImeAnchor({ x, y });
  };

  const handleMouseDown = (e) => {
    if (!canControl || isTouch) return;
    // Keep the hidden IME sink focused (do not let the canvas steal focus away).
    e.preventDefault();
    clearPendingMouseMove();
    const btn = buttonName(e.button);
    dragButtonsRef.current.add(btn);
    if (document.pointerLockElement === canvasRef.current) {
      if (document.activeElement !== canvasRef.current) {
        try {
          canvasRef.current?.focus({ preventScroll: true });
        } catch {}
      }
      flushPendingRelMove();
      transport?.sendJson({ type: MSG.INPUT_MOUSE, action: 'down', button: btn });
      return;
    }
    if (composingRef.current) {
      composingRef.current = false;
      if (imeRef.current) imeRef.current.value = '';
    }
    updateImeAnchor(e.clientX, e.clientY);
    focusIme(false);
    const { x, y } = clientToNormalized(e.clientX, e.clientY);
    transport?.sendJson({ type: MSG.INPUT_MOUSE, action: 'down', x, y, button: btn });
  };

  const handleMouseUp = (e) => {
    if (!canControl || isTouch) return;
    clearPendingMouseMove();
    const btn = buttonName(e.button);
    dragButtonsRef.current.delete(btn);
    if (document.pointerLockElement === canvasRef.current) {
      flushPendingRelMove();
      transport?.sendJson({ type: MSG.INPUT_MOUSE, action: 'up', button: btn });
      return;
    }
    if (document.activeElement !== imeRef.current) {
      focusIme(false);
    }
    const { x, y } = clientToNormalized(e.clientX, e.clientY);
    transport?.sendJson({ type: MSG.INPUT_MOUSE, action: 'up', x, y, button: btn });
  };

  // Track drags even when cursor moves/releases outside the <canvas>.
  useEffect(() => {
    const onWinMove = (e) => {
      if (dragButtonsRef.current.size === 0 || !canControlRef.current || isTouchRef.current) return;
      if (e.target === canvasRef.current) return;
      if (document.pointerLockElement === canvasRef.current) return;
      const pos = clientToNormalized(e.clientX, e.clientY);
      pendingMoveRef.current = pos;
      if (!moveFlushTimerRef.current) {
        moveFlushTimerRef.current = window.requestAnimationFrame(() => {
          moveFlushTimerRef.current = 0;
          const latest = pendingMoveRef.current;
          pendingMoveRef.current = null;
          if (latest) {
            transportRef.current?.sendJson({ type: MSG.INPUT_MOUSE, action: 'move', x: latest.x, y: latest.y });
          }
        });
      }
    };
    const onWinUp = (e) => {
      if (dragButtonsRef.current.size === 0) return;
      const btn = buttonName(e.button);
      if (!dragButtonsRef.current.has(btn)) return;
      dragButtonsRef.current.delete(btn);
      if (e.target === canvasRef.current) return;
      clearPendingMouseMove();
      const { x, y } = clientToNormalized(e.clientX, e.clientY);
      transportRef.current?.sendJson({ type: MSG.INPUT_MOUSE, action: 'up', x, y, button: btn });
    };
    window.addEventListener('mousemove', onWinMove);
    window.addEventListener('mouseup', onWinUp);
    return () => {
      window.removeEventListener('mousemove', onWinMove);
      window.removeEventListener('mouseup', onWinUp);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleWheel = (e) => {
    if (e.ctrlKey) {
      e.preventDefault();
      const nextZoom = Math.max(1, Math.min(4, Number((zoomRef.current + (e.deltaY < 0 ? 0.25 : -0.25)).toFixed(2))));
      zoomRef.current = nextZoom;
      setZoom(nextZoom);
      if (nextZoom <= 1.02) {
        panRef.current = { x: 0, y: 0 };
        setPan({ x: 0, y: 0 });
      }
      return;
    }
    if (!canControl) return;
    e.preventDefault();
    const { x, y } = clientToNormalized(e.clientX, e.clientY);
    const scale = e.deltaMode === 1 ? 40 : (e.deltaMode === 2 ? 360 : 1);
    const rawY = -e.deltaY * scale;
    const rawX = e.deltaX * scale;
    const deltaY = Math.max(-1200, Math.min(1200, Math.round(rawY)));
    const deltaX = Math.max(-1200, Math.min(1200, Math.round(rawX)));
    if (deltaY !== 0 || deltaX !== 0) {
      transport?.sendJson({ type: MSG.INPUT_MOUSE, action: 'wheel', x, y, deltaY, deltaX });
    }
  };

  const handleWheelRef = useRef(handleWheel);
  handleWheelRef.current = handleWheel;

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return undefined;
    const onNativeWheel = (ev) => handleWheelRef.current?.(ev);
    canvas.addEventListener('wheel', onNativeWheel, { passive: false });
    return () => canvas.removeEventListener('wheel', onNativeWheel);
  }, []);

  // Desktop keyboard handler (primarily active during pointer lock on canvas)
  const handleKeyDown = (e) => {
    if (!canControl || isImeEvent(e)) return;
    const hasMod = e.ctrlKey || e.altKey || e.metaKey;
    if (isUnicodePacketEvent(e)) {
      if (!hasMod && typeof e.key === 'string' && Array.from(e.key).length === 1) {
        e.preventDefault();
        transport?.sendJson({ type: MSG.INPUT_TEXT, text: e.key });
      }
      return;
    }
    if (!hasMod && typeof e.key === 'string' && Array.from(e.key).length === 1 && !isAsciiPrintable(e.key)) {
      e.preventDefault();
      transport?.sendJson({ type: MSG.INPUT_TEXT, text: e.key });
      return;
    }
    const vk = eventToVk(e);
    if (!vk) return;
    const code = resolveEventCode(e, vk);
    e.preventDefault();
    const keyId = code || String(vk);
    const modFamily = modifierFamily(vk, code);
    if (!e.repeat || !pressedKeysRef.current.has(keyId)) {
      pressedKeysRef.current.set(keyId, { vk, code, modFamily });
    }
    transport?.sendJson({ type: MSG.INPUT_KEY, action: 'down', vk, code });
  };

  const handleKeyUp = (e) => {
    if (!canControl) return;
    const vk = eventToVk(e);
    const code = resolveEventCode(e, vk);
    const keyId = code || (vk ? String(vk) : '');
    if (keyId && pressedKeysRef.current.has(keyId)) {
      const entry = pressedKeysRef.current.get(keyId);
      pressedKeysRef.current.delete(keyId);
      e.preventDefault();
      transport?.sendJson({
        type: MSG.INPUT_KEY,
        action: 'up',
        vk: entry.vk || vk,
        code: entry.code || code,
      });
      return;
    }
    if (isImeEvent(e) || isUnicodePacketEvent(e)) return;
    if (!vk) return;
    e.preventDefault();
    transport?.sendJson({ type: MSG.INPUT_KEY, action: 'up', vk, code });
  };

  // Touch helpers & handlers (Direct Touch default + Pointer/Trackpad + Focal Pinch Zoom)
  const clearLongTimer = () => {
    if (longTimerRef.current) {
      clearTimeout(longTimerRef.current);
      longTimerRef.current = null;
    }
  };

  useEffect(() => () => {
    clearLongTimer();
    if (roiTimerRef.current) {
      window.clearTimeout(roiTimerRef.current);
      roiTimerRef.current = 0;
    }
    if (wheelTimerRef.current) {
      window.clearTimeout(wheelTimerRef.current);
      wheelTimerRef.current = 0;
    }
    if (momentumTimerRef.current) {
      window.clearTimeout(momentumTimerRef.current);
      momentumTimerRef.current = 0;
    }
    if (moveFlushTimerRef.current) {
      window.cancelAnimationFrame(moveFlushTimerRef.current);
      moveFlushTimerRef.current = 0;
    }
    if (relFlushTimerRef.current) {
      window.cancelAnimationFrame(relFlushTimerRef.current);
      relFlushTimerRef.current = 0;
    }
    if (rippleTimerRef.current) {
      clearTimeout(rippleTimerRef.current);
      rippleTimerRef.current = null;
    }
  }, []);

  const showRippleAtClient = (clientX, clientY, color = '#3B82F6') => {
    const stage = stageRef.current;
    if (!stage) return;
    const rect = stage.getBoundingClientRect();
    setRipple({ x: clientX - rect.left, y: clientY - rect.top, color });
    if (rippleTimerRef.current) clearTimeout(rippleTimerRef.current);
    rippleTimerRef.current = setTimeout(() => {
      setRipple(null);
      rippleTimerRef.current = null;
    }, 240);
  };

  const showRippleAtCursor = (color = '#3B82F6') => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    showRippleAtClient(
      rect.left + virtualCursorRef.current.x * rect.width,
      rect.top + virtualCursorRef.current.y * rect.height,
      color,
    );
  };

  const clampPan = (rawX, rawY, nextZoom) => {
    if (nextZoom <= 1.02) return { x: 0, y: 0 };
    const stage = stageRef.current;
    const canvas = canvasRef.current;
    if (!stage || !canvas) return { x: rawX, y: rawY };
    const sr = stage.getBoundingClientRect();
    const cr = canvas.getBoundingClientRect();
    const curZ = Math.max(1, zoomRef.current);
    const baseW = cr.width / curZ;
    const baseH = cr.height / curZ;
    const maxX = Math.max(0, (baseW * nextZoom - sr.width) / 2 + 28);
    const maxY = Math.max(0, (baseH * nextZoom - sr.height) / 2 + 28);
    return {
      x: Math.max(-maxX, Math.min(maxX, rawX)),
      y: Math.max(-maxY, Math.min(maxY, rawY)),
    };
  };

  const wheelPendingRef = useRef(0);
  const wheelTimerRef = useRef(0);
  const momentumTimerRef = useRef(0);

  /**
   * Smooth wheel: dragging maps to continuous sub-notch wheel deltas instead of
   * jumping one full 120-unit notch every 18px, and a short momentum tail makes
   * it feel like touch scrolling (mouse wheels stay discrete, this does not).
   */
  const queueWheel = (dyPx) => {
    wheelPendingRef.current += dyPx;
    if (wheelTimerRef.current) return;
    wheelTimerRef.current = window.setTimeout(() => {
      wheelTimerRef.current = 0;
      const px = wheelPendingRef.current;
      wheelPendingRef.current = 0;
      const delta = Math.max(-240, Math.min(240, Math.round(px * 3)));
      if (delta !== 0) {
        transport?.sendJson({ type: MSG.INPUT_MOUSE, action: 'wheel', deltaY: delta });
      }
    }, 12);
  };

  const startMomentum = (velocityY) => {
    window.clearTimeout(momentumTimerRef.current);
    let v = velocityY;
    const step = () => {
      v *= 0.82;
      if (Math.abs(v) < 0.06) return;
      queueWheel(v * 16);
      momentumTimerRef.current = window.setTimeout(step, 16);
    };
    momentumTimerRef.current = window.setTimeout(step, 16);
  };

  const handleTouchStart = (e) => {
    if (!canControl) return;
    // A new touch stops any scroll momentum from the previous flick.
    window.clearTimeout(momentumTimerRef.current);
    momentumTimerRef.current = 0;
    // Keep the IME sink focused while direct keyboard mode is on, so tapping
    // the remote screen does not dismiss the soft keyboard mid-typing.
    if (directKeyboard) focusIme(false);
    const touches = e.touches;
    const now = Date.now();

    if (touches.length >= 2) {
      clearLongTimer();
      const prev = gestureRef.current;
      if (prev?.buttonDown) {
        transport?.sendJson({ type: MSG.INPUT_MOUSE, action: 'up', button: 'left' });
      }
      const [a, b] = touches;
      const dist = Math.max(10, Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY));
      const midX = (a.clientX + b.clientX) / 2;
      const midY = (a.clientY + b.clientY) / 2;
      gestureRef.current = {
        phase: 'two',
        startDist: dist,
        lastDist: dist,
        lastMidX: midX,
        lastMidY: midY,
        startAt: now,
        moved: false,
        wheelAccum: 0,
      };
      return;
    }

    if (touches.length === 1) {
      if (gestureRef.current?.phase === 'two' || gestureRef.current?.phase === 'ignore') {
        return;
      }
      const t = touches[0];
      const prevTapAt = gestureRef.current?.lastTapAt || 0;
      const prevTapX = gestureRef.current?.lastTapX || 0;
      const prevTapY = gestureRef.current?.lastTapY || 0;
      const isDoubleTapHold =
        now - prevTapAt < 300 && Math.hypot(t.clientX - prevTapX, t.clientY - prevTapY) < 32;
      const activeDrag = dragLock || (touchMode === 'trackpad' && isDoubleTapHold);

      gestureRef.current = {
        phase: 'one',
        startX: t.clientX,
        startY: t.clientY,
        lastX: t.clientX,
        lastY: t.clientY,
        startAt: now,
        moved: false,
        longFired: false,
        activeDrag,
        buttonDown: false,
        scrollAccumY: 0,
        scrollVy: 0,
        scrollMoved: false,
        lastTapAt: prevTapAt,
        lastTapX: prevTapX,
        lastTapY: prevTapY,
      };

      clearLongTimer();
      if (!activeDrag) {
        longTimerRef.current = setTimeout(() => {
          const g = gestureRef.current;
          if (!g || g.phase !== 'one' || g.moved) return;
          g.longFired = true;
          if (touchMode === 'direct') {
            const { x, y } = clientToNormalized(g.startX, g.startY);
            virtualCursorRef.current = { x, y };
            setCursorUi({ x, y });
            transport?.sendJson({ type: MSG.INPUT_MOUSE, action: 'click', x, y, button: 'right' });
            showRippleAtClient(g.startX, g.startY, '#A78BFA');
          } else {
            transport?.sendJson({ type: MSG.INPUT_MOUSE, action: 'click', button: 'right' });
            showRippleAtCursor('#A78BFA');
          }
        }, 420);
      }
    }
  };

  const handleTouchMove = (e) => {
    if (!canControl || !gestureRef.current) return;
    const g = gestureRef.current;
    const touches = e.touches;

    if (touches.length >= 2) {
      if (g.phase !== 'two') return;
      const [a, b] = touches;
      const dist = Math.max(10, Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY));
      const midX = (a.clientX + b.clientX) / 2;
      const midY = (a.clientY + b.clientY) / 2;
      const dMidX = midX - g.lastMidX;
      const dMidY = midY - g.lastMidY;

      if (Math.abs(dist - g.startDist) > 10 || Math.hypot(dMidX, dMidY) > 3) {
        g.moved = true;
      }

      const prevZoom = Math.max(1, zoomRef.current);
      const nextZoom = Number(
        Math.max(1, Math.min(4, prevZoom * (dist / Math.max(10, g.lastDist)))).toFixed(2),
      );

      if (Math.abs(dist - g.startDist) > 10 || prevZoom > 1.02) {
        const stage = stageRef.current;
        if (stage) {
          const sr = stage.getBoundingClientRect();
          const cx = sr.left + sr.width / 2;
          const cy = sr.top + sr.height / 2;
          const curPan = panRef.current;
          const ux = (g.lastMidX - cx - curPan.x) / prevZoom;
          const uy = (g.lastMidY - cy - curPan.y) / prevZoom;
          const nextPan = clampPan(midX - cx - ux * nextZoom, midY - cy - uy * nextZoom, nextZoom);
          zoomRef.current = nextZoom;
          panRef.current = nextPan;
          setZoom(nextZoom);
          setPan(nextPan);
        }
      } else {
        queueWheel(dMidY);
      }

      g.lastDist = dist;
      g.lastMidX = midX;
      g.lastMidY = midY;
      return;
    }

    if (g.phase === 'one' && touches.length === 1) {
      const t = touches[0];
      const dx = t.clientX - g.lastX;
      const dy = t.clientY - g.lastY;
      g.lastX = t.clientX;
      g.lastY = t.clientY;

      if (!g.moved && Math.hypot(t.clientX - g.startX, t.clientY - g.startY) > 8) {
        g.moved = true;
        clearLongTimer();
        if (g.activeDrag && !g.buttonDown) {
          g.buttonDown = true;
          if (touchMode === 'direct') {
            const { x, y } = clientToNormalized(g.startX, g.startY);
            virtualCursorRef.current = { x, y };
            setCursorUi({ x, y });
            transport?.sendJson({ type: MSG.INPUT_MOUSE, action: 'down', x, y, button: 'left' });
          } else {
            transport?.sendJson({ type: MSG.INPUT_MOUSE, action: 'down', button: 'left' });
          }
        }
      }

      if (!g.moved) return;

      if (g.buttonDown) {
        if (touchMode === 'direct') {
          const { x, y } = clientToNormalized(t.clientX, t.clientY);
          g.lastClientX = t.clientX;
          g.lastClientY = t.clientY;
          virtualCursorRef.current = { x, y };
          setCursorUi({ x, y });
          const now = performance.now();
          if (now - lastMoveSentRef.current >= 16) {
            lastMoveSentRef.current = now;
            transport?.sendJson({ type: MSG.INPUT_MOUSE, action: 'move', x, y });
          }
        } else {
          const gain = 1.5;
          transport?.sendJson({
            type: MSG.INPUT_MOUSE,
            action: 'move_rel',
            dx: Math.round(dx * gain),
            dy: Math.round(dy * gain),
          });
          const nextX = Math.max(0, Math.min(1, virtualCursorRef.current.x + (dx * gain) / 1280));
          const nextY = Math.max(0, Math.min(1, virtualCursorRef.current.y + (dy * gain) / 720));
          virtualCursorRef.current = { x: nextX, y: nextY };
          setCursorUi({ x: nextX, y: nextY });
        }
        return;
      }

      if (touchMode === 'direct') {
        if (zoomRef.current > 1.04) {
          const nextPan = clampPan(panRef.current.x + dx, panRef.current.y + dy, zoomRef.current);
          panRef.current = nextPan;
          setPan(nextPan);
        } else {
          queueWheel(dy);
          g.scrollVy = g.scrollVy * 0.6 + (dy / 16) * 0.4;
          g.scrollMoved = true;
        }
      } else {
        const gain = 1.55;
        transport?.sendJson({
          type: MSG.INPUT_MOUSE,
          action: 'move_rel',
          dx: Math.round(dx * gain),
          dy: Math.round(dy * gain),
        });
        const nextX = Math.max(0, Math.min(1, virtualCursorRef.current.x + (dx * gain) / 1280));
        const nextY = Math.max(0, Math.min(1, virtualCursorRef.current.y + (dy * gain) / 720));
        virtualCursorRef.current = { x: nextX, y: nextY };
        setCursorUi({ x: nextX, y: nextY });
      }
    }
  };

  const handleTouchEnd = (e) => {
    if (!canControl || !gestureRef.current) return;
    const g = gestureRef.current;

    // Touch-scroll momentum so flicking feels like a native list, not a notched wheel.
    if (g.scrollMoved && !g.buttonDown && g.phase !== 'two') {
      g.scrollMoved = false;
      startMomentum(g.scrollVy);
    }

    if (e.touches.length === 1 && g.phase === 'two') {
      if (!g.moved && Date.now() - g.startAt < 320) {
        if (touchMode === 'direct') {
          const { x, y } = clientToNormalized(g.lastMidX, g.lastMidY);
          transport?.sendJson({ type: MSG.INPUT_MOUSE, action: 'click', x, y, button: 'right' });
          showRippleAtClient(g.lastMidX, g.lastMidY, '#A78BFA');
        } else {
          transport?.sendJson({ type: MSG.INPUT_MOUSE, action: 'click', button: 'right' });
          showRippleAtCursor('#A78BFA');
        }
        g.moved = true;
      }
      g.phase = 'ignore';
      return;
    }

    if (e.touches.length > 0) return;

    clearLongTimer();
    if (g.buttonDown) {
      if (touchMode === 'direct' && Number.isFinite(g.lastClientX) && Number.isFinite(g.lastClientY)) {
        const { x, y } = clientToNormalized(g.lastClientX, g.lastClientY);
        transport?.sendJson({ type: MSG.INPUT_MOUSE, action: 'up', x, y, button: 'left' });
      } else {
        transport?.sendJson({ type: MSG.INPUT_MOUSE, action: 'up', button: 'left' });
      }
      if (dragLock) setDragLock(false);
      gestureRef.current = null;
      return;
    }

    if (g.phase === 'two') {
      if (!g.moved && Date.now() - g.startAt < 320) {
        if (touchMode === 'direct') {
          const { x, y } = clientToNormalized(g.lastMidX, g.lastMidY);
          transport?.sendJson({ type: MSG.INPUT_MOUSE, action: 'click', x, y, button: 'right' });
          showRippleAtClient(g.lastMidX, g.lastMidY, '#A78BFA');
        } else {
          transport?.sendJson({ type: MSG.INPUT_MOUSE, action: 'click', button: 'right' });
          showRippleAtCursor('#A78BFA');
        }
      }
      gestureRef.current = null;
      return;
    }

    if (g.phase === 'one' && !g.moved && !g.longFired) {
      const now = Date.now();
      if (touchMode === 'direct') {
        const { x, y } = clientToNormalized(g.startX, g.startY);
        virtualCursorRef.current = { x, y };
        setCursorUi({ x, y });
        transport?.sendJson({ type: MSG.INPUT_MOUSE, action: 'click', x, y, button: 'left' });
        showRippleAtClient(g.startX, g.startY, '#3B82F6');
      } else {
        transport?.sendJson({ type: MSG.INPUT_MOUSE, action: 'click', button: 'left' });
        showRippleAtCursor('#3B82F6');
      }
      gestureRef.current = { lastTapAt: now, lastTapX: g.startX, lastTapY: g.startY };
      return;
    }

    gestureRef.current = null;
  };

  const handleTouchCancel = () => {
    clearLongTimer();
    if (gestureRef.current?.buttonDown) {
      transport?.sendJson({ type: MSG.INPUT_MOUSE, action: 'up', button: 'left' });
      if (dragLock) setDragLock(false);
    }
    gestureRef.current = null;
  };

  const sendHotkey = (vk, mods = {}, code = '') => {
    if (!canControl) return;
    const merged = {
      ctrl: Boolean(mods.ctrl || stickyMods.ctrl),
      alt: Boolean(mods.alt || stickyMods.alt),
      shift: Boolean(mods.shift || stickyMods.shift),
      meta: Boolean(mods.meta || stickyMods.meta),
    };
    transport?.sendJson({
      type: MSG.INPUT_HOTKEY,
      vk,
      ...(code ? { code } : null),
      mods: merged,
    });
    if (stickyMods.ctrl || stickyMods.alt || stickyMods.shift || stickyMods.meta) {
      setStickyMods({ ctrl: false, alt: false, shift: false, meta: false });
    }
  };

  // ---- Direct keyboard / IME bridge: physical ASCII/special keys use real
  // VK+scancode INPUT_KEY events so nested remote desktops work natively, while
  // non-ASCII / IME compositions still go through the hidden textarea as Unicode.
  const STANDALONE_MODIFIERS = new Set(['Control', 'Shift', 'Alt', 'Meta']);

  useEffect(() => {
    const resetImeAndKeys = () => {
      composingRef.current = false;
      if (imeRef.current) imeRef.current.value = '';
      releaseAllPressedKeys();
      if (dragButtonsRef.current.size > 0) {
        for (const btn of dragButtonsRef.current) {
          try { transportRef.current?.sendJson({ type: MSG.INPUT_MOUSE, action: 'up', button: btn }); } catch {}
        }
        dragButtonsRef.current.clear();
      }
    };
    const onWinBlur = () => resetImeAndKeys();
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') resetImeAndKeys();
    };
    const onWinFocus = () => {
      if (canAutoFocusIme() && !document.pointerLockElement) {
        focusIme(false);
      }
    };
    window.addEventListener('blur', onWinBlur);
    window.addEventListener('focus', onWinFocus);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('blur', onWinBlur);
      window.removeEventListener('focus', onWinFocus);
      document.removeEventListener('visibilitychange', onVisibility);
      resetImeAndKeys();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [transport]);

  useEffect(() => {
    if (!isActiveTab || !canControl) {
      releaseAllPressedKeys();
      return;
    }
    if (canAutoFocusIme() && !document.pointerLockElement) {
      focusIme(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isActiveTab, canControl, isTouch]);

  const blurIme = () => {
    composingRef.current = false;
    if (imeRef.current) imeRef.current.value = '';
    setDirectKeyboard(false);
    releaseAllPressedKeys();
    try {
      imeRef.current?.blur();
    } catch {}
  };

  const flushImeText = (fallbackText = '') => {
    const el = imeRef.current;
    if (!el || !canControl || composingRef.current) return;
    const text = el.value || fallbackText || '';
    if (!text) return;
    el.value = '';
    transport?.sendJson({ type: MSG.INPUT_TEXT, text });
  };

  const allActiveModsTracked = (e) => (
    (!e.ctrlKey || hasTrackedMod('ctrl'))
    && (!e.altKey || hasTrackedMod('alt'))
    && (!e.shiftKey || hasTrackedMod('shift'))
    && (!e.metaKey || hasTrackedMod('meta'))
  );

  const handleImeKeyDown = (e) => {
    if (!canControl || isImeEvent(e) || isUnicodePacketEvent(e)) return;
    if (composingRef.current) {
      // Self-heal if Windows IME dropped compositionend (e.g. Shift/Esc/click):
      // during a live composition, Chromium sets isComposing/229 or populates value.
      if (!e.isComposing && e.keyCode !== 229 && !imeRef.current?.value) {
        composingRef.current = false;
      } else {
        return;
      }
    }

    const vk = eventToVk(e);
    const code = resolveEventCode(e, vk);
    const useDownUp = remotePlatform !== 'darwin' && remotePlatform !== 'linux';

    if (STANDALONE_MODIFIERS.has(e.key)) {
      if (e.key === 'Alt') e.preventDefault();
      if (vk && !e.repeat) {
        const keyId = code || String(vk);
        pressedKeysRef.current.set(keyId, { vk, code, modFamily: modifierFamily(vk, code) });
        transport?.sendJson({ type: MSG.INPUT_KEY, action: 'down', vk, code });
      }
      return;
    }

    const isAltGr = Boolean(e.getModifierState?.('AltGraph') && !e.metaKey);
    const hasMod = !isAltGr && (e.ctrlKey || e.altKey || e.metaKey);
    if (hasMod) {
      if (!vk) return;
      e.preventDefault();
      if (useDownUp && allActiveModsTracked(e)) {
        const keyId = code || String(vk);
        if (!e.repeat || !pressedKeysRef.current.has(keyId)) {
          pressedKeysRef.current.set(keyId, { vk, code, modFamily: '' });
        }
        transport?.sendJson({ type: MSG.INPUT_KEY, action: 'down', vk, code });
      } else {
        sendHotkey(vk, { ctrl: e.ctrlKey, alt: e.altKey, shift: e.shiftKey, meta: e.metaKey }, code);
      }
      return;
    }

    const specialVk = SPECIAL_KEY_VK[e.key];
    if (specialVk) {
      e.preventDefault();
      if (useDownUp && (!e.shiftKey || hasTrackedMod('shift'))) {
        const keyId = code || String(specialVk);
        if (!e.repeat || !pressedKeysRef.current.has(keyId)) {
          pressedKeysRef.current.set(keyId, { vk: specialVk, code, modFamily: '' });
        }
        transport?.sendJson({ type: MSG.INPUT_KEY, action: 'down', vk: specialVk, code });
      } else {
        transport?.sendJson({
          type: MSG.INPUT_KEY,
          action: 'tap',
          vk: specialVk,
          ...(code ? { code } : null),
          mods: { shift: Boolean(e.shiftKey) },
        });
      }
      return;
    }

    if (shouldForwardPrintableAsKey(e, { isTouch, remotePlatform }) && vk) {
      e.preventDefault();
      if (e.shiftKey && !hasTrackedMod('shift')) {
        transport?.sendJson({
          type: MSG.INPUT_KEY,
          action: 'tap',
          vk,
          ...(code ? { code } : null),
          mods: { shift: true },
        });
      } else {
        const keyId = code || String(vk);
        if (!e.repeat || !pressedKeysRef.current.has(keyId)) {
          pressedKeysRef.current.set(keyId, { vk, code, modFamily: '' });
        }
        transport?.sendJson({ type: MSG.INPUT_KEY, action: 'down', vk, code });
      }
      return;
    }
    // Non-ASCII / IME-composed keys fall through to the hidden textarea `input` event.
  };

  const handleImeKeyUp = (e) => {
    if (!canControl) return;
    const vk = eventToVk(e);
    const code = resolveEventCode(e, vk);
    const keyId = code || (vk ? String(vk) : '');
    if (keyId && pressedKeysRef.current.has(keyId)) {
      const entry = pressedKeysRef.current.get(keyId);
      pressedKeysRef.current.delete(keyId);
      e.preventDefault();
      transport?.sendJson({
        type: MSG.INPUT_KEY,
        action: 'up',
        vk: entry.vk || vk,
        code: entry.code || code,
      });
      return;
    }

    const modFamily = STANDALONE_MODIFIERS.has(e.key) ? modifierFamily(vk, code) : '';
    if (modFamily || vk) {
      for (const [trackedId, entry] of pressedKeysRef.current.entries()) {
        const matchMod = modFamily && entry.modFamily === modFamily;
        const matchVk = vk && entry.vk === vk;
        if (matchMod || matchVk) {
          pressedKeysRef.current.delete(trackedId);
          e.preventDefault();
          transport?.sendJson({
            type: MSG.INPUT_KEY,
            action: 'up',
            vk: entry.vk || vk,
            code: entry.code || code,
          });
          if (!modFamily) break;
        }
      }
    }
    if (isImeEvent(e) || isUnicodePacketEvent(e)) return;
  };

  const handleImeKeyDownRef = useRef(handleImeKeyDown);
  handleImeKeyDownRef.current = handleImeKeyDown;
  const handleImeKeyUpRef = useRef(handleImeKeyUp);
  handleImeKeyUpRef.current = handleImeKeyUp;

  // Rescue typing even if focus drifted onto a toolbar button, tab, or body.
  useEffect(() => {
    const onWinKeyDown = (e) => {
      if (!isActiveTabRef.current || !canControlRef.current || isTouchRef.current || showTextBridgeRef.current) return;
      if (document.pointerLockElement === canvasRef.current) return;
      if (e.target === imeRef.current || e.target === canvasRef.current) return;
      if (!canAutoFocusIme()) return;
      focusIme(false);
      if (!isImeEvent(e)) {
        handleImeKeyDownRef.current?.(e);
      }
    };
    const onWinKeyUp = (e) => {
      if (!isActiveTabRef.current || !canControlRef.current || isTouchRef.current || showTextBridgeRef.current) return;
      if (document.pointerLockElement === canvasRef.current) return;
      if (e.target === imeRef.current || e.target === canvasRef.current) return;
      if (pressedKeysRef.current.size === 0) return;
      handleImeKeyUpRef.current?.(e);
    };
    window.addEventListener('keydown', onWinKeyDown);
    window.addEventListener('keyup', onWinKeyUp);
    return () => {
      window.removeEventListener('keydown', onWinKeyDown);
      window.removeEventListener('keyup', onWinKeyUp);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const sendTextToHost = (e) => {
    e.preventDefault();
    if (!canControl || !textInput) return;
    transport?.sendJson({ type: MSG.INPUT_TEXT, text: textInput });
    setTextInput('');
    onNotify?.('已发送文本到远端光标');
  };

  const toggleSticky = (mod) => {
    setStickyMods((prev) => ({ ...prev, [mod]: !prev[mod] }));
  };

  const hasFrame = Boolean(frameRef.current);
  const safeDpr = dpr > 0 ? dpr : 1;
  const isIntegerDpr = Math.abs(safeDpr - Math.round(safeDpr)) < 0.001;
  let originalCssStyle = { imageRendering: 'auto' };
  if (viewMode === 'original' && canvasDim.w > 0 && canvasDim.h > 0) {
    const exactIntScale = isIntegerDpr && Math.abs(zoom - Math.round(zoom)) < 0.001 && zoom >= 1;
    originalCssStyle = {
      width: `${Math.round(canvasDim.w) / safeDpr}px`,
      height: `${Math.round(canvasDim.h) / safeDpr}px`,
      imageRendering: exactIntScale ? 'pixelated' : 'auto',
    };
  } else if (viewMode === 'fit' && canvasDim.w > 0 && canvasDim.h > 0 && stageCss.w > 0 && stageCss.h > 0) {
    const stagePhysW = Math.floor(stageCss.w * safeDpr);
    const stagePhysH = Math.floor(stageCss.h * safeDpr);
    const scale = Math.min(stagePhysW / canvasDim.w, stagePhysH / canvasDim.h);
    const drawPhysW = Math.max(1, Math.round(canvasDim.w * scale));
    const drawPhysH = Math.max(1, Math.round(drawPhysW * (canvasDim.h / canvasDim.w)));
    const totalPhysScale = (drawPhysW / canvasDim.w) * zoom;
    const exactIntScale = totalPhysScale >= 1 && Math.abs(totalPhysScale - Math.round(totalPhysScale)) < 0.002;
    originalCssStyle = {
      width: `${drawPhysW / safeDpr}px`,
      height: `${drawPhysH / safeDpr}px`,
      imageRendering: exactIntScale ? 'pixelated' : 'auto',
    };
  }
  const resolvedSharpen = sharpenLevel && sharpenLevel !== 'off'
    ? sharpenLevel
    : (sharpenEnabled ? 'medium' : 'off');
  const sharpenMatrix = resolvedSharpen === 'high'
    ? '0 -0.5 0 -0.5 3.0 -0.5 0 -0.5 0'
    : resolvedSharpen === 'low'
      ? '0 -0.18 0 -0.18 1.72 -0.18 0 -0.18 0'
      : '0 -0.32 0 -0.32 2.28 -0.32 0 -0.32 0';
  const canvasInlineStyle = {
    ...originalCssStyle,
    ...(resolvedSharpen !== 'off' ? { filter: `url(#${sharpFilterId})` } : null),
    ...(nativeCursorCss ? { cursor: nativeCursorCss } : null),
  };

  return (
    <div className={`canvas-workspace tier-${tier}`} ref={containerRef}>
      <svg width="0" height="0" style={{ position: 'absolute', pointerEvents: 'none' }} aria-hidden="true">
        <defs>
          <filter id={sharpFilterId} colorInterpolationFilters="sRGB">
            <feConvolveMatrix order="3" kernelMatrix={sharpenMatrix} preserveAlpha="true" />
          </filter>
        </defs>
      </svg>
      <textarea
        ref={imeRef}
        className="remote-ime-input"
        style={{ left: `${imeAnchor.x}px`, top: `${imeAnchor.y}px` }}
        aria-hidden="true"
        tabIndex={-1}
        autoComplete="off"
        autoCorrect="off"
        autoCapitalize="off"
        spellCheck={false}
        onCompositionStart={() => {
          composingRef.current = true;
          releaseAllPressedKeys();
        }}
        onCompositionEnd={(e) => {
          composingRef.current = false;
          flushImeText(e.data || '');
        }}
        onBeforeInput={(e) => {
          const ne = e.nativeEvent;
          if (!canControl || composingRef.current || ne?.isComposing) return;
          if (ne?.inputType === 'deleteContentBackward' && !imeRef.current?.value) {
            e.preventDefault();
            transport?.sendJson({ type: MSG.INPUT_KEY, action: 'tap', vk: 0x08, code: 'Backspace' });
          }
        }}
        onInput={(e) => {
          if (!composingRef.current && !e.nativeEvent?.isComposing) flushImeText();
        }}
        onKeyDown={handleImeKeyDown}
        onKeyUp={handleImeKeyUp}
        onBlur={() => {
          composingRef.current = false;
          if (imeRef.current) imeRef.current.value = '';
          setDirectKeyboard(false);
          releaseAllPressedKeys();
        }}
      />
      <div
        ref={stageRef}
        className={`canvas-stage view-${viewMode}`}
        onContextMenu={(e) => e.preventDefault()}
        onMouseDown={(e) => {
          if (canControl && !isTouch && e.target === stageRef.current) {
            e.preventDefault();
            focusIme(false);
          }
        }}
        onDragOver={(e) => {
          if (e.dataTransfer?.types?.includes('Files')) {
            e.preventDefault();
            if (!dragOverFiles) setDragOverFiles(true);
          }
        }}
        onDragLeave={() => setDragOverFiles(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDragOverFiles(false);
          const files = e.dataTransfer?.files;
          if (files && files.length > 0) {
            void onDropFiles?.(files);
          }
        }}
        onTouchStart={handleTouchStart}
        onTouchMove={handleTouchMove}
        onTouchEnd={handleTouchEnd}
        onTouchCancel={handleTouchCancel}
      >
        {!hasFrame && (
          <div className="canvas-placeholder">
            <div className="spinner" />
            <p>正在等待远端画面首帧...</p>
          </div>
        )}
        {dragOverFiles && (
          <div className="rd-drop-overlay">
            <span>松开鼠标即可上传文件到远端电脑</span>
          </div>
        )}
        {pointerLocked && (
          <div className="rd-pointer-lock-pill">
            <span>鼠标相对锁定中（按 Esc 退出）</span>
          </div>
        )}
        {dropUploadProgress && (
          <div className="rd-upload-progress" onMouseDown={(e) => e.stopPropagation()}>
            <div className="rd-upload-progress-head">
              <strong>正在上传 ({dropUploadProgress.index}/{dropUploadProgress.count})</strong>
              <button type="button" className="btn-ghost" onClick={() => onCancelDropUpload?.()}>
                取消
              </button>
            </div>
            <div className="rd-upload-progress-name">{dropUploadProgress.fileName}</div>
            <div className="rd-upload-progress-bar">
              <div
                className="rd-upload-progress-fill"
                style={{
                  width: `${dropUploadProgress.total > 0 ? Math.min(100, Math.round((dropUploadProgress.sent / dropUploadProgress.total) * 100)) : 100}%`,
                }}
              />
            </div>
            <div className="rd-upload-progress-meta">
              <span>{(dropUploadProgress.sent / (1024 * 1024)).toFixed(2)} MB / {(dropUploadProgress.total / (1024 * 1024)).toFixed(2)} MB</span>
              <span>{dropUploadProgress.total > 0 ? Math.min(100, Math.round((dropUploadProgress.sent / dropUploadProgress.total) * 100)) : 100}%</span>
            </div>
          </div>
        )}
        <div
          className="canvas-transform"
          style={zoom > 1.001 || pan.x !== 0 || pan.y !== 0
            ? { transform: `translate(${Math.round(pan.x * safeDpr) / safeDpr}px, ${Math.round(pan.y * safeDpr) / safeDpr}px) scale(${zoom})` }
            : undefined}
        >
          <canvas
            ref={(node) => {
              canvasRef.current = node;
              if (canvasRefExternal) canvasRefExternal.current = node;
            }}
            tabIndex={0}
            className={`remote-canvas ${canControl && cursorShape?.png && pointerLocked ? 'has-remote-cursor' : ''}`}
            style={canvasInlineStyle}
            onMouseMove={handleMouseMove}
            onMouseDown={handleMouseDown}
            onMouseUp={handleMouseUp}
            onKeyDown={handleKeyDown}
            onKeyUp={handleKeyUp}
            onBlur={releaseAllPressedKeys}
          />
          {hasFrame && cursorShape?.png && !useNativeDesktopCursor && (() => {
            const rawW = cursorShape.w || 32;
            const rawH = cursorShape.h || 32;
            const curScale = rawW > 40 || rawH > 40 ? 32 / Math.max(rawW, rawH) : 1;
            return (
              <img
                src={`data:image/png;base64,${cursorShape.png}`}
                alt=""
                className="rd-remote-cursor"
                draggable={false}
                style={{
                  left: `${cursorUi.x * 100}%`,
                  top: `${cursorUi.y * 100}%`,
                  width: `${rawW * curScale}px`,
                  height: `${rawH * curScale}px`,
                  marginLeft: `${-(cursorShape.hx || 0) * curScale}px`,
                  marginTop: `${-(cursorShape.hy || 0) * curScale}px`,
                }}
              />
            );
          })()}
          {hasFrame && touchMode === 'trackpad' && !cursorShape?.png && (
            <div
              className="virtual-cursor"
              style={{ left: `${cursorUi.x * 100}%`, top: `${cursorUi.y * 100}%` }}
            />
          )}
        </div>
        {ripple && (
          <div
            className="touch-ripple"
            style={{ left: `${ripple.x}px`, top: `${ripple.y}px`, borderColor: ripple.color }}
          />
        )}

        {directKeyboard && (
          <div className="ime-mode-chip" onTouchStart={(e) => e.stopPropagation()}>
            <span>键盘直连中，可直接输入中英文</span>
            <button type="button" className="btn-ghost" onClick={blurIme}>
              关闭
            </button>
          </div>
        )}

        {showGuide && (
          <div className="gesture-guide-card" onTouchStart={(e) => e.stopPropagation()}>
            <strong>触控操作</strong>
            <p>单指轻点左键，长按或双指轻点右键</p>
            <p>单指上下滑动滚轮，双指捏合缩放</p>
            <p>开启「拖曳」可用于移动窗口或框选</p>
            <button
              type="button"
              className="btn-primary"
              onClick={() => {
                setShowGuide(false);
                try {
                  localStorage.setItem('rd_gesture_guide_seen', '1');
                } catch {}
              }}
            >
              知道了
            </button>
          </div>
        )}

        {immersive && (
          <div
            className="floating-orb-wrap"
            onTouchStart={(e) => e.stopPropagation()}
            onMouseDown={(e) => {
              if (directKeyboard) e.preventDefault();
            }}
          >
            {orbOpen && (
              <div className="floating-orb-menu">
                <button
                  type="button"
                  className="dock-btn"
                  onClick={() => {
                    setOrbOpen(false);
                    onToggleImmersive?.();
                  }}
                >
                  展开栏
                </button>
                <button
                  type="button"
                  className={`dock-btn ${touchMode === 'direct' ? 'active' : ''}`}
                  onClick={() => {
                    setTouchMode((m) => (m === 'trackpad' ? 'direct' : 'trackpad'));
                    setDragLock(false);
                  }}
                >
                  {touchMode === 'direct' ? '直触' : '指针'}
                </button>
                <button
                  type="button"
                  className={`dock-btn ${dragLock ? 'active' : ''}`}
                  onClick={() => setDragLock((v) => !v)}
                >
                  {dragLock ? '拖曳中' : '拖曳'}
                </button>
                <button
                  type="button"
                  className="dock-btn"
                  onClick={() => transport?.sendJson({ type: MSG.INPUT_MOUSE, action: 'click', button: 'right' })}
                >
                  右键
                </button>
                <button
                  type="button"
                  className="dock-btn"
                  onClick={() => {
                    setOrbOpen(false);
                    focusIme();
                  }}
                >
                  键盘
                </button>
                <button
                  type="button"
                  className="dock-btn"
                  onClick={() => {
                    setOrbOpen(false);
                    onToggleImmersive?.();
                    setShowTextBridge(false);
                    setShowVirtualKeys(true);
                  }}
                >
                  快捷键
                </button>
                <button
                  type="button"
                  className="dock-btn"
                  onClick={() => {
                    setOrbOpen(false);
                    onToggleImmersive?.();
                    setShowVirtualKeys(false);
                    setShowTextBridge(true);
                  }}
                >
                  粘贴
                </button>
                {onDisconnect && (
                  <button type="button" className="btn-danger-ghost" onClick={onDisconnect}>
                    断开
                  </button>
                )}
              </div>
            )}
            <button
              type="button"
              className="floating-orb-btn"
              onClick={() => setOrbOpen((v) => !v)}
              title="工具菜单"
              aria-label="工具菜单"
            >
              {orbOpen ? (
                '×'
              ) : (
                <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
                  <circle cx="3" cy="8" r="1.4" />
                  <circle cx="8" cy="8" r="1.4" />
                  <circle cx="13" cy="8" r="1.4" />
                </svg>
              )}
            </button>
          </div>
        )}
      </div>

      {/* Adaptive Touch / Virtual Input Controls (always visible on Phone/Tablet unless immersive) */}
      {!immersive && (tier !== 'desktop' || isTouch || showVirtualKeys || showTextBridge) && (
        <div
          className="touch-dock"
          onMouseDown={(e) => {
            // In direct-keyboard mode, keep focus on the IME sink so tapping a
            // dock button never dismisses the soft keyboard mid-typing.
            if (directKeyboard) e.preventDefault();
          }}
        >
          {showTextBridge && (
            <form className="text-bridge-bar" onSubmit={sendTextToHost}>
              <input
                type="text"
                value={textInput}
                onChange={(e) => setTextInput(e.target.value)}
                placeholder="粘贴一整段文字后回车，插入到远端光标处（日常打字请用「键盘」按钮）"
              />
              <button type="submit" className="btn-primary">插入</button>
              <button type="button" className="btn-ghost" onClick={() => setShowTextBridge(false)}>收起</button>
            </form>
          )}

          {showVirtualKeys && (
            <div className="virtual-keys-drawer">
              <div className="mod-row">
                {['ctrl', 'alt', 'shift', 'meta'].map((m) => (
                  <button
                    key={m}
                    type="button"
                    className={`vkey-btn ${stickyMods[m] ? 'active' : ''}`}
                    onClick={() => toggleSticky(m)}
                  >
                    {m === 'meta' ? 'Win' : m.toUpperCase()}
                  </button>
                ))}
                <button type="button" className="vkey-btn" onClick={() => sendHotkey(0x25)}>←</button>
                <button type="button" className="vkey-btn" onClick={() => sendHotkey(0x26)}>↑</button>
                <button type="button" className="vkey-btn" onClick={() => sendHotkey(0x28)}>↓</button>
                <button type="button" className="vkey-btn" onClick={() => sendHotkey(0x27)}>→</button>
              </div>
              <div className="hotkey-row">
                {QUICK_HOTKEYS.map((hk) => (
                  <button
                    key={hk.id}
                    type="button"
                    className="vkey-btn"
                    onClick={() => sendHotkey(hk.vk, hk.mods)}
                  >
                    {hk.label}
                  </button>
                ))}
              </div>
            </div>
          )}

          <div className="dock-toolbar">
            <button
              type="button"
              className={`dock-btn ${touchMode === 'direct' ? 'active' : ''}`}
              onClick={() => {
                setTouchMode((m) => (m === 'trackpad' ? 'direct' : 'trackpad'));
                setDragLock(false);
              }}
            >
              {touchMode === 'direct' ? '直触模式' : '指针模式'}
            </button>

            <button
              type="button"
              className={`dock-btn ${dragLock ? 'active' : ''}`}
              onClick={() => setDragLock((v) => !v)}
            >
              {dragLock ? '拖曳中' : '拖曳'}
            </button>

            <button
              type="button"
              className="dock-btn"
              onClick={() => transport?.sendJson({ type: MSG.INPUT_MOUSE, action: 'click', button: 'right' })}
            >
              右键
            </button>

            <button
              type="button"
              className={`dock-btn ${showVirtualKeys ? 'active' : ''}`}
              onClick={() => {
                setShowVirtualKeys((v) => {
                  const next = !v;
                  if (next) setShowTextBridge(false);
                  return next;
                });
              }}
            >
              快捷键
            </button>

            <button
              type="button"
              className={`dock-btn ${directKeyboard ? 'active' : ''}`}
              onClick={() => (directKeyboard ? blurIme() : focusIme())}
              title="直接在画面上输入文字与中文（无需点发送）"
            >
              键盘
            </button>

            <button
              type="button"
              className={`dock-btn ${showTextBridge ? 'active' : ''}`}
              onClick={() => {
                setShowTextBridge((v) => {
                  const next = !v;
                  if (next) setShowVirtualKeys(false);
                  return next;
                });
              }}
              title="粘贴一整段文字到远端"
            >
              粘贴
            </button>

            {zoom > 1.02 && (
              <button
                type="button"
                className="dock-btn"
                onClick={() => {
                  zoomRef.current = 1;
                  panRef.current = { x: 0, y: 0 };
                  setZoom(1);
                  setPan({ x: 0, y: 0 });
                }}
              >
                重置 {zoom}×
              </button>
            )}

            <button
              type="button"
              className="dock-btn"
              onClick={() => setShowGuide((v) => !v)}
              title="查看触控手势说明"
            >
              手势
            </button>

            {onToggleImmersive && (
              <button
                type="button"
                className="dock-btn"
                onClick={() => {
                  setOrbOpen(false);
                  onToggleImmersive();
                }}
              >
                收起
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
