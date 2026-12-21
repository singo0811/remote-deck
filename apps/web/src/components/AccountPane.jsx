import React, { useEffect, useState } from 'react';
import * as account from '../lib/account.js';

export default function AccountPane({ onConnectDevice, selfDevice, onAccountChanged }) {
  const [token, setTokenState] = useState(() => account.getToken());
  const [user, setUser] = useState(() => (account.getToken() ? account.loadProfile() : null));
  const [devices, setDevices] = useState([]);
  const [checking, setChecking] = useState(() => Boolean(account.getToken()) && !account.loadProfile());
  const [mode, setMode] = useState('login');
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [code, setCode] = useState('');
  const [codeSent, setCodeSent] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deletePass, setDeletePass] = useState('');
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState('');

  const emailMode = mode === 'register' && /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(name.trim());

  const sendCode = async () => {
    if (busy || !emailMode) return;
    setBusy(true);
    setError('');
    try {
      const res = await account.requestEmailCode(name.trim());
      if (!res.ok) { setError(res.error || '发送失败'); return; }
      setCodeSent(true);
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    let alive = true;
    if (!token) {
      setUser(null);
      setChecking(false);
      return () => { alive = false; };
    }
    // Never leave the page stuck on the loading card if the request stalls.
    const guard = setTimeout(() => { if (alive) setChecking(false); }, 4000);
    account.me(token).then((res) => {
      if (!alive) return;
      clearTimeout(guard);
      if (res.ok) {
        setUser(res.user);
        account.saveProfile(res.user);
      } else if (res.status === 401) {
        account.setToken('');
        setTokenState('');
      }
      setChecking(false);
    }).catch(() => { if (alive) { clearTimeout(guard); setChecking(false); } });
    return () => { alive = false; clearTimeout(guard); };
  }, [token]);

  // Sign this machine in as one of the account's devices, then keep its
  // liveness fresh so other devices see it as online.
  useEffect(() => {
    if (!token || !user || !selfDevice?.deviceId) return undefined;
    let alive = true;
    const push = async () => {
      const res = await account.registerDevice(selfDevice, token);
      if (alive && res.ok) setUser(res.user);
    };
    push();
    const timer = setInterval(push, 60000);
    return () => { alive = false; clearInterval(timer); };
  }, [token, user?.username, selfDevice?.deviceId]);

  useEffect(() => {
    if (!token || !user) return undefined;
    let alive = true;
    const load = async () => {
      const res = await account.listDevices(token);
      if (alive && res.ok) setDevices(res.devices || []);
    };
    load();
    const timer = setInterval(load, 15000);
    return () => { alive = false; clearInterval(timer); };
  }, [token, user?.username]);

  useEffect(() => {
    if (token && user) return;
    // The account token may arrive from a WeChat/browser callback.
    const fromUrl = account.consumeTokenFromUrl();
    if (fromUrl && fromUrl !== 'wechat_failed') setTokenState(fromUrl);
  }, [token, user]);

  const submit = async (e) => {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const res = mode === 'register'
        ? await account.register(name.trim(), password, code.trim())
        : await account.login(name.trim(), password);
      if (!res.ok || !res.token) {
        setError(res.error || '操作失败');
        return;
      }
      account.setToken(res.token);
      setTokenState(res.token);
      setUser(res.user || null);
      account.saveProfile(res.user);
      setPassword('');
      onAccountChanged?.();
    } finally {
      setBusy(false);
    }
  };

  if (!token || !user) {
    if (checking) {
      return (
        <div className="rd-auth-wrap">
          <div className="rd-auth-card rd-auth-loading">正在恢复登录...</div>
        </div>
      );
    }
    return (
      <div className="rd-auth-wrap">
        <div className="rd-auth-card">
          <div className="rd-auth-brand">
            <img src="./icon.svg" alt="RemoteDeck" className="rd-auth-logo" />
            <h2>{mode === 'register' ? '创建账号' : '登录'}</h2>
          </div>

          <form className="rd-auth-form" onSubmit={submit}>
            <label className="rd-auth-field">
              <span>账号</span>
              <input
                className="rd-auth-input"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="用户名或邮箱"
                autoComplete="username"
                required
              />
            </label>
            <label className="rd-auth-field">
              <span>密码</span>
              <input
                className="rd-auth-input"
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder={mode === 'register' ? '至少 6 位' : '输入密码'}
                autoComplete={mode === 'register' ? 'new-password' : 'current-password'}
                required
              />
            </label>

            {emailMode && (
              <label className="rd-auth-field">
                <span>邮箱验证码</span>
                <div className="rd-auth-code-row">
                  <input
                    className="rd-auth-input"
                    value={code}
                    onChange={(e) => setCode(e.target.value)}
                    placeholder="6 位验证码"
                    inputMode="numeric"
                    required
                  />
                  <button type="button" className="rd-auth-code-btn" onClick={sendCode} disabled={busy}>
                    {codeSent ? '重发' : '获取'}
                  </button>
                </div>
              </label>
            )}

            {error && <div className="rd-auth-error">{error}</div>}

            <button type="submit" className="rd-auth-submit" disabled={busy}>
              {busy ? '请稍候...' : mode === 'register' ? '注册并登录' : '登录'}
            </button>
          </form>

          <p className="rd-muted-note" style={{ fontSize: '12px', textAlign: 'center', margin: '10px 0 4px' }}>
            登录或注册即代表阅读并同意{' '}
            <a href={`${account.accountApiBase()}/terms`} target="_blank" rel="noreferrer">《用户协议》</a>
            {' '}与{' '}
            <a href={`${account.accountApiBase()}/privacy`} target="_blank" rel="noreferrer">《隐私政策》</a>
          </p>

          <button
            type="button"
            className="rd-auth-switch"
            onClick={() => { setMode(mode === 'register' ? 'login' : 'register'); setError(''); }}
          >
            {mode === 'register' ? '已有账号，去登录' : '没有账号，去注册'}
          </button>
        </div>
      </div>
    );
  }

  const displayName = user.email || user.username || '用户';
  const avatarInitial = String(displayName).trim().slice(0, 1).toUpperCase() || 'U';

  return (
    <div className="rd-section-stack rd-account-page">
      <section className="rd-card rd-account-hero">
        <div className="rd-account-profile">
          <div className="rd-account-avatar" aria-hidden="true">{avatarInitial}</div>
          <div className="rd-account-meta">
            <h2>{displayName}</h2>
            <p>已登录，设备跨端自动同步</p>
          </div>
        </div>
        <div className="rd-account-hero-actions">
          <button
            type="button"
            className="btn-secondary btn-sm"
            onClick={() => {
              account.setToken('');
              setTokenState('');
              setUser(null);
              setDevices([]);
              setDeleteOpen(false);
              setDeletePass('');
              setDeleteError('');
              onAccountChanged?.();
            }}
          >
            退出登录
          </button>
          <button
            type="button"
            className="btn-ghost rd-account-delete-trigger"
            onClick={() => { setDeleteOpen((v) => !v); setDeleteError(''); }}
          >
            注销账号
          </button>
        </div>
      </section>

      {deleteOpen && (
        <section className="rd-card rd-feature-card">
          <div className="rd-card-head">
            <h3>永久注销账号</h3>
            <span className="muted" style={{ fontSize: '12px' }}>注销后将清除账号及绑定设备且不可恢复</span>
          </div>
          {!user.wechatBound && (
            <label className="rd-auth-field" style={{ marginBottom: '10px' }}>
              <span>登录密码（无密码账号可直接确认）</span>
              <input
                className="rd-auth-input"
                type="password"
                value={deletePass}
                onChange={(e) => setDeletePass(e.target.value)}
                placeholder="如设置了密码请输入"
              />
            </label>
          )}
          {deleteError && <div className="rd-auth-error" style={{ marginBottom: '8px' }}>{deleteError}</div>}
          <div style={{ display: 'flex', gap: '8px' }}>
            <button
              type="button"
              className="btn-danger-ghost"
              disabled={deleteBusy}
              onClick={async () => {
                setDeleteBusy(true);
                setDeleteError('');
                try {
                  const res = await account.deleteAccount(token, { password: deletePass, confirm: true });
                  if (!res.ok) {
                    setDeleteError(res.error || '注销失败');
                    return;
                  }
                  account.setToken('');
                  setTokenState('');
                  setUser(null);
                  setDevices([]);
                  setDeleteOpen(false);
                  setDeletePass('');
                  onAccountChanged?.();
                } finally {
                  setDeleteBusy(false);
                }
              }}
            >
              {deleteBusy ? '处理中...' : '确认永久注销'}
            </button>
            <button
              type="button"
              className="btn-ghost btn-xs"
              disabled={deleteBusy}
              onClick={() => { setDeleteOpen(false); setDeletePass(''); setDeleteError(''); }}
            >
              取消
            </button>
          </div>
        </section>
      )}

      <section className="rd-card rd-feature-card">
        <div className="rd-card-head">
          <h3>我的设备</h3>
          <span className="muted" style={{ fontSize: '12px' }}>仅显示登录同一账号的设备（{devices.length}）</span>
        </div>
        {devices.length ? (
          <div className="device-list">
            {devices.map((dev) => (
              <div key={dev.deviceId} className="device-item">
                <div className="device-main">
                  <div className="rd-account-dev-title">
                    <span className={`status-dot ${dev.online ? 'ok' : ''}`} />
                    <span className="rd-account-dev-name" title={dev.name || dev.deviceId}>{dev.name || dev.deviceId}</span>
                  </div>
                  <div className="device-sub">
                    <span className="tabular-nums">{dev.deviceId}</span>
                    <span>{dev.online ? '在线' : '离线'}</span>
                  </div>
                </div>
                <div className="rd-auth-device-actions">
                  {dev.deviceId === selfDevice?.deviceId ? (
                    <span className="badge-pill ok">本机</span>
                  ) : (
                    <button
                      type="button"
                      className="btn-primary btn-sm"
                      disabled={!dev.online}
                      onClick={() => onConnectDevice?.(dev.deviceId)}
                    >
                      连接
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn-ghost"
                    onClick={async () => {
                      const res = await account.unbindDevice(dev.deviceId, token);
                      if (res.ok) {
                        setError('');
                        if (res.user) {
                          setUser(res.user);
                          account.saveProfile(res.user);
                        }
                        setDevices((cur) => cur.filter((d) => d.deviceId !== dev.deviceId));
                        onAccountChanged?.();
                      } else {
                        setError(res.error || '移除设备失败，请重试');
                      }
                    }}
                  >
                    移除
                  </button>
                </div>
              </div>
            ))}
          </div>
        ) : (
          <p className="rd-muted-note">登录同一账号的电脑和手机会自动出现在这里</p>
        )}
      </section>

      <div className="rd-legal-links">
        <a href={`${account.accountApiBase()}/terms`} target="_blank" rel="noreferrer">用户协议</a>
        <a href={`${account.accountApiBase()}/privacy`} target="_blank" rel="noreferrer">隐私政策</a>
      </div>
    </div>
  );
}
