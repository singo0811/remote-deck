import React, { useEffect, useMemo, useRef, useState } from 'react';
import QRCode from 'qrcode';
import { accountApiBase, isCapacitorNative } from '../lib/account.js';

export function SwitchRow({ icon = null, title, desc, checked, onChange, disabled = false, showStateLabel = true }) {
  return (
    <div className="uu-setting-row">
      <div className="uu-setting-left">
        {icon ? <span className="uu-setting-icon" aria-hidden="true">{icon}</span> : null}
        <div className="uu-setting-text">
          <div className="settings-row-title">{title}</div>
          {desc ? <div className="settings-row-desc">{desc}</div> : null}
        </div>
      </div>
      <div className="uu-setting-right">
        {showStateLabel ? <span className="uu-switch-state">{checked ? '开' : '关'}</span> : null}
        <button
          type="button"
          role="switch"
          aria-checked={Boolean(checked)}
          disabled={disabled}
          className={`rd-switch ${checked ? 'on' : ''}`}
          onClick={() => onChange(!checked)}
        >
          <span className="rd-switch-thumb" />
        </button>
      </div>
    </div>
  );
}

function SettingIcon({ name }) {
  switch (name) {
    case 'theme':
      return (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
          <circle cx="12" cy="12" r="4" />
          <path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" />
        </svg>
      );
    case 'boot':
      return (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
          <rect x="3" y="4" width="18" height="14" rx="2.5" />
          <path d="M9 11l2 2 4-4M8 21h8" />
        </svg>
      );
    case 'shield':
      return (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
          <path d="M12 3l7 3v5c0 4.5-3 8.2-7 10-4-1.8-7-5.5-7-10V6l7-3z" />
          <path d="M9.5 12l1.8 1.8 3.6-3.8" />
        </svg>
      );
    case 'update':
      return (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
          <path d="M21 12a9 9 0 1 1-2.6-6.4L21 8" />
          <path d="M21 3v5h-5" />
        </svg>
      );
    case 'layout':
      return (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
          <rect x="3" y="4" width="18" height="16" rx="2" />
          <path d="M9 4v16M3 10h18" />
        </svg>
      );
    case 'lock':
      return (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
          <rect x="4" y="11" width="16" height="10" rx="2" />
          <path d="M8 11V7a4 4 0 0 1 8 0v4" />
        </svg>
      );
    case 'key':
      return (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
          <circle cx="8" cy="15" r="4" />
          <path d="M11 12l8.5-8.5M16 7l2.5 2.5M19 4l2 2" />
        </svg>
      );
    case 'assist':
      return (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
          <rect x="3" y="4" width="11" height="9" rx="2" />
          <rect x="10" y="11" width="11" height="9" rx="2" />
        </svg>
      );
    case 'files':
      return (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
          <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z" />
        </svg>
      );
    case 'keyboard':
      return (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
          <rect x="2" y="6" width="20" height="12" rx="2" />
          <path d="M6 10h.01M10 10h.01M14 10h.01M18 10h.01M7 14h10" />
        </svg>
      );
    case 'network':
      return (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
          <circle cx="12" cy="12" r="9" />
          <path d="M3.6 9h16.8M3.6 15h16.8M12 3a13 13 0 0 1 0 18M12 3a13 13 0 0 0 0 18" />
        </svg>
      );
    case 'service':
      return (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
          <rect x="3" y="4" width="18" height="6" rx="1.5" />
          <rect x="3" y="14" width="18" height="6" rx="1.5" />
          <path d="M7 7h.01M7 17h.01" />
        </svg>
      );
    case 'audio':
      return (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
          <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" />
          <path d="M15.5 8.5a5 5 0 0 1 0 7M19 5a9 9 0 0 1 0 14" />
        </svg>
      );
    case 'terminal':
      return (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
          <rect x="3" y="4" width="18" height="16" rx="2" />
          <path d="M7 9l3 3-3 3M13 15h4" />
        </svg>
      );
    default:
      return null;
  }
}

function formatGroupedId(id) {
  return String(id || '').trim();
}

export function publicAddressOf(hostStatus) {
  const raw = hostStatus?.tunnelUrl || hostStatus?.relayUrl || '';
  if (!raw) return '';
  try {
    const url = new URL(String(raw).replace(/^ws:/i, 'http:').replace(/^wss:/i, 'https:'));
    return url.host;
  } catch {
    return '';
  }
}

