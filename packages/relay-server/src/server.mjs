import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import { once } from 'node:events';
import path from 'node:path';
import { WebSocketServer, WebSocket } from 'ws';
import {
  DEFAULT_GITHUB_REPO,
  MSG,
  buildIceServers,
  compareSemver,
  isSafeReleaseAsset,
  isSafeReleaseTag,
  parseSha256Sums,
  pickReleaseAssets,
  pickReleaseFromHotManifest,
} from '@remote-deck/shared';
import { createAccountStore, sendLoginCodeEmail } from './accounts.mjs';

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

const SIGNALING_TYPES = new Set([MSG.RTC_OFFER, MSG.RTC_ANSWER, MSG.RTC_ICE]);
const DEVICE_ID_RE = /^[A-Z0-9][A-Z0-9_-]{2,47}$/;
const MAX_SESSIONS = 4096;
const MAX_SESSIONS_PER_IP = 32;
const MAX_WS_CLIENTS = 4096;
const MAX_WS_PER_IP = 64;
const WS_REGISTER_TIMEOUT_MS = 15_000;
const AGENT_SESSION_ATTACH_TIMEOUT_MS = 15_000;
const MAX_UNAUTH_WS_FRAME_BYTES = 64 * 1024;
const MAX_CONCURRENT_UPSTREAM_DOWNLOADS = 8;
export const DEFAULT_RELAY_DATA_DIR = path.resolve(process.cwd(), 'data');
export const MIN_RELAY_SECRET_BYTES = 32;

export function validateRelaySecret(secret, nodeEnv = process.env.NODE_ENV) {
  const value = String(secret ?? '');
  const production = String(nodeEnv ?? '').trim().toLowerCase() === 'production';
  const byteLength = Buffer.byteLength(value, 'utf8');
  if (production && byteLength < MIN_RELAY_SECRET_BYTES) {
    throw new Error(
      `[relay] refusing to start in production: RELAY_SECRET must be at least ${MIN_RELAY_SECRET_BYTES} bytes`,
    );
  }
  return { production, byteLength, valid: byteLength >= MIN_RELAY_SECRET_BYTES };
}

function filterStunOnly(iceList) {
  return (Array.isArray(iceList) ? iceList : []).filter((s) => {
    const urls = Array.isArray(s?.urls) ? s.urls : [s?.urls];
    return urls.length > 0 && urls.every((u) => typeof u === 'string' && /^stun:/i.test(u));
  });
}

function timingSafeStrEqual(a, b) {
  const sA = String(a || '');
  const sB = String(b || '');
  if (!sA || !sB) return false;
  const bufA = Buffer.from(sA, 'utf8');
  const bufB = Buffer.from(sB, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function normalizeIp(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (!s) return '';
  if (s.startsWith('::ffff:')) {
    const v4 = s.slice(7);
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(v4)) return v4;
  }
  return s;
}

function ipv4ToInt(ip) {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let n = 0;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const v = Number(p);
    if (v < 0 || v > 255) return null;
    n = ((n << 8) | v) >>> 0;
  }
  return n;
}

function parseCidrRule(entry) {
  const [rawNet, rawBits] = entry.split('/');
  const net = normalizeIp(rawNet);
  if (!net) return null;
  if (rawBits === undefined) {
    return (ip) => ip === net;
  }
  const bits = Number(rawBits);
  const baseInt = ipv4ToInt(net);
  if (baseInt === null || !Number.isInteger(bits) || bits < 0 || bits > 32) {
    return null;
  }
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  const maskedNet = (baseInt & mask) >>> 0;
  return (ip) => {
    const ipInt = ipv4ToInt(ip);
    return ipInt !== null && ((ipInt & mask) >>> 0) === maskedNet;
  };
}

export function parseTrustedProxies(spec = 'loopback') {
  const raw = String(spec ?? 'loopback').trim().toLowerCase();
  if (!raw || raw === 'none' || raw === 'false' || raw === '0') return [];
  const rules = [];
  const addLoopback = () => {
    const r4 = parseCidrRule('127.0.0.0/8');
    if (r4) rules.push(r4);
    rules.push((ip) => ip === '::1' || ip === 'localhost');
  };
  const addPrivate = () => {
    addLoopback();
    for (const cidr of ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16']) {
      const r = parseCidrRule(cidr);
      if (r) rules.push(r);
    }
    rules.push((ip) => ip.includes(':') && (ip.startsWith('fc') || ip.startsWith('fd') || ip.startsWith('fe80:')));
  };
  for (const token of raw.split(',').map((t) => t.trim()).filter(Boolean)) {
    if (token === 'loopback') {
      addLoopback();
    } else if (token === 'private') {
      addPrivate();
    } else {
      const rule = parseCidrRule(token);
      if (rule) rules.push(rule);
    }
  }
  return rules;
}

export function isTrustedProxy(ip, trustedRules) {
  const norm = normalizeIp(ip);
  if (!norm || !Array.isArray(trustedRules) || trustedRules.length === 0) return false;
  return trustedRules.some((rule) => rule(norm));
}

export function resolveClientIp(req, trustedRules = parseTrustedProxies('loopback')) {
  const remote = normalizeIp(req?.socket?.remoteAddress || 'unknown') || 'unknown';
  if (!isTrustedProxy(remote, trustedRules)) {
    return remote;
  }
  const rawXff = String(req?.headers?.['x-forwarded-for'] || '').trim();
  if (rawXff) {
    const entries = rawXff.split(',').map((s) => normalizeIp(s)).filter(Boolean);
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      if (!isTrustedProxy(entries[i], trustedRules)) {
        return entries[i];
      }
    }
    const fallbackHdr = normalizeIp(req?.headers?.['x-real-ip'] || req?.headers?.['cf-connecting-ip'] || '');
    if (fallbackHdr) return fallbackHdr;
    if (entries.length > 0) return entries[0];
  }
  const directHdr = normalizeIp(req?.headers?.['x-real-ip'] || req?.headers?.['cf-connecting-ip'] || '');
  return directHdr || remote;
}

function sanitizeDisplays(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const d of list.slice(0, 16)) {
    if (!d || typeof d !== 'object') continue;
    out.push({
      id: typeof d.id === 'number' ? d.id : String(d.id ?? out.length).slice(0, 32),
      name: String(d.name || '').slice(0, 64),
      width: Number.isFinite(Number(d.width)) ? Number(d.width) : 0,
      height: Number.isFinite(Number(d.height)) ? Number(d.height) : 0,
      x: Number.isFinite(Number(d.x)) ? Number(d.x) : 0,
      y: Number.isFinite(Number(d.y)) ? Number(d.y) : 0,
      primary: Boolean(d.primary),
      scale: Number.isFinite(Number(d.scale)) ? Number(d.scale) : 1,
    });
  }
  return out;
}

function sanitizeLanEndpoints(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const item of list.slice(0, 16)) {
    if (typeof item === 'string') {
      const s = item.trim().slice(0, 256);
      if (s) out.push(s);
    } else if (item && typeof item === 'object') {
      const entry = {};
      if (item.iface !== undefined) entry.iface = String(item.iface).slice(0, 64);
      if (item.ip !== undefined) entry.ip = String(item.ip).slice(0, 64);
      if (item.wsUrl !== undefined) entry.wsUrl = String(item.wsUrl).slice(0, 256);
      if (item.httpUrl !== undefined) entry.httpUrl = String(item.httpUrl).slice(0, 256);
      if (item.kind !== undefined) entry.kind = String(item.kind).slice(0, 24);
      if (item.port !== undefined && Number.isFinite(Number(item.port))) entry.port = Number(item.port);
      out.push(entry);
    }
  }
  return out;
}

function sanitizeTunnelUrl(val) {
  const s = String(val || '').trim();
  if (!s || s.length > 256) return null;
  if (!/^https?:\/\/\S+$/i.test(s)) return null;
  return s;
}

function sanitizeCapabilities(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return {};
  const out = {};
  let count = 0;
  for (const [k, v] of Object.entries(obj)) {
    if (count >= 32) break;
    const key = String(k || '').slice(0, 48);
    if (!key || key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    if (typeof v === 'boolean' || typeof v === 'number') {
      out[key] = v;
      count += 1;
    } else if (typeof v === 'string') {
      out[key] = v.slice(0, 64);
      count += 1;
    }
  }
  return out;
}

function parseCookie(cookieHeader, name) {
  const raw = String(cookieHeader || '');
  if (!raw) return '';
  for (const part of raw.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() === name) {
      return part.slice(eq + 1).trim();
    }
  }
  return '';
}

function sendJson(ws, obj) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(obj));
  }
}

function waitDrainOrClose(res) {
  if (res.destroyed || res.writableEnded || res.closed) return Promise.resolve(false);
  return new Promise((resolve) => {
    const cleanup = () => {
      res.off('drain', onDrain);
      res.off('close', onEnd);
      res.off('error', onEnd);
    };
    const onDrain = () => {
      cleanup();
      resolve(true);
    };
    const onEnd = () => {
      cleanup();
      resolve(false);
    };
    res.once('drain', onDrain);
    res.once('close', onEnd);
    res.once('error', onEnd);
  });
}

function checkRateLimit(bucketMap, key, limit, windowMs = 60_000) {
  const now = Date.now();
  const prev = bucketMap.get(key);
  const cutoff = now - windowMs;
  const list = prev ? prev.filter((ts) => ts > cutoff) : [];
  if (list.length >= limit) {
    bucketMap.set(key, list);
    return false;
  }
  list.push(now);
  bucketMap.set(key, list);
  if (bucketMap.size > 4096) {
    for (const [k, stamps] of bucketMap) {
      if (stamps.length === 0 || stamps[stamps.length - 1] <= cutoff) {
        bucketMap.delete(k);
      }
      if (bucketMap.size <= 3072) break;
    }
    if (bucketMap.size > 4096) {
      for (const k of bucketMap.keys()) {
        bucketMap.delete(k);
        if (bucketMap.size <= 3072) break;
      }
    }
  }
  return true;
}

