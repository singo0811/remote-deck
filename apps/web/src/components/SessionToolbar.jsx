import React, { useEffect, useRef, useState } from 'react';
import {
  BITRATE_LIMITS,
  FPS_OPTIONS,
  QUALITY_TIERS,
  RESOLUTION_OPTIONS,
  SCENE_PRESETS,
  SHARPEN_OPTIONS,
  normalizeQualityKey,
} from '../lib/presets.js';

const CHANNEL_TEXT = {
  webrtc: 'P2P',
  lan: '局域网',
  tailscale: '组网',
  tunnel: '隧道',
  relay: '中继',
};

const HOTKEYS = [
  { label: 'Ctrl+Alt+Del 安全选项', vk: 0x2e, mods: { ctrl: true, alt: true } },
  { label: 'Ctrl+Shift+Esc 任务管理器', vk: 0x1b, mods: { ctrl: true, shift: true } },
  { label: 'Win+D 显示桌面', vk: 68, mods: { meta: true } },
  { label: 'Alt+Tab 切换窗口', vk: 0x09, mods: { alt: true } },
  { label: 'Win+R 运行窗口', vk: 82, mods: { meta: true } },
  { label: 'Win+L 锁屏', vk: 76, mods: { meta: true } },
];

export function SessionToolbar({
  tier,
  pinned,
  onTogglePin,
  sessionInfo,
  telemetry,
  activeTab,
  onChangeTab,
  displays,
  activeDisplayId,
  onChangeDisplay,
  windows = [],
  activeWindowId = 0,
  onRefreshWindows,
  onChangeWindow,
  viewMode,
  onChangeViewMode,
  qualityPreset,
  onChangeQuality,
  resolutionKey = 'native',
  onChangeResolution,
  targetFps = 30,
  onChangeFps,
  customBitrateKbps = 0,
  onChangeBitrate,
  onApplyScene,
  streamState = null,
  codecMode,
  h264Ready,
  clientCaps,
  hostCaps,
  onChangeCodec,
  chroma444 = false,
  onToggleChroma444,
  idleRefine = true,
  onToggleIdleRefine,
  sharpenLevel = 'off',
  onChangeSharpenLevel,
  matchDisplay = false,
  onToggleMatchDisplay,
  onSetRemoteDisplayMode,
  audioEnabled,
  onToggleAudio,
  privacyEnabled,
  onTogglePrivacy,
  clipSync,
  onToggleClipSync,
  onSyncClipboard,
  pointerLocked,
  onTogglePointerLock,
  onSendHotkey,
  onScreenshot,
  recording = false,
  onToggleRecord,
  chatOpen,
  unreadChat,
  onToggleChat,
  onToggleFullscreen,
  onGoHome,
  onDisconnect,
  permissions,
}) {
  const [hovering, setHovering] = useState(false);
  const [hotkeyOpen, setHotkeyOpen] = useState(false);
  const [qualityOpen, setQualityOpen] = useState(false);
  const [sliderKbps, setSliderKbps] = useState(customBitrateKbps || 0);
  const bitrateDebounceRef = useRef(0);
  const qualityAnchorRef = useRef(null);
  const hotkeyAnchorRef = useRef(null);

  useEffect(() => {
    setSliderKbps(customBitrateKbps || 0);
  }, [customBitrateKbps]);

  useEffect(() => () => window.clearTimeout(bitrateDebounceRef.current), []);

  useEffect(() => {
    if (!qualityOpen && !hotkeyOpen) return undefined;
    const onDown = (e) => {
      if (qualityOpen && qualityAnchorRef.current && !qualityAnchorRef.current.contains(e.target)) {
        setQualityOpen(false);
      }
      if (hotkeyOpen && hotkeyAnchorRef.current && !hotkeyAnchorRef.current.contains(e.target)) {
        setHotkeyOpen(false);
      }
    };
    const onKey = (e) => {
      if (e.key === 'Escape') {
        setQualityOpen(false);
        setHotkeyOpen(false);
      }
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [qualityOpen, hotkeyOpen]);

  const chText = CHANNEL_TEXT[telemetry?.channel || sessionInfo?.channel] || '已连接';
  const rttText = telemetry?.rttMs != null ? `${telemetry.rttMs} ms` : '';
  const fpsText = telemetry?.fps > 0 ? `${telemetry.fps} FPS` : '';

  const normalizedQualityKey = normalizeQualityKey(qualityPreset);
  const curQualityTier = QUALITY_TIERS.find((o) => o.key === normalizedQualityKey) || QUALITY_TIERS[0];
  const curQualityLabel = curQualityTier.label;
  const hevcSupported = Boolean(clientCaps?.hevc && hostCaps?.hevc);
  const isVideoCodec = codecMode === 'h264' || codecMode === 'hevc';
  const chroma444Supported = Boolean(
    hostCaps?.chroma444 &&
    ((clientCaps?.hevc_444 && hostCaps?.hevc) || (isVideoCodec && codecMode === 'h264' && clientCaps?.h264_444)),
  );
  const hasSharpEnhancement = chroma444 || sharpenLevel !== 'off' || matchDisplay || customBitrateKbps > 0 || resolutionKey !== 'native' || targetFps > 30;
  const activeDispObj = displays.find((d, idx) => (d.id ?? idx) === activeDisplayId) || displays[0] || null;
  const displayModes = Array.isArray(activeDispObj?.modes) ? activeDispObj.modes : [];
  const effectiveBitrateMbps = sliderKbps > 0
    ? `${Math.round(sliderKbps / 1000)} Mbps`
    : (curQualityTier.targetKbps > 0 ? `自动 (${Math.round(curQualityTier.targetKbps / 1000)}M)` : '自动');
  const scheduleBitrateCommit = (nextVal) => {
    setSliderKbps(nextVal);
    window.clearTimeout(bitrateDebounceRef.current);
    bitrateDebounceRef.current = window.setTimeout(() => {
      onChangeBitrate?.(nextVal);
    }, 180);
  };

  const controls = (
    <>
      {tier === 'desktop' && (
        <button
          type="button"
          className={`btn-ghost ${pinned ? 'active' : ''}`}
          onClick={onTogglePin}
          title={pinned ? '取消固定悬浮栏 (移开鼠标自动收起)' : '固定顶部悬浮栏'}
        >
          {pinned ? '已钉' : '钉住'}
        </button>
      )}

      <button type="button" className="btn-ghost" onClick={onGoHome} title="返回主页 (保持会话在后台运行)">
        主页
      </button>

      <div className="hud-sep" />

      {permissions?.view !== false && (
        <button
          type="button"
          className={`btn-ghost ${activeTab === 'screen' ? 'active' : ''}`}
          onClick={() => onChangeTab('screen')}
        >
          桌面
        </button>
      )}
      {permissions?.files !== false && (
        <button
          type="button"
          className={`btn-ghost ${activeTab === 'files' ? 'active' : ''}`}
          onClick={() => onChangeTab('files')}
        >
          文件
        </button>
      )}
      {permissions?.terminal !== false && (
        <button
          type="button"
          className={`btn-ghost ${activeTab === 'terminal' ? 'active' : ''}`}
          onClick={() => onChangeTab('terminal')}
        >
          终端
        </button>
      )}
      {tier === 'desktop' && permissions?.view !== false && permissions?.terminal !== false && (
        <button
          type="button"
          className={`btn-ghost ${activeTab === 'split' ? 'active' : ''}`}
          onClick={() => onChangeTab('split')}
        >
          分屏
        </button>
      )}

      {(activeTab === 'screen' || activeTab === 'split') && (
        <>
          <div className="hud-sep" />
          {displays.length > 1 && (
            <select
              className="hud-select"
              value={activeDisplayId}
              onChange={(e) => onChangeDisplay(Number(e.target.value))}
              aria-label="选择显示器"
            >
              {displays.map((d, i) => (
                <option key={d.id ?? i} value={d.id ?? i}>
                  屏幕 {i + 1}
                </option>
              ))}
            </select>
          )}

          {sessionInfo?.engine === 'rust' && onChangeWindow && (
            <select
              className="hud-select"
              style={{ maxWidth: '150px' }}
              value={activeWindowId}
              onFocus={() => onRefreshWindows?.()}
              onChange={(e) => onChangeWindow(Number(e.target.value))}
              aria-label="单窗口远控"
              title="切换为单应用窗口独立远控（OpenUU 模式）"
            >
              <option value={0}>全部桌面</option>
              {windows.map((w) => (
                <option key={w.id} value={w.id}>
                  {(w.title || w.processName || `窗口 ${w.id}`).slice(0, 18)}
                </option>
              ))}
            </select>
          )}

          <select
            className="hud-select"
            value={viewMode}
            onChange={(e) => onChangeViewMode(e.target.value)}
            aria-label="画面缩放模式"
          >
            <option value="fit">适应窗口</option>
            <option value="original">原始 1:1</option>
            <option value="stretch">铺满拉伸</option>
          </select>

          <div className="hud-popover-anchor" ref={qualityAnchorRef}>
            <button
              type="button"
              className={`btn-ghost ${qualityOpen || hasSharpEnhancement ? 'active' : ''}`}
              aria-expanded={qualityOpen}
              onClick={() => {
                setHotkeyOpen(false);
                setQualityOpen((v) => !v);
              }}
              title="画质、分辨率、帧率、码率与清晰度增强设置"
            >
              画质 {chroma444 ? '4:4:4' : curQualityLabel}{targetFps >= 45 ? ` ${targetFps}` : ''}
            </button>
            {qualityOpen && (
              <div className="quality-popover" role="dialog" aria-label="画质与清晰度设置">
                <div className="quality-status-bar">
                  <strong>
                    {streamState?.encoder || (codecMode === 'jpeg' ? 'jpeg' : codecMode)}
                    {streamState?.width > 0 ? ` | ${streamState.width}x${streamState.height}` : (activeDispObj ? ` | ${activeDispObj.width}x${activeDispObj.height}` : '')}
                  </strong>
                  <span>
                    {telemetry?.fps > 0 ? `${telemetry.fps} FPS` : `${targetFps} FPS`}
                    {telemetry?.kbps > 0 ? ` | ${(telemetry.kbps / 1000).toFixed(1)} Mbps` : (streamState?.kbps > 0 ? ` | ${(streamState.kbps / 1000).toFixed(0)}M 上限` : '')}
                  </span>
                </div>

                {onApplyScene && (
                  <div className="quality-section">
                    <div className="quality-section-title">快捷方案</div>
                    <div className="quality-pills">
                      {SCENE_PRESETS.map((sc) => {
                        const isSceneActive =
                          normalizedQualityKey === sc.qualityKey &&
                          resolutionKey === sc.resolutionKey &&
                          targetFps === sc.fps &&
                          sliderKbps === sc.customBitrateKbps &&
                          idleRefine === sc.idleRefine &&
                          sharpenLevel === sc.sharpenLevel;
                        return (
                          <button
                            key={sc.key}
                            type="button"
                            className={`quality-pill ${isSceneActive ? 'active' : ''}`}
                            onClick={() => onApplyScene(sc.key)}
                          >
                            {sc.label}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}

                <div className="quality-section">
                  <div className="quality-section-title">画质档位</div>
                  <div className="quality-pills">
                    {QUALITY_TIERS.map((opt) => (
                      <button
                        key={opt.key}
                        type="button"
                        className={`quality-pill ${normalizedQualityKey === opt.key ? 'active' : ''}`}
                        onClick={() => onChangeQuality(opt.key)}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="quality-section">
                  <div className="quality-section-head">
                    <span className="quality-section-title">传输分辨率</span>
                    <span className="quality-section-hint">仅缩放传输，不闪本机屏</span>
                  </div>
                  <div className="quality-pills">
                    {RESOLUTION_OPTIONS.map((opt) => (
                      <button
                        key={opt.key}
                        type="button"
                        className={`quality-pill ${resolutionKey === opt.key ? 'active' : ''}`}
                        onClick={() => onChangeResolution?.(opt.key)}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="quality-section">
                  <div className="quality-section-title">帧率上限</div>
                  <div className="quality-pills">
                    {FPS_OPTIONS.map((fps) => (
                      <button
                        key={fps}
                        type="button"
                        className={`quality-pill ${targetFps === fps ? 'active' : ''}`}
                        onClick={() => onChangeFps?.(fps)}
                      >
                        {fps} FPS
                      </button>
                    ))}
                  </div>
                </div>

                <div className="quality-section">
                  <div className="quality-section-head">
                    <span className="quality-section-title">码率上限</span>
                    <span className="quality-section-hint">{effectiveBitrateMbps}</span>
                  </div>
                  <div className="quality-slider-row">
                    <button
                      type="button"
                      className={`quality-pill ${sliderKbps === 0 ? 'active' : ''}`}
                      onClick={() => {
                        window.clearTimeout(bitrateDebounceRef.current);
                        setSliderKbps(0);
                        onChangeBitrate?.(0);
                      }}
                    >
                      自动
                    </button>
                    <input
                      type="range"
                      className="quality-range"
                      min={BITRATE_LIMITS.minKbps}
                      max={BITRATE_LIMITS.maxKbps}
                      step={BITRATE_LIMITS.stepKbps}
                      value={sliderKbps > 0 ? sliderKbps : (curQualityTier.targetKbps || 12000)}
                      aria-label="自定义码率上限"
                      onChange={(e) => scheduleBitrateCommit(Number(e.target.value))}
                    />
                  </div>
                </div>

                {h264Ready && (
                  <div className="quality-section">
                    <div className="quality-section-title">视频编码</div>
                    <div className="quality-pills">
                      <button
                        type="button"
                        className={`quality-pill ${codecMode === 'h264' ? 'active' : ''}`}
                        onClick={() => onChangeCodec('h264')}
                      >
                        H.264
                      </button>
                      <button
                        type="button"
                        className={`quality-pill ${codecMode === 'hevc' ? 'active' : ''}`}
                        disabled={!hevcSupported}
                        title={hevcSupported ? '相同码率下文字与纹理更锐利' : '当前主控端或被控端不支持 HEVC'}
                        onClick={() => hevcSupported && onChangeCodec('hevc')}
                      >
                        HEVC
                      </button>
                      <button
                        type="button"
                        className={`quality-pill ${codecMode === 'jpeg' ? 'active' : ''}`}
                        onClick={() => onChangeCodec('jpeg')}
                      >
                        JPEG
                      </button>
                    </div>
                  </div>
                )}

                <div className="quality-section">
                  <div className="quality-section-title">文字与画面增强</div>
                  <div className="quality-toggle-list">
                    <div className="quality-toggle-row">
                      <div className="quality-toggle-meta">
                        <strong>静止无损补强</strong>
                        <span>停顿后自动补发无损 RGB 画面</span>
                      </div>
                      <button
                        type="button"
                        role="switch"
                        aria-checked={idleRefine}
                        aria-label="静止无损补强"
                        className={`rd-switch ${idleRefine ? 'on' : ''}`}
                        onClick={onToggleIdleRefine}
                      >
                        <span className="rd-switch-thumb" />
                      </button>
                    </div>

                    <div className="quality-toggle-row">
                      <div className="quality-toggle-meta">
                        <strong>真彩 4:4:4</strong>
                        <span>消除代码/表格中彩色细字模糊</span>
                      </div>
                      <button
                        type="button"
                        role="switch"
                        aria-checked={chroma444}
                        aria-label="真彩 4:4:4"
                        disabled={!chroma444Supported && !chroma444}
                        title={!chroma444Supported ? '需要 H.264/HEVC 视频编码且两端支持 4:4:4' : '开启全色度 4:4:4 编码'}
                        className={`rd-switch ${chroma444 ? 'on' : ''}`}
                        onClick={onToggleChroma444}
                      >
                        <span className="rd-switch-thumb" />
                      </button>
                    </div>

                    <div className="quality-section">
                      <div className="quality-section-title">画面边缘锐化</div>
                      <div className="quality-pills">
                        {SHARPEN_OPTIONS.map((opt) => (
                          <button
                            key={opt.key}
                            type="button"
                            className={`quality-pill ${sharpenLevel === opt.key ? 'active' : ''}`}
                            onClick={() => onChangeSharpenLevel?.(opt.key)}
                          >
                            {opt.label}
                          </button>
                        ))}
                      </div>
                    </div>

                    {sessionInfo?.platform === 'win32' && permissions?.control !== false && (
                      <div className="quality-section">
                        <div className="quality-section-head">
                          <span className="quality-section-title">远端桌面分辨率</span>
                          <span className="quality-section-hint">切换物理屏会短暂黑屏</span>
                        </div>
                        {displayModes.length > 0 && (
                          <div className="quality-mode-row">
                            <select
                              className="hud-select"
                              aria-label="选择远端物理显示器分辨率"
                              value={activeDispObj ? `${activeDispObj.width}x${activeDispObj.height}` : ''}
                              onChange={(e) => {
                                const parts = String(e.target.value || '').split('x');
                                const w = Number(parts[0]) || 0;
                                const h = Number(parts[1]) || 0;
                                if (w > 0 && h > 0) onSetRemoteDisplayMode?.(w, h);
                              }}
                            >
                              {activeDispObj && !displayModes.some((m) => m.width === activeDispObj.width && m.height === activeDispObj.height) && (
                                <option value={`${activeDispObj.width}x${activeDispObj.height}`}>
                                  {activeDispObj.width}x{activeDispObj.height} (当前)
                                </option>
                              )}
                              {displayModes.map((m) => (
                                <option key={`${m.width}x${m.height}`} value={`${m.width}x${m.height}`}>
                                  {m.width}x{m.height} ({m.freq}Hz)
                                </option>
                              ))}
                            </select>
                            {matchDisplay && (
                              <button
                                type="button"
                                className="quality-pill"
                                onClick={() => onSetRemoteDisplayMode?.(0, 0)}
                              >
                                恢复
                              </button>
                            )}
                          </div>
                        )}
                        <div className="quality-toggle-row">
                          <div className="quality-toggle-meta">
                            <strong>适配本机比例</strong>
                            <span>临时调整远端桌面，断线 15 秒后自动恢复</span>
                          </div>
                          <button
                            type="button"
                            role="switch"
                            aria-checked={matchDisplay}
                            aria-label="适配本机分辨率"
                            className={`rd-switch ${matchDisplay ? 'on' : ''}`}
                            onClick={onToggleMatchDisplay}
                          >
                            <span className="rd-switch-thumb" />
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                </div>
              </div>
            )}
          </div>
        </>
      )}

      <div className="hud-sep" />

      {permissions?.control !== false && (
        <div className="hud-popover-anchor" ref={hotkeyAnchorRef}>
          <button
            type="button"
            className={`btn-ghost ${hotkeyOpen ? 'active' : ''}`}
            onClick={() => {
              setQualityOpen(false);
              setHotkeyOpen((v) => !v);
            }}
          >
            快捷键
          </button>
          {hotkeyOpen && (
            <div
              className="modal-card"
              style={{
                position: 'absolute',
                top: 'calc(100% + 6px)',
                left: 0,
                width: '210px',
                padding: '6px',
                gap: '2px',
                zIndex: 60,
              }}
            >
              {HOTKEYS.map((hk) => (
                <button
                  key={hk.label}
                  type="button"
                  className="btn-ghost"
                  style={{ justifyContent: 'flex-start', width: '100%' }}
                  onClick={() => {
                    setHotkeyOpen(false);
                    onSendHotkey(hk.vk, hk.mods);
                  }}
                >
                  {hk.label}
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      <button type="button" className="btn-ghost" onClick={onSyncClipboard} title="推拉剪贴板">
        剪贴板
      </button>

      {permissions?.control !== false && (
        <button
          type="button"
          className={`btn-ghost ${clipSync ? 'active' : ''}`}
          onClick={onToggleClipSync}
          title="开启后远端复制内容自动同步到本机"
        >
          {clipSync ? '剪贴同步中' : '同步'}
        </button>
      )}

      {permissions?.audio !== false && (
        <button
          type="button"
          className={`btn-ghost ${audioEnabled ? 'active' : ''}`}
          onClick={onToggleAudio}
        >
          {audioEnabled ? '声音开' : '声音'}
        </button>
      )}

      {permissions?.control !== false && tier === 'desktop' && (activeTab === 'screen' || activeTab === 'split') && (
        <button
          type="button"
          className={`btn-ghost ${pointerLocked ? 'active' : ''}`}
          onClick={onTogglePointerLock}
          title="锁定鼠标相对位移"
        >
          {pointerLocked ? '已锁鼠标' : '锁鼠标'}
        </button>
      )}

      {(activeTab === 'screen' || activeTab === 'split') && (
        <>
          <button
            type="button"
            className={`btn-ghost ${privacyEnabled ? 'active' : ''}`}
            onClick={onTogglePrivacy}
          >
            {privacyEnabled ? '黑屏中' : '防窥黑屏'}
          </button>
          <button type="button" className="btn-ghost" onClick={onScreenshot} title="保存当前画面为 PNG 截图">
            截图
          </button>
          <button
            type="button"
            className={recording ? 'btn-danger-ghost active' : 'btn-ghost'}
            onClick={onToggleRecord}
            title="将远程画面录制为本地 WebM 视频"
          >
            {recording ? '停止录屏' : '录屏'}
          </button>
        </>
      )}

      <button
        type="button"
        className={`btn-ghost ${chatOpen ? 'active' : ''}`}
        onClick={onToggleChat}
      >
        <span>聊天</span>
        {unreadChat > 0 && <span className="badge-pill accent">{unreadChat}</span>}
      </button>

      <button type="button" className="btn-ghost" onClick={onToggleFullscreen}>
        {tier === 'phone' ? '横屏' : '全屏'}
      </button>

      <span className="badge-pill ok">
        <span>{chText}</span>
        {fpsText && <span>{fpsText}</span>}
        {rttText && <span>{rttText}</span>}
      </span>

      {(streamState?.engine || sessionInfo?.engine) && (
        <span
          className={`rd-engine-pill ${(streamState?.engine || sessionInfo?.engine) === 'rust' ? 'rust' : ''}`}
          title="远端原生采集引擎"
        >
          {(streamState?.engine || sessionInfo?.engine) === 'rust' ? 'Rust DXGI' : 'Go'}
        </span>
      )}

      <button type="button" className="btn-danger-ghost" onClick={onDisconnect}>
        断开
      </button>
    </>
  );

  if (tier !== 'desktop') {
    return <header className={`top-hud tier-${tier}`}>{controls}</header>;
  }

  if (pinned || activeTab !== 'screen') {
    return <header className="session-docked-hud">{controls}</header>;
  }

  const visible = hovering || hotkeyOpen || qualityOpen;

  return (
    <div
      className="session-hud-anchor"
      onMouseEnter={() => setHovering(true)}
      onMouseLeave={() => setHovering(false)}
    >
      <div
        className="session-hud-trigger"
        onClick={() => setHovering(true)}
        title="展开工具栏"
      >
        <div className="session-hud-notch" />
      </div>
      <div className={`session-float-hud ${visible ? '' : 'hidden-auto'}`}>
        {controls}
      </div>
    </div>
  );
}
