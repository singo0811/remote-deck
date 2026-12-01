import React from 'react';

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
}) {
  const showWinControls = desktopApi?.platform === 'win32';
  const showUpdatePill =
    desktopApi &&
    updateState &&
    (updateState.status === 'available' ||
      updateState.status === 'downloading' ||
      updateState.status === 'ready' ||
      updateState.status === 'hot-ready');

  return (
    <header className="rd-tabbar" role="tablist" aria-label="工作区标签栏">
      <div className="rd-tabbar-brand">
        <img src="./icon.svg" alt="RemoteDeck" />
        <span>RemoteDeck</span>
      </div>

      <div className="rd-tabs-strip">
        <button
          type="button"
          role="tab"
          aria-selected={activeTabId === 'home'}
          className={`rd-tab ${activeTabId === 'home' ? 'active' : ''}`}
          onClick={() => onSelectTab('home')}
        >
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <rect x="2" y="4" width="20" height="14" rx="2.5" />
            <path d="M8 21h8M12 18v3" />
          </svg>
          <span className="rd-tab-title">主页</span>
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
              aria-selected={activeTabId === tab.id}
              className={`rd-tab ${activeTabId === tab.id ? 'active' : ''}`}
              onClick={() => onSelectTab(tab.id)}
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
      </div>

      <div className="rd-tabbar-actions">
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

        <button
          type="button"
          className="btn-ghost"
          onClick={onCycleTheme}
          title={`当前外观: ${themeMode === 'system' ? '跟随系统' : effectiveTheme === 'dark' ? '深色' : '浅色'} (点击切换)`}
          style={{ height: '26px', padding: '0 8px', fontSize: '11.5px' }}
        >
          {effectiveTheme === 'dark' ? (
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <circle cx="12" cy="12" r="4" />
              <path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" />
            </svg>
          ) : (
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z" />
            </svg>
          )}
          <span>{themeMode === 'system' ? '系统' : effectiveTheme === 'dark' ? '深色' : '浅色'}</span>
        </button>

        {showWinControls && (
          <>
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
  );
}
