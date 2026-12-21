import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const scryptAsync = promisify(crypto.scrypt);
const DEVICE_ID_RE = /^[A-Z0-9][A-Z0-9_-]{2,47}$/;

/**
 * Account store: password, email one-time code and WeChat openid logins all
 * resolve to the same user record (username = email or wx_<openid>).
 * Persisted as JSON so the relay stays dependency-free and easy to back up.
 */
export function createAccountStore({ dataDir, secret, tokenTtlSec = 30 * 24 * 3600 } = {}) {
  const dir = dataDir ? path.resolve(dataDir) : null;
  const file = dir ? path.join(dir, 'accounts.json') : null;
  const secretFile = dir ? path.join(dir, 'signing-secret') : null;
  let signingSecret = String(secret || '').trim();
  let state = { users: {} };
  let saveTimer = null;
  let saveSeq = 0;
  let writeDirty = false;
  let saveQueue = Promise.resolve();
  let loadFailed = false;
  const emailCodes = new Map(); // email -> { code, exp, sentAt, tries }

  const hashPassword = async (password, salt) => {
    const derived = await scryptAsync(String(password), salt, 64);
    return Buffer.from(derived).toString('hex');
  };

  const isEmail = (value) => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(String(value || ''));
  const normalizeName = (value) => String(value || '').trim().toLowerCase();

  async function ensureSigningSecret() {
    if (signingSecret) return signingSecret;
    if (secretFile) {
      try {
        const saved = (await fs.readFile(secretFile, 'utf8')).trim();
        if (saved.length >= 32) {
          signingSecret = saved;
          return signingSecret;
        }
      } catch {}
    }
    signingSecret = crypto.randomBytes(32).toString('hex');
    if (secretFile) {
      try {
        await fs.mkdir(dir, { recursive: true });
        await fs.writeFile(secretFile, `${signingSecret}\n`, { encoding: 'utf8', mode: 0o600 });
      } catch {}
    }
    return signingSecret;
  }

  async function load() {
    await ensureSigningSecret();
    if (!file) return;
    try {
      const parsed = JSON.parse(await fs.readFile(file, 'utf8'));
      if (parsed && typeof parsed.users === 'object' && parsed.users !== null) {
        state = { users: parsed.users };
      } else {
        throw new Error('Invalid accounts store schema');
      }
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        loadFailed = true;
        console.error(`[accounts] failed to load ${file}: ${err?.message || err}`);
      }
    }
  }

  async function writeSnapshot() {
    if (!file || !writeDirty) return;
    if (loadFailed) {
      console.error('[accounts] refusing to overwrite accounts.json after load failure');
      return;
    }
    writeDirty = false;
    await fs.mkdir(dir, { recursive: true });
    const tmp = `${file}.tmp-${process.pid}-${++saveSeq}`;
    try {
      await fs.writeFile(tmp, JSON.stringify(state, null, 2), { encoding: 'utf8', mode: 0o600 });
      await fs.rename(tmp, file);
    } catch (err) {
      writeDirty = true;
      await fs.rm(tmp, { force: true }).catch(() => {});
      throw err;
    }
  }

  function flush() {
    clearTimeout(saveTimer);
    saveTimer = null;
    saveQueue = saveQueue.then(() => writeSnapshot().catch(() => {}));
    return saveQueue;
  }

  function scheduleSave() {
    if (!file) return;
    writeDirty = true;
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      void flush();
    }, 200);
    saveTimer.unref?.();
  }

  const sign = (payload) => {
    if (!signingSecret) signingSecret = crypto.randomBytes(32).toString('hex');
    return crypto.createHmac('sha256', signingSecret).update(payload).digest('base64url');
  };

  function issueToken(username) {
    const user = state.users[username];
    const tv = Number(user?.tokenVersion) || 1;
    const body = Buffer.from(JSON.stringify({ u: username, tv, exp: Date.now() + tokenTtlSec * 1000 })).toString('base64url');
    return `${body}.${sign(body)}`;
  }

  function verifyToken(token) {
    const parts = String(token || '').trim().split('.');
    if (parts.length !== 2) return null;
    const [body, mac] = parts;
    if (!body || !mac) return null;
    const expected = sign(body);
    if (mac.length !== expected.length) return null;
    if (!crypto.timingSafeEqual(Buffer.from(mac), Buffer.from(expected))) return null;
    try {
      const data = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
      const user = data?.u ? state.users[data.u] : null;
      if (!user || !data?.exp || Date.now() > data.exp) return null;
      const curTv = Number(user.tokenVersion) || 1;
      const gotTv = Number(data.tv) || 1;
      if (gotTv !== curTv) return null;
      return data.u;
    } catch {
      return null;
    }
  }

  const publicUser = (user) => ({
    username: user.username,
    email: user.email || '',
    wechatBound: Boolean(user.wechatOpenId),
    nickname: user.nickname || '',
    devices: Array.isArray(user.devices) ? user.devices : [],
    createdAt: user.createdAt,
  });

  function ensureUser(name, extra = {}) {
    if (!state.users[name]) {
      state.users[name] = {
        username: name,
        devices: [],
        createdAt: Date.now(),
        ...extra,
      };
      scheduleSave();
    }
    return state.users[name];
  }

  return {
    async init() {
      await load();
      return this;
    },

    flush,

    async register(username, password, code) {
      const name = normalizeName(username);
      const pass = String(password || '');
      const emailAccount = isEmail(name);
      if (!emailAccount && !/^[a-z0-9_.-]{3,32}$/.test(name)) {
        return { ok: false, error: '用户名需 3-32 位字母数字，或使用邮箱' };
      }
      if (pass.length < 6) return { ok: false, error: '密码至少 6 位' };
      if (state.users[name]) return { ok: false, error: '账号已存在' };
      // An email address is only a valid account id once the owner proved it.
      if (emailAccount) {
        const entry = emailCodes.get(name);
        if (!entry) return { ok: false, error: '请先获取邮箱验证码', needsEmailCode: true };
        if (Date.now() > entry.exp) {
          emailCodes.delete(name);
          return { ok: false, error: '验证码已过期', needsEmailCode: true };
        }
        if (String(code || '').trim() !== entry.code) {
          entry.tries += 1;
          if (entry.tries > 6) emailCodes.delete(name);
          return { ok: false, error: '验证码不正确', needsEmailCode: true };
        }
        emailCodes.delete(name);
      }
      const salt = crypto.randomBytes(16).toString('hex');
      const hash = await hashPassword(pass, salt);
      if (state.users[name]) return { ok: false, error: '账号已存在' };
      state.users[name] = {
        username: name,
        salt,
        hash,
        email: emailAccount ? name : '',
        devices: [],
        createdAt: Date.now(),
      };
      scheduleSave();
      return { ok: true, token: issueToken(name), user: publicUser(state.users[name]) };
    },

    async login(username, password) {
      const name = normalizeName(username);
      const user = state.users[name];
      if (!user || !user.hash) return { ok: false, error: '账号或密码错误' };
      const hash = await hashPassword(String(password || ''), user.salt);
      if (hash.length !== user.hash.length) return { ok: false, error: '账号或密码错误' };
      if (!crypto.timingSafeEqual(Buffer.from(hash), Buffer.from(user.hash))) {
        return { ok: false, error: '账号或密码错误' };
      }
      return { ok: true, token: issueToken(name), user: publicUser(user) };
    },

    auth(token) {
      const username = verifyToken(token);
      if (!username) return null;
      return publicUser(state.users[username]);
    },

    ownsSignedInDevice(token, deviceId) {
      const username = verifyToken(token);
      if (!username || !state.users[username]) return false;
      const id = String(deviceId || '').trim().toUpperCase();
      if (!id) return false;
      return state.users[username]?.deviceMeta?.[id]?.signedIn === true;
    },

    /** Create a 6-digit code. The caller is responsible for delivering it. */
    issueEmailCode(emailRaw) {
      const email = normalizeName(emailRaw);
      if (!isEmail(email)) return { ok: false, error: '邮箱格式不正确' };
      const now = Date.now();
      for (const [k, v] of emailCodes) {
        if (now > v.exp) emailCodes.delete(k);
      }
      const prev = emailCodes.get(email);
      if (prev && now - (prev.sentAt || 0) < 45_000) {
        return { ok: false, error: '发送过于频繁，请稍后再试' };
      }
      if (emailCodes.size >= 5000) {
        const oldestKey = emailCodes.keys().next().value;
        if (oldestKey !== undefined) emailCodes.delete(oldestKey);
      }
      const code = String(crypto.randomInt(100000, 1000000));
      emailCodes.set(email, { code, exp: now + 10 * 60 * 1000, sentAt: now, tries: 0 });
      return { ok: true, email, code };
    },

    clearEmailCode(emailRaw) {
      emailCodes.delete(normalizeName(emailRaw));
    },

    verifyEmailCode(emailRaw, codeRaw) {
      const email = normalizeName(emailRaw);
      const entry = emailCodes.get(email);
      if (!entry) return { ok: false, error: '请先获取验证码' };
      if (Date.now() > entry.exp) {
        emailCodes.delete(email);
        return { ok: false, error: '验证码已过期' };
      }
      entry.tries += 1;
      if (entry.tries > 6) {
        emailCodes.delete(email);
        return { ok: false, error: '尝试次数过多，请重新获取' };
      }
      if (String(codeRaw || '').trim() !== entry.code) return { ok: false, error: '验证码不正确' };
      emailCodes.delete(email);
      const user = ensureUser(email, { email });
      return { ok: true, token: issueToken(email), user: publicUser(user) };
    },

    /** Upsert a WeChat user by openid and return a token. */
    loginWithWechat(openid, nickname) {
      const key = `wx_${String(openid || '').trim()}`;
      if (!openid) return { ok: false, error: '微信授权失败' };
      const user = ensureUser(key, { wechatOpenId: String(openid), nickname: nickname || '' });
      if (nickname && !user.nickname) {
        user.nickname = nickname;
        scheduleSave();
      }
      return { ok: true, token: issueToken(key), user: publicUser(user) };
    },

    bindDevice(token, deviceId) {
      const username = verifyToken(token);
      if (!username || !state.users[username]) return { ok: false, status: 401, error: '未登录' };
      const id = String(deviceId || '').trim().toUpperCase();
      if (!id || !DEVICE_ID_RE.test(id)) return { ok: false, status: 400, error: '设备 ID 格式无效' };
      const user = state.users[username];
      user.devices = Array.isArray(user.devices) ? user.devices : [];
      if (!user.devices.includes(id)) {
        if (user.devices.length >= 64) {
          return { ok: false, status: 400, error: '绑定设备数量已达上限' };
        }
        user.devices.push(id);
      }
      scheduleSave();
      return { ok: true, user: publicUser(user) };
    },

    unbindDevice(token, deviceId) {
      const username = verifyToken(token);
      if (!username || !state.users[username]) return { ok: false, status: 401, error: '未登录' };
      const id = String(deviceId || '').trim().toUpperCase();
      const user = state.users[username];
      user.devices = (user.devices || []).filter((d) => d !== id);
      if (user.deviceMeta) delete user.deviceMeta[id];
      scheduleSave();
      return { ok: true, user: publicUser(user) };
    },

    /** Register/refresh one machine that is signed in to this account. */
    upsertDevice(token, device, opts = {}) {
      const username = verifyToken(token);
      if (!username || !state.users[username]) return { ok: false, status: 401, error: '未登录' };
      const user = state.users[username];
      const id = String(device?.deviceId || '').trim().toUpperCase();
      if (!id) return { ok: false, status: 400, error: '设备 ID 不能为空' };
      const kind = String(device?.kind || 'pc').trim().toLowerCase().slice(0, 16) || 'pc';
      if (id.startsWith('WEB-') || kind === 'web') {
        return { ok: true, ignored: true, user: publicUser(user) };
      }
      if (!DEVICE_ID_RE.test(id)) {
        return { ok: false, status: 400, error: '设备 ID 格式无效' };
      }
      for (const [otherName, otherUser] of Object.entries(state.users)) {
        if (otherName === username) continue;
        if (otherUser?.deviceMeta?.[id]?.signedIn === true) {
          if (!opts.verifiedOwner) {
            return { ok: false, status: 403, error: '该设备已绑定至其他账号' };
          }
          otherUser.deviceMeta[id].signedIn = false;
        }
      }
      user.devices = Array.isArray(user.devices) ? user.devices : [];
      if (!user.devices.includes(id)) {
        if (user.devices.length >= 64) {
          return { ok: false, status: 400, error: '绑定设备数量已达上限' };
        }
        user.devices.push(id);
      }
      user.deviceMeta = user.deviceMeta || {};
      const prev = user.deviceMeta[id] || {};
      user.deviceMeta[id] = {
        name: String(device?.name || prev.name || '').slice(0, 48),
        platform: String(device?.platform || prev.platform || '').slice(0, 16),
        kind,
        signedIn: true,
        lastSeenAt: Date.now(),
      };
      scheduleSave();
      return { ok: true, user: publicUser(user) };
    },

    async deleteAccount(token, { password = '', confirm = false } = {}) {
      const username = verifyToken(token);
      if (!username || !state.users[username]) {
        return { ok: false, error: '未登录' };
      }
      const user = state.users[username];
      if (user.hash) {
        const pass = String(password || '');
        if (!pass) {
          return { ok: false, error: '请输入登录密码以确认注销' };
        }
        const derived = await hashPassword(pass, user.salt);
        if (derived.length !== user.hash.length || !crypto.timingSafeEqual(Buffer.from(derived), Buffer.from(user.hash))) {
          return { ok: false, error: '密码验证失败，无法注销账号' };
        }
      } else if (!confirm) {
        return { ok: false, error: '请确认注销当前账号' };
      }
      delete state.users[username];
      writeDirty = true;
      await flush();
      return { ok: true };
    },

    /** Detailed view of an account's machines with liveness. */
    listDevices(token, getLiveInfo) {
      const username = verifyToken(token);
      if (!username) return { ok: false, error: '未登录' };
      const user = state.users[username];
      const meta = user.deviceMeta || {};
      const devices = [];
      for (const id of user.devices || []) {
        const info = meta[id];
        const lastSeen = Number(info?.lastSeenAt || 0);
        if (!info || (!info.signedIn && lastSeen <= 0)) continue;
        const kind = String(info.kind || 'pc').toLowerCase();
        if (String(id).toUpperCase().startsWith('WEB-') || kind === 'web') continue;
        const fresh = lastSeen > 0 && Date.now() - lastSeen < 120000;
        const live = typeof getLiveInfo === 'function' ? getLiveInfo(id) : false;
        const liveOnline = typeof live === 'object' && live !== null ? Boolean(live.online) : Boolean(live);
        const liveName = typeof live === 'object' && live !== null ? String(live.name || '') : '';
        const livePlatform = typeof live === 'object' && live !== null ? String(live.platform || '') : '';
        devices.push({
          deviceId: id,
          name: info.name || liveName || id,
          platform: info.platform || livePlatform || '',
          kind: info.kind || 'pc',
          lastSeenAt: lastSeen,
          online: Boolean(liveOnline || fresh),
        });
      }
      return { ok: true, devices };
    },
  };
}

/** Deliver a login code through a generic HTTP email API (Resend/SendGrid/self-hosted). */
export async function sendLoginCodeEmail({ to, code, apiUrl, apiKey, from }) {
  if (!apiUrl) return { ok: false, error: '邮件服务未配置' };
  try {
    const res = await fetch(apiUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
      },
      body: JSON.stringify({
        from: from || 'RemoteDeck <no-reply@remotedeck.local>',
        to,
        subject: 'RemoteDeck 登录验证码',
        text: `你的登录验证码是 ${code}，10 分钟内有效。`,
      }),
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) return { ok: false, error: `邮件发送失败 (${res.status})` };
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err?.message || '邮件发送失败' };
  }
}