export function createRelayServer(options = {}) {
  const port = Number(options.port ?? 9600);
  const host = options.host ?? '0.0.0.0';
  const relaySecret = String(options.relaySecret ?? '');
  const nodeEnv = options.nodeEnv ?? process.env.NODE_ENV ?? '';
  const trustedProxyRules = parseTrustedProxies(options.trustedProxies ?? process.env.TRUSTED_PROXIES ?? 'loopback');
  const corsOrigin = String(options.corsOrigin ?? process.env.CORS_ORIGIN ?? '*').trim();
  const publicDevices = Boolean(options.publicDevices);
  const webDistDir = options.webDistDir ? path.resolve(options.webDistDir) : null;
  const hasCustomIce = Array.isArray(options.iceServers) && options.iceServers.length > 0;
  let cachedIceServers = buildIceServers(hasCustomIce ? options.iceServers : []);
  let cachedIceAt = Date.now();
  const hasDynamicTurn = Boolean(process.env.TURN_SECRET && process.env.TURN_URLS);
  const rawTurnTtl = Number(process.env.TURN_TTL || 86400);
  const safeTurnTtl = Number.isFinite(rawTurnTtl) && rawTurnTtl > 0 ? rawTurnTtl : 86400;
  const iceRefreshMs = Math.min(12 * 3600 * 1000, Math.max(60_000, safeTurnTtl * 500));
  const getIceServers = () => {
    if (hasDynamicTurn && Date.now() - cachedIceAt >= iceRefreshMs) {
      cachedIceServers = buildIceServers(hasCustomIce ? options.iceServers : []);
      cachedIceAt = Date.now();
    }
    return cachedIceServers;
  };
  const startedAt = Date.now();
  const githubRepo = String(options.githubRepo ?? process.env.GITHUB_REPO ?? DEFAULT_GITHUB_REPO);
  const customGithubApiBase = Boolean(options.githubApiBase);
  const customGithubReleaseBase = Boolean(options.githubReleaseBase);
  const githubApiBase = String(options.githubApiBase ?? 'https://api.github.com').replace(/\/+$/, '');
  const githubReleaseBase = String(options.githubReleaseBase ?? 'https://github.com').replace(/\/+$/, '');
  const updatesFetchImpl = options.updatesFetchImpl ?? fetch;
  const updatesCacheTtlMs = Number(options.updatesCacheTtlMs ?? 300000);
  const wsPingIntervalMs = Number(options.wsPingIntervalMs ?? 20000);
  // Node's test runner executes many relay instances in one process. Keep those
  // instances isolated while production and normal CLI runs use persistent data.
  const testRunner = Boolean(process.env.NODE_TEST_CONTEXT)
    || process.argv.includes('--test')
    || process.execArgv.includes('--test');
  const defaultDataDir = testRunner ? '' : DEFAULT_RELAY_DATA_DIR;
  const resolvedDataDir = String(options.dataDir ?? process.env.RELAY_DATA_DIR ?? defaultDataDir).trim();
  const releasesDir = options.releasesDir
    ? path.resolve(options.releasesDir)
    : process.env.RELEASES_DIR
      ? path.resolve(process.env.RELEASES_DIR)
      : resolvedDataDir
        ? path.resolve(resolvedDataDir, 'releases')
        : '';
  let updatesCache = null;
  let updatesCacheAt = 0;
  let upstreamRefreshPromise = null;
  let wsHeartbeatTimer = null;
  const serverAbort = new AbortController();

  function resolveRequestOrigin(req) {
    const configuredOrigin = String(options.publicOrigin ?? process.env.PUBLIC_ORIGIN ?? '').trim().replace(/\/+$/, '');
    if (configuredOrigin) return configuredOrigin;
    const remote = normalizeIp(req?.socket?.remoteAddress || '');
    const trusted = isTrustedProxy(remote, trustedProxyRules);
    const rawProto = trusted
      ? String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase()
      : '';
    const proto = rawProto === 'http' || rawProto === 'https'
      ? rawProto
      : (req.socket?.encrypted ? 'https' : 'http');
    const rawHost = String((trusted && req.headers['x-forwarded-host']) || req.headers.host || '')
      .split(',')[0]
      .trim();
    if (!rawHost || !/^[A-Za-z0-9.:_-]+$/.test(rawHost)) return '';
    return `${proto}://${rawHost}`;
  }

  function localizeAsset(asset, tag, origin) {
    if (!asset || typeof asset !== 'object') return null;
    const origUrl = String(asset.fallbackUrl || asset.url || '');
    const validMirror = Boolean(origin && isSafeReleaseTag(tag) && isSafeReleaseAsset(asset.name));
    const mirrorUrl = validMirror
      ? `${origin}/api/updates/download/${encodeURIComponent(tag)}/${encodeURIComponent(asset.name)}`
      : origUrl;
    const mirrors = [];
    for (const candidate of [mirrorUrl, origUrl, ...(Array.isArray(asset.mirrors) ? asset.mirrors : [])]) {
      if (candidate && /^https?:\/\//i.test(candidate) && !mirrors.includes(candidate)) {
        mirrors.push(candidate);
      }
    }
    return {
      ...asset,
      url: mirrorUrl || origUrl,
      fallbackUrl: origUrl,
      mirrors,
    };
  }

  function localizeReleasePayload(payload, origin) {
    if (!payload || !payload.ok) return payload;
    const tag = String(payload.tag || (payload.version ? `v${payload.version}` : '')).trim();
    return {
      ...payload,
      downloadPageUrl: origin ? `${origin}/download` : (payload.downloadPageUrl || ''),
      windows: localizeAsset(payload.windows, tag, origin),
      webHot: localizeAsset(payload.webHot, tag, origin),
      harmony: localizeAsset(payload.harmony, tag, origin),
    };
  }

  async function shouldCacheReleaseTag(dir, tag, keepCount = 3) {
    if (!dir || !isSafeReleaseTag(tag)) return false;
    try {
      const entries = await fs.readdir(dir, { withFileTypes: true });
      const tags = entries
        .filter((e) => e.isDirectory() && isSafeReleaseTag(e.name))
        .map((e) => e.name)
        .sort((a, b) => compareSemver(b, a));
      if (tags.includes(tag) || tags.length < keepCount) return true;
      return compareSemver(tag, tags[keepCount - 1]) > 0;
    } catch {
      return true;
    }
  }

  async function pruneOldReleaseTags(dir, keepCount = 3) {
    if (!dir) return;
    try {
      const entries = await fs.readdir(dir, { withFileTypes: true });
      const tags = entries
        .filter((e) => e.isDirectory() && isSafeReleaseTag(e.name))
        .map((e) => e.name)
        .sort((a, b) => compareSemver(b, a));
      for (const oldTag of tags.slice(keepCount)) {
        await fs.rm(path.join(dir, oldTag), { recursive: true, force: true }).catch(() => {});
      }
    } catch {}
  }

  async function loadLocalReleaseMeta() {
    if (!releasesDir) return null;
    try {
      const raw = await fs.readFile(path.join(releasesDir, 'hot-manifest.json'), 'utf8');
      const manifest = JSON.parse(raw);
      const roughTag = String(manifest?.tag || (manifest?.version ? `v${String(manifest.version).replace(/^v/i, '')}` : '')).trim();
      let sums = {};
      if (isSafeReleaseTag(roughTag)) {
        try {
          sums = parseSha256Sums(await fs.readFile(path.join(releasesDir, roughTag, 'SHA256SUMS.txt'), 'utf8'));
        } catch {}
      }
      const picked = pickReleaseFromHotManifest(manifest, sums, githubRepo, githubReleaseBase);
      if (!picked || !picked.version) return null;
      if (isSafeReleaseTag(picked.tag)) {
        for (const key of ['windows', 'webHot', 'harmony']) {
          const item = picked[key];
          if (item?.name && isSafeReleaseAsset(item.name)) {
            try {
              const st = await fs.stat(path.join(releasesDir, picked.tag, item.name));
              if (st.isFile() && st.size > 0 && !item.size) item.size = st.size;
            } catch {}
          }
        }
      }
      return {
        ok: true,
        repo: picked.repo,
        tag: picked.tag,
        version: picked.version,
        publishedAt: picked.publishedAt,
        releaseUrl: picked.releaseUrl,
        notes: picked.notes,
        windows: picked.windows,
        webHot: picked.webHot,
        harmony: picked.harmony,
        hotManifest: picked.hotManifest || manifest,
      };
    } catch {
      return null;
    }
  }

  async function fetchWithAbort(url, init, timeoutMs, extraSignal = null) {
    const ac = new AbortController();
    const onServerAbort = () => ac.abort(serverAbort.signal.reason || new Error('server stopped'));
    if (serverAbort.signal.aborted) {
      onServerAbort();
    } else {
      serverAbort.signal.addEventListener('abort', onServerAbort, { once: true });
    }
    const onExtraAbort = () => ac.abort(extraSignal?.reason || new Error('client aborted'));
    if (extraSignal) {
      if (extraSignal.aborted) {
        onExtraAbort();
      } else {
        extraSignal.addEventListener('abort', onExtraAbort, { once: true });
      }
    }
    const timer = setTimeout(() => ac.abort(new Error('upstream timeout')), timeoutMs);
    timer.unref?.();
    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      clearTimeout(timer);
      serverAbort.signal.removeEventListener('abort', onServerAbort);
      if (extraSignal) extraSignal.removeEventListener('abort', onExtraAbort);
    };
    try {
      const res = await updatesFetchImpl(url, { ...init, signal: ac.signal });
      return { res, cleanup };
    } catch (err) {
      cleanup();
      throw err;
    }
  }

  async function loadViaReleaseCdn() {
    const { res, cleanup } = await fetchWithAbort(
      `${githubReleaseBase}/${githubRepo}/releases/latest/download/hot-manifest.json`,
      { headers: { 'user-agent': 'RemoteDeck-Relay' } },
      8000,
    );
    try {
      if (!res.ok) {
        throw new Error(`GitHub Release CDN HTTP ${res.status}`);
      }
      const picked = pickReleaseFromHotManifest(await res.json(), {}, githubRepo, githubReleaseBase);
      if (!picked || !picked.version) {
        throw new Error('GitHub release hot-manifest missing version');
      }
      return picked;
    } finally {
      cleanup();
    }
  }

  async function loadViaGitHubApi() {
    const { res, cleanup } = await fetchWithAbort(
      `${githubApiBase}/repos/${githubRepo}/releases/latest`,
      {
        headers: {
          'user-agent': 'RemoteDeck-Relay',
          accept: 'application/vnd.github+json',
        },
      },
      8000,
    );
    try {
      if (!res.ok) {
        throw new Error(`GitHub HTTP ${res.status}`);
      }
      const picked = pickReleaseAssets(await res.json(), githubRepo);
      if (!picked || !picked.version) {
        throw new Error('GitHub release metadata missing version');
      }
      return picked;
    } finally {
      cleanup();
    }
  }

  async function refreshUpstreamMeta() {
    if (upstreamRefreshPromise) return await upstreamRefreshPromise;
    upstreamRefreshPromise = (async () => {
      try {
        const strategies = !customGithubApiBase
          ? [loadViaReleaseCdn, loadViaGitHubApi]
          : customGithubReleaseBase
            ? [loadViaGitHubApi, loadViaReleaseCdn]
            : [loadViaGitHubApi];

        let picked = null;
        let lastErr = null;
        for (const loadMeta of strategies) {
          if (serverAbort.signal.aborted) {
            throw new Error('server stopped');
          }
          try {
            picked = await loadMeta();
            break;
          } catch (err) {
            lastErr = err;
          }
        }
        if (!picked) {
          throw lastErr || new Error('无法获取最新版本信息');
        }

        const needChecksums = Boolean(
          picked.checksumsUrl &&
            ((picked.windows && !picked.windows.sha256) ||
              (picked.webHot && !picked.webHot.sha256) ||
              (picked.harmony && !picked.harmony.sha256)),
        );
        if (needChecksums && !serverAbort.signal.aborted) {
          try {
            const { res: sumRes, cleanup: cleanupSum } = await fetchWithAbort(
              picked.checksumsUrl,
              { headers: { 'user-agent': 'RemoteDeck-Relay' } },
              8000,
            );
            try {
              if (sumRes.ok) {
                const sums = parseSha256Sums(await sumRes.text());
                if (picked.windows?.name && !picked.windows.sha256 && sums[picked.windows.name]) {
                  picked.windows.sha256 = sums[picked.windows.name];
                }
                if (picked.webHot?.name && !picked.webHot.sha256 && sums[picked.webHot.name]) {
                  picked.webHot.sha256 = sums[picked.webHot.name];
                }
                if (picked.harmony?.name && !picked.harmony.sha256 && sums[picked.harmony.name]) {
                  picked.harmony.sha256 = sums[picked.harmony.name];
                }
              }
            } finally {
              cleanupSum();
            }
          } catch {}
        }
        if (picked.hotManifestUrl && !picked.hotManifest && !serverAbort.signal.aborted) {
          try {
            const { res: hmRes, cleanup: cleanupHm } = await fetchWithAbort(
              picked.hotManifestUrl,
              { headers: { 'user-agent': 'RemoteDeck-Relay' } },
              8000,
            );
            try {
              if (hmRes.ok) {
                picked.hotManifest = await hmRes.json();
              }
            } finally {
              cleanupHm();
            }
          } catch {}
        }
        if (picked.hotManifest && typeof picked.hotManifest === 'object') {
          const hm = picked.hotManifest;
          const applyManifestSha = (asset, sha, expectedName) => {
            if (!asset || /^[a-f0-9]{64}$/i.test(String(asset.sha256 || '').trim())) return;
            const normSha = String(sha || '').trim().toLowerCase();
            if (!/^[a-f0-9]{64}$/i.test(normSha)) return;
            if (expectedName && asset.name && String(expectedName).trim() !== String(asset.name).trim()) return;
            asset.sha256 = normSha;
          };
          applyManifestSha(picked.windows, hm.windowsExeSha256, hm.windowsExeAsset || hm.windowsExeName);
          applyManifestSha(picked.webHot, hm.webHotSha256, hm.webHotAsset || hm.webHotAssetName);
          applyManifestSha(picked.harmony, hm.harmonySha256, hm.harmonyAsset || hm.harmonyHapName);
        }
        const hasCompleteWinSha = !picked.windows || /^[a-f0-9]{64}$/i.test(String(picked.windows.sha256 || '').trim());
        const payload = {
          ok: true,
          repo: picked.repo,
          tag: picked.tag,
          version: picked.version,
          publishedAt: picked.publishedAt,
          releaseUrl: picked.releaseUrl,
          notes: picked.notes,
          windows: picked.windows,
          webHot: picked.webHot,
          harmony: picked.harmony,
          hotManifest: picked.hotManifest || null,
        };
        updatesCache = payload;
        updatesCacheAt = hasCompleteWinSha ? Date.now() : 0;
        return { ok: true, payload };
      } catch (err) {
        return { ok: false, error: err };
      } finally {
        upstreamRefreshPromise = null;
      }
    })();
    return await upstreamRefreshPromise;
  }

  async function fetchLatestReleaseMeta() {
    const localPayload = await loadLocalReleaseMeta();
    const now = Date.now();
    const cacheFresh = Boolean(updatesCache && now - updatesCacheAt < updatesCacheTtlMs);

    if (localPayload) {
      // Never block client update checks on slow upstream when local synced release exists.
      if (!cacheFresh) {
        void refreshUpstreamMeta().catch(() => {});
      }
      if (updatesCache && compareSemver(updatesCache.version, localPayload.version) > 0) {
        return updatesCache;
      }
      if (
        updatesCache &&
        compareSemver(localPayload.version, updatesCache.version) === 0 &&
        !localPayload.notes &&
        updatesCache.notes
      ) {
        return { ...localPayload, notes: updatesCache.notes };
      }
      return localPayload;
    }

    if (cacheFresh) {
      return updatesCache;
    }

    const refreshed = await refreshUpstreamMeta();
    if (refreshed.ok) {
      return refreshed.payload;
    }
    if (updatesCache) {
      return updatesCache;
    }
    return {
      ok: false,
      repo: githubRepo,
      error: refreshed.error?.message || '无法获取最新版本信息',
    };
  }

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function formatBytesLabel(bytes) {
    const n = Number(bytes || 0);
    if (!Number.isFinite(n) || n <= 0) return '';
    if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
    return `${Math.round(n / 1024)} KB`;
  }

  function assetContentType(asset) {
    if (asset.endsWith('.json')) return 'application/json; charset=utf-8';
    if (asset.endsWith('.txt')) return 'text/plain; charset=utf-8';
    return 'application/octet-stream';
  }

  let activeUpstreamDownloads = 0;
  const cachingReleaseKeys = new Set();

  async function handleUpdateDownload(req, res, url, clientIp) {
    req.setTimeout?.(0);
    res.setTimeout?.(0);

    const rest = url.pathname.slice('/api/updates/download/'.length);
    const parts = rest.split('/');
    let tag = '';
    let asset = '';
    let valid = parts.length === 2;
    if (valid) {
      try {
        tag = decodeURIComponent(parts[0]);
        asset = decodeURIComponent(parts[1]);
      } catch {
        valid = false;
      }
    }
    if (!valid || !isSafeReleaseTag(tag) || !isSafeReleaseAsset(asset)) {
      res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: '无效的版本或文件名' }));
      return;
    }

    const contentType = assetContentType(asset);
    const isBinaryAsset = asset.endsWith('.exe') || asset.endsWith('.zip') || asset.endsWith('.hap');
    const baseHeaders = {
      'content-type': contentType,
      'cache-control': 'public, max-age=86400',
      'accept-ranges': 'bytes',
      'x-accel-buffering': 'no',
      ...(isBinaryAsset ? { 'content-disposition': `attachment; filename="${asset}"` } : {}),
    };
    const localPath = releasesDir ? path.join(releasesDir, tag, asset) : '';

    if (localPath) {
      try {
        const st = await fs.stat(localPath);
        if (st.isFile()) {
          const total = st.size;
          const etag = `"${total}-${Math.trunc(st.mtimeMs)}"`;
          const lastModified = st.mtime.toUTCString();
          const fileHeaders = {
            ...baseHeaders,
            etag,
            'last-modified': lastModified,
          };
          if (req.method === 'HEAD') {
            res.writeHead(200, { ...fileHeaders, 'content-length': total });
            res.end();
            return;
          }
          let rangeHeader = String(req.headers.range || '').trim();
          const ifRange = String(req.headers['if-range'] || '').trim();
          if (rangeHeader && ifRange) {
            const normIfRange = ifRange.replace(/^W\//i, '').trim();
            if (normIfRange !== etag && ifRange !== lastModified) {
              rangeHeader = '';
            }
          }
          if (rangeHeader) {
            const m = rangeHeader.match(/^bytes=(\d*)-(\d*)$/i);
            if (!m || (!m[1] && !m[2])) {
              res.writeHead(416, { 'content-range': `bytes */${total}` });
              res.end();
              return;
            }
            let start = m[1] ? Number.parseInt(m[1], 10) : Math.max(0, total - Number.parseInt(m[2], 10));
            let end = m[1] && m[2] ? Number.parseInt(m[2], 10) : total - 1;
            if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= total || end < start) {
              res.writeHead(416, { 'content-range': `bytes */${total}` });
              res.end();
              return;
            }
            end = Math.min(end, total - 1);
            res.writeHead(206, {
              ...fileHeaders,
              'content-range': `bytes ${start}-${end}/${total}`,
              'content-length': end - start + 1,
            });
            const stream = fsSync.createReadStream(localPath, { start, end, highWaterMark: 256 * 1024 });
            const stopStream = () => stream.destroy();
            res.on('close', () => {
              if (!res.writableEnded) stopStream();
            });
            stream.on('error', () => {
              if (!res.writableEnded) res.destroy();
            });
            stream.pipe(res);
            return;
          }

          res.writeHead(200, { ...fileHeaders, 'content-length': total });
          const stream = fsSync.createReadStream(localPath, { highWaterMark: 256 * 1024 });
          const stopStream = () => stream.destroy();
          res.on('close', () => {
            if (!res.writableEnded) stopStream();
          });
          stream.on('error', () => {
            if (!res.writableEnded) res.destroy();
          });
          stream.pipe(res);
          return;
        }
      } catch {}
    }

    if (!checkRateLimit(rateLimits.updateDownload, clientIp || 'unknown', 30)) {
      res.writeHead(429, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: '下载请求过于频繁，请稍后再试' }));
      return;
    }
    if (activeUpstreamDownloads >= MAX_CONCURRENT_UPSTREAM_DOWNLOADS) {
      res.writeHead(503, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: '上游下载并发已满，请稍后再试' }));
      return;
    }

    const upstreamUrl = `${githubReleaseBase}/${githubRepo}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(asset)}`;
    const dlAbort = new AbortController();
    let clientAborted = false;
    res.on('close', () => {
      if (!res.writableEnded) {
        clientAborted = true;
        dlAbort.abort(new Error('client closed'));
      }
    });

    activeUpstreamDownloads += 1;
    let upRes;
    let cleanupUpFetch = () => {};
    const cacheKey = `${tag}/${asset}`;
    let ownsCacheSlot = false;
    let fh = null;
    let tmpPath = '';

    try {
      try {
        const fetched = await fetchWithAbort(
          upstreamUrl,
          {
            method: req.method === 'HEAD' ? 'HEAD' : 'GET',
            headers: { 'user-agent': 'RemoteDeck-Relay' },
            redirect: 'follow',
          },
          1800000,
          dlAbort.signal,
        );
        upRes = fetched.res;
        cleanupUpFetch = fetched.cleanup;
      } catch (err) {
        if (!res.headersSent) {
          res.writeHead(502, { 'content-type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: `上游下载失败: ${err?.message || 'network error'}` }));
        }
        return;
      }

      if (!upRes.ok) {
        await upRes.body?.cancel?.().catch(() => {});
        const code = upRes.status === 404 ? 404 : 502;
        res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: `上游返回 HTTP ${upRes.status}` }));
        return;
      }
      const upCt = String(upRes.headers?.get?.('content-type') || '');
      if (/^text\/html/i.test(upCt)) {
        await upRes.body?.cancel?.().catch(() => {});
        res.writeHead(502, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: '上游返回了非预期 HTML 响应' }));
        return;
      }

      const upLen = Number(upRes.headers?.get?.('content-length') || 0);
      const outHeaders = {
        'content-type': contentType,
        'cache-control': 'public, max-age=86400',
        'x-accel-buffering': 'no',
        ...(isBinaryAsset ? { 'content-disposition': `attachment; filename="${asset}"` } : {}),
        ...(Number.isFinite(upLen) && upLen > 0 ? { 'content-length': upLen } : {}),
      };
      res.writeHead(200, outHeaders);
      if (req.method === 'HEAD' || !upRes.body) {
        res.end();
        return;
      }

      const allowDiskCache = Boolean(
        localPath &&
        !cachingReleaseKeys.has(cacheKey) &&
        (await shouldCacheReleaseTag(releasesDir, tag, 3)),
      );
      if (allowDiskCache) {
        cachingReleaseKeys.add(cacheKey);
        ownsCacheSlot = true;
        try {
          await fs.mkdir(path.dirname(localPath), { recursive: true });
          tmpPath = `${localPath}.part-${crypto.randomBytes(4).toString('hex')}`;
          fh = await fs.open(tmpPath, 'w');
        } catch {
          fh = null;
          tmpPath = '';
        }
      }

      let written = 0;
      const commitCacheFile = async () => {
        if (!fh) return;
        try {
          await fh.close();
          fh = null;
          if (!clientAborted && written > 0 && (!upLen || written === upLen)) {
            await fs.rename(tmpPath, localPath);
            void pruneOldReleaseTags(releasesDir, 3);
            tmpPath = '';
          }
        } catch {}
      };

      try {
        for await (const rawChunk of upRes.body) {
          if (clientAborted || res.destroyed) {
            await upRes.body?.cancel?.().catch(() => {});
            break;
          }
          const buf = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
          written += buf.length;
          if (fh) {
            try {
              await fh.write(buf);
              // Commit cache file before flushing the final Content-Length byte to the client.
              if (upLen > 0 && written === upLen) {
                await commitCacheFile();
              }
            } catch {
              const deadFh = fh;
              const deadTmp = tmpPath;
              fh = null;
              tmpPath = '';
              await deadFh.close().catch(() => {});
              if (deadTmp) await fs.rm(deadTmp, { force: true }).catch(() => {});
            }
          }
          if (!res.write(buf)) {
            const drained = await waitDrainOrClose(res);
            if (!drained) {
              clientAborted = true;
              dlAbort.abort(new Error('client closed during drain'));
              await upRes.body?.cancel?.().catch(() => {});
              break;
            }
          }
        }
        await commitCacheFile();
        if (!res.writableEnded) res.end();
      } catch {
        await upRes.body?.cancel?.().catch(() => {});
        if (!res.writableEnded) res.destroy();
      }
    } finally {
      cleanupUpFetch();
      activeUpstreamDownloads = Math.max(0, activeUpstreamDownloads - 1);
      if (ownsCacheSlot) cachingReleaseKeys.delete(cacheKey);
      if (fh) {
        await fh.close().catch(() => {});
      }
      if (tmpPath) {
        await fs.rm(tmpPath, { force: true }).catch(() => {});
      }
    }
  }

  function renderDownloadPageHtml(payload) {
    const ok = Boolean(payload && payload.ok && payload.version);
    const version = ok ? escapeHtml(payload.version) : '';
    const winUrl = ok && payload.windows?.url ? escapeHtml(payload.windows.url) : '';
    const winSize = ok ? formatBytesLabel(payload.windows?.size) : '';
    const winSha = ok && payload.windows?.sha256 ? escapeHtml(payload.windows.sha256) : '';
    const hapUrl = ok && payload.harmony?.url ? escapeHtml(payload.harmony.url) : '';
    const hapSize = ok ? formatBytesLabel(payload.harmony?.size) : '';
    const hapSha = ok && payload.harmony?.sha256 ? escapeHtml(payload.harmony.sha256) : '';
    const notes = ok && payload.notes ? escapeHtml(payload.notes) : '';
    return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>RemoteDeck 客户端下载</title>
  <style>
    body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;background:#f4f6f9;color:#111827;margin:0;padding:32px 16px;}
    .card{max-width:680px;margin:0 auto;background:#fff;border-radius:16px;padding:28px;box-shadow:0 8px 30px rgba(15,23,42,.08);}
    h1{margin:0 0 8px;font-size:24px;}
    .sub{color:#4b5563;font-size:14px;margin:0 0 22px;}
    .row{display:grid;grid-template-columns:1fr 1fr;gap:14px;margin-bottom:18px;}
    @media(max-width:600px){.row{grid-template-columns:1fr;}}
    .box{border:1px solid #e5e7eb;border-radius:12px;padding:16px;display:flex;flex-direction:column;gap:8px;}
    .btn{display:inline-block;text-align:center;background:#2563eb;color:#fff;text-decoration:none;font-weight:600;padding:10px 14px;border-radius:8px;font-size:14px;}
    .btn:hover{background:#1d4ed8;}
    .meta{font-size:12px;color:#6b7280;word-break:break-all;}
    pre{background:#f8fafc;border:1px solid #e5e7eb;border-radius:10px;padding:12px;white-space:pre-wrap;font-size:13px;line-height:1.5;overflow:auto;}
  </style>
</head>
<body>
  <div class="card">
    <h1>RemoteDeck 客户端下载 ${version ? `(v${version})` : ''}</h1>
    <p class="sub">请下载安装最新版本，建议被控端与控制端保持同一版本。</p>
    ${ok ? `
    <div class="row">
      <div class="box">
        <strong>Windows 电脑端安装包</strong>
        ${winUrl ? `<a class="btn" href="${winUrl}">下载 Windows (.exe) ${winSize ? `(${winSize})` : ''}</a>` : '<span class="meta">暂无可用安装包</span>'}
        ${winSha ? `<div class="meta">SHA-256: ${winSha}</div>` : ''}
      </div>
      <div class="box">
        <strong>鸿蒙 HarmonyOS 客户端</strong>
        ${hapUrl ? `<a class="btn" href="${hapUrl}">下载鸿蒙安装包 (.hap) ${hapSize ? `(${hapSize})` : ''}</a>` : '<span class="meta">暂无可用安装包</span>'}
        ${hapSha ? `<div class="meta">SHA-256: ${hapSha}</div>` : ''}
      </div>
    </div>
    ${notes ? `<h3>更新说明</h3><pre>${notes}</pre>` : ''}
    ` : '<p>暂未获取到版本信息，请稍后重试。</p>'}
  </div>
</body>
</html>`;
  }
  const accounts = createAccountStore({
    dataDir: resolvedDataDir,
    secret: options.accountSecret ?? process.env.ACCOUNT_SECRET ?? '',
  });
  const ownerFile = resolvedDataDir ? path.join(resolvedDataDir, 'device-owners.json') : '';
  const maxDeviceOwners = Math.max(1, Number(options.maxDeviceOwners ?? 10000));
  /** @type {Map<string, string>} */
  const deviceOwners = new Map();
  let ownersLoaded = false;
  let ownersLoadFailed = false;
  let ownersSaveInFlight = null;
  let ownersSavePending = false;
  async function loadDeviceOwners() {
    if (ownersLoaded || !ownerFile) { ownersLoaded = true; return; }
    ownersLoaded = true;
    try {
      const parsed = JSON.parse(await fs.readFile(ownerFile, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const [k, v] of Object.entries(parsed)) {
          if (typeof v === 'string' && v) deviceOwners.set(k.toUpperCase(), v);
        }
      } else {
        throw new Error('Invalid device-owners schema');
      }
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        ownersLoadFailed = true;
        console.error(`[relay] failed to load ${ownerFile}: ${err?.message || err}`);
      }
    }
  }
  function saveDeviceOwners() {
    if (!ownerFile) return Promise.resolve();
    if (ownersLoadFailed) {
      console.error('[relay] refusing to overwrite device-owners.json after load failure');
      return Promise.resolve();
    }
    ownersSavePending = true;
    if (ownersSaveInFlight) return ownersSaveInFlight;
    ownersSaveInFlight = (async () => {
      let tmp = '';
      try {
        while (ownersSavePending) {
          ownersSavePending = false;
          const obj = Object.fromEntries(deviceOwners.entries());
          const dir = path.dirname(ownerFile);
          await fs.mkdir(dir, { recursive: true });
          tmp = `${ownerFile}.tmp.${process.pid}.${Date.now()}`;
          await fs.writeFile(tmp, JSON.stringify(obj, null, 2), { encoding: 'utf8', mode: 0o600 });
          await fs.rename(tmp, ownerFile);
          tmp = '';
        }
      } catch (err) {
        ownersSavePending = true;
        if (tmp) await fs.rm(tmp, { force: true }).catch(() => {});
        console.error(`[relay] failed to persist device-owners.json: ${err?.message || err}`);
      } finally {
        ownersSaveInFlight = null;
      }
    })();
    return ownersSaveInFlight;
  }
  async function flushDeviceOwners() {
    if (ownersSaveInFlight) await ownersSaveInFlight;
    if (ownersSavePending) await saveDeviceOwners();
  }

  function renderLegalHtml(title, bodyHtml) {
    return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(title)} - RemoteDeck</title>
  <style>
    body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;background:#f4f6f9;color:#111827;margin:0;padding:24px 16px;line-height:1.7;}
    .doc{max-width:780px;margin:0 auto;background:#fff;border-radius:14px;padding:28px 24px;box-shadow:0 6px 24px rgba(15,23,42,.06);}
    h1{margin:0 0 8px;font-size:22px;}
    h2{margin:22px 0 8px;font-size:16px;color:#0f172a;}
    p,li{font-size:14px;color:#334155;}
    .meta{font-size:12px;color:#64748b;margin-bottom:18px;}
  </style>
</head>
<body>
  <main class="doc">
    <h1>${escapeHtml(title)}</h1>
    <div class="meta">更新日期：2026-12-20 | 适用产品：RemoteDeck 桌面端、网页端、鸿蒙、Android 与 iOS 客户端</div>
    ${bodyHtml}
  </main>
</body>
</html>`;
  }

  const PRIVACY_HTML = renderLegalHtml('隐私政策', `
    <p>RemoteDeck 重视并保护用户隐私与数据安全。在使用本软件或服务前，请仔细阅读本隐私政策。</p>
    <h2>1. 我们收集的信息及用途</h2>
    <ul>
      <li><strong>账号信息</strong>：仅当您主动注册或登录时，收集您填写的用户名或邮箱（密码经加盐哈希存储）及绑定的设备代码，用于多端设备列表同步与身份验证。</li>
      <li><strong>设备与网络状态</strong>：在您同意本政策后，用于展示本机设备名称/平台、保持账号绑定设备在线心跳，以及协商局域网直连或中继通信。</li>
      <li><strong>屏幕共享与远控流</strong>：仅在您主动输入连接密码或点击“开始共享”并通过系统录屏授权弹窗确认后开启，音视频画面与控制指令仅在授权会话端之间实时传输，中继服务器不录像、不留存画面内容。</li>
    </ul>
    <h2>2. 系统权限说明</h2>
    <ul>
      <li><strong>网络与网络状态权限</strong>：用于发现同一局域网下的个人电脑以及建立加密远程连接。</li>
      <li><strong>后台运行（长时任务）权限</strong>：仅在您主动开启手机屏幕共享后维持画面传输，停止共享即刻结束。</li>
      <li><strong>相机扫码（系统能力）与剪贴板</strong>：均在您主动点击扫码或同步剪贴板按钮时即时调用，不后台静默读取。</li>
    </ul>
    <h2>3. 第三方服务说明</h2>
    <ul>
      <li>鸿蒙客户端集成了华为统一扫码服务能力（ScanKit，仅在点击“扫描”时调用）及华为应用市场更新能力（StoreKit）。</li>
    </ul>
    <h2>4. 数据保存与账号注销</h2>
    <p>您可随时在客户端「账号 / 我的」页面解除设备绑定或点击<strong>“注销账号”</strong>，系统将立即验证您的身份并永久删除您的账号及绑定记录。</p>
  `);

  const TERMS_HTML = renderLegalHtml('用户协议', `
    <p>欢迎使用 RemoteDeck。使用本软件即表示您同意遵守以下条款。</p>
    <h2>1. 服务内容与合法使用</h2>
    <p>RemoteDeck 为跨设备远程桌面、文件管理、终端与手机投屏协同工具。您承诺仅将本工具用于本人拥有所有权或已获明确授权的设备管理，严禁用于任何未经授权的访问、控制或违法用途。</p>
    <h2>2. 账号与访问安全</h2>
    <p>请妥善保管您的账号密码、设备访问密码（PIN）及固定密码。所有远程连接、屏幕共享与文件操作均需持有对应凭证或经本地用户同意。</p>
    <h2>3. 服务变更与注销</h2>
    <p>您可随时停止使用并可在应用内自助注销账号，注销后账号数据不可恢复。</p>
  `);

  /** @type {Map<string, any>} */
  const devices = new Map(); // deviceId -> device record
  /** @type {Map<string, any>} */
  const sessions = new Map(); // sessionId -> { sessionId, deviceId, controllerWs, agentSessionWs, relayReady, pendingFrames, pendingBytes }
  const wechatStates = new Map(); // oauth state -> { exp, nonceHash }
  const rateLimits = {
    loginIp: new Map(),
    loginUser: new Map(),
    loginAccount: new Map(),
    register: new Map(),
    emailCode: new Map(),
    emailVerify: new Map(),
    wechatStart: new Map(),
    deviceUpsert: new Map(),
    bind: new Map(),
    deleteAccount: new Map(),
    devicesList: new Map(),
    iceServers: new Map(),
    updateDownload: new Map(),
    wsConnect: new Map(),
    agentRegister: new Map(),
  };

  async function serveStatic(req, res) {
    const url = new URL(req.url || '/', 'http://localhost');
    let relPath = url.pathname;
    try {
      relPath = decodeURIComponent(url.pathname);
    } catch {
      res.writeHead(400);
      res.end('Bad Request');
      return;
    }
    if (relPath.startsWith('/api/')) {
      res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: 'API endpoint not found' }));
      return;
    }

    if (!webDistDir) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'Web UI dist not configured' }));
      return;
    }

    if (relPath === '/') relPath = '/index.html';

    const baseDir = path.resolve(webDistDir);
    const resolved = path.resolve(baseDir, `.${relPath}`);
    const relCheck = path.relative(baseDir, resolved);
    if (relCheck === '..' || relCheck.startsWith(`..${path.sep}`) || relCheck.startsWith('../') || path.isAbsolute(relCheck)) {
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }

    let filePath = resolved;
    try {
      const stat = await fs.stat(filePath);
      if (stat.isDirectory()) {
        filePath = path.join(filePath, 'index.html');
      }
    } catch {
      // SPA fallback for route paths without file extension
      if (!path.extname(relPath)) {
        filePath = path.join(baseDir, 'index.html');
      } else {
        res.writeHead(404);
        res.end('Not found');
        return;
      }
    }

    try {
      const content = await fs.readFile(filePath);
      const ext = path.extname(filePath).toLowerCase();
      res.writeHead(200, {
        'content-type': MIME_TYPES[ext] || 'application/octet-stream',
        'cache-control':
          ext === '.html' || ext === '.js' || ext === '.css' || ext === '.webmanifest' || relPath === '/sw.js'
            ? 'no-cache'
            : 'public, max-age=3600',
      });
      res.end(content);
    } catch {
      res.writeHead(404);
      res.end('Not found');
    }
  }

  const httpServer = http.createServer(async (req, res) => {
    try {
      res.setHeader('access-control-allow-origin', corsOrigin);
      res.setHeader('access-control-allow-methods', 'GET, HEAD, POST, DELETE, OPTIONS');
      res.setHeader('access-control-allow-headers', 'Content-Type, Authorization, X-Relay-Secret');
      if (req.method === 'OPTIONS') {
        res.writeHead(204);
        res.end();
        return;
      }

      const url = new URL(req.url || '/', 'http://localhost');
      const clientIp = resolveClientIp(req, trustedProxyRules);
      if (url.pathname === '/privacy' && req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' });
        res.end(PRIVACY_HTML);
        return;
      }
      if (url.pathname === '/terms' && req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' });
        res.end(TERMS_HTML);
        return;
      }
      if (url.pathname === '/api/health') {
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({
          ok: true,
          service: 'remote-deck-relay',
          onlineDevices: devices.size,
          activeSessions: sessions.size,
          uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
        }));
        return;
      }

      if (url.pathname.startsWith('/api/auth/')) {
        const action = url.pathname.slice('/api/auth/'.length);
        const readBody = () => new Promise((resolve) => {
          const chunks = [];
          let totalBytes = 0;
          let settled = false;
          const timer = setTimeout(() => {
            finish({});
            try { req.destroy(); } catch {}
          }, 10_000);
          timer.unref?.();
          const finish = (val) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(val);
          };
          req.on('data', (chunk) => {
            if (settled) return;
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            totalBytes += buf.length;
            if (totalBytes > 8192) {
              finish({ __tooLarge: true });
              try { req.destroy(); } catch {}
              return;
            }
            chunks.push(buf);
          });
          req.on('end', () => {
            if (settled) return;
            try {
              const raw = Buffer.concat(chunks, totalBytes).toString('utf8');
              const parsed = JSON.parse(raw || '{}');
              finish(parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {});
            } catch {
              finish({});
            }
          });
          req.on('close', () => finish({}));
          req.on('error', () => finish({}));
        });
        const json = (status, body) => {
          res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify(body));
        };
        const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');

        if (action === 'register' && req.method === 'POST') {
          if (!checkRateLimit(rateLimits.register, clientIp, 10)) {
            json(429, { ok: false, error: '请求过于频繁，请稍后再试' });
            return;
          }
          const body = await readBody();
          if (body.__tooLarge) { json(413, { ok: false, error: '请求体过大' }); return; }
          const result = await accounts.register(body.username, body.password, body.code);
          json(result.ok ? 200 : 400, result);
          return;
        }
        if (action === 'login' && req.method === 'POST') {
          if (!checkRateLimit(rateLimits.loginIp, clientIp, 60)) {
            json(429, { ok: false, error: '登录尝试过于频繁，请稍后再试' });
            return;
          }
          const body = await readBody();
          if (body.__tooLarge) { json(413, { ok: false, error: '请求体过大' }); return; }
          const uname = String(body.username || '').trim().toLowerCase();
          if (
            !checkRateLimit(rateLimits.loginUser, `${clientIp}:${uname}`, 20) ||
            (uname && !checkRateLimit(rateLimits.loginAccount, `acct:${uname}`, 30))
          ) {
            json(429, { ok: false, error: '登录尝试过于频繁，请稍后再试' });
            return;
          }
          const result = await accounts.login(body.username, body.password);
          json(result.ok ? 200 : 401, result);
          return;
        }
        if (action === 'email/code' && req.method === 'POST') {
          if (!checkRateLimit(rateLimits.emailCode, clientIp, 5)) {
            json(429, { ok: false, error: '发送过于频繁，请稍后再试' });
            return;
          }
          const body = await readBody();
          if (body.__tooLarge) { json(413, { ok: false, error: '请求体过大' }); return; }
          const issued = accounts.issueEmailCode(body.email);
          if (!issued.ok) { json(400, issued); return; }
          const sent = await sendLoginCodeEmail({
            to: issued.email,
            code: issued.code,
            apiUrl: process.env.EMAIL_API_URL || '',
            apiKey: process.env.EMAIL_API_KEY || '',
            from: process.env.EMAIL_FROM || '',
          });
          if (!sent.ok) accounts.clearEmailCode(issued.email);
          json(sent.ok ? 200 : 503, sent.ok ? { ok: true } : { ok: false, error: sent.error });
          return;
        }
        if (action === 'email/verify' && req.method === 'POST') {
          if (!checkRateLimit(rateLimits.emailVerify, clientIp, 15)) {
            json(429, { ok: false, error: '请求过于频繁，请稍后再试' });
            return;
          }
          const body = await readBody();
          if (body.__tooLarge) { json(413, { ok: false, error: '请求体过大' }); return; }
          const result = accounts.verifyEmailCode(body.email, body.code);
          json(result.ok ? 200 : 401, result);
          return;
        }
        if (action === 'wechat/start' && req.method === 'GET') {
          if (!checkRateLimit(rateLimits.wechatStart, clientIp, 20)) {
            json(429, { ok: false, error: '请求过于频繁，请稍后再试' });
            return;
          }
          const appId = process.env.WECHAT_APP_ID || '';
          if (!appId) { json(503, { ok: false, error: '微信登录未配置' }); return; }
          const now = Date.now();
          for (const [k, rec] of wechatStates) {
            const exp = typeof rec === 'number' ? rec : (rec?.exp || 0);
            if (now > exp) wechatStates.delete(k);
          }
          if (wechatStates.size >= 4096) {
            const firstKey = wechatStates.keys().next().value;
            if (firstKey !== undefined) wechatStates.delete(firstKey);
          }
          const oauthState = crypto.randomBytes(16).toString('hex');
          const oauthCookie = crypto.randomBytes(16).toString('hex');
          wechatStates.set(oauthState, {
            exp: now + 10 * 60 * 1000,
            nonceHash: crypto.createHash('sha256').update(oauthCookie).digest('hex'),
          });
          const origin = resolveRequestOrigin(req) || url.origin;
          const isHttps = origin.startsWith('https://');
          const redirect = `${origin}/api/auth/wechat/callback`;
          const target = new URL('https://open.weixin.qq.com/connect/qrconnect');
          target.searchParams.set('appid', appId);
          target.searchParams.set('redirect_uri', redirect);
          target.searchParams.set('response_type', 'code');
          target.searchParams.set('scope', 'snsapi_login');
          target.searchParams.set('state', oauthState);
          res.writeHead(302, {
            location: target.toString(),
            'set-cookie': `rd_wx_oauth=${oauthCookie}; HttpOnly; SameSite=Lax; Path=/api/auth/wechat; Max-Age=600${isHttps ? '; Secure' : ''}`,
          });
          res.end();
          return;
        }
        if (action === 'wechat/callback' && req.method === 'GET') {
          const appId = process.env.WECHAT_APP_ID || '';
          const appSecret = process.env.WECHAT_APP_SECRET || '';
          const code = url.searchParams.get('code') || '';
          const stateParam = url.searchParams.get('state') || '';
          const origin = resolveRequestOrigin(req) || url.origin;
          const isHttps = origin.startsWith('https://');
          const clearCookie = `rd_wx_oauth=; HttpOnly; SameSite=Lax; Path=/api/auth/wechat; Max-Age=0${isHttps ? '; Secure' : ''}`;
          const cookieVal = parseCookie(req.headers.cookie, 'rd_wx_oauth');
          const stateRec = wechatStates.get(stateParam) || null;
          wechatStates.delete(stateParam);
          const expectedHash = stateRec?.nonceHash || '';
          const cookieHash = cookieVal ? crypto.createHash('sha256').update(cookieVal).digest('hex') : '';
          const stateValid = Boolean(
            stateRec &&
            Date.now() <= (stateRec.exp || 0) &&
            expectedHash &&
            cookieHash &&
            timingSafeStrEqual(cookieHash, expectedHash),
          );
          if (!appId || !appSecret || !code || !stateParam || !stateValid) {
            res.writeHead(302, { location: '/?login=wechat_failed', 'set-cookie': clearCookie });
            res.end();
            return;
          }
          try {
            const tokenRes = await fetch(
              'https://api.weixin.qq.com/sns/oauth2/access_token' +
                `?appid=${encodeURIComponent(appId)}&secret=${encodeURIComponent(appSecret)}` +
                `&code=${encodeURIComponent(code)}&grant_type=authorization_code`,
              { signal: AbortSignal.timeout(10000) },
            );
            const tokenJson = await tokenRes.json();
            const openid = tokenJson?.openid;
            if (!openid) throw new Error(tokenJson?.errmsg || '微信授权失败');
            const result = accounts.loginWithWechat(openid, '');
            res.writeHead(302, {
              location: `/#account_token=${encodeURIComponent(result.token)}`,
              'set-cookie': clearCookie,
            });
            res.end();
          } catch {
            res.writeHead(302, { location: '/?login=wechat_failed', 'set-cookie': clearCookie });
            res.end();
          }
          return;
        }
        if (action === 'device' && req.method === 'POST') {
          if (!checkRateLimit(rateLimits.deviceUpsert, clientIp, 60)) {
            json(429, { ok: false, error: '请求过于频繁，请稍后再试' });
            return;
          }
          const body = await readBody();
          if (body.__tooLarge) { json(413, { ok: false, error: '请求体过大' }); return; }
          const reqDeviceId = String(body?.deviceId || '').trim().toUpperCase();
          const knownOwnerHash = reqDeviceId ? (deviceOwners.get(reqDeviceId) || '') : '';
          let verifiedOwner = false;
          if (body?.agentKey !== undefined && String(body.agentKey)) {
            const providedHash = crypto.createHash('sha256').update(String(body.agentKey)).digest('hex');
            if (knownOwnerHash && !timingSafeStrEqual(providedHash, knownOwnerHash)) {
              json(403, { ok: false, error: '设备密钥校验失败' });
              return;
            }
            verifiedOwner = Boolean(knownOwnerHash && timingSafeStrEqual(providedHash, knownOwnerHash));
          } else if (knownOwnerHash) {
            const liveDev = devices.get(reqDeviceId);
            const alreadyOwns = accounts.ownsSignedInDevice(token, reqDeviceId);
            const sameHostIp = Boolean(liveDev && liveDev.clientIp && clientIp && liveDev.clientIp === clientIp);
            if (!alreadyOwns && !sameHostIp) {
              json(403, { ok: false, error: '设备密钥校验失败' });
              return;
            }
          }
          const result = accounts.upsertDevice(token, body, { verifiedOwner });
          json(result.ok ? 200 : (result.status || (result.error === '未登录' ? 401 : 400)), result);
          return;
        }
        if (action === 'devices' && req.method === 'GET') {
          if (!checkRateLimit(rateLimits.devicesList, clientIp, 120)) {
            json(429, { ok: false, error: '请求过于频繁，请稍后再试' });
            return;
          }
          const result = accounts.listDevices(token, (id) => {
            const dev = devices.get(id);
            if (!dev) return false;
            return {
              online: Boolean(dev.controlWs && dev.controlWs.readyState === WebSocket.OPEN),
              name: dev.deviceName || '',
              platform: dev.platform || '',
            };
          });
          json(result.ok ? 200 : 401, result);
          return;
        }
        if (action === 'me' && req.method === 'GET') {
          const user = accounts.auth(token);
          json(user ? 200 : 401, user ? { ok: true, user } : { ok: false, error: '未登录' });
          return;
        }
        if (action === 'bind' && req.method === 'POST') {
          if (!checkRateLimit(rateLimits.bind, clientIp, 30)) {
            json(429, { ok: false, error: '请求过于频繁，请稍后再试' });
            return;
          }
          const body = await readBody();
          if (body.__tooLarge) { json(413, { ok: false, error: '请求体过大' }); return; }
          const reqDeviceId = String(body?.deviceId || '').trim().toUpperCase();
          const knownOwnerHash = reqDeviceId ? (deviceOwners.get(reqDeviceId) || '') : '';
          if (body?.agentKey !== undefined && String(body.agentKey)) {
            const providedHash = crypto.createHash('sha256').update(String(body.agentKey)).digest('hex');
            if (knownOwnerHash && !timingSafeStrEqual(providedHash, knownOwnerHash)) {
              json(403, { ok: false, error: '设备密钥校验失败' });
              return;
            }
          }
          const result = accounts.bindDevice(token, body.deviceId);
          json(result.ok ? 200 : (result.status || (result.error === '未登录' ? 401 : 400)), result);
          return;
        }
        if (action === 'unbind' && req.method === 'POST') {
          const body = await readBody();
          if (body.__tooLarge) { json(413, { ok: false, error: '请求体过大' }); return; }
          const result = accounts.unbindDevice(token, body.deviceId);
          json(result.ok ? 200 : 401, result);
          return;
        }
        if ((action === 'delete' && req.method === 'POST') || (action === 'account' && req.method === 'DELETE')) {
          if (!checkRateLimit(rateLimits.deleteAccount, clientIp, 10)) {
            json(429, { ok: false, error: '请求过于频繁，请稍后再试' });
            return;
          }
          const body = await readBody();
          if (body.__tooLarge) { json(413, { ok: false, error: '请求体过大' }); return; }
          const result = await accounts.deleteAccount(token, body);
          json(result.ok ? 200 : (result.error === '未登录' ? 401 : 400), result);
          return;
        }
        json(404, { ok: false, error: '未知接口' });
        return;
      }

      if (url.pathname === '/api/ice-servers') {
        if (!checkRateLimit(rateLimits.iceServers, clientIp, 30)) {
          res.writeHead(429, { 'content-type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: '请求过于频繁，请稍后再试' }));
          return;
        }
        const providedSecret = String(req.headers['x-relay-secret'] || url.searchParams.get('secret') || '');
        const hasSecretAccess = Boolean(relaySecret && timingSafeStrEqual(providedSecret, relaySecret));
        const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
        const hasUserAccess = Boolean(token && accounts.auth(token));
        const allIce = getIceServers();
        const iceOut = (hasSecretAccess || hasUserAccess) ? allIce : filterStunOnly(allIce);
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ iceServers: iceOut }));
        return;
      }

      if (url.pathname === '/api/updates/latest' && req.method === 'GET') {
        const rawPayload = await fetchLatestReleaseMeta();
        const payload = localizeReleasePayload(rawPayload, resolveRequestOrigin(req));
        res.writeHead(payload.ok ? 200 : 502, {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-cache',
        });
        res.end(JSON.stringify(payload));
        return;
      }

      if (url.pathname === '/api/updates/hot-manifest.json' && req.method === 'GET') {
        const rawPayload = await fetchLatestReleaseMeta();
        if (rawPayload?.ok && rawPayload.hotManifest) {
          res.writeHead(200, {
            'content-type': 'application/json; charset=utf-8',
            'cache-control': 'no-cache',
          });
          res.end(JSON.stringify(rawPayload.hotManifest));
        } else {
          res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: 'hot-manifest not available' }));
        }
        return;
      }

      if ((req.method === 'GET' || req.method === 'HEAD') && url.pathname.startsWith('/api/updates/download/')) {
        await handleUpdateDownload(req, res, url, clientIp);
        return;
      }

      if (req.method === 'GET' && (url.pathname === '/download' || url.pathname === '/download/')) {
        const payload = localizeReleasePayload(await fetchLatestReleaseMeta(), resolveRequestOrigin(req));
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-cache',
        });
        res.end(renderDownloadPageHtml(payload));
        return;
      }

      if (url.pathname === '/api/devices') {
        if (!checkRateLimit(rateLimits.devicesList, clientIp, 120)) {
          res.writeHead(429, { 'content-type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: '请求过于频繁，请稍后再试' }));
          return;
        }
        const providedSecret = String(req.headers['x-relay-secret'] || url.searchParams.get('secret') || '');
        const hasSecretAccess = Boolean(relaySecret && timingSafeStrEqual(providedSecret, relaySecret));
        const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
        const user = !publicDevices && !hasSecretAccess && token ? accounts.auth(token) : null;

        let allowedIds = null;
        if (!publicDevices && !hasSecretAccess) {
          if (!user) {
            res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ devices: [] }));
            return;
          }
          allowedIds = new Set(
            (user.devices || []).map((d) => (typeof d === 'string' ? d : d?.deviceId)).filter(Boolean),
          );
        }

        const list = Array.from(devices.values())
          .filter((d) => !allowedIds || allowedIds.has(d.deviceId))
          .map((d) => ({
            deviceId: d.deviceId,
            deviceName: d.deviceName,
            platform: d.platform,
            capabilities: d.capabilities,
            displays: d.displays,
            lanEndpoints: hasSecretAccess || publicDevices ? d.lanEndpoints : [],
            tunnelUrl: hasSecretAccess || publicDevices ? (d.tunnelUrl || null) : null,
            online: d.controlWs.readyState === WebSocket.OPEN,
            lastSeenAt: d.lastSeenAt,
          }));
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ devices: list }));
        return;
      }

      await serveStatic(req, res);
    } catch (err) {
      if (!res.headersSent) {
        res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: err?.message || 'Bad Request' }));
      } else if (!res.writableEnded) {
        res.destroy();
      }
    }
  });

  httpServer.requestTimeout = 0;
  httpServer.headersTimeout = 60000;
  httpServer.keepAliveTimeout = 65000;

  const wss = new WebSocketServer({ noServer: true, maxPayload: 32 * 1024 * 1024 });
  const wsIpCounts = new Map();

  httpServer.on('upgrade', (req, socket, head) => {
    let url;
    try {
      url = new URL(req.url || '/', 'http://localhost');
    } catch {
      socket.destroy();
      return;
    }
    if (url.pathname !== '/ws') {
      socket.destroy();
      return;
    }
    const upgradeIp = resolveClientIp(req, trustedProxyRules);
    const ipCount = wsIpCounts.get(upgradeIp) || 0;
    if (wss.clients.size >= MAX_WS_CLIENTS || ipCount >= MAX_WS_PER_IP) {
      try {
        socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
      } catch {}
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req, url);
    });
  });

  function cleanupSession(sessionId, leaverRole) {
    const sess = sessions.get(sessionId);
    if (!sess) return;
    sessions.delete(sessionId);
    if (sess.attachTimer) {
      clearTimeout(sess.attachTimer);
      sess.attachTimer = null;
    }
    if (leaverRole === 'controller') {
      if (sess.agentSessionWs) {
        if (sess.agentSessionWs.readyState === WebSocket.OPEN) {
          sendJson(sess.agentSessionWs, { type: MSG.PEER_LEFT, sessionId, role: 'controller' });
          sess.agentSessionWs.close(1000, 'controller left');
        } else if (sess.agentSessionWs.readyState === WebSocket.CONNECTING) {
          try { sess.agentSessionWs.terminate(); } catch {}
        }
      }
      const dev = devices.get(sess.deviceId);
      if (dev) {
        sendJson(dev.controlWs, { type: MSG.PEER_LEFT, sessionId, role: 'controller' });
      }
    } else if (leaverRole === 'agent') {
      if (sess.agentSessionWs) {
        if (sess.agentSessionWs.readyState === WebSocket.OPEN) {
          try { sess.agentSessionWs.close(1000, 'agent left'); } catch {}
        } else if (sess.agentSessionWs.readyState === WebSocket.CONNECTING) {
          try { sess.agentSessionWs.terminate(); } catch {}
        }
      }
      if (sess.controllerWs && sess.controllerWs.readyState === WebSocket.OPEN) {
        sendJson(sess.controllerWs, { type: MSG.PEER_LEFT, sessionId, role: 'agent' });
      }
    }
  }

  wss.on('connection', (ws, req, url) => {
    ws.on('error', () => {});
    const clientIp = resolveClientIp(req, trustedProxyRules);
    wsIpCounts.set(clientIp, (wsIpCounts.get(clientIp) || 0) + 1);
    let ipReleased = false;
    const releaseIpCount = () => {
      if (ipReleased) return;
      ipReleased = true;
      const cur = wsIpCounts.get(clientIp) || 0;
      if (cur <= 1) wsIpCounts.delete(clientIp);
      else wsIpCounts.set(clientIp, cur - 1);
    };
    ws.once('close', releaseIpCount);
    const wsRelaySecret = String(req.headers['x-relay-secret'] || url.searchParams.get('secret') || '');
    const wsAccountToken = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    ws.missedPongs = 0;
    ws.on('pong', () => {
      ws.missedPongs = 0;
    });
    const roleParam = url.searchParams.get('role');
    const sessionParam = url.searchParams.get('sessionId');
    const rawDeviceParam = url.searchParams.get('deviceId');
    const deviceParam = rawDeviceParam ? String(rawDeviceParam).trim().toUpperCase() : '';
    const tokenParam = url.searchParams.get('token');

    // Dedicated data-tunnel socket opened by Host Agent for one controller session
    if (roleParam === 'agent-session' && sessionParam && deviceParam) {
      const dev = devices.get(deviceParam);
      const sess = sessions.get(sessionParam);
      if (!dev || !sess || !timingSafeStrEqual(dev.sessionBindSecret, tokenParam) || sess.deviceId !== deviceParam) {
        ws.close(4003, 'invalid agent session binding');
        return;
      }

      if (sess.attachTimer) {
        clearTimeout(sess.attachTimer);
        sess.attachTimer = null;
      }
      if (sess.agentSessionWs && sess.agentSessionWs !== ws) {
        try { sess.agentSessionWs.close(4009, 'replaced by new agent session socket'); } catch {}
      }
      sess.agentSessionWs = ws;
      sess.relayReady = true;

      // Flush buffered frames sent while agent session socket was connecting
      for (const frame of sess.pendingFrames) {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(frame.data, { binary: frame.isBinary });
        }
      }
      sess.pendingFrames = [];
      sess.pendingBytes = 0;

      sendJson(sess.controllerWs, { type: MSG.RELAY_READY, sessionId: sessionParam });

      ws.on('message', (data, isBinary) => {
        ws.missedPongs = 0;
        if (sessions.get(sessionParam) !== sess || sess.agentSessionWs !== ws) return;
        if (sess.controllerWs && sess.controllerWs.readyState === WebSocket.OPEN) {
          if (sess.controllerWs.bufferedAmount > 16 * 1024 * 1024) {
            try { sess.controllerWs.close(1013, 'backpressure'); } catch {}
          } else {
            sess.controllerWs.send(data, { binary: isBinary });
          }
        }
      });

      ws.on('close', () => {
        if (sess.agentSessionWs === ws) {
          cleanupSession(sessionParam, 'agent');
        }
      });
      return;
    }

    // Control / Signaling / Controller connection
    let boundDeviceId = null;
    let boundControllerSessionId = null;
    let regTimer = setTimeout(() => {
      if (!boundDeviceId && !boundControllerSessionId && ws.readyState === WebSocket.OPEN) {
        try { ws.close(4000, 'registration timeout'); } catch {}
      }
    }, WS_REGISTER_TIMEOUT_MS);
    regTimer.unref?.();
    const clearRegTimer = () => {
      if (regTimer) {
        clearTimeout(regTimer);
        regTimer = null;
      }
    };

    ws.on('message', (data, isBinary) => {
      ws.missedPongs = 0;
      if (boundControllerSessionId) {
        const sess = sessions.get(boundControllerSessionId);
        if (!sess) return;

        // Check if this is a WebRTC signaling message intended for agent's control WS
        if (!isBinary) {
          const text = data.toString('utf8');
          if (text.startsWith('{')) {
            try {
              const parsed = JSON.parse(text);
              if (parsed && SIGNALING_TYPES.has(parsed.type)) {
                const dev = devices.get(sess.deviceId);
                if (dev && dev.controlWs.readyState === WebSocket.OPEN) {
                  sendJson(dev.controlWs, { ...parsed, sessionId: sess.sessionId });
                }
                return;
              }
            } catch {
              // Fall through to relay data
            }
          }
        }

        const byteLen = Buffer.isBuffer(data) ? data.length : Buffer.byteLength(String(data || ''), 'utf8');
        if (sess.agentSessionWs && sess.agentSessionWs.readyState === WebSocket.OPEN) {
          if (sess.agentSessionWs.bufferedAmount > 16 * 1024 * 1024) {
            try { sess.agentSessionWs.close(1013, 'backpressure'); } catch {}
          } else {
            sess.agentSessionWs.send(data, { binary: isBinary });
          }
        } else if (sess.pendingFrames.length < 128 && (sess.pendingBytes || 0) + byteLen <= 4 * 1024 * 1024) {
          sess.pendingFrames.push({ data, isBinary });
          sess.pendingBytes = (sess.pendingBytes || 0) + byteLen;
        }
        return;
      }

      if (isBinary) return;
      const rawByteLen = Buffer.isBuffer(data) ? data.length : Buffer.byteLength(String(data || ''), 'utf8');
      if (!boundDeviceId && rawByteLen > MAX_UNAUTH_WS_FRAME_BYTES) {
        try { ws.close(1009, 'message too large'); } catch {}
        return;
      }
      let msg;
      try {
        msg = JSON.parse(data.toString('utf8'));
      } catch {
        return;
      }
      if (!msg || typeof msg.type !== 'string') return;

      // Host Agent registers on Relay
      if (msg.type === MSG.AGENT_REGISTER) {
        const providedSecret = String(msg.relaySecret || wsRelaySecret || '');
        const hasSecretAccess = Boolean(relaySecret && timingSafeStrEqual(providedSecret, relaySecret));
        if (relaySecret && !hasSecretAccess) {
          sendJson(ws, { type: MSG.ERROR, code: 'invalid_relay_secret', error: 'Invalid relay secret' });
          ws.close(4001, 'invalid relay secret');
          return;
        }
        if (!checkRateLimit(rateLimits.agentRegister, clientIp, 30)) {
          sendJson(ws, { type: MSG.ERROR, code: 'rate_limited', error: '注册请求过于频繁，请稍后再试' });
          return;
        }
        const deviceId = String(msg.deviceId || '').trim().toUpperCase();
        if (!deviceId) {
          sendJson(ws, { type: MSG.ERROR, code: 'missing_device_id', error: 'deviceId is required' });
          return;
        }
        if (!DEVICE_ID_RE.test(deviceId)) {
          sendJson(ws, { type: MSG.ERROR, code: 'invalid_device_id', error: 'Invalid deviceId format' });
          return;
        }
        const agentKeyHash = msg.agentKey
          ? crypto.createHash('sha256').update(String(msg.agentKey)).digest('hex')
          : '';
        const knownOwnerHash = deviceOwners.get(deviceId) || '';
        if (knownOwnerHash && !timingSafeStrEqual(agentKeyHash, knownOwnerHash)) {
          sendJson(ws, { type: MSG.ERROR, code: 'device_id_in_use', error: '设备 ID 归属校验失败，无法注册' });
          ws.close(4008, 'device id ownership mismatch');
          return;
        }
        if (agentKeyHash && !knownOwnerHash && deviceOwners.size >= maxDeviceOwners) {
          let evicted = false;
          for (const candidateKey of deviceOwners.keys()) {
            if (!devices.has(candidateKey)) {
              deviceOwners.delete(candidateKey);
              evicted = true;
              break;
            }
          }
          if (!evicted && deviceOwners.size >= maxDeviceOwners) {
            sendJson(ws, { type: MSG.ERROR, code: 'capacity_exceeded', error: 'Relay capacity exceeded' });
            ws.close(4010, 'capacity exceeded');
            return;
          }
        }
        const existing = devices.get(deviceId);
        if (existing && existing.controlWs !== ws && existing.controlWs.readyState === WebSocket.OPEN) {
          const mismatchKey = Boolean(existing.agentKeyHash) && !timingSafeStrEqual(agentKeyHash, existing.agentKeyHash);
          const mismatchLegacyIp = !existing.agentKeyHash && !agentKeyHash && existing.clientIp && clientIp && existing.clientIp !== clientIp;
          if (mismatchKey || mismatchLegacyIp) {
            sendJson(ws, { type: MSG.ERROR, code: 'device_id_in_use', error: '该设备 ID 当前已在线' });
            ws.close(4008, 'device id already in use');
            return;
          }
          existing.controlWs.close(4009, 'replaced by new agent connection');
        }
        if (agentKeyHash) {
          if (knownOwnerHash) {
            // Refresh LRU recency so active machines are never evicted ahead of stale ones.
            deviceOwners.delete(deviceId);
            deviceOwners.set(deviceId, agentKeyHash);
          } else {
            deviceOwners.set(deviceId, agentKeyHash);
            saveDeviceOwners();
          }
        }
        if (boundDeviceId && boundDeviceId !== deviceId && devices.get(boundDeviceId)?.controlWs === ws) {
          devices.delete(boundDeviceId);
        }

        clearRegTimer();
        const sessionBindSecret = crypto.randomBytes(24).toString('hex');
        boundDeviceId = deviceId;
        devices.set(deviceId, {
          deviceId,
          deviceName: String(msg.deviceName || deviceId).trim().slice(0, 64) || deviceId,
          platform: String(msg.platform || 'unknown').trim().slice(0, 32) || 'unknown',
          capabilities: sanitizeCapabilities(msg.capabilities),
          displays: sanitizeDisplays(msg.displays),
          lanEndpoints: sanitizeLanEndpoints(msg.lanEndpoints),
          tunnelUrl: sanitizeTunnelUrl(msg.tunnelUrl),
          controlWs: ws,
          agentKeyHash,
          clientIp,
          sessionBindSecret,
          lastSeenAt: Date.now(),
        });

        const providedAcctTok = String(msg.accountToken || wsAccountToken || '').trim();
        const hasUserAccess = Boolean(providedAcctTok && accounts.auth(providedAcctTok));
        const allIce = getIceServers();
        const currentIceServers = (hasSecretAccess || hasUserAccess) ? allIce : filterStunOnly(allIce);
        sendJson(ws, {
          type: MSG.AGENT_REGISTERED,
          deviceId,
          sessionBindSecret,
          iceServers: currentIceServers,
        });
        return;
      }

      if (msg.type === MSG.AGENT_HEARTBEAT && boundDeviceId) {
        const dev = devices.get(boundDeviceId);
        if (dev) {
          dev.lastSeenAt = Date.now();
          if (Array.isArray(msg.displays)) dev.displays = sanitizeDisplays(msg.displays);
          if (Array.isArray(msg.lanEndpoints)) dev.lanEndpoints = sanitizeLanEndpoints(msg.lanEndpoints);
          if (msg.tunnelUrl !== undefined) dev.tunnelUrl = sanitizeTunnelUrl(msg.tunnelUrl);
        }
        sendJson(ws, {
          type: MSG.PONG,
          ts: typeof msg.ts === 'number' ? msg.ts : Date.now(),
          serverTs: Date.now(),
        });
        return;
      }

      // Agent sends WebRTC signaling back to Controller
      if (boundDeviceId && SIGNALING_TYPES.has(msg.type) && msg.sessionId) {
        const sess = sessions.get(msg.sessionId);
        if (sess && sess.deviceId === boundDeviceId && sess.controllerWs.readyState === WebSocket.OPEN) {
          sendJson(sess.controllerWs, msg);
        }
        return;
      }

      // Controller initiates connection to a target deviceId
      if (msg.type === MSG.CONTROLLER_CONNECT) {
        if (boundDeviceId) {
          sendJson(ws, { type: MSG.ERROR, code: 'invalid_role', error: 'Agent control socket cannot initiate controller session' });
          return;
        }
        const providedSecret = String(msg.relaySecret || wsRelaySecret || '');
        const hasSecretAccess = Boolean(relaySecret && timingSafeStrEqual(providedSecret, relaySecret));
        if (relaySecret && !hasSecretAccess) {
          sendJson(ws, { type: MSG.ERROR, code: 'invalid_relay_secret', error: 'Invalid relay secret' });
          ws.close(4001, 'invalid relay secret');
          return;
        }
        if (!checkRateLimit(rateLimits.wsConnect, clientIp, 30)) {
          sendJson(ws, {
            type: MSG.ERROR,
            code: 'rate_limited',
            error: '连接请求过于频繁，请稍后再试',
          });
          return;
        }
        const targetId = String(msg.deviceId || '').trim().toUpperCase();
        if (!targetId || !DEVICE_ID_RE.test(targetId)) {
          sendJson(ws, {
            type: MSG.ERROR,
            code: 'device_offline',
            error: `Device ${targetId || '(empty)'} is offline`,
          });
          return;
        }
        const dev = devices.get(targetId);
        if (!dev || dev.controlWs.readyState !== WebSocket.OPEN) {
          sendJson(ws, {
            type: MSG.ERROR,
            code: 'device_offline',
            error: `Device ${targetId || '(empty)'} is offline`,
          });
          return;
        }
        if (sessions.size >= MAX_SESSIONS) {
          sendJson(ws, {
            type: MSG.ERROR,
            code: 'too_many_sessions',
            error: '当前连接数过多，请稍后再试',
          });
          return;
        }
        let ipSessions = 0;
        for (const s of sessions.values()) {
          if (s.controllerIp === clientIp) {
            ipSessions += 1;
            if (ipSessions >= MAX_SESSIONS_PER_IP) break;
          }
        }
        if (ipSessions >= MAX_SESSIONS_PER_IP) {
          sendJson(ws, {
            type: MSG.ERROR,
            code: 'too_many_sessions',
            error: '当前连接数过多，请稍后再试',
          });
          return;
        }

        clearRegTimer();
        const sessionId = crypto.randomUUID();
        boundControllerSessionId = sessionId;
        const attachTimer = setTimeout(() => {
          const activeSess = sessions.get(sessionId);
          if (activeSess && !activeSess.relayReady) {
            cleanupSession(sessionId, 'agent');
          }
        }, AGENT_SESSION_ATTACH_TIMEOUT_MS);
        attachTimer.unref?.();
        sessions.set(sessionId, {
          sessionId,
          deviceId: targetId,
          controllerIp: clientIp,
          controllerWs: ws,
          agentSessionWs: null,
          relayReady: false,
          pendingFrames: [],
          pendingBytes: 0,
          attachTimer,
        });

        const providedAcctTok = String(msg.accountToken || wsAccountToken || '').trim();
        const hasUserAccess = Boolean(providedAcctTok && accounts.auth(providedAcctTok));
        const ownsTarget = Boolean(providedAcctTok && accounts.ownsSignedInDevice(providedAcctTok, targetId));
        const canSeePrivateRoutes = Boolean(hasSecretAccess || publicDevices || ownsTarget);
        const allIce = getIceServers();
        const currentIceServers = (hasSecretAccess || hasUserAccess) ? allIce : filterStunOnly(allIce);
        sendJson(ws, {
          type: MSG.ROUTE_CANDIDATES,
          sessionId,
          deviceId: dev.deviceId,
          deviceName: canSeePrivateRoutes ? dev.deviceName : dev.deviceId,
          platform: dev.platform,
          displays: canSeePrivateRoutes ? dev.displays : [],
          lanEndpoints: canSeePrivateRoutes ? dev.lanEndpoints : [],
          tunnelUrl: canSeePrivateRoutes ? (dev.tunnelUrl || null) : null,
          iceServers: currentIceServers,
          relayAvailable: true,
        });

        sendJson(dev.controlWs, {
          type: MSG.CONTROLLER_CONNECT,
          sessionId,
          iceServers: currentIceServers,
          controllerIp: clientIp,
        });
      }
    });

    ws.on('close', () => {
      clearRegTimer();
      if (boundDeviceId) {
        const dev = devices.get(boundDeviceId);
        if (dev && dev.controlWs === ws) {
          devices.delete(boundDeviceId);
          for (const [sid, sess] of sessions.entries()) {
            if (sess.deviceId === boundDeviceId) {
              cleanupSession(sid, 'agent');
            }
          }
        }
      }
      if (boundControllerSessionId) {
        cleanupSession(boundControllerSessionId, 'controller');
      }
    });
  });

  return {
    httpServer,
    wss,
    devices,
    sessions,
    async start() {
      const secretStatus = validateRelaySecret(relaySecret, nodeEnv);
      if (!secretStatus.valid) {
        console.warn(
          `[relay] WARNING: RELAY_SECRET is missing or weaker than ${MIN_RELAY_SECRET_BYTES} bytes; ` +
            'use a strong secret before exposing this relay',
        );
      }
      await accounts.init();
      await loadDeviceOwners();
      await new Promise((resolve, reject) => {
        httpServer.once('error', reject);
        httpServer.listen(port, host, () => {
          httpServer.off('error', reject);
          resolve();
        });
      });
      if (wsPingIntervalMs > 0 && !wsHeartbeatTimer) {
        wsHeartbeatTimer = setInterval(() => {
          for (const client of wss.clients) {
            if (client.readyState !== WebSocket.OPEN) continue;
            client.missedPongs = (client.missedPongs || 0) + 1;
            if (client.missedPongs > 3) {
              try {
                client.terminate();
              } catch {}
              continue;
            }
            try {
              client.ping();
            } catch {}
          }
        }, wsPingIntervalMs);
        wsHeartbeatTimer.unref?.();
      }
      const addr = httpServer.address();
      const boundPort = typeof addr === 'object' && addr ? addr.port : port;
      // A relay without a shared secret accepts any agent that registers, so a
      // publicly reachable instance would let anyone inject a fake device into
      // the controller's device list. Warn loudly instead of failing silently.
      if (!relaySecret) {
        const loopbackOnly =
          host === '127.0.0.1' || host === '::1' || host === 'localhost';
        const banner = loopbackOnly
          ? `[relay] listening on ${host}:${boundPort} without --secret (loopback only, OK)`
          : `[relay] WARNING: listening on ${host}:${boundPort} WITHOUT --secret/RELAY_SECRET — ` +
            'any client can register an agent. Set a secret before exposing this port.';
        if (loopbackOnly) console.log(banner);
        else console.warn(banner);
      } else {
        console.log(`[relay] listening on ${host}:${boundPort} (secret required)`);
      }
      return {
        port: boundPort,
        host,
      };
    },
    async stop() {
      if (wsHeartbeatTimer) {
        clearInterval(wsHeartbeatTimer);
        wsHeartbeatTimer = null;
      }
      await accounts.flush();
      await flushDeviceOwners();
      serverAbort.abort(new Error('server stopped'));
      for (const client of wss.clients) {
        client.close(1001, 'server shutting down');
      }
      await new Promise((resolve) => wss.close(() => resolve()));
      httpServer.closeAllConnections?.();
      await new Promise((resolve) => httpServer.close(() => resolve()));
    },
  };
}
