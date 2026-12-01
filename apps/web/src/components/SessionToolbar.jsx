import React, { useEffect, useRef, useState } from 'react';

const CHANNEL_TEXT = {
  webrtc: 'P2P',
  lan: '局域网',
  tailscale: '组网',
  tunnel: '隧道',
  relay: '中继',
};

const QUALITY_OPTIONS = [
  { key: 'auto', label: '自动' },
  { key: 'eco', label: '流畅' },
  { key: 'balanced', label: '均衡' },
  { key: 'hd', label: '超清' },
  { key: 'uhd', label: '原画' },
];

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
  viewMode,
  onChangeViewMode,
  qualityPreset,
  onChangeQuality,
  codecMode,
  h264Ready,
  clientCaps,
  hostCaps,
  onChangeCodec,
  chroma444 = false,
  onToggleChroma444,
  idleRefine = true,
  onToggleIdleRefine,
  sharpenEnabled = false,
  onToggleSharpen,
  matchDisplay = false,
  onToggleMatchDisplay,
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
  const qualityAnchorRef = useRef(null);
  const hotkeyAnchorRef = useRef(null);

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

  const curQualityLabel = QUALITY_OPTIONS.find((o) => o.key === qualityPreset)?.label || '自动';
  const hevcSupported = Boolean(clientCaps?.hevc && hostCaps?.hevc);
  const isVideoCodec = codecMode === 'h264' || codecMode === 'hevc';
  const chroma444Supported = Boolean(
    hostCaps?.chroma444 &&
    ((clientCaps?.hevc_444 && hostCaps?.hevc) || (isVideoCodec && codecMode === 'h264' && clientCaps?.h264_444)),
  );
  const hasSharpEnhancement = chroma444 || sharpenEnabled || matchDisplay;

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
              title="画质、编码与清晰度增强设置"
            >
              画质 {chroma444 ? '4:4:4' : curQualityLabel}
            </button>
            {qualityOpen && (
              <div className="quality-popover" role="dialog" aria-label="画质与清晰度设置">
                <div className="quality-section">
                  <div className="quality-section-title">清晰度档位</div>
                  <div className="quality-pills">
                    {QUALITY_OPTIONS.map((opt) => (
                      <button
                        key={opt.key}
                        type="button"
                        className={`quality-pill ${qualityPreset === opt.key ? 'active' : ''}`}
                        onClick={() => onChangeQuality(opt.key)}
                      >
                        {opt.label}
                      </button>
                    ))}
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

                    <div className="quality-toggle-row">
                      <div className="quality-toggle-meta">
                        <strong>画面边缘锐化</strong>
                        <span>缩放适配窗口时增强文字对比</span>
                      </div>
                      <button
                        type="button"
                        role="switch"
                        aria-checked={sharpenEnabled}
                        aria-label="画面边缘锐化"
                        className={`rd-switch ${sharpenEnabled ? 'on' : ''}`}
                        onClick={onToggleSharpen}
                      >
                        <span className="rd-switch-thumb" />
                      </button>
                    </div>

                    {sessionInfo?.platform === 'win32' && permissions?.control !== false && (
                      <div className="quality-toggle-row">
                        <div className="quality-toggle-meta">
                          <strong>适配本机分辨率</strong>
                          <span>临时调整远端桌面比例，断开恢复</span>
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
