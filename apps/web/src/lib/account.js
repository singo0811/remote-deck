import { DEFAULT_RELAY_URL } from '@remote-deck/shared/relay-config';
export { DEFAULT_RELAY_URL };

const TOKEN_KEY = 'rd_account_token';
const PROFILE_KEY = 'rd_account_profile';
const BASE_KEY = 'rd_account_base';

export const MOBILE_RELAY_URL = DEFAULT_RELAY_URL;

export function isCapacitorNative() {
  return Boolean(typeof window !== 'undefined' && window.Capacitor?.isNativePlatform?.());
}

const isLoopbackUrl = (u) => /^(https?:\/\/)?(127\.0\.0\.1|localhost|\[::1\])(:|\/|$)/i.test(String(u || ''));

const isHostAgentOrigin = () => {
  if (typeof window === 'undefined') return true;
  const { hostname, port } = window.location;
  if (!hostname) return true;
  if (isLoopbackUrl(hostname)) return true;
  if (/\.trycloudflare\.com$/i.test(hostname)) return true;
  if (String(port) === '9601') return true;
  return false;
};

/** Relay address configured at runtime (desktop relays its setting to the page). */
export function setAccountApiBase(url) {
  try {
    const next = String(url || '').trim().replace(/\/+$/, '');
    if (next) localStorage.setItem(BASE_KEY, next);
    else localStorage.removeItem(BASE_KEY);
  } catch {}
}

/**
 * Account calls must reach the relay, which owns /api/auth. When opened on a
 * relay origin, reuse that origin; when running inside the desktop local UI,
 * loopback, LAN IP, or Cloudflare tunnel, fall back to the built-in default relay server.
 */
export function accountApiBase() {
  if (typeof window === 'undefined') return DEFAULT_RELAY_URL;
  try {
    const configured = String(localStorage.getItem(BASE_KEY) || '').trim().replace(/\/+$/, '');
    if (configured && !isLoopbackUrl(configured)) return configured;
  } catch {}
  const origin = String(window.location.origin || '').trim().replace(/\/+$/, '');
  if (origin && /^https?:\/\//i.test(origin) && !isHostAgentOrigin()) return origin;
  return isCapacitorNative() ? MOBILE_RELAY_URL : DEFAULT_RELAY_URL;
}

export function getToken() {
  try {
    return localStorage.getItem(TOKEN_KEY) || '';
  } catch {
    return '';
  }
}

export function setToken(token) {
  try {
    if (token) localStorage.setItem(TOKEN_KEY, token);
    else {
      localStorage.removeItem(TOKEN_KEY);
      localStorage.removeItem(PROFILE_KEY);
    }
  } catch {}
}

/** Cache the last profile so the account page renders instantly on reopen. */
export function saveProfile(user) {
  try {
    if (user) localStorage.setItem(PROFILE_KEY, JSON.stringify(user));
  } catch {}
}

export function loadProfile() {
  try {
    const raw = localStorage.getItem(PROFILE_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

async function call(path, { method = 'GET', body, token } = {}) {
  try {
    const res = await fetch(`${accountApiBase()}${path}`, {
      method,
      headers: {
        'content-type': 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(12000),
    });
    const data = await res.json().catch(() => ({}));
    return { ok: res.ok && data.ok !== false, status: res.status, ...data };
  } catch (err) {
    return { ok: false, status: 0, error: err?.message || '网络异常' };
  }
}

export const login = (username, password) => call('/api/auth/login', { method: 'POST', body: { username, password } });
export const bindDevice = (deviceId, token) => call('/api/auth/bind', { method: 'POST', body: { deviceId }, token });
export const register = (username, password, code) => call('/api/auth/register', { method: 'POST', body: { username, password, code } });
export const requestEmailCode = (email) => call('/api/auth/email/code', { method: 'POST', body: { email } });
export const verifyEmailCode = (email, code) => call('/api/auth/email/verify', { method: 'POST', body: { email, code } });
export const me = (token) => call('/api/auth/me', { token });
export const listDevices = (token) => call('/api/auth/devices', { token });
export const registerDevice = (device, token) => call('/api/auth/device', {
  method: 'POST',
  body: {
    deviceId: String(device?.deviceId || '').trim(),
    name: String(device?.name || device?.deviceName || '').trim(),
    platform: String(device?.platform || '').trim(),
    kind: String(device?.kind || 'pc').trim(),
    ...(device?.agentKey ? { agentKey: String(device.agentKey) } : {}),
  },
  token,
});
export const unbindDevice = (deviceId, token) => call('/api/auth/unbind', { method: 'POST', body: { deviceId }, token });
export const deleteAccount = (token, { password = '', confirm = false } = {}) =>
  call('/api/auth/delete', { method: 'POST', body: { password, confirm }, token });

/**
 * The WeChat callback redirects back with ?account_token=...; pick it up once,
 * persist it, and strip it from the address bar.
 */
export function consumeTokenFromUrl() {
  if (typeof window === 'undefined') return '';
  try {
    const url = new URL(window.location.href);
    const hashRaw = url.hash && url.hash.startsWith('#') ? url.hash.slice(1) : '';
    const hashParams = new URLSearchParams(hashRaw);
    const token = hashParams.get('account_token') || url.searchParams.get('account_token') || '';
    const failed = hashParams.get('login') === 'wechat_failed' || url.searchParams.get('login') === 'wechat_failed';
    if (!token && !failed) return '';
    if (token) setToken(token);
    hashParams.delete('account_token');
    hashParams.delete('login');
    url.searchParams.delete('account_token');
    url.searchParams.delete('login');
    const cleanHash = hashParams.toString();
    window.history.replaceState({}, '', `${url.pathname}${url.search}${cleanHash ? `#${cleanHash}` : ''}`);
    return failed ? 'wechat_failed' : token;
  } catch {
    return '';
  }
}
