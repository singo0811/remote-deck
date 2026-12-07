import React, { useEffect, useRef, useState } from 'react';

const CHANNEL_LABEL = {
  lan: { text: '局域网', cls: 'badge-lan' },
  tailscale: { text: '组网', cls: 'badge-lan' },
  tunnel: { text: '隧道', cls: 'badge-relay' },
  webrtc: { text: '直连', cls: 'badge-p2p' },
  relay: { text: '中继', cls: 'badge-relay' },
};

const SYSTEM_SHORTCUTS = [
  { label: '任务管理器', keys: 'Ctrl+Shift+Esc', vk: 0x1b, mods: { ctrl: true, shift: true } },
  { label: '安全选项', keys: 'Ctrl+Alt+Del', vk: 0x2e, mods: { ctrl: true, alt: true } },
  { label: '显示桌面', keys: 'Win+D', vk: 68, mods: { meta: true } },
  { label: '切换窗口', keys: 'Alt+Tab', vk: 0x09, mods: { alt: true } },
  { label: '运行命令', keys: 'Win+R', vk: 82, mods: { meta: true } },
  { label: '锁定屏幕', keys: 'Win+L', vk: 76, mods: { meta: true } },
  { label: '开始菜单', keys: 'Win', vk: 0x5b, mods: {} },
];

