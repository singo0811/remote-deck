import React, { useEffect, useRef, useState } from 'react';
import { useDeviceEnvironment } from './lib/device.js';
import { applyTheme, getThemeMode, subscribeSystemTheme } from './lib/theme.js';
import { accountApiBase, consumeTokenFromUrl as consumeAccountTokenFromUrl, isCapacitorNative } from './lib/account.js';
import { WindowTabBar } from './components/WindowTabBar.jsx';
import { ConnectView } from './components/ConnectView.jsx';
import { SessionWorkspace } from './components/SessionWorkspace.jsx';

const MOBILE_PRIVACY_KEY = 'rd_mobile_privacy_accepted_v1';

export function App() {
  const desktopApi = typeof window !== 'undefined' ? window.remoteDeckDesktop : null;

  const [themeMode, setThemeMode] = useState(() => getThemeMode());
  const [effectiveTheme, setEffectiveTheme] = useState(() => applyTheme(getThemeMode()));
  const [layoutOverride, setLayoutOverride] = useState('auto');
  const env = useDeviceEnvironment(layoutOverride);

  const [tabs, setTabs] = useState([]);
  const [activeTabId, setActiveTabId] = useState('home');
  const [winMaximized, setWinMaximized] = useState(false);
  const [thumbTick, setThumbTick] = useState(0);
  const [focusSignal, setFocusSignal] = useState(0);
  const [navCommand, setNavCommand] = useState(null);
  const [hostSummary, setHostSummary] = useState(null);

  // Incoming chat message when this machine is acting as remote host
  const [hostChatInbox, setHostChatInbox] = useState([]);
  const [hostReplyDraft, setHostReplyDraft] = useState('');
  const [bannerToast, setBannerToast] = useState('');
  const [updateState, setUpdateState] = useState(null);
  const [initialAuthResult] = useState(() => consumeAccountTokenFromUrl());
  const [mobilePrivacyAccepted, setMobilePrivacyAccepted] = useState(() => {
    if (!isCapacitorNative()) return true;
    try {
      return localStorage.getItem(MOBILE_PRIVACY_KEY) === '1';
    } catch {
      return false;
    }
  });
  const activeTabIdRef = useRef(activeTabId);
  activeTabIdRef.current = activeTabId;
  const lastBackPressRef = useRef(0);

  useEffect(() => {
    const eff = applyTheme(themeMode);
    setEffectiveTheme(eff);
    if (themeMode !== 'system') return undefined;
    return subscribeSystemTheme(() => {
      setEffectiveTheme(applyTheme('system'));
    });
  }, [themeMode]);

  useEffect(() => {
    if (!isCapacitorNative()) return;
    const sb = window.Capacitor?.Plugins?.StatusBar;
    sb?.setStyle?.({ style: effectiveTheme === 'dark' ? 'DARK' : 'LIGHT' })?.catch?.(() => {});
  }, [effectiveTheme]);

  useEffect(() => {
    if (!isCapacitorNative()) return undefined;
    const capApp = window.Capacitor?.Plugins?.App;
    if (!capApp?.addListener) return undefined;
    let handle = null;
    Promise.resolve(
      capApp.addListener('backButton', () => {
        if (activeTabIdRef.current !== 'home') {
          setActiveTabId('home');
          return;
        }
        const now = Date.now();
        if (now - lastBackPressRef.current < 2000) {
          capApp.exitApp?.();
          return;
        }
        lastBackPressRef.current = now;
        setBannerToast('再按一次返回键退出应用');
        setTimeout(() => setBannerToast((cur) => (cur === '再按一次返回键退出应用' ? '' : cur)), 2000);
      }),
    ).then((h) => { handle = h; }).catch(() => {});
    return () => {
      try { handle?.remove?.(); } catch {}
    };
  }, []);

  useEffect(() => {
    if ('serviceWorker' in navigator) {
      if (desktopApi || isCapacitorNative()) {
        navigator.serviceWorker.getRegistrations()
          .then((regs) => Promise.all(regs.map((r) => r.unregister())))
          .catch(() => {});
        if ('caches' in window) {
          caches.keys()
            .then((names) => Promise.all(names.filter((n) => n.startsWith('remotedeck-shell-')).map((n) => caches.delete(n))))
            .catch(() => {});
        }
      } else {
        navigator.serviceWorker.register('./sw.js').catch(() => {});
      }
    }
    if (initialAuthResult === 'wechat_failed') {
      setBannerToast('微信登录未完成');
      setTimeout(() => setBannerToast(''), 3000);
    } else if (initialAuthResult) {
      setBannerToast('账号已登录');
      setTimeout(() => setBannerToast(''), 2500);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!desktopApi) return undefined;
    desktopApi.winIsMaximized?.().then((val) => setWinMaximized(Boolean(val))).catch(() => {});
    desktopApi.getUpdateState?.().then((st) => { if (st) setUpdateState(st); }).catch(() => {});
    const unsubMax = desktopApi.onWinMaximized?.((m) => setWinMaximized(Boolean(m)));
    const unsubUpdate = desktopApi.onUpdateState?.((st) => setUpdateState(st || null));
    const unsubChat = desktopApi.onHostChat?.((msg) => {
      if (!msg?.text) return;
      setHostChatInbox((prev) => [...prev.slice(-19), msg]);
    });
    return () => {
      unsubMax?.();
      unsubUpdate?.();
      unsubChat?.();
    };
  }, [desktopApi]);

  const openSessionTab = (req) => {
    const id = `sess-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const title = req.alias || req.deviceName || req.deviceId || req.serverUrl || '远程会话';
    setTabs((prev) => [
      ...prev,
      {
        id,
        title,
        status: 'connecting',
        channel: req.mode,
        rttMs: null,
        config: req,
      },
    ]);
    setActiveTabId(id);
  };

  // Support URL deep link launch (?mode=direct&id=...&pin=...)
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const qs = new URLSearchParams(window.location.search);
    const qPin = qs.get('pin');
    const qId = qs.get('id') || '';
    const qMode = qs.get('mode') === 'direct' ? 'direct' : 'auto';
    if (qPin) {
      try {
        const cleanUrl = new URL(window.location.href);
        cleanUrl.searchParams.delete('pin');
        window.history.replaceState({}, '', cleanUrl.toString());
      } catch {}
      if (qMode === 'direct' || qId) {
        openSessionTab({
          mode: qMode,
          serverUrl: window.location.origin,
          deviceId: qId.trim(),
          pin: qPin.trim(),
        });
      }
    }
  }, []);

  const closeSessionTab = (tabId) => {
    const idx = tabs.findIndex((t) => t.id === tabId);
    const next = tabs.filter((t) => t.id !== tabId);
    setTabs(next);
    if (activeTabId === tabId) {
      if (next.length > 0) {
        const fallback = next[Math.max(0, idx - 1)] || next[0];
        setActiveTabId(fallback.id);
      } else {
        setActiveTabId('home');
      }
    }
  };

  const updateTabState = (tabId, patch) => {
    setTabs((prev) => prev.map((t) => (t.id === tabId ? { ...t, ...patch } : t)));
  };

  const cycleTheme = () => {
    setThemeMode((cur) => (cur === 'light' ? 'dark' : cur === 'dark' ? 'system' : 'light'));
  };

  return (
    <div className={`app-shell tier-${env.tier}`}>
      <WindowTabBar
        tabs={tabs}
        activeTabId={activeTabId}
        onSelectTab={setActiveTabId}
        onCloseTab={closeSessionTab}
        onNewTab={() => {
          setActiveTabId('home');
          setFocusSignal((n) => n + 1);
        }}
        themeMode={themeMode}
        effectiveTheme={effectiveTheme}
        onCycleTheme={cycleTheme}
        desktopApi={desktopApi}
        winMaximized={winMaximized}
        updateState={updateState}
        hostSummary={hostSummary}
        onNavigateHome={(cmd) => setNavCommand({ ...cmd, nonce: Date.now() })}
      />

      {bannerToast && (
        <div className="ime-mode-chip" style={{ top: '46px' }}>
          <span>{bannerToast}</span>
        </div>
      )}

      <div className="workspace-body">
        <div className={`workspace-pane ${activeTabId === 'home' ? '' : 'hidden'}`}>
          <ConnectView
            tier={env.tier}
            themeMode={themeMode}
            effectiveTheme={effectiveTheme}
            onChangeTheme={setThemeMode}
            onOpenSession={openSessionTab}
            layoutOverride={layoutOverride}
            onChangeLayoutOverride={setLayoutOverride}
            desktopApi={desktopApi}
            updateState={updateState}
            thumbTick={thumbTick}
            focusSignal={focusSignal}
            navCommand={navCommand}
            onHostSummary={setHostSummary}
          />
        </div>

        {tabs.map((tab) => (
          <SessionWorkspace
            key={tab.id}
            tabId={tab.id}
            config={tab.config}
            tier={env.tier}
            isTouch={env.isTouch}
            desktopApi={desktopApi}
            isActiveTab={activeTabId === tab.id}
            onGoHome={() => setActiveTabId('home')}
            onCloseSelf={() => closeSessionTab(tab.id)}
            onStateChange={updateTabState}
            onThumbnailSaved={() => setThumbTick((n) => n + 1)}
          />
        ))}
      </div>

      {hostChatInbox.length > 0 && (
        <div className="host-chat-toast">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <strong style={{ fontSize: '12.5px' }}>控制端消息</strong>
            <button type="button" className="btn-ghost" onClick={() => setHostChatInbox([])}>关闭</button>
          </div>
          <div style={{ maxHeight: '110px', overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: '5px' }}>
            {hostChatInbox.map((m, i) => (
              <div key={m.id || i} style={{ fontSize: '12px', padding: '5px 8px', borderRadius: '6px', background: 'var(--bg-subtle)' }}>
                <strong>{m.from === 'host' ? '我' : (m.sender || '对方')}: </strong>
                <span>{m.text}</span>
              </div>
            ))}
          </div>
          <form
            style={{ display: 'flex', gap: '6px' }}
            onSubmit={async (e) => {
              e.preventDefault();
              const clean = hostReplyDraft.trim();
              if (!clean) return;
              const sent = await desktopApi?.sendHostChat?.({ text: clean });
              if (sent) setHostChatInbox((prev) => [...prev.slice(-19), sent]);
              setHostReplyDraft('');
            }}
          >
            <input
              type="text"
              className="input-control"
              style={{ height: '30px', fontSize: '12px' }}
              value={hostReplyDraft}
              onChange={(e) => setHostReplyDraft(e.target.value)}
              placeholder="回复控制端..."
            />
            <button type="submit" className="btn-primary btn-sm">回复</button>
          </form>
        </div>
      )}
      {!mobilePrivacyAccepted && (
        <div className="modal-backdrop" style={{ zIndex: 200 }}>
          <div className="modal-card" style={{ width: 'min(420px, calc(100vw - 32px))' }}>
            <div className="modal-header">
              <span>用户协议与隐私政策</span>
            </div>
            <p className="muted" style={{ lineHeight: 1.65, margin: 0 }}>
              感谢使用 RemoteDeck！为保护您的个人信息与设备安全，在您开始使用前请阅读并确认
              {' '}
              <a href={`${accountApiBase()}/terms`} target="_blank" rel="noopener noreferrer">《用户协议》</a>
              {' '}与{' '}
              <a href={`${accountApiBase()}/privacy`} target="_blank" rel="noopener noreferrer">《隐私政策》</a>
              。本应用仅在您主动发起远程控制、登录同步设备或文件传输时使用必要网络与剪贴板能力。
            </p>
            <div className="modal-foot">
              <button
                type="button"
                className="btn-secondary"
                onClick={() => {
                  window.Capacitor?.Plugins?.App?.exitApp?.();
                }}
              >
                暂不同意
              </button>
              <button
                type="button"
                className="btn-primary"
                onClick={() => {
                  try { localStorage.setItem(MOBILE_PRIVACY_KEY, '1'); } catch {}
                  setMobilePrivacyAccepted(true);
                }}
              >
                同意并继续
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
export default App;
