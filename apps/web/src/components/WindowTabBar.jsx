import React, { useEffect, useRef, useState } from 'react';
import * as account from '../lib/account.js';

export function WindowTabBar({
  tabs,
  activeTabId,
  onSelectTab,
  onCloseTab,
  onNewTab,
  themeMode,
  effectiveTheme,
  onCycleTheme,
  desktopApi,
  winMaximized,
  updateState,
  onNavigateHome,
  hostSummary = null,
}) {
  const [openMenu, setOpenMenu] = useState(''); // '' | 'mirror' | 'notice' | 'account' | 'more'
  const [accountUser, setAccountUser] = useState(() => (account.getToken() ? account.loadProfile() : null));
  const [accountDevs, setAccountDevs] = useState([]);
  const [aboutOpen, setAboutOpen] = useState(false);
  const actionsRef = useRef(null);

  const showWinControls = desktopApi?.platform === 'win32';
  const showUpdatePill =
    desktopApi &&
    updateState &&
    (updateState.status === 'available' ||
      updateState.status === 'downloading' ||
      updateState.status === 'ready' ||
      updateState.status === 'hot-ready');

  useEffect(() => {
    if (!openMenu) return undefined;
    const onDown = (e) => {
      if (actionsRef.current && !actionsRef.current.contains(e.target)) {
        setOpenMenu('');
      }
    };
    const onKey = (e) => {
      if (e.key === 'Escape') setOpenMenu('');
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [openMenu]);

  useEffect(() => {
    if (openMenu !== 'account' && openMenu !== 'mirror') return;
    let alive = true;
    const tok = account.getToken();
    if (!tok) {
      setAccountUser(null);
      setAccountDevs([]);
      return undefined;
    }
    const cached = account.loadProfile();
    setAccountUser(cached);
    if (!cached) {
      account.me(tok).then((res) => {
        if (!alive) return;
        if (res?.ok && res.user) {
          account.saveProfile(res.user);
          setAccountUser(res.user);
        } else if (res?.status === 401) {
          account.setToken('');
          setAccountUser(null);
          setAccountDevs([]);
        }
      }).catch(() => {});
    }
    account.listDevices(tok).then((res) => {
      if (!alive) return;
      if (res?.ok && Array.isArray(res.devices)) setAccountDevs(res.devices);
      else if (res?.status === 401) {
        account.setToken('');
        setAccountUser(null);
        setAccountDevs([]);
      }
    }).catch(() => {});
    return () => { alive = false; };
  }, [openMenu]);

  const mobileDevs = accountDevs.filter((d) => {
    const p = String(d?.platform || '').toLowerCase();
    return p.includes('harmony') || p.includes('android') || p.includes('ios') || String(d?.deviceId || '').startsWith('PH-');
  });

  const navAndClose = (view, section) => {
    setOpenMenu('');
    onSelectTab('home');
    onNavigateHome?.({ view, section });
  };

  const displayName = accountUser?.email || accountUser?.username || '';
  const maskedName = displayName.length > 8 && displayName.includes('@')
    ? `${displayName.slice(0, 3)}****${displayName.slice(displayName.indexOf('@'))}`
    : displayName;

  return (
    <>
      <header className="rd-tabbar">
        <div
          className="rd-tabbar-brand"
          onClick={() => onSelectTab('home')}
          title="RemoteDeck 主页"
        >
          <img src="./icon.svg" alt="RemoteDeck" />
          <span>RemoteDeck</span>
        </div>

        <div className="rd-tabs-strip" role="tablist" aria-label="工作区标签栏">
          {tabs.length > 0 && (
            <>
              <button
                type="button"
                role="tab"
                aria-selected={activeTabId === 'home'}
                className={`rd-tab ${activeTabId === 'home' ? 'active' : ''}`}
                onClick={() => onSelectTab('home')}
              >
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9">
                  <rect x="2" y="4" width="20" height="14" rx="2.5" />
                  <path d="M8 21h8M12 18v3" />
                </svg>
                <span className="rd-tab-title">设备列表</span>
              </button>

              {tabs.map((tab) => {
                const dotClass =
                  tab.status === 'connected'
                    ? 'ok'
                    : tab.status === 'connecting' || tab.status === 'reconnecting'
                      ? 'warn'
                      : 'err';
                return (
                  <div
                    key={tab.id}
                    role="tab"
                    tabIndex={0}
                    aria-selected={activeTabId === tab.id}
                    className={`rd-tab ${activeTabId === tab.id ? 'active' : ''}`}
                    onClick={() => onSelectTab(tab.id)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        onSelectTab(tab.id);
                      }
                    }}
                    title={`${tab.title}${tab.rttMs != null ? ` (${tab.rttMs} ms)` : ''}`}
                  >
                    <span className={`status-dot ${dotClass}`} />
                    <span className="rd-tab-title">{tab.title}</span>
                    <button
                      type="button"
                      className="rd-tab-close"
                      aria-label={`关闭 ${tab.title}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        onCloseTab(tab.id);
                      }}
                    >
                      ×
                    </button>
                  </div>
                );
              })}

              <button
                type="button"
                className="rd-tab-add"
                title="新建远程连接"
                aria-label="新建远程连接"
                onClick={onNewTab}
              >
                +
              </button>
            </>
          )}
        </div>

        <div className="rd-tabbar-actions" ref={actionsRef}>
          {showUpdatePill && (
            <button
              type="button"
              className={`rd-update-pill ${updateState.status === 'ready' || updateState.status === 'hot-ready' ? 'ready' : ''}`}
              disabled={updateState.status === 'downloading' || updateState.status === 'installing'}
              title={
                updateState.status === 'hot-ready'
                  ? `前端热更新 v${updateState.latestVersion} 已就绪，点击立即刷新界面`
                  : updateState.status === 'ready'
                    ? `v${updateState.latestVersion} 已下载完成，点击重启并升级`
                    : updateState.status === 'downloading'
                      ? `正在后台下载更新 (${updateState.progress || 0}%)`
                      : `发现${updateState.updateMode === 'hot' ? '轻量热更新' : '新版本'} v${updateState.latestVersion}，点击下载`
              }
              onClick={() => {
                if (updateState.status === 'ready' || updateState.status === 'hot-ready') void desktopApi.installUpdate?.();
                else if (updateState.status === 'available') void desktopApi.downloadUpdate?.();
              }}
            >
              {updateState.status === 'hot-ready'
                ? `热更新 v${updateState.latestVersion}`
                : updateState.status === 'ready'
                  ? `重启升级 v${updateState.latestVersion}`
                  : updateState.status === 'downloading'
                    ? `下载更新 ${updateState.progress || 0}%`
                    : updateState.updateMode === 'hot'
                      ? `热更 v${updateState.latestVersion}`
                      : `新版本 v${updateState.latestVersion}`}
            </button>
          )}

          {/* 1. 无线投屏 / 副屏 (仅桌面端可用) */}
          {desktopApi && (
          <div className="rd-top-pop-anchor">
            <button
              type="button"
              className={`rd-top-icon-btn ${openMenu === 'mirror' ? 'active' : ''}`}
              title="无线投屏与手机连接"
              aria-label="无线投屏与手机连接"
              onClick={() => setOpenMenu((m) => (m === 'mirror' ? '' : 'mirror'))}
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
                <rect x="2" y="5" width="13" height="10" rx="2" />
                <rect x="11" y="9" width="11" height="10" rx="2" fill="var(--tabbar-bg)" />
              </svg>
            </button>

            {openMenu === 'mirror' && (
              <div className="rd-top-popover" style={{ width: '276px' }}>
                <div className="rd-pop-section">
                  <div className="rd-pop-title-row">
                    <strong>无线投屏</strong>
                    <span className="rd-soft-tag">局域网超低延迟</span>
                  </div>
                  <p className="rd-pop-desc">
                    可在电脑端直接投屏操控鸿蒙 / 安卓手机与平板，支持 60fps 硬件解码与双向输入。
                  </p>
                </div>
                <div className="rd-pop-divider" />
                <div className="rd-pop-section">
                  <div className="rd-pop-subhead">
                    <span>可连接移动设备</span>
                    <button
                      type="button"
                      className="rd-link-btn"
                      onClick={() => navAndClose('phones')}
                    >
                      打开投屏页
                    </button>
                  </div>
                  {mobileDevs.length > 0 ? (
                    <div className="rd-pop-list">
                      {mobileDevs.map((dev) => (
                        <button
                          key={dev.deviceId}
                          type="button"
                          className="rd-pop-row-btn"
                          onClick={() => navAndClose('phones')}
                        >
                          <span className="rd-mini-os-badge mobile">
                            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                              <rect x="6" y="2" width="12" height="20" rx="2" />
                              <path d="M11 18h2" />
                            </svg>
                          </span>
                          <span className="rd-pop-row-text">{dev.name || dev.deviceId}</span>
                        </button>
                      ))}
                    </div>
                  ) : (
                    <div className="rd-pop-empty">点击「打开投屏页」连接 USB 或局域网手机</div>
                  )}
                </div>
              </div>
            )}
          </div>
          )}

          {/* 2. 消息与本机状态 */}
          <div className="rd-top-pop-anchor">
            <button
              type="button"
              className={`rd-top-icon-btn ${openMenu === 'notice' ? 'active' : ''}`}
              title="连接状态与通知"
              aria-label="连接状态与通知"
              onClick={() => setOpenMenu((m) => (m === 'notice' ? '' : 'notice'))}
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
                <path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9" />
                <path d="M13.73 21a2 2 0 0 1-3.46 0" />
              </svg>
              {showUpdatePill ? <span className="rd-top-dot" /> : null}
            </button>

            {openMenu === 'notice' && (
              <div className="rd-top-popover" style={{ width: '300px' }}>
                <div className="rd-pop-section">
                  <div className="rd-pop-title-row">
                    <strong>系统与通知</strong>
                    <span className={`badge-pill ${hostSummary?.relayConnected ? 'ok' : ''}`}>
                      {hostSummary?.relayConnected ? '直连就绪' : '局域网在线'}
                    </span>
                  </div>
                </div>
                <div className="rd-pop-divider" />
                <div className="rd-pop-section" style={{ gap: '8px' }}>
                  <div className="rd-notice-card">
                    <div className="rd-notice-title">
                      <span>Rust 原生零卡顿采集引擎</span>
                      <span className="rd-soft-tag">{hostSummary?.engine === 'rust' ? '已启用' : '就绪'}</span>
                    </div>
                    <p className="rd-pop-desc">
                      已默认启用局域网与 P2P 直连优先，支持大尺寸关键帧可靠传输与自动断流恢复。
                    </p>
                  </div>
                  {hostSummary?.activeSessions > 0 && (
                    <div className="rd-notice-card">
                      <div className="rd-notice-title">
                        <span>当前有 {hostSummary.activeSessions} 路远程连接</span>
                        {desktopApi?.disconnectAllSessions && (
                          <button
                            type="button"
                            className="rd-link-btn danger"
                            onClick={() => {
                              void desktopApi.disconnectAllSessions();
                              setOpenMenu('');
                            }}
                          >
                            全部断开
                          </button>
                        )}
                      </div>
                    </div>
                  )}
                  {showUpdatePill && (
                    <div className="rd-notice-card">
                      <div className="rd-notice-title">
                        <span>新版本 v{updateState.latestVersion} 可用</span>
                        <button
                          type="button"
                          className="rd-link-btn"
                          onClick={() => navAndClose('settings', 'general')}
                        >
                          查看
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>

          {/* 3. 账号卡片 */}
          <div className="rd-top-pop-anchor">
            <button
              type="button"
              className={`rd-top-icon-btn ${openMenu === 'account' ? 'active' : ''}`}
              title="账号"
              aria-label="账号"
              onClick={() => setOpenMenu((m) => (m === 'account' ? '' : 'account'))}
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
                <circle cx="12" cy="8.5" r="3.5" />
                <path d="M5 20c1.4-3.2 4-4.8 7-4.8s5.6 1.6 7 4.8" />
              </svg>
            </button>

            {openMenu === 'account' && (
              <div className="rd-top-popover rd-acct-popover">
                {accountUser ? (
                  <>
                    <div className="rd-acct-pop-head">
                      <div className="rd-acct-pop-avatar">
                        <svg width="24" height="24" viewBox="0 0 24 24" fill="currentColor">
                          <circle cx="12" cy="8.5" r="4" />
                          <path d="M4.5 20c1.3-3.6 4.1-5.5 7.5-5.5s6.2 1.9 7.5 5.5" />
                        </svg>
                      </div>
                      <div className="rd-acct-pop-name">{maskedName || '已登录用户'}</div>
                      <div className="rd-acct-pop-sub">同账号设备已自动同步 ({accountDevs.length} 台)</div>
                    </div>
                    <div className="rd-acct-pop-footer">
                      <button type="button" className="rd-link-btn" onClick={() => navAndClose('account')}>
                        账号与设备
                      </button>
                      <span className="rd-pop-vsep" />
                      <button
                        type="button"
                        className="rd-link-btn"
                        onClick={() => {
                          account.setToken('');
                          setAccountUser(null);
                          setAccountDevs([]);
                          setOpenMenu('');
                          onNavigateHome?.({ view: 'all', refreshAccount: true });
                        }}
                      >
                        退出登录
                      </button>
                    </div>
                  </>
                ) : (
                  <div className="rd-acct-pop-head">
                    <div className="rd-acct-pop-avatar">
                      <svg width="24" height="24" viewBox="0 0 24 24" fill="currentColor">
                        <circle cx="12" cy="8.5" r="4" />
                        <path d="M4.5 20c1.3-3.6 4.1-5.5 7.5-5.5s6.2 1.9 7.5 5.5" />
                      </svg>
                    </div>
                    <div className="rd-acct-pop-name">未登录账号</div>
                    <div className="rd-acct-pop-sub">登录后跨设备自动同步在线列表</div>
                    <button
                      type="button"
                      className="btn-primary btn-sm"
                      style={{ width: '100%', marginTop: '10px' }}
                      onClick={() => navAndClose('account')}
                    >
                      立即登录 / 注册
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>

          {/* 4. 更多菜单 (≡) */}
          <div className="rd-top-pop-anchor">
            <button
              type="button"
              className={`rd-top-icon-btn ${openMenu === 'more' ? 'active' : ''}`}
              title="更多菜单"
              aria-label="更多菜单"
              onClick={() => setOpenMenu((m) => (m === 'more' ? '' : 'more'))}
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round">
                <path d="M4 7h16M4 12h16M4 17h16" />
              </svg>
            </button>

            {openMenu === 'more' && (
              <div className="rd-top-popover rd-menu-popover">
                <button
                  type="button"
                  className="rd-menu-item"
                  onClick={() => {
                    onCycleTheme?.();
                    setOpenMenu('');
                  }}
                >
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
                    {effectiveTheme === 'dark' ? (
                      <>
                        <circle cx="12" cy="12" r="4" />
                        <path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" />
                      </>
                    ) : (
                      <path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z" />
                    )}
                  </svg>
                  <span>切换外观 ({themeMode === 'system' ? '跟随系统' : effectiveTheme === 'dark' ? '深色' : '浅色'})</span>
                </button>
                {desktopApi && (
                  <button
                    type="button"
                    className="rd-menu-item"
                    onClick={() => navAndClose('settings', 'security')}
                  >
                    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
                      <rect x="4" y="11" width="16" height="10" rx="2" />
                      <path d="M8 11V7a4 4 0 0 1 8 0v4" />
                    </svg>
                    <span>安全与权限</span>
                  </button>
                )}
                <button
                  type="button"
                  className="rd-menu-item"
                  onClick={() => navAndClose('all', 'howto')}
                >
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
                    <circle cx="12" cy="12" r="9" />
                    <path d="M12 8v8M8 12h8" />
                  </svg>
                  <span>如何添加设备</span>
                </button>
                <button
                  type="button"
                  className="rd-menu-item"
                  onClick={() => {
                    setOpenMenu('');
                    setAboutOpen(true);
                  }}
                >
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
                    <circle cx="12" cy="12" r="9" />
                    <path d="M12 16v-4M12 8h.01" />
                  </svg>
                  <span>关于 RemoteDeck</span>
                </button>
                <div className="rd-pop-divider" />
                <button
                  type="button"
                  className="rd-menu-item"
                  onClick={() => {
                    if (desktopApi?.checkForUpdates) {
                      desktopApi.checkForUpdates();
                      navAndClose('settings', 'general');
                    } else {
                      setOpenMenu('');
                      window.open(`${account.accountApiBase()}/download`, '_blank', 'noopener,noreferrer');
                    }
                  }}
                >
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
                    <circle cx="12" cy="12" r="9" />
                    <path d="M12 16V8M8.5 11.5L12 8l3.5 3.5" />
                  </svg>
                  <span>{desktopApi ? '检查更新' : '下载客户端'}</span>
                </button>
              </div>
            )}
          </div>

          {showWinControls && (
            <>
              <span className="rd-win-divider" />
              <button
                type="button"
                className="rd-win-btn"
                aria-label="最小化"
                onClick={() => desktopApi.winMinimize?.()}
              >
                <svg width="12" height="12" viewBox="0 0 12 12">
                  <path d="M2 6h8" stroke="currentColor" strokeWidth="1.2" />
                </svg>
              </button>
              <button
                type="button"
                className="rd-win-btn"
                aria-label={winMaximized ? '还原' : '最大化'}
                onClick={() => desktopApi.winToggleMaximize?.()}
              >
                {winMaximized ? (
                  <svg width="12" height="12" viewBox="0 0 12 12" fill="none">
                    <rect x="2" y="4" width="6" height="6" stroke="currentColor" strokeWidth="1.1" />
                    <path d="M4 4V2.2h6V8H8" stroke="currentColor" strokeWidth="1.1" />
                  </svg>
                ) : (
                  <svg width="12" height="12" viewBox="0 0 12 12" fill="none">
                    <rect x="2.2" y="2.2" width="7.6" height="7.6" stroke="currentColor" strokeWidth="1.1" />
                  </svg>
                )}
              </button>
              <button
                type="button"
                className="rd-win-btn close"
                aria-label="关闭窗口"
                onClick={() => desktopApi.winClose?.()}
              >
                <svg width="12" height="12" viewBox="0 0 12 12">
                  <path d="M2.5 2.5l7 7M9.5 2.5l-7 7" stroke="currentColor" strokeWidth="1.2" />
                </svg>
              </button>
            </>
          )}
        </div>
      </header>

      {aboutOpen && (
        <div className="modal-backdrop" onClick={() => setAboutOpen(false)}>
          <div className="modal-card" style={{ width: 'min(380px, calc(100vw - 32px))' }} onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <span>关于 RemoteDeck</span>
              <button type="button" className="btn-ghost" onClick={() => setAboutOpen(false)}>关闭</button>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '12px', padding: '4px 0' }}>
              <img src="./icon.svg" alt="RemoteDeck" style={{ width: '44px', height: '44px', borderRadius: '10px' }} />
              <div>
                <div style={{ fontSize: '15px', fontWeight: 700 }}>RemoteDeck</div>
                <div className="muted">
                  版本 v{updateState?.currentVersion || hostSummary?.uiVersion || hostSummary?.hostVersion || '1.2.20'} (Rust 原生采编引擎)
                </div>
              </div>
            </div>
            <p className="muted" style={{ lineHeight: 1.6 }}>
              面向低延迟跨端办公与远程协助的纯直连优先远程桌面，支持 Windows、macOS、Linux、Android、iOS 与 HarmonyOS。
            </p>
            <div className="modal-foot">
              <button type="button" className="btn-primary btn-sm" onClick={() => setAboutOpen(false)}>知道了</button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