export function TopHud({
  tier,
  sessionInfo,
  telemetry,
  activeTab,
  onChangeTab,
  displays,
  activeDisplayId,
  onChangeDisplay,
  qualityPreset,
  onChangeQuality,
  audioEnabled,
  onToggleAudio,
  privacyEnabled,
  onTogglePrivacy,
  onToggleImmersive,
  onSyncClipboard,
  clipSync,
  onToggleClipSync,
  codecMode,
  h264Ready,
  onChangeCodec,
  onSendHotkey,
  pointerLocked = false,
  onTogglePointerLock,
  onToggleFullscreen,
  onDisconnect,
  permissions,
}) {
  const [openMenu, setOpenMenu] = useState(''); // '' | 'hotkey' | 'more'
  const actionsRef = useRef(null);

  useEffect(() => {
    if (!openMenu) return undefined;
    const onDocDown = (e) => {
      if (actionsRef.current && !actionsRef.current.contains(e.target)) {
        setOpenMenu('');
      }
    };
    document.addEventListener('pointerdown', onDocDown);
    return () => document.removeEventListener('pointerdown', onDocDown);
  }, [openMenu]);

  const ch = CHANNEL_LABEL[telemetry.channel || sessionInfo?.channel] || {
    text: '已连接',
    cls: 'badge-lan',
  };

  const switchTab = (tab) => {
    setOpenMenu('');
    onChangeTab(tab);
  };

  return (
    <header className={`top-hud tier-${tier}`}>
      <div className="hud-left">
        <div className="hud-device">
          <span className="dot online" />
          <strong className="hud-name">{sessionInfo?.deviceName || sessionInfo?.deviceId}</strong>
          <span className={`link-badge ${ch.cls}`}>{ch.text}</span>
        </div>
        <div className="hud-metrics">
          <span>{telemetry.rttMs != null ? `${telemetry.rttMs}ms` : '--'}</span>
          <span>{telemetry.fps}fps</span>
          {tier !== 'phone' && <span>{telemetry.kbps}kbps</span>}
        </div>
      </div>

      <nav className="hud-tabs" aria-label="工作区切换">
        <button
          type="button"
          className={`hud-tab ${activeTab === 'screen' ? 'active' : ''}`}
          onClick={() => switchTab('screen')}
        >
          画面
        </button>
        {permissions?.terminal !== false && (
          <button
            type="button"
            className={`hud-tab ${activeTab === 'terminal' ? 'active' : ''}`}
            onClick={() => switchTab('terminal')}
          >
            终端
          </button>
        )}
        {permissions?.files !== false && (
          <button
            type="button"
            className={`hud-tab ${activeTab === 'files' ? 'active' : ''}`}
            onClick={() => switchTab('files')}
          >
            文件
          </button>
        )}
        {tier === 'desktop' && (
          <button
            type="button"
            className={`hud-tab ${activeTab === 'split' ? 'active' : ''}`}
            onClick={() => switchTab('split')}
          >
            分屏
          </button>
        )}
        <button
          type="button"
          className={`hud-tab ${activeTab === 'phones' ? 'active' : ''}`}
          onClick={() => switchTab('phones')}
        >
          手机
        </button>
      </nav>

      <div className="hud-actions" ref={actionsRef}>
        {displays.length > 1 && (
          <select
            className="compact-select"
            value={activeDisplayId}
            onChange={(e) => onChangeDisplay(Number(e.target.value))}
            aria-label="切换显示器"
          >
            {displays.map((d) => (
              <option key={d.id} value={d.id}>
                屏 {d.id + 1} ({d.width}x{d.height})
              </option>
            ))}
          </select>
        )}

        <select
          className="compact-select"
          value={qualityPreset}
          onChange={(e) => onChangeQuality(e.target.value)}
          aria-label="画质档位"
        >
          <option value="auto">自动</option>
          <option value="eco">流畅</option>
          <option value="hd">高清</option>
          <option value="uhd">超清</option>
          <option value="extreme">极清</option>
          <option value="original">原画</option>
        </select>

        {permissions?.control !== false && (activeTab === 'screen' || activeTab === 'split') && onSendHotkey && (
          <div className="hud-hotkey-wrap">
            <button
              type="button"
              className={`btn-ghost ${openMenu === 'hotkey' ? 'btn-active-pill' : ''}`}
              onClick={() => setOpenMenu((m) => (m === 'hotkey' ? '' : 'hotkey'))}
              title="发送系统组合键"
            >
              快捷键
            </button>
            {openMenu === 'hotkey' && (
              <div className="hud-hotkey-menu">
                {SYSTEM_SHORTCUTS.map((sc) => (
                  <button
                    key={sc.label}
                    type="button"
                    className="hud-hotkey-item"
                    onClick={() => {
                      onSendHotkey(sc.vk, sc.mods);
                      setOpenMenu('');
                    }}
                  >
                    <span>{sc.label}</span>
                    <kbd>{sc.keys}</kbd>
                  </button>
                ))}
              </div>
            )}
          </div>
        )}

        {permissions?.audio !== false && (
          <button
            type="button"
            className={`btn-ghost ${audioEnabled ? 'btn-active-pill' : ''}`}
            onClick={onToggleAudio}
            title="系统声音"
          >
            {audioEnabled ? '声音开' : '声音'}
          </button>
        )}

        <div className="hud-more-wrap">
          <button
            type="button"
            className={`btn-ghost ${openMenu === 'more' ? 'btn-active-pill' : ''}`}
            onClick={() => setOpenMenu((m) => (m === 'more' ? '' : 'more'))}
          >
            更多
          </button>
          {openMenu === 'more' && (
            <div className="hud-more-menu">
              {h264Ready && (
                <button
                  type="button"
                  className="hud-more-item"
                  onClick={() => {
                    onChangeCodec(codecMode === 'h264' ? 'jpeg' : 'h264');
                    setOpenMenu('');
                  }}
                >
                  <span>视频编码</span>
                  <span className="hud-more-state on">{codecMode === 'h264' ? 'H.264' : 'JPEG'}</span>
                </button>
              )}

              {permissions?.control !== false && (
                <button
                  type="button"
                  className="hud-more-item"
                  onClick={() => {
                    onTogglePrivacy();
                    setOpenMenu('');
                  }}
                >
                  <span>防窥黑屏</span>
                  <span className={`hud-more-state ${privacyEnabled ? 'on' : ''}`}>
                    {privacyEnabled ? '已开启' : '关闭'}
                  </span>
                </button>
              )}

              <button
                type="button"
                className="hud-more-item"
                onClick={() => {
                  onSyncClipboard();
                  setOpenMenu('');
                }}
              >
                <span>同步剪贴板</span>
                <span className="hud-more-state">立即</span>
              </button>

              {permissions?.control !== false && (
                <button
                  type="button"
                  className="hud-more-item"
                  onClick={() => {
                    onToggleClipSync();
                    setOpenMenu('');
                  }}
                >
                  <span>自动剪贴同步</span>
                  <span className={`hud-more-state ${clipSync ? 'on' : ''}`}>
                    {clipSync ? '已开启' : '关闭'}
                  </span>
                </button>
              )}

              {permissions?.control !== false && tier === 'desktop' && (activeTab === 'screen' || activeTab === 'split') && onTogglePointerLock && (
                <button
                  type="button"
                  className="hud-more-item"
                  onClick={() => {
                    onTogglePointerLock();
                    setOpenMenu('');
                  }}
                >
                  <span>相对鼠标锁定</span>
                  <span className={`hud-more-state ${pointerLocked ? 'on' : ''}`}>
                    {pointerLocked ? '已锁定' : '关闭'}
                  </span>
                </button>
              )}

              <div className="hud-more-divider" />

              {activeTab === 'screen' && (
                <button
                  type="button"
                  className="hud-more-item"
                  onClick={() => {
                    setOpenMenu('');
                    onToggleImmersive();
                  }}
                >
                  <span>沉浸模式</span>
                  <span className="hud-more-state">收起顶栏</span>
                </button>
              )}

              <button
                type="button"
                className="hud-more-item"
                onClick={() => {
                  setOpenMenu('');
                  onToggleFullscreen();
                }}
              >
                <span>{tier === 'phone' ? '横屏全屏' : '全屏显示'}</span>
                <span className="hud-more-state" />
              </button>
            </div>
          )}
        </div>

        <span className="hud-sep" />

        <button type="button" className="btn-danger-ghost" onClick={onDisconnect}>
          断开
        </button>
      </div>
    </header>
  );
}
