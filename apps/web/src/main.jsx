import React from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App.jsx';
import './styles.css';

class AppErrorBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = { error: null };
  }

  static getDerivedStateFromError(error) {
    return { error: error || new Error('界面渲染失败') };
  }

  componentDidCatch(error) {
    try {
      window.__rdBootError = error?.stack || error?.message || String(error);
    } catch {}
  }

  render() {
    if (!this.state.error) return this.props.children;
    const msg = String(this.state.error?.message || this.state.error || '未知错误');
    const resetAndReload = async () => {
      try {
        const keys = [];
        for (let i = 0; i < localStorage.length; i += 1) {
          const k = localStorage.key(i);
          if (k && (k.startsWith('remotedeck.') || k.startsWith('rd_'))) keys.push(k);
        }
        for (const k of keys) localStorage.removeItem(k);
      } catch {}
      try {
        if ('serviceWorker' in navigator) {
          const regs = await navigator.serviceWorker.getRegistrations();
          await Promise.all(regs.map((r) => r.unregister()));
        }
        if ('caches' in window) {
          const names = await caches.keys();
          await Promise.all(names.map((n) => caches.delete(n)));
        }
      } catch {}
      window.location.reload();
    };
    return (
      <div
        style={{
          minHeight: '100vh',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          padding: 24,
          background: '#f4f5f7',
          color: '#1f2329',
          fontFamily: 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
        }}
      >
        <div
          style={{
            maxWidth: 460,
            width: '100%',
            background: '#ffffff',
            borderRadius: 12,
            padding: 24,
            boxShadow: '0 6px 24px rgba(15, 23, 42, 0.08)',
          }}
        >
          <h2 style={{ margin: '0 0 8px', fontSize: 18 }}>界面渲染异常</h2>
          <p style={{ margin: '0 0 12px', fontSize: 13, color: '#64748b', lineHeight: 1.6 }}>
            页面加载过程中发生异常，可尝试重新加载或清理本地缓存。
          </p>
          <pre
            style={{
              margin: '0 0 16px',
              padding: 10,
              borderRadius: 8,
              background: '#f8fafc',
              fontSize: 12,
              overflow: 'auto',
              maxHeight: 140,
            }}
          >
            {msg}
          </pre>
          <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
            <button
              type="button"
              onClick={() => window.location.reload()}
              style={{
                padding: '8px 14px',
                borderRadius: 8,
                border: 'none',
                background: '#2563eb',
                color: '#ffffff',
                cursor: 'pointer',
              }}
            >
              重新加载
            </button>
            <button
              type="button"
              onClick={() => void resetAndReload()}
              style={{
                padding: '8px 14px',
                borderRadius: 8,
                border: '1px solid #cbd5e1',
                background: '#ffffff',
                color: '#1f2329',
                cursor: 'pointer',
              }}
            >
              重置本地缓存并重载
            </button>
            {window.remoteDeckDesktop?.relaunchSafeGpu ? (
              <button
                type="button"
                onClick={() => void window.remoteDeckDesktop.relaunchSafeGpu()}
                style={{
                  padding: '8px 14px',
                  borderRadius: 8,
                  border: '1px solid #cbd5e1',
                  background: '#ffffff',
                  color: '#1f2329',
                  cursor: 'pointer',
                }}
              >
                关闭硬件加速并重启
              </button>
            ) : null}
          </div>
        </div>
      </div>
    );
  }
}

createRoot(document.getElementById('root')).render(
  <AppErrorBoundary>
    <App />
  </AppErrorBoundary>,
);