export function useHostDesk(desktopApi) {
  const [hostStatus, setHostStatus] = useState(null);
  const [showPin, setShowPin] = useState(false);
  const [qrDataUrl, setQrDataUrl] = useState('');
  const [autoLaunch, setAutoLaunch] = useState(false);
  const [adminAuto, setAdminAuto] = useState(false);
  const [svcStatus, setSvcStatus] = useState(null);
  const [svcMsg, setSvcMsg] = useState('');
  const [copiedMsg, setCopiedMsg] = useState('');
  const [natState, setNatState] = useState({ status: 'idle', latencyMs: null, symmetric: false, mappedAddr: '', error: '' });

  useEffect(() => {
    if (!desktopApi) return;
    let mounted = true;
    const applyHostStatus = (st) => {
      if (!mounted || !st) return;
      setHostStatus(st);
    };
    const loadStatus = async () => {
      try {
        const st = await desktopApi.getHostStatus();
        if (st && st.deviceId) {
          applyHostStatus(st);
          return true;
        }
      } catch {}
      if (
        typeof window !== 'undefined' &&
        /^(127\.0\.0\.1|localhost|\[::1\])$/i.test(window.location.hostname)
      ) {
        try {
          // The public health probe only establishes that a host is present.
          // Detailed host status is available through the desktop IPC channel,
          // which already carries the local control token.
          const r = await fetch('/api/health');
          if (r.ok) {
            const info = await r.json();
            if (info?.service === 'remote-deck-host') return false;
          }
        } catch {}
      }
      return false;
    };

    const retryTimers = [];
    void loadStatus().then((ok) => {
      if (ok || !mounted) return;
      for (const delay of [1000, 2500]) {
        const timer = setTimeout(() => {
          if (mounted) void loadStatus();
        }, delay);
        retryTimers.push(timer);
      }
    });

    desktopApi.getAutoLaunch?.().then((val) => { if (mounted) setAutoLaunch(Boolean(val)); });
    desktopApi.getAdminAutostart?.().then((val) => { if (mounted) setAdminAuto(Boolean(val)); });
    desktopApi.getServiceStatus?.().then((st) => { if (mounted) setSvcStatus(st); });

    const unsub = desktopApi.onHostStatus((st) => {
      applyHostStatus(st);
    });
    return () => {
      mounted = false;
      for (const t of retryTimers) clearTimeout(t);
      unsub?.();
    };
  }, [desktopApi]);

  const pinSuffix = showPin && hostStatus?.pin ? `&pin=${encodeURIComponent(hostStatus.pin)}` : '';

  const primaryLanUrl = useMemo(() => {
    const eps = hostStatus?.shareEndpoints?.length ? hostStatus.shareEndpoints : hostStatus?.lanEndpoints || [];
    const lan = eps.find((e) => !e.virtual && e.kind === 'lan') || eps.find((e) => !e.virtual) || eps[0];
    if (!lan) return `http://127.0.0.1:${hostStatus?.lanPort || 9601}`;
    return `${lan.httpUrl}/?mode=direct&id=${encodeURIComponent(hostStatus.deviceId || '')}${pinSuffix}`;
  }, [hostStatus, pinSuffix]);

  const wanShareUrl = useMemo(() => {
    if (hostStatus?.relayUrl && hostStatus.relayConnected) {
      const httpRelay = hostStatus.relayUrl.replace(/^ws:/i, 'http:').replace(/^wss:/i, 'https:').replace(/\/ws$/i, '');
      return `${httpRelay}/?mode=relay&id=${encodeURIComponent(hostStatus.deviceId || '')}${pinSuffix}`;
    }
    return '';
  }, [hostStatus, pinSuffix]);

  const activeQrUrl = wanShareUrl || primaryLanUrl;

  useEffect(() => {
    if (!activeQrUrl) { setQrDataUrl(''); return; }
    QRCode.toDataURL(activeQrUrl, { width: 168, margin: 1, color: { dark: '#0f172a', light: '#ffffff' } })
      .then(setQrDataUrl)
      .catch(() => setQrDataUrl(''));
  }, [activeQrUrl]);

  const mcpSnippet = useMemo(() => {
    if (!hostStatus) return '';
    return JSON.stringify(
      {
        mcpServers: {
          remotedeck: {
            command: 'node',
            args: ['packages/mcp-server/src/index.mjs', '--url', `ws://127.0.0.1:${hostStatus.lanPort || 9601}/ws`, '--pin', hostStatus.pin || ''],
          },
        },
      },
      null,
      2,
    );
  }, [hostStatus]);

  const flashMsg = (text, ms = 2200) => {
    setCopiedMsg(text);
    setTimeout(() => setCopiedMsg((cur) => (cur === text ? '' : cur)), ms);
  };

  const copyText = async (text, label) => {
    try {
      if (!navigator.clipboard?.writeText) throw new Error('unavailable');
      await navigator.clipboard.writeText(text);
      flashMsg(`已复制${label}`);
    } catch {
      flashMsg(`复制${label}失败`, 2400);
    }
  };

  const handleTogglePerm = (key) => {
    if (!hostStatus) return;
    desktopApi?.setPermissions({ ...hostStatus.permissions, [key]: !hostStatus.permissions?.[key] });
  };

  const refreshSvc = async () => {
    const st = await desktopApi?.getServiceStatus?.();
    setSvcStatus(st || null);
    return st;
  };

  const installSvc = async (mode) => {
    setSvcMsg('正在安装开机服务...');
    const res = await desktopApi?.installService?.(mode);
    setSvcMsg(res?.ok ? '已安装开机服务' : `安装失败: ${res?.error || '需要管理员权限'}`);
    await refreshSvc();
    setTimeout(() => setSvcMsg(''), 5000);
  };

  const uninstallSvc = async () => {
    const res = await desktopApi?.uninstallService?.();
    setSvcMsg(res?.ok ? '已卸载开机服务' : `卸载失败: ${res?.error || '未知错误'}`);
    await refreshSvc();
    setTimeout(() => setSvcMsg(''), 4000);
  };

  const runNatProbe = async () => {
    setNatState({ status: 'probing', latencyMs: null, symmetric: false, mappedAddr: '', error: '' });
    try {
      let payload = null;
      if (desktopApi?.probeNat) {
        payload = await desktopApi.probeNat();
      } else {
        const res = await fetch('/api/host/nat-probe', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
        payload = await res.json();
      }
      if (!payload?.ok || !payload?.report) {
        setNatState({ status: 'error', latencyMs: null, symmetric: false, mappedAddr: '', error: payload?.error || '探测暂不可用' });
        return;
      }
      const results = Array.isArray(payload.report.results) ? payload.report.results : [];
      const okItem = results.filter((r) => r && r.ok && typeof r.rttMs === 'number').sort((a, b) => a.rttMs - b.rttMs)[0] || results.find((r) => r && r.ok);
      const mapped = okItem?.mappedAddr || '';
      const rtt = typeof okItem?.rttMs === 'number' ? Math.round(okItem.rttMs) : null;
      setNatState({
        status: okItem ? 'ok' : 'error',
        latencyMs: rtt,
        symmetric: Boolean(payload.report.symmetricSuspected),
        mappedAddr: mapped,
        error: okItem ? '' : '未收到 STUN 响应',
      });
    } catch {
      setNatState({ status: 'error', latencyMs: null, symmetric: false, mappedAddr: '', error: '网络探测失败' });
    }
  };

  return {
    hostStatus,
    showPin,
    setShowPin,
    qrDataUrl,
    autoLaunch,
    setAutoLaunch,
    adminAuto,
    setAdminAuto,
    svcStatus,
    svcMsg,
    copiedMsg,
    natState,
    runNatProbe,
    flashMsg,
    copyText,
    handleTogglePerm,
    installSvc,
    uninstallSvc,
    wanShareUrl,
    activeQrUrl,
    mcpSnippet,
  };
}

export function HostAssistCard({ desktopApi, state }) {
  const {
    hostStatus,
    showPin,
    setShowPin,
    qrDataUrl,
    copiedMsg,
    flashMsg,
    copyText,
    activeQrUrl,
    handleTogglePerm,
  } = state || {};

  const [qrOpen, setQrOpen] = useState(false);
  const [pwModalOpen, setPwModalOpen] = useState(false);
  const [permPwDraft, setPermPwDraft] = useState('');
  const [pwModeDraft, setPwModeDraft] = useState('both');
  const qrWrapRef = useRef(null);

  useEffect(() => {
    if (!qrOpen) return undefined;
    const onDown = (e) => {
      if (qrWrapRef.current && !qrWrapRef.current.contains(e.target)) {
        setQrOpen(false);
      }
    };
    const onKey = (e) => {
      if (e.key === 'Escape') setQrOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [qrOpen]);

  if (!desktopApi || !hostStatus) return null;

  const shareBundle = hostStatus.pin
    ? `设备ID: ${hostStatus.deviceId}\n验证码: ${hostStatus.pin}`
    : `设备ID: ${hostStatus.deviceId}`;

  const allowAssist = hostStatus.permissions?.view !== false;

  return (
    <section className="uu-card uu-assist-self-card">
      <div className="uu-card-head-row">
        <div className="uu-card-title-inline">
          <h3>本设备</h3>
          {copiedMsg ? <span className="badge-pill ok">{copiedMsg}</span> : null}
          {hostStatus.activeSessions > 0 && (
            <span className="badge-pill ok">{hostStatus.activeSessions} 路连接中</span>
          )}
        </div>
        <div className="uu-setting-right">
          <span className="uu-assist-toggle-label">允许他人远程协助</span>
          <button
            type="button"
            role="switch"
            aria-checked={allowAssist}
            className={`rd-switch ${allowAssist ? 'on' : ''}`}
            onClick={() => handleTogglePerm('view')}
          >
            <span className="rd-switch-thumb" />
          </button>
        </div>
      </div>

      <div className="uu-assist-cred-grid">
        <div className="uu-assist-col">
          <div className="uu-assist-field-label">本设备ID</div>
          <button
            type="button"
            className="uu-assist-id-btn tabular-nums"
            title="点击复制本设备ID"
            onClick={() => copyText(hostStatus.deviceId, '设备 ID')}
          >
            {formatGroupedId(hostStatus.deviceId)}
          </button>
        </div>

        <div className="uu-assist-col uu-assist-pin-col">
          <div className="uu-assist-field-label">
            <span>验证方式：</span>
            <select
              className="uu-inline-select"
              aria-label="验证方式"
              value={hostStatus.passwordMode || 'both'}
              onChange={(e) => {
                const next = e.target.value;
                if (next === 'permanent' && !hostStatus.hasPermanentPin) {
                  setPwModeDraft('permanent');
                  setPermPwDraft('');
                  setPwModalOpen(true);
                  return;
                }
                desktopApi.setPermanentPassword?.({ mode: next });
              }}
            >
              <option value="both">临时验证码或固定密码</option>
              <option value="temp">仅使用临时验证码</option>
              <option value="permanent">仅使用固定密码</option>
            </select>
          </div>
          <div className="uu-assist-pin-row">
            <span className="uu-assist-pin-value tabular-nums">
              {showPin ? (hostStatus.pin || '--------') : '••••••••'}
            </span>
            <button
              type="button"
              className="uu-icon-action-btn"
              title={showPin ? '隐藏验证码' : '显示验证码'}
              aria-label={showPin ? '隐藏验证码' : '显示验证码'}
              onClick={() => setShowPin((v) => !v)}
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                {showPin ? (
                  <>
                    <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7z" />
                    <circle cx="12" cy="12" r="3" />
                  </>
                ) : (
                  <>
                    <path d="M17.94 17.94A10.94 10.94 0 0 1 12 19C5.5 19 2 12 2 12a21.77 21.77 0 0 1 5.06-6.94" />
                    <path d="M1 1l22 22" />
                    <path d="M9.9 4.24A10.8 10.8 0 0 1 12 5c6.5 0 10 7 10 7a21.8 21.8 0 0 1-3.17 4.64" />
                  </>
                )}
              </svg>
            </button>
            <button
              type="button"
              className="uu-icon-action-btn"
              title="刷新临时验证码"
              aria-label="刷新临时验证码"
              onClick={() => desktopApi.regeneratePin?.()}
            >
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                <path d="M21 12a9 9 0 1 1-2.6-6.4L21 8" />
                <path d="M21 3v5h-5" />
              </svg>
            </button>
            <button
              type="button"
              className="uu-icon-action-btn"
              title="配置固定密码与安全策略"
              aria-label="配置固定密码与安全策略"
              onClick={() => {
                setPwModeDraft(hostStatus.passwordMode || 'both');
                setPermPwDraft('');
                setPwModalOpen(true);
              }}
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
                <circle cx="12" cy="12" r="3" />
                <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.01A1.65 1.65 0 0 0 10 3.09V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.01a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
              </svg>
            </button>
          </div>
          <div className="uu-assist-caption">
            {hostStatus.autoRotatePin ? '每次远控结束刷新' : '可随时手动刷新临时验证码'}
          </div>
        </div>

        <div className="uu-assist-actions">
          <button
            type="button"
            className="uu-outline-btn"
            onClick={() => copyText(shareBundle, '设备ID与验证码')}
          >
            复制并分享
          </button>
          <div className="qr-popover-wrap" ref={qrWrapRef}>
            <button
              type="button"
              className="uu-icon-action-btn"
              title="连接二维码"
              aria-label="连接二维码"
              onClick={() => setQrOpen((v) => !v)}
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
                <rect x="3" y="3" width="7" height="7" rx="1" />
                <rect x="14" y="3" width="7" height="7" rx="1" />
                <rect x="3" y="14" width="7" height="7" rx="1" />
                <path d="M14 14h3v3h-3zM19 19h2v2h-2zM14 19h3v2h-3zM19 14h2v3h-2z" />
              </svg>
            </button>
            <div className={`qr-popover ${qrOpen ? '' : 'collapsed'}`}>
              <img className="qr-img" src={qrDataUrl || './icon.svg'} alt="连接二维码" />
              <button type="button" className="btn-secondary btn-xs" style={{ width: '100%' }} onClick={() => copyText(activeQrUrl, '分享链接')}>
                复制分享链接
              </button>
            </div>
          </div>
        </div>
      </div>

      {pwModalOpen && (
        <div className="modal-backdrop" onClick={() => setPwModalOpen(false)}>
          <form
            className="modal-card"
            onClick={(e) => e.stopPropagation()}
            onSubmit={async (e) => {
              e.preventDefault();
              const clean = permPwDraft.trim();
              if (clean && clean.length < 6) {
                flashMsg('固定密码至少需要 6 位', 2600);
                return;
              }
              if (pwModeDraft === 'permanent' && !clean && !hostStatus.hasPermanentPin) {
                flashMsg('仅固定密码模式需要先设置至少 6 位固定密码', 2800);
                return;
              }
              await desktopApi.setPermanentPassword?.({
                password: clean || undefined,
                mode: pwModeDraft,
              });
              setPwModalOpen(false);
            }}
          >
            <div className="modal-header">
              <span>安全密码策略</span>
              <button type="button" className="btn-ghost" onClick={() => setPwModalOpen(false)}>关闭</button>
            </div>
            <div className="form-grid">
              <div className="form-field">
                <label>验证方式</label>
                <div className="seg-switch" style={{ width: '100%' }}>
                  {[
                    ['both', '双密码均可'],
                    ['temp', '仅临时密码'],
                    ['permanent', '仅固定密码'],
                  ].map(([k, lbl]) => (
                    <button
                      key={k}
                      type="button"
                      className={`seg-btn ${pwModeDraft === k ? 'active' : ''}`}
                      style={{ flex: 1 }}
                      onClick={() => setPwModeDraft(k)}
                    >
                      {lbl}
                    </button>
                  ))}
                </div>
              </div>
              <div className="form-field">
                <label>设置无人值守固定密码 {hostStatus.hasPermanentPin ? '(已设置，留空保持不变)' : ''}</label>
                <input
                  type="password"
                  className="input-control"
                  value={permPwDraft}
                  onChange={(e) => setPermPwDraft(e.target.value)}
                  placeholder="输入不少于 6 位固定密码"
                />
              </div>
            </div>
            <div className="modal-foot">
              {hostStatus.hasPermanentPin && (
                <button
                  type="button"
                  className="btn-danger-ghost"
                  onClick={async () => {
                    await desktopApi.setPermanentPassword?.({ password: '', mode: 'temp' });
                    setPwModalOpen(false);
                  }}
                >
                  清除固定密码
                </button>
              )}
              <button type="button" className="btn-secondary" onClick={() => setPwModalOpen(false)}>取消</button>
              <button type="submit" className="btn-primary">保存设置</button>
            </div>
          </form>
        </div>
      )}
    </section>
  );
}

export function HostHeroPanel({ desktopApi, state }) {
  return <HostAssistCard desktopApi={desktopApi} state={state} />;
}

export function HostNetworkPanel({ desktopApi, state }) {
  return <HostSettingsPanel desktopApi={desktopApi} state={state} initialSection="network" />;
}

const SHORTCUT_ITEMS = [
  { label: '使用被控端鼠标 / 解锁鼠标', keys: ['Ctrl', 'Alt', 'Enter'] },
  { label: '远控窗口全屏 / 窗口化', keys: ['Ctrl', 'Alt', 'F'] },
  { label: '切换上一个屏幕', keys: ['Ctrl', 'Alt', '←'] },
  { label: '切换下一个屏幕', keys: ['Ctrl', 'Alt', '→'] },
  { label: '开启 / 关闭防窥黑屏', keys: ['Ctrl', 'Alt', 'P'] },
  { label: '显示 / 隐藏顶部工具栏', keys: ['Ctrl', '\\'] },
  { label: '发送 Ctrl+Alt+Delete 组合键', keys: ['Ctrl', 'Alt', 'Del'] },
];

export function HostSettingsPanel({
  desktopApi,
  state,
  themeMode = 'light',
  onChangeTheme,
  layoutOverride = 'auto',
  onChangeLayoutOverride,
  initialSection = 'general',
  updateState = null,
}) {
  const {
    hostStatus,
    autoLaunch,
    setAutoLaunch,
    adminAuto,
    setAdminAuto,
    svcStatus,
    svcMsg,
    copiedMsg,
    natState,
    runNatProbe,
    flashMsg,
    copyText,
    handleTogglePerm,
    installSvc,
    uninstallSvc,
    mcpSnippet,
  } = state || {};

  const hasHostTabs = Boolean(desktopApi && hostStatus);
  const normalizeSection = (s) => {
    if (s === 'general' || s === 'keyboard') return s;
    if ((s === 'security' || s === 'network') && hasHostTabs) return s;
    return 'general';
  };
  const [section, setSection] = useState(() => normalizeSection(initialSection));
  const [permPwDraft, setPermPwDraft] = useState('');
  const [mcpOpen, setMcpOpen] = useState(false);

  const isWanReady = Boolean(hostStatus?.relayConnected);

  useEffect(() => {
    setSection(normalizeSection(initialSection));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialSection, hasHostTabs]);

  const tabs = [
    ['general', '常规'],
    ...(desktopApi && hostStatus ? [['security', '安全']] : []),
    ['keyboard', '键盘'],
    ...(desktopApi && hostStatus ? [['network', '网络']] : []),
  ];

  return (
    <div className="uu-page uu-settings-page">
      <div className="uu-page-header">
        <h1 className="uu-page-title">设置</h1>
      </div>

      <div className="uu-underline-tabs" role="tablist" aria-label="设置分类">
        {tabs.map(([id, label]) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={section === id}
            className={`uu-underline-tab ${section === id ? 'active' : ''}`}
            onClick={() => setSection(id)}
          >
            {label}
          </button>
        ))}
      </div>

      {copiedMsg && <div className="alert-info">{copiedMsg}</div>}

      <div className="uu-settings-stack">
        {section === 'general' && (
          <>
            <div className="uu-card uu-settings-card">
              <div className="uu-setting-row">
                <div className="uu-setting-left">
                  <span className="uu-setting-icon"><SettingIcon name="theme" /></span>
                  <div className="uu-setting-text">
                    <div className="settings-row-title">界面外观</div>
                    <div className="settings-row-desc">默认极简浅色，支持深色磨砂或跟随系统自动切换</div>
                  </div>
                </div>
                <div className="seg-switch">
                  {[
                    ['light', '浅色'],
                    ['dark', '深色'],
                    ['system', '跟随系统'],
                  ].map(([m, label]) => (
                    <button
                      key={m}
                      type="button"
                      className={`seg-btn ${themeMode === m ? 'active' : ''}`}
                      onClick={() => onChangeTheme?.(m)}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>

              {desktopApi && (
                <>
                  <SwitchRow
                    icon={<SettingIcon name="boot" />}
                    title="开机自动启动"
                    desc="随系统登录自动启动 RemoteDeck 并驻留系统托盘"
                    checked={autoLaunch}
                    onChange={async (val) => {
                      const next = await desktopApi.setAutoLaunch?.(val);
                      setAutoLaunch?.(Boolean(next));
                    }}
                  />
                  <SwitchRow
                    icon={<SettingIcon name="shield" />}
                    title="高权限计划任务自启"
                    desc="以管理员权限开机自启，支持远控 UAC 弹窗与任务管理器"
                    checked={adminAuto}
                    onChange={async (val) => {
                      const next = await desktopApi.setAdminAutostart?.(val);
                      setAdminAuto?.(Boolean(next));
                      if (Boolean(next) !== val) flashMsg?.('需要以管理员身份运行后才可创建计划任务');
                    }}
                  />
                </>
              )}
            </div>

            {desktopApi && (
              <div className="uu-card uu-settings-card">
                <SwitchRow
                  icon={<SettingIcon name="update" />}
                  title="自动更新"
                  desc="开启后自动检查并在后台下载校验新版本"
                  checked={updateState?.autoUpdate !== false}
                  onChange={(val) => desktopApi.setAutoUpdate?.(val)}
                />
                <div className="uu-setting-row">
                  <div className="uu-setting-left">
                    <span className="uu-setting-icon"><SettingIcon name="service" /></span>
                    <div className="uu-setting-text">
                      <div className="settings-row-title">
                        当前版本 v{updateState?.currentVersion || hostStatus?.uiVersion || hostStatus?.hostVersion || '1.2.20'}
                        {updateState?.activeWebVersion && updateState.activeWebVersion !== updateState.currentVersion
                          ? ` (界面 v${updateState.activeWebVersion})`
                          : ''}
                      </div>
                      <div className="settings-row-desc">
                        {updateState?.status === 'checking'
                          ? '正在检查更新...'
                          : updateState?.status === 'downloading'
                            ? `正在下载 v${updateState.latestVersion} (${updateState.progress || 0}%)`
                            : updateState?.status === 'hot-ready'
                              ? `前端热更新 v${updateState.latestVersion} 已就绪`
                              : updateState?.status === 'ready'
                                ? `v${updateState.latestVersion} 已下载完成，点击重启升级`
                                : updateState?.status === 'available'
                                  ? `发现新版本 v${updateState.latestVersion}`
                                  : updateState?.status === 'up-to-date'
                                    ? '已是最新版本'
                                    : updateState?.status === 'error'
                                      ? `更新异常: ${updateState.error || '请稍后重试'}`
                                      : 'Rust 原生采集与低延迟直连引擎'}
                      </div>
                    </div>
                  </div>
                  <div className="uu-setting-right">
                    <button
                      type="button"
                      className="uu-outline-btn btn-sm"
                      disabled={updateState?.status === 'checking' || updateState?.status === 'downloading' || updateState?.status === 'installing'}
                      onClick={() => desktopApi.checkForUpdates?.()}
                    >
                      {updateState?.status === 'checking' ? '检查中...' : '检查更新'}
                    </button>
                    {(updateState?.status === 'available' || (updateState?.status === 'error' && updateState?.downloadUrl)) && (
                      <button type="button" className="btn-primary btn-sm" onClick={() => desktopApi.downloadUpdate?.()}>
                        {updateState.updateMode === 'hot' ? '立即热更新' : '下载更新'}
                      </button>
                    )}
                    {(updateState?.status === 'ready' || updateState?.status === 'hot-ready') && (
                      <button
                        type="button"
                        className="btn-primary btn-sm"
                        onClick={async () => {
                          const res = await desktopApi.installUpdate?.();
                          if (res?.hotReloaded) flashMsg?.('已热更新到最新界面');
                        }}
                      >
                        {updateState.status === 'hot-ready' ? '立即热刷新' : '重启升级'}
                      </button>
                    )}
                  </div>
                </div>
                {updateState?.status === 'downloading' && (
                  <div className="rd-update-progress" style={{ margin: '0 22px 14px' }}>
                    <span style={{ width: `${Math.max(3, Math.min(100, updateState.progress || 0))}%` }} />
                  </div>
                )}
              </div>
            )}

            <div className="uu-card uu-settings-card">
              <div className="uu-setting-row">
                <div className="uu-setting-left">
                  <span className="uu-setting-icon"><SettingIcon name="layout" /></span>
                  <div className="uu-setting-text">
                    <div className="settings-row-title">屏幕尺寸布局</div>
                    <div className="settings-row-desc">根据窗口尺寸自动适配桌面、平板或手机交互</div>
                  </div>
                </div>
                <select
                  className="uu-select"
                  value={layoutOverride}
                  onChange={(e) => onChangeLayoutOverride?.(e.target.value)}
                >
                  <option value="auto">自动探测</option>
                  <option value="desktop">桌面布局</option>
                  <option value="tablet">平板布局</option>
                  <option value="phone">手机触控布局</option>
                </select>
              </div>

              {desktopApi && hostStatus && (
                <>
                  <div className="uu-setting-row">
                    <div className="uu-setting-left">
                      <span className="uu-setting-icon"><SettingIcon name="service" /></span>
                      <div className="uu-setting-text">
                        <div className="settings-row-title">Windows 开机看护服务</div>
                        <div className="settings-row-desc">
                          状态: {svcStatus?.running ? '运行中' : svcStatus?.installed ? '已安装' : '未安装'}
                          {svcMsg ? ` (${svcMsg})` : ''}
                        </div>
                      </div>
                    </div>
                    <div className="uu-setting-right">
                      <button type="button" className="uu-outline-btn btn-sm" onClick={() => installSvc('user')}>用户服务</button>
                      <button type="button" className="btn-ghost" onClick={() => installSvc('system')}>SYSTEM</button>
                      {svcStatus?.installed && <button type="button" className="btn-danger-ghost" onClick={uninstallSvc}>卸载</button>}
                    </div>
                  </div>

                  <div className="uu-setting-row">
                    <div className="uu-setting-left">
                      <span className="uu-setting-icon"><SettingIcon name="terminal" /></span>
                      <div className="uu-setting-text">
                        <div className="settings-row-title">AI Agent (MCP) 接入配置</div>
                        <div className="settings-row-desc">供 Claude / Cursor / Codex 等本地客户端连接本机</div>
                      </div>
                    </div>
                    <div className="uu-setting-right">
                      <button type="button" className="uu-outline-btn btn-sm" onClick={() => copyText(mcpSnippet, 'MCP 配置')}>
                        复制 JSON
                      </button>
                      <button type="button" className="btn-ghost" onClick={() => setMcpOpen((v) => !v)}>
                        {mcpOpen ? '收起' : '查看'}
                      </button>
                    </div>
                  </div>
                  {mcpOpen && (
                    <div style={{ padding: '0 22px 16px' }}>
                      <pre className="mcp-code-preview">{mcpSnippet}</pre>
                    </div>
                  )}
                </>
              )}
            </div>

            {isCapacitorNative() && (
              <div className="uu-card uu-settings-card">
                <div className="uu-setting-row">
                  <div className="uu-setting-left">
                    <span className="uu-setting-icon"><SettingIcon name="shield" /></span>
                    <div className="uu-setting-text">
                      <div className="settings-row-title">隐私与条款</div>
                      <div className="settings-row-desc">查看 RemoteDeck 用户服务协议与隐私政策</div>
                    </div>
                  </div>
                  <div className="uu-setting-right">
                    <a
                      className="rd-link-btn"
                      href={`${accountApiBase()}/terms`}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      用户协议
                    </a>
                    <a
                      className="rd-link-btn"
                      href={`${accountApiBase()}/privacy`}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      隐私政策
                    </a>
                  </div>
                </div>
              </div>
            )}
          </>
        )}

        {section === 'security' && desktopApi && hostStatus && (
          <>
            <div className="uu-card uu-settings-card">
              <SwitchRow
                icon={<SettingIcon name="assist" />}
                title="允许他人远程协助"
                desc="关闭后其他设备无法拉取本机桌面画面"
                checked={hostStatus.permissions?.view !== false}
                onChange={() => handleTogglePerm('view')}
              />
              <SwitchRow
                icon={<SettingIcon name="lock" />}
                title="新设备连接需本机弹窗审批"
                desc="新会话接入前在被控端弹出确认框，确认后才允许连接"
                checked={Boolean(hostStatus.requireApproval)}
                onChange={(val) => desktopApi.setSecurity?.({ requireApproval: val })}
              />
            </div>

            <div className="uu-card uu-settings-card">
              <div className="uu-setting-row">
                <div className="uu-setting-left">
                  <span className="uu-setting-icon"><SettingIcon name="key" /></span>
                  <div className="uu-setting-text">
                    <div className="settings-row-title">验证码连接方式</div>
                    <div className="settings-row-desc">通过本机【设备ID】和【验证码】发起远程控制</div>
                  </div>
                </div>
                <select
                  className="uu-select"
                  value={hostStatus.passwordMode || 'both'}
                  onChange={(e) => {
                    const next = e.target.value;
                    if (next === 'permanent' && !hostStatus.hasPermanentPin) {
                      flashMsg?.('请先在下方设置至少 6 位固定密码，再切换为仅固定密码模式', 2800);
                      return;
                    }
                    desktopApi.setPermanentPassword?.({ mode: next });
                  }}
                >
                  <option value="both">临时验证码或固定密码</option>
                  <option value="temp">仅使用临时验证码</option>
                  <option value="permanent">仅使用固定密码</option>
                </select>
              </div>

              <div className="uu-setting-row">
                <div className="uu-setting-left">
                  <span className="uu-setting-icon"><SettingIcon name="shield" /></span>
                  <div className="uu-setting-text">
                    <div className="settings-row-title">无人值守固定密码</div>
                    <div className="settings-row-desc">{hostStatus.hasPermanentPin ? '已设置固定访问密码，输入新密码可更新' : '尚未设置，设置后支持无人值守远程连接'}</div>
                  </div>
                </div>
                <div className="uu-setting-right">
                  <input
                    type="password"
                    className="input-control"
                    style={{ width: '164px', height: '32px' }}
                    value={permPwDraft}
                    onChange={(e) => setPermPwDraft(e.target.value)}
                    placeholder="至少 6 位固定密码"
                  />
                  <button
                    type="button"
                    className="btn-primary btn-sm"
                    onClick={async () => {
                      const clean = permPwDraft.trim();
                      if (clean.length < 6) {
                        flashMsg?.('固定密码长度不能少于 6 位', 2600);
                        return;
                      }
                      await desktopApi.setPermanentPassword?.({ password: clean });
                      setPermPwDraft('');
                      flashMsg?.('已更新固定密码');
                    }}
                  >
                    保存
                  </button>
                </div>
              </div>

              <SwitchRow
                icon={<SettingIcon name="update" />}
                title="远控结束后自动刷新临时验证码"
                desc="所有远端退出后立即更换 8 位随机临时密码"
                checked={Boolean(hostStatus.autoRotatePin)}
                onChange={(val) => desktopApi.setSecurity?.({ autoRotatePin: val })}
              />
            </div>

            <div className="uu-card uu-settings-card">
              <SwitchRow
                icon={<SettingIcon name="keyboard" />}
                title="允许鼠标与键盘操控"
                desc="关闭后远端仅可只读观看，无法输入键鼠"
                checked={hostStatus.permissions?.control !== false}
                onChange={() => handleTogglePerm('control')}
              />
              <SwitchRow
                icon={<SettingIcon name="files" />}
                title="被远程协助时允许文件互传"
                desc="开启后可通过拖拽或文件面板与主控端双向传输文件"
                checked={hostStatus.permissions?.files !== false}
                onChange={() => handleTogglePerm('files')}
              />
              <SwitchRow
                icon={<SettingIcon name="audio" />}
                title="允许系统声音同步转发"
                desc="将本机扬声器音频低延迟传输到主控端"
                checked={hostStatus.permissions?.audio !== false}
                onChange={() => handleTogglePerm('audio')}
              />
              <SwitchRow
                icon={<SettingIcon name="terminal" />}
                title="允许远程终端会话"
                desc="开启原生 ConPTY / PowerShell 远程终端支持"
                checked={hostStatus.permissions?.terminal !== false}
                onChange={() => handleTogglePerm('terminal')}
              />
            </div>
          </>
        )}

        {section === 'keyboard' && (
          <>
            <div className="uu-card uu-settings-card">
              <div className="uu-setting-row">
                <div className="uu-setting-left">
                  <span className="uu-setting-icon"><SettingIcon name="keyboard" /></span>
                  <div className="uu-setting-text">
                    <div className="settings-row-title">功能快捷键</div>
                    <div className="settings-row-desc">按下以下组合键时，在控制端本地触发对应远控功能</div>
                  </div>
                </div>
              </div>

              {SHORTCUT_ITEMS.map((item) => (
                <div key={item.label} className="uu-setting-row uu-shortcut-row">
                  <div className="uu-setting-left" style={{ paddingLeft: '32px' }}>
                    <div className="settings-row-title">{item.label}</div>
                  </div>
                  <div className="uu-keycap-group">
                    {item.keys.map((k) => (
                      <kbd key={k} className="uu-keycap">{k}</kbd>
                    ))}
                  </div>
                </div>
              ))}
            </div>

            <div className="uu-card uu-settings-card">
              <div className="uu-setting-row">
                <div className="uu-setting-left">
                  <span className="uu-setting-icon"><SettingIcon name="shield" /></span>
                  <div className="uu-setting-text">
                    <div className="settings-row-title">直通物理扫描码与嵌套远控兼容</div>
                    <div className="settings-row-desc">
                      已默认启用硬件扫描码映射、中文输入法即时上屏与多层嵌套远控兼容，无需额外配置。
                    </div>
                  </div>
                </div>
                <span className="badge-pill ok">已开启</span>
              </div>
            </div>
          </>
        )}

        {section === 'network' && desktopApi && hostStatus && (
          <div className="uu-card uu-settings-card">
            <div className="uu-setting-row">
              <div className="uu-setting-left">
                <span className="uu-setting-icon"><SettingIcon name="network" /></span>
                <div className="uu-setting-text">
                  <div className="settings-row-title">纯直连优先网络引擎 (LAN / P2P)</div>
                  <div className="settings-row-desc">
                    同局域网毫秒级直连，跨网默认通过国内 STUN 并发打洞建立 WebRTC P2P 直连，告别中继卡顿
                  </div>
                </div>
              </div>
              <span className={`badge-pill ${isWanReady ? 'ok' : ''}`}>
                {isWanReady ? '直连就绪' : '局域网在线'}
              </span>
            </div>

            <div className="uu-setting-row">
              <div className="uu-setting-left">
                <span className="uu-setting-icon"><SettingIcon name="service" /></span>
                <div className="uu-setting-text">
                  <div className="settings-row-title">信令发现服务</div>
                  <div className="settings-row-desc">仅用于设备在线发现与 P2P 握手交换，音视频画面直连传输</div>
                </div>
              </div>
              <span className={`badge-pill ${hostStatus.relayConnected ? 'ok' : ''}`}>
                {hostStatus.relayConnected ? '已连接' : '连接中'}
              </span>
            </div>

            <div className="uu-setting-row">
              <div className="uu-setting-left">
                <span className="uu-setting-icon"><SettingIcon name="update" /></span>
                <div className="uu-setting-text">
                  <div className="settings-row-title">P2P 穿透环境探测 (STUN)</div>
                  <div className="settings-row-desc">
                    {natState.status === 'probing'
                      ? '正在并发探测国内 STUN 节点...'
                      : natState.status === 'ok'
                        ? `${natState.symmetric ? '检测到对称型 NAT（部分网络可能需要手动开启中继）' : '锥型 NAT，适合 P2P 高速直连'}${natState.latencyMs != null ? ` (${natState.latencyMs} ms)` : ''}`
                        : natState.status === 'error'
                          ? natState.error
                          : '点击测试当前网络是否支持跨网 P2P 打洞直连'}
                  </div>
                </div>
              </div>
              <button
                type="button"
                className="uu-outline-btn btn-sm"
                disabled={natState.status === 'probing'}
                onClick={runNatProbe}
              >
                {natState.status === 'probing' ? '探测中...' : '开始探测'}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

export function HostDeskCard({ desktopApi }) {
  const state = useHostDesk(desktopApi);
  return <HostAssistCard desktopApi={desktopApi} state={state} />;
}
