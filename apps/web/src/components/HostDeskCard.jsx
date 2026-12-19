import React, { useEffect, useMemo, useRef, useState } from 'react';
import QRCode from 'qrcode';

export function SwitchRow({ title, desc, checked, onChange, disabled = false }) {
  return (
    <div className="settings-row">
      <div>
        <div className="settings-row-title">{title}</div>
        {desc ? <div className="settings-row-desc">{desc}</div> : null}
      </div>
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
  );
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
  const [showPin, setShowPin] = useState(true);
  const [qrTarget, setQrTarget] = useState('lan');
  const [qrDataUrl, setQrDataUrl] = useState('');
  const [autoLaunch, setAutoLaunch] = useState(false);
  const [adminAuto, setAdminAuto] = useState(false);
  const [tunnelToken, setTunnelToken] = useState('');
  const [tunnelHostname, setTunnelHostname] = useState('');
  const [tsnetAuthKey, setTsnetAuthKey] = useState('');
  const [tsAuthQrUrl, setTsAuthQrUrl] = useState('');
  const [svcStatus, setSvcStatus] = useState(null);
  const [svcMsg, setSvcMsg] = useState('');
  const [copiedMsg, setCopiedMsg] = useState('');
  const [natState, setNatState] = useState({ status: 'idle', latencyMs: null, symmetric: false, mappedAddr: '', error: '' });
  const prevTunnelRef = useRef('');

  useEffect(() => {
    if (!desktopApi) return;
    let mounted = true;
    const applyHostStatus = (st) => {
      if (!mounted || !st) return;
      setHostStatus(st);
      if (st.tunnelUrl && !prevTunnelRef.current) {
        prevTunnelRef.current = st.tunnelUrl;
        setQrTarget('wan');
      } else if (!st.tunnelUrl && prevTunnelRef.current) {
        prevTunnelRef.current = '';
        setQrTarget(st.tsnet?.tailscaleIp ? 'mesh' : 'lan');
      }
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
          const r = await fetch('/api/info');
          if (r.ok) {
            const info = await r.json();
            if (info && info.deviceId) {
              applyHostStatus({ ...info, reusedHost: true });
              if (!desktopApi || info.pin !== undefined || info.permissions !== undefined) {
                return true;
              }
            }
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
    desktopApi.getTunnelConfig?.().then((cfg) => {
      if (!mounted || !cfg) return;
      setTunnelToken(cfg.token || '');
      setTunnelHostname(cfg.hostname || '');
    });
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

  const meshShareUrl = useMemo(() => {
    const tsIp = hostStatus?.tsnet?.tailscaleIp;
    if (!tsIp) return '';
    return `http://${tsIp}:${hostStatus?.lanPort || 9601}/?mode=direct&id=${encodeURIComponent(hostStatus.deviceId || '')}${pinSuffix}`;
  }, [hostStatus, pinSuffix]);

  const wanShareUrl = useMemo(() => {
    if (hostStatus?.tunnelUrl) {
      return `${hostStatus.tunnelUrl}/?mode=direct&id=${encodeURIComponent(hostStatus.deviceId || '')}${pinSuffix}`;
    }
    if (hostStatus?.relayUrl && hostStatus.relayConnected) {
      const httpRelay = hostStatus.relayUrl.replace(/^ws:/i, 'http:').replace(/^wss:/i, 'https:').replace(/\/ws$/i, '');
      return `${httpRelay}/?mode=relay&id=${encodeURIComponent(hostStatus.deviceId || '')}${pinSuffix}`;
    }
    return '';
  }, [hostStatus, pinSuffix]);

  const activeQrUrl = wanShareUrl || meshShareUrl || primaryLanUrl;

  useEffect(() => {
    if (!activeQrUrl) { setQrDataUrl(''); return; }
    QRCode.toDataURL(activeQrUrl, { width: 168, margin: 1, color: { dark: '#0f172a', light: '#ffffff' } })
      .then(setQrDataUrl)
      .catch(() => setQrDataUrl(''));
  }, [activeQrUrl]);

  useEffect(() => {
    const url = hostStatus?.tsnet?.authUrl;
    if (!url) { setTsAuthQrUrl(''); return; }
    QRCode.toDataURL(url, { width: 132, margin: 1, color: { dark: '#0f172a', light: '#ffffff' } })
      .then(setTsAuthQrUrl)
      .catch(() => setTsAuthQrUrl(''));
  }, [hostStatus?.tsnet?.authUrl]);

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
    qrTarget,
    setQrTarget,
    qrDataUrl,
    autoLaunch,
    setAutoLaunch,
    adminAuto,
    setAdminAuto,
    tunnelToken,
    setTunnelToken,
    tunnelHostname,
    setTunnelHostname,
    tsnetAuthKey,
    setTsnetAuthKey,
    tsAuthQrUrl,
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
    meshShareUrl,
    wanShareUrl,
    activeQrUrl,
    mcpSnippet,
  };
}

export function HostHeroPanel({ desktopApi, state, onOpenSettings }) {
  const {
    hostStatus,
    showPin,
    setShowPin,
    qrTarget,
    setQrTarget,
    qrDataUrl,
    copiedMsg,
    natState,
    runNatProbe,
    flashMsg,
    copyText,
    meshShareUrl,
    wanShareUrl,
    activeQrUrl,
    handleTogglePerm,
  } = state;

  const [qrOpen, setQrOpen] = useState(false);
  const [editingName, setEditingName] = useState(false);
  const [nameDraft, setNameDraft] = useState('');
  const [pwModalOpen, setPwModalOpen] = useState(false);
  const [permPwDraft, setPermPwDraft] = useState('');
  const [pwModeDraft, setPwModeDraft] = useState('both');

  if (!desktopApi || !hostStatus) return null;

  const modeLabel =
    hostStatus.passwordMode === 'permanent'
      ? '仅固定密码'
      : hostStatus.passwordMode === 'temp'
        ? '仅临时密码'
        : '允许双密码';

  const isWanReady = Boolean(hostStatus.relayConnected || hostStatus.tunnelUrl || hostStatus.tsnet?.tailscaleIp);
  const netLabel = isWanReady ? '内外网就绪' : '局域网就绪';
  const engineName = hostStatus.engine === 'rust' ? 'Rust DXGI' : hostStatus.engine === 'go' ? 'Go 兼容' : '旧版宿主';
  const isStaleBackend = Boolean(
    hostStatus.reusedHost &&
    ((hostStatus.uiVersion && hostStatus.hostVersion && hostStatus.hostVersion !== hostStatus.uiVersion) || !hostStatus.engine),
  );
  const shareBundle = hostStatus.pin
    ? `识别码: ${hostStatus.deviceId}\n临时密码: ${hostStatus.pin}`
    : `识别码: ${hostStatus.deviceId}`;

  return (
    <section className="host-desk-card">
      <div className="host-head-row">
        <div className="host-name-edit">
          <span className={`status-dot ${isStaleBackend ? 'warn' : 'ok'}`} />
          {editingName ? (
            <form
              style={{ display: 'flex', gap: '4px', flex: 1 }}
              onSubmit={async (e) => {
                e.preventDefault();
                if (nameDraft.trim()) await desktopApi.setDeviceName?.(nameDraft.trim());
                setEditingName(false);
              }}
            >
              <input
                type="text"
                className="input-control"
                style={{ height: '28px', fontSize: '13px' }}
                value={nameDraft}
                onChange={(e) => setNameDraft(e.target.value)}
                autoFocus
                onBlur={() => setEditingName(false)}
              />
            </form>
          ) : (
            <button
              type="button"
              className="host-name-btn"
              title="点击修改本机名称"
              onClick={() => {
                setNameDraft(hostStatus.deviceName || '');
                setEditingName(true);
              }}
            >
              <span>{hostStatus.deviceName || '此设备'}</span>
            </button>
          )}
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
          <span
            className={`rd-engine-pill ${hostStatus.engine === 'rust' ? 'rust' : ''}`}
            title={isStaleBackend ? '当前连接的是后台旧版宿主服务' : '当前本机原生采集引擎'}
          >
            {engineName}
          </span>
          {hostStatus.elevated ? (
            <span className="badge-pill ok">管理员</span>
          ) : desktopApi.relaunchAdmin ? (
            <button
              type="button"
              className="btn-ghost"
              style={{ padding: '0 6px', height: '24px', fontSize: '11px' }}
              onClick={() => desktopApi.relaunchAdmin()}
              title="以管理员身份重启以支持 UAC 操作"
            >
              提权
            </button>
          ) : null}

          <div className="qr-popover-wrap">
            <button
              type="button"
              className={`btn-secondary btn-xs ${qrOpen ? 'btn-active-pill' : ''}`}
              onClick={() => setQrOpen((v) => !v)}
            >
              二维码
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

      {isStaleBackend && (
        <div className="host-stale-alert">
          <strong>后台服务仍是旧版{hostStatus.hostVersion ? ` ${hostStatus.hostVersion}` : ''}</strong>
          <span>当前界面为 {hostStatus.uiVersion}，重启看护服务后才会切换至 Rust 引擎。</span>
        </div>
      )}

      <div className="host-cred-group">
        <div className="host-field-label">
          <span>本机识别码</span>
          {copiedMsg ? <span className="badge-pill ok">{copiedMsg}</span> : null}
        </div>
        <div className="host-id-box">
          <span className="host-id-value tabular-nums">{formatGroupedId(hostStatus.deviceId)}</span>
          <button
            type="button"
            className="btn-ghost"
            onClick={() => copyText(hostStatus.deviceId, '设备 ID')}
          >
            复制
          </button>
        </div>
      </div>

      <div className="host-cred-group">
        <div className="host-field-label">
          <span>临时访问密码</span>
          <span>{hostStatus.autoRotatePin ? '断开自动换码' : modeLabel}</span>
        </div>
        <div className="host-pin-box">
          <span className="host-pin-value tabular-nums">{showPin ? hostStatus.pin : '••••••'}</span>
          <div style={{ display: 'flex', gap: '2px' }}>
            <button type="button" className="btn-ghost" onClick={() => setShowPin((v) => !v)}>
              {showPin ? '隐藏' : '显示'}
            </button>
            <button type="button" className="btn-ghost" onClick={() => desktopApi.regeneratePin()}>
              换码
            </button>
          </div>
        </div>
      </div>

      <button
        type="button"
        className="host-share-btn"
        onClick={() => copyText(shareBundle, '识别码与密码')}
      >
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <rect x="9" y="9" width="13" height="13" rx="2" />
          <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
        </svg>
        <span>一键复制连接信息</span>
      </button>

      <div className="host-perm-card">
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontSize: '12px' }}>
          <span className="muted">固定密码（无人值守）</span>
          <button
            type="button"
            className="btn-ghost"
            onClick={() => {
              setPwModeDraft(hostStatus.passwordMode || 'both');
              setPermPwDraft('');
              setPwModalOpen(true);
            }}
          >
            {hostStatus.hasPermanentPin ? '修改' : '设置'}
          </button>
        </div>

        <SwitchRow
          title="连接需本机弹窗审批"
          checked={Boolean(hostStatus.requireApproval)}
          onChange={(val) => desktopApi.setSecurity?.({ requireApproval: val })}
        />
        <SwitchRow
          title="允许远端控制键鼠"
          checked={hostStatus.permissions?.control !== false}
          onChange={() => handleTogglePerm('control')}
        />
        {hostStatus.activeSessions > 0 && (
          <SwitchRow
            title="本机防窥黑屏"
            checked={Boolean(hostStatus.privacyEnabled)}
            onChange={(val) => desktopApi.setPrivacy?.(val)}
          />
        )}
      </div>

      <div
        className="host-status-strip"
        onClick={() => onOpenSettings?.('network')}
        title="点击查看网络状态与高级配置"
      >
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: '7px' }}>
          <span className={`status-dot ${isWanReady ? 'ok' : 'warn'}`} />
          <span>{netLabel}</span>
        </span>
        {hostStatus.activeSessions > 0 ? (
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
            <span className="badge-pill ok">{hostStatus.activeSessions} 路连接</span>
            {desktopApi?.disconnectAllSessions && (
              <button
                type="button"
                className="btn-danger-ghost"
                style={{ height: '22px', padding: '0 6px', fontSize: '11px' }}
                onClick={(e) => {
                  e.stopPropagation();
                  void desktopApi.disconnectAllSessions();
                }}
              >
                全部断开
              </button>
            )}
          </span>
        ) : (
          <button
            type="button"
            className="nat-probe-inline-btn"
            onClick={(e) => {
              e.stopPropagation();
              void runNatProbe();
            }}
            disabled={natState?.status === 'probing'}
          >
            {natState?.status === 'probing' ? '探测中...' : '网络探测'}
          </button>
        )}
      </div>

      {natState?.status === 'ok' && (
        <div className={`nat-result-bar ${natState.symmetric ? 'warn' : 'ok'}`}>
          <span>{natState.symmetric ? '对称 NAT，跨网将自动走中继' : '直连条件良好'}</span>
          {natState.latencyMs != null && <span className="tabular-nums">{natState.latencyMs} ms</span>}
        </div>
      )}
      {natState?.status === 'error' && (
        <div className="nat-result-bar warn">
          <span>{natState.error || '探测失败'}</span>
        </div>
      )}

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
                {permPwDraft.trim().length > 0 && permPwDraft.trim().length < 6 && (
                  <div style={{ fontSize: '12px', color: 'var(--danger, #e11d48)', marginTop: '4px' }}>
                    固定密码长度至少需要 6 位
                  </div>
                )}
                {pwModeDraft === 'permanent' && !hostStatus.hasPermanentPin && permPwDraft.trim().length < 6 && (
                  <div style={{ fontSize: '12px', color: 'var(--danger, #e11d48)', marginTop: '4px' }}>
                    尚未设置固定密码，保存「仅固定密码」前请先输入 6 位以上密码
                  </div>
                )}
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

export function HostNetworkPanel({ desktopApi, state }) {
  return <HostSettingsPanel desktopApi={desktopApi} state={state} initialSection="network" />;
}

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
    tunnelToken,
    setTunnelToken,
    tunnelHostname,
    setTunnelHostname,
    tsnetAuthKey,
    setTsnetAuthKey,
    tsAuthQrUrl,
    svcStatus,
    svcMsg,
    copiedMsg,
    flashMsg,
    copyText,
    handleTogglePerm,
    installSvc,
    uninstallSvc,
    mcpSnippet,
  } = state || {};

  const [section, setSection] = useState(initialSection);
  const [permPwDraft, setPermPwDraft] = useState('');
  const [advancedNetOpen, setAdvancedNetOpen] = useState(false);

  const isWanReady = Boolean(hostStatus?.relayConnected || hostStatus?.tunnelUrl || hostStatus?.tsnet?.tailscaleIp);

  useEffect(() => {
    setSection(initialSection);
  }, [initialSection]);

  return (
    <div className="settings-layout">
      <nav className="settings-nav" aria-label="设置分类">
        <button type="button" className={`settings-nav-btn ${section === 'general' ? 'active' : ''}`} onClick={() => setSection('general')}>
          常规与外观
        </button>
        {desktopApi && hostStatus && (
          <>
            <button type="button" className={`settings-nav-btn ${section === 'security' ? 'active' : ''}`} onClick={() => setSection('security')}>
              安全与权限
            </button>
            <button type="button" className={`settings-nav-btn ${section === 'network' ? 'active' : ''}`} onClick={() => setSection('network')}>
              网络
            </button>
            <button type="button" className={`settings-nav-btn ${section === 'service' ? 'active' : ''}`} onClick={() => setSection('service')}>
              服务与 MCP
            </button>
          </>
        )}
      </nav>

      <div style={{ display: 'flex', flexDirection: 'column', gap: '12px', minWidth: 0 }}>
        {copiedMsg && <div className="alert-info">{copiedMsg}</div>}

        {section === 'general' && (
          <>
          <div className="settings-group">
            <div className="settings-row">
              <div>
                <div className="settings-row-title">界面主题</div>
                <div className="settings-row-desc">选择浅色、深色或随系统自动切换</div>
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

            <div className="settings-row">
              <div>
                <div className="settings-row-title">屏幕尺寸布局</div>
                <div className="settings-row-desc">根据当前窗口自动适配桌面、平板或手机交互</div>
              </div>
              <select
                className="compact-select"
                value={layoutOverride}
                onChange={(e) => onChangeLayoutOverride?.(e.target.value)}
              >
                <option value="auto">自动探测</option>
                <option value="desktop">桌面布局</option>
                <option value="tablet">平板布局</option>
                <option value="phone">手机触控布局</option>
              </select>
            </div>

            {desktopApi && (
              <SwitchRow
                title="开机自启动"
                desc="随系统登录自动启动 RemoteDeck 并驻留托盘"
                checked={autoLaunch}
                onChange={async (val) => {
                  const next = await desktopApi.setAutoLaunch?.(val);
                  setAutoLaunch?.(Boolean(next));
                }}
              />
            )}
          </div>
          {desktopApi && (
            <div className="settings-group">
              <div className="settings-row">
                <div>
                  <div className="settings-row-title">
                    软件更新 (程序 v{updateState?.currentVersion || '1.2.12'}
                    {updateState?.activeWebVersion && updateState.activeWebVersion !== updateState.currentVersion
                      ? ` / 界面 v${updateState.activeWebVersion}`
                      : ''}
                    )
                  </div>
                  <div className="settings-row-desc">
                    {updateState?.status === 'checking'
                      ? '正在检查更新...'
                      : updateState?.status === 'downloading'
                        ? `正在下载${updateState.updateMode === 'hot' ? '前端热更新' : ''} v${updateState.latestVersion} (${updateState.progress || 0}%${updateState.totalBytes > 0 ? `, ${(updateState.downloadedBytes / (1024 * 1024)).toFixed(1)}/${(updateState.totalBytes / (1024 * 1024)).toFixed(1)} MB` : ''})`
                        : updateState?.status === 'hot-ready'
                          ? `前端热更新 v${updateState.latestVersion} 已就绪，点击立即热刷新（不断开连接）`
                          : updateState?.status === 'ready'
                            ? `v${updateState.latestVersion} 已下载并校验完成，重启即可完成升级`
                            : updateState?.status === 'available'
                              ? `发现${updateState.updateMode === 'hot' ? '轻量热更新' : '新版本'} v${updateState.latestVersion}`
                              : updateState?.status === 'up-to-date'
                                ? `已是最新版本 (v${updateState.latestVersion || updateState.activeWebVersion || updateState.currentVersion})`
                                : updateState?.status === 'installing'
                                  ? '正在应用更新并准备重启...'
                                  : updateState?.status === 'error'
                                    ? (updateState.downloadedBytes > 0
                                      ? `更新下载中断 (${updateState.progress || 0}%): ${updateState.error || '网络异常'}`
                                      : `更新失败: ${updateState.error || '网络异常'}`)
                                    : '自动检测并获取最新版本'}
                  </div>
                </div>
                <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    className="btn-secondary btn-sm"
                    disabled={updateState?.status === 'checking' || updateState?.status === 'downloading' || updateState?.status === 'installing'}
                    onClick={() => desktopApi.checkForUpdates?.()}
                  >
                    {updateState?.status === 'checking' ? '检查中...' : '检查更新'}
                  </button>
                  {(updateState?.status === 'available' || (updateState?.status === 'error' && updateState?.downloadUrl)) && (
                    <button
                      type="button"
                      className="btn-primary btn-sm"
                      onClick={() => desktopApi.downloadUpdate?.()}
                    >
                      {updateState.status === 'error'
                        ? (updateState.downloadedBytes > 0 ? '继续下载' : '重试下载')
                        : (updateState.updateMode === 'hot' ? '立即热更新' : '下载更新')}
                    </button>
                  )}
                  {(updateState?.status === 'ready' || updateState?.status === 'hot-ready') && (
                    <button
                      type="button"
                      className="btn-primary btn-sm"
                      onClick={async () => {
                        const res = await desktopApi.installUpdate?.();
                        if (res?.hotReloaded) {
                          flashMsg?.('已热更新到最新界面');
                        } else if (res && res.ok === false && res.error) {
                          flashMsg?.(res.error);
                        }
                      }}
                    >
                      {updateState.status === 'hot-ready' ? '立即热刷新' : '立即重启升级'}
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn-ghost"
                    onClick={() => desktopApi.openUpdateRelease?.()}
                  >
                    版本下载页
                  </button>
                </div>
              </div>

              {updateState?.status === 'downloading' && (
                <div className="rd-update-progress" aria-label="下载进度">
                  <span style={{ width: `${Math.max(3, Math.min(100, updateState.progress || 0))}%` }} />
                </div>
              )}

              {updateState?.releaseNotes && (updateState.status === 'available' || updateState.status === 'downloading' || updateState.status === 'ready') && (
                <pre className="mcp-code-preview" style={{ maxHeight: '110px', whiteSpace: 'pre-wrap' }}>
                  {updateState.releaseNotes.slice(0, 600)}
                </pre>
              )}

              <SwitchRow
                title="自动检查并后台下载更新"
                desc="启动后自动检查新版本并在后台下载校验"
                checked={updateState?.autoUpdate !== false}
                onChange={(val) => desktopApi.setAutoUpdate?.(val)}
              />
            </div>
          )}
        </>
        )}

        {section === 'security' && desktopApi && hostStatus && (
          <>
            <div className="settings-group">
              <div className="settings-row">
                <div>
                  <div className="settings-row-title">访问验证模式</div>
                  <div className="settings-row-desc">同时允许临时验证码与固定密码，或单独限定一种</div>
                </div>
                <div className="seg-switch">
                  {[
                    ['both', '双密码'],
                    ['temp', '仅临时'],
                    ['permanent', '仅固定'],
                  ].map(([k, lbl]) => (
                    <button
                      key={k}
                      type="button"
                      className={`seg-btn ${hostStatus.passwordMode === k ? 'active' : ''}`}
                      onClick={() => {
                        if (k === 'permanent' && !hostStatus.hasPermanentPin) {
                          flashMsg?.('请先在下方设置至少 6 位固定密码，再切换为仅固定密码模式', 2800);
                          return;
                        }
                        desktopApi.setPermanentPassword?.({ mode: k });
                      }}
                    >
                      {lbl}
                    </button>
                  ))}
                </div>
              </div>

              <div className="settings-row">
                <div>
                  <div className="settings-row-title">设置固定密码</div>
                  <div className="settings-row-desc">{hostStatus.hasPermanentPin ? '当前已设置固定访问密码' : '尚未设置固定密码'}</div>
                </div>
                <div style={{ display: 'flex', gap: '6px' }}>
                  <input
                    type="password"
                    className="input-control"
                    style={{ width: '170px', height: '30px' }}
                    value={permPwDraft}
                    onChange={(e) => setPermPwDraft(e.target.value)}
                    placeholder="输入固定密码"
                  />
                  <button
                    type="button"
                    className="btn-primary btn-sm"
                    onClick={async () => {
                      const clean = permPwDraft.trim();
                      if (!clean) {
                        flashMsg?.('请输入至少 6 位固定密码', 2400);
                        return;
                      }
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
                title="新设备连接需本机审批"
                desc="新会话接入前弹出确认窗口"
                checked={Boolean(hostStatus.requireApproval)}
                onChange={(val) => desktopApi.setSecurity?.({ requireApproval: val })}
              />
              <SwitchRow
                title="断开后自动更换临时密码"
                desc="所有远端退出后立即刷新 8 位临时访问密码"
                checked={Boolean(hostStatus.autoRotatePin)}
                onChange={(val) => desktopApi.setSecurity?.({ autoRotatePin: val })}
              />
            </div>

            <div className="settings-group">
              {[
                ['view', '允许观看屏幕画面', '关闭后远端无法拉取桌面图像'],
                ['control', '允许鼠标与键盘输入', '关闭后远端仅可只读观看'],
                ['audio', '允许系统音频转发', '将扬声器声音实时传输到控制端'],
                ['files', '允许远程文件管理', '读写本地驱动器并上传下载文件'],
                ['terminal', '允许打开远程终端', '启用远程 PowerShell / Shell 会话'],
              ].map(([key, title, desc]) => (
                <SwitchRow
                  key={key}
                  title={title}
                  desc={desc}
                  checked={hostStatus.permissions?.[key] !== false}
                  onChange={() => handleTogglePerm(key)}
                />
              ))}
            </div>
          </>
        )}

        {section === 'network' && desktopApi && hostStatus && (
          <>
            <div className="settings-group">
              <div className="settings-row">
                <div>
                  <div className="settings-row-title">智能连接</div>
                  <div className="settings-row-desc">输入对方识别码即可连接，同网自动局域网直连，跨网自动 P2P 或中继转发，无需手动切换</div>
                </div>
                <span className={`badge-pill ${isWanReady ? 'ok' : ''}`}>
                  {isWanReady ? '内外网就绪' : '仅局域网'}
                </span>
              </div>

              <div className="settings-row">
                <div>
                  <div className="settings-row-title">高级网络设置</div>
                  <div className="settings-row-desc">外网隧道与虚拟组网（已默认内置公网中继，无需手动配置）</div>
                </div>
                <button
                  type="button"
                  className="btn-secondary btn-sm"
                  onClick={() => setAdvancedNetOpen((v) => !v)}
                >
                  {advancedNetOpen ? '收起' : '展开'}
                </button>
              </div>
            </div>

            {advancedNetOpen && (
              <div className="settings-group">
                <div className="settings-row">
                  <div>
                    <div className="settings-row-title">公网中继服务</div>
                    <div className="settings-row-desc">已默认内置，自动在线注册，无需手动维护</div>
                  </div>
                  <span className={`status-pill ${hostStatus.relayConnected ? 'ok' : ''}`}>
                    {hostStatus.relayConnected ? '已连接' : '连接中...'}
                  </span>
                </div>

                <SwitchRow
                  title="Cloudflare 外网临时隧道"
                  desc={hostStatus.tunnelUrl || `状态: ${hostStatus.tunnelState || 'idle'}`}
                  checked={Boolean(hostStatus.quickTunnelEnabled)}
                  onChange={(val) => desktopApi.setQuickTunnel?.(val)}
                />

                {hostStatus.quickTunnelEnabled && (
                  <div className="settings-row" style={{ flexWrap: 'wrap' }}>
                    <input
                      type="password"
                      className="input-control"
                      style={{ flex: 1, minWidth: '160px', height: '30px' }}
                      value={tunnelToken}
                      onChange={(e) => setTunnelToken(e.target.value)}
                      placeholder="Tunnel Token (可选)"
                    />
                    <input
                      type="text"
                      className="input-control"
                      style={{ flex: 1, minWidth: '160px', height: '30px' }}
                      value={tunnelHostname}
                      onChange={(e) => setTunnelHostname(e.target.value)}
                      placeholder="固定域名 (可选)"
                    />
                    <button
                      type="button"
                      className="btn-secondary btn-sm"
                      onClick={async () => {
                        await desktopApi.setTunnelConfig?.({ token: tunnelToken, hostname: tunnelHostname });
                        flashMsg?.('隧道配置已保存');
                      }}
                    >
                      保存
                    </button>
                  </div>
                )}

                {hostStatus.tsnet?.available !== false && (
                  <>
                    <SwitchRow
                      title="内置组网 (Tailscale)"
                      desc={hostStatus.tsnet?.tailscaleIp ? `节点 IP: ${hostStatus.tsnet.tailscaleIp}` : '直连 Mesh 内网穿透'}
                      checked={Boolean(hostStatus.tsnet?.enabled)}
                      onChange={(val) => desktopApi.setTsnetConfig?.({ enabled: val, authKey: tsnetAuthKey })}
                    />
                    <div className="settings-row" style={{ gap: '8px', flexWrap: 'wrap' }}>
                      <input
                        type="password"
                        className="input-control"
                        style={{ flex: 1, minWidth: '180px', height: '30px' }}
                        value={tsnetAuthKey || ''}
                        onChange={(e) => setTsnetAuthKey?.(e.target.value)}
                        placeholder="可选 Tailscale Auth Key (tskey-auth-...)"
                      />
                      {hostStatus.tsnet?.enabled && (
                        <>
                          <button
                            type="button"
                            className="btn-secondary btn-sm"
                            onClick={() => desktopApi.setTsnetConfig?.({ enabled: true, authKey: tsnetAuthKey })}
                          >
                            应用密钥
                          </button>
                          <button
                            type="button"
                            className="btn-danger-ghost btn-sm"
                            onClick={async () => {
                              await desktopApi.logoutTsnet?.();
                              flashMsg?.('已退出 Tailscale 组网');
                            }}
                          >
                            退出组网
                          </button>
                        </>
                      )}
                    </div>
                    {hostStatus.tsnet?.authUrl && (
                      <div className="settings-row" style={{ gap: '12px', alignItems: 'center', flexWrap: 'wrap' }}>
                        {tsAuthQrUrl ? (
                          <img className="qr-img" src={tsAuthQrUrl} alt="Tailscale 登录二维码" style={{ width: '96px', height: '96px' }} />
                        ) : null}
                        <div style={{ flex: 1, minWidth: '180px', fontSize: '12px' }}>
                          <div style={{ marginBottom: '6px' }}>请扫码或打开以下链接完成 Tailscale 节点授权:</div>
                          <div className="mono" style={{ wordBreak: 'break-all', opacity: 0.85, marginBottom: '6px' }}>
                            {hostStatus.tsnet.authUrl}
                          </div>
                          <button
                            type="button"
                            className="btn-secondary btn-xs"
                            onClick={() => copyText?.(hostStatus.tsnet.authUrl, 'Tailscale 授权链接')}
                          >
                            复制授权链接
                          </button>
                        </div>
                      </div>
                    )}
                  </>
                )}
              </div>
            )}
          </>
        )}

        {section === 'service' && desktopApi && hostStatus && (
          <>
            <div className="settings-group">
              <SwitchRow
                title="高权限计划任务自启"
                desc="以最高可用权限登录自启，可远程点击 UAC 与任务管理器"
                checked={adminAuto}
                onChange={async (val) => {
                  const next = await desktopApi.setAdminAutostart?.(val);
                  setAdminAuto?.(Boolean(next));
                  if (Boolean(next) !== val) flashMsg?.('需要以管理员身份运行后才可创建计划任务');
                }}
              />
              <div className="settings-row">
                <div>
                  <div className="settings-row-title">Windows 开机看护服务</div>
                  <div className="settings-row-desc">
                    状态: {svcStatus?.running ? '运行中' : svcStatus?.installed ? '已安装' : '未安装'}
                    {svcMsg ? ` (${svcMsg})` : ''}
                  </div>
                </div>
                <div style={{ display: 'flex', gap: '6px' }}>
                  <button type="button" className="btn-secondary btn-sm" onClick={() => installSvc('user')}>用户服务</button>
                  <button type="button" className="btn-ghost" onClick={() => installSvc('system')}>SYSTEM</button>
                  {svcStatus?.installed && <button type="button" className="btn-danger-ghost" onClick={uninstallSvc}>卸载</button>}
                </div>
              </div>
            </div>

            <div className="settings-group">
              <div className="settings-row">
                <div>
                  <div className="settings-row-title">AI Agent (MCP) 配置</div>
                  <div className="settings-row-desc">供 Claude / Cursor / Codex 等 AI 客户端直接操控本机</div>
                </div>
                <button type="button" className="btn-secondary btn-sm" onClick={() => copyText(mcpSnippet, 'MCP 配置')}>
                  复制 JSON
                </button>
              </div>
              <pre className="mcp-code-preview">{mcpSnippet}</pre>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

export function HostDeskCard({ desktopApi }) {
  const state = useHostDesk(desktopApi);
  return <HostHeroPanel desktopApi={desktopApi} state={state} />;
}
