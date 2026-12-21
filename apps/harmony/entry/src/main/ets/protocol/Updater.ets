import { http } from '@kit.NetworkKit';
import { bundleManager, common } from '@kit.AbilityKit';
import { preferences } from '@kit.ArkData';
import { updateManager } from '@kit.StoreKit';
import { DEFAULT_SERVER, formatNetworkError } from './Protocol';

export const CURRENT_VERSION: string = '1.2.20';
export const GITHUB_REPO: string = 'singo0811/remote-deck';

export type AppGalleryUpdateResult = 'updated' | 'latest' | 'unsupported';

const HOT_CONFIG_PREFS = 'remotedeck_hot_config';
const HOT_CONFIG_KEY = 'manifest_json';

export interface HotConfig {
  version: string;
  defaultServer: string;
  preferHevc: boolean;
  defaultQuality: string;
  notice: string;
  updatedAt: number;
}

export interface HarmonyUpdateInfo {
  ok: boolean;
  currentVersion: string;
  latestVersion: string;
  hasUpdate: boolean;
  releaseUrl: string;
  downloadUrl: string;
  assetName: string;
  assetSize: number;
  sha256: string;
  notes: string;
  error: string;
  hotConfig: HotConfig | null;
}

interface UpdateHeader {
  'Content-Type': string;
  'User-Agent': string;
  Accept?: string;
}

interface UpdateErrorLike {
  message?: string;
  code?: number;
}

interface GhAsset {
  name?: string;
  browser_download_url?: string;
  size?: number;
}

interface GhReleasePayload {
  tag_name?: string;
  body?: string;
  html_url?: string;
  assets?: GhAsset[];
}

interface RelayAssetPayload {
  name?: string;
  url?: string;
  size?: number;
  sha256?: string;
}

interface HotManifestPayload {
  version?: string;
  windowsExeAsset?: string;
  harmonyAsset?: string;
  harmonySize?: number;
  harmonySha256?: string;
  notes?: string;
  defaultServer?: string;
  preferHevc?: boolean;
  defaultQuality?: string;
  notice?: string;
  harmonyNotice?: string;
}

interface RelayUpdatesPayload {
  ok?: boolean;
  version?: string;
  tag?: string;
  releaseUrl?: string;
  downloadPageUrl?: string;
  notes?: string;
  harmony?: RelayAssetPayload;
  hotManifest?: HotManifestPayload;
  error?: string;
}

export function defaultHotConfig(): HotConfig {
  return {
    version: CURRENT_VERSION,
    defaultServer: DEFAULT_SERVER,
    preferHevc: true,
    defaultQuality: 'auto',
    notice: '',
    updatedAt: 0,
  };
}

export function getCurrentAppVersion(): string {
  try {
    const info = bundleManager.getBundleInfoForSelfSync(bundleManager.BundleFlag.GET_BUNDLE_INFO_DEFAULT);
    if (info && info.versionName && info.versionName.length > 0) {
      return info.versionName.replace(/^v/i, '');
    }
  } catch {
    // Fallback to baked-in constant
  }
  return CURRENT_VERSION;
}

export async function loadHotConfig(ctx: common.UIAbilityContext): Promise<HotConfig> {
  try {
    const store: preferences.Preferences = await preferences.getPreferences(ctx, HOT_CONFIG_PREFS);
    const raw = (await store.get(HOT_CONFIG_KEY, '')) as string;
    if (raw.length > 0) {
      const parsed = JSON.parse(raw) as HotConfig;
      if (parsed && parsed.defaultServer) {
        return parsed;
      }
    }
  } catch {
    // Ignore corrupt cache
  }
  return defaultHotConfig();
}

export async function saveHotConfig(ctx: common.UIAbilityContext, cfg: HotConfig): Promise<void> {
  try {
    const store: preferences.Preferences = await preferences.getPreferences(ctx, HOT_CONFIG_PREFS);
    await store.put(HOT_CONFIG_KEY, JSON.stringify(cfg));
    await store.flush();
  } catch {
    // Best effort
  }
}

export async function getCachedDefaultServer(ctx: common.UIAbilityContext): Promise<string> {
  const cfg = await loadHotConfig(ctx);
  const srv = cfg.defaultServer.trim().replace(/\/+$/, '');
  return srv.length > 0 ? srv : DEFAULT_SERVER;
}

function extractHttpsHost(raw: string): string {
  const s = raw.trim();
  if (!s.startsWith('https://')) return '';
  const rest = s.slice(8);
  const endIdx = rest.search(/[/?#]/);
  const authority = (endIdx >= 0 ? rest.slice(0, endIdx) : rest).toLowerCase();
  if (authority.includes('@')) return '';
  const colonIdx = authority.indexOf(':');
  return colonIdx >= 0 ? authority.slice(0, colonIdx) : authority;
}

export function isTrustedUpdateHost(host: string): boolean {
  const h = host.trim().toLowerCase();
  const defaultHost = extractHttpsHost(DEFAULT_SERVER);
  if (h.length === 0) return false;
  return (
    h === defaultHost ||
    h.endsWith(`.${defaultHost}`) ||
    h === 'github.com' ||
    h === 'api.github.com' ||
    h === 'objects.githubusercontent.com' ||
    h === 'release-assets.githubusercontent.com'
  );
}

export function isTrustedServerHost(host: string): boolean {
  const h = host.trim().toLowerCase();
  const defaultHost = extractHttpsHost(DEFAULT_SERVER);
  return h === defaultHost || h.endsWith(`.${defaultHost}`);
}

function safeHttpsUrl(raw: string | undefined, fallback: string, requireTrusted: boolean = true): string {
  const s = (raw ?? '').trim().replace(/\/+$/, '');
  if (!s.startsWith('https://')) return fallback;
  if (requireTrusted && !isTrustedUpdateHost(extractHttpsHost(s))) {
    return fallback;
  }
  return s;
}

function toHotConfig(manifest: HotManifestPayload | null | undefined, versionFallback: string): HotConfig | null {
  if (!manifest) return null;
  const candidateSrv = (manifest.defaultServer ?? '').trim().replace(/\/+$/, '');
  const server = candidateSrv.startsWith('https://') && isTrustedServerHost(extractHttpsHost(candidateSrv))
    ? candidateSrv
    : DEFAULT_SERVER;
  return {
    version: (manifest.version ?? versionFallback).trim().replace(/^v/i, ''),
    defaultServer: server,
    preferHevc: manifest.preferHevc !== false,
    defaultQuality: manifest.defaultQuality ?? 'auto',
    notice: (manifest.harmonyNotice ?? manifest.notice ?? '').trim(),
    updatedAt: Date.now(),
  };
}

interface SemverInfo {
  core: number[];
  pre: string[];
}

function parseSemverInfo(ver: string): SemverInfo | null {
  const clean = ver.trim().replace(/^v/i, '').split('+')[0];
  if (clean.length === 0) return null;
  const dashIdx = clean.indexOf('-');
  const coreStr = dashIdx >= 0 ? clean.slice(0, dashIdx) : clean;
  const preStr = dashIdx >= 0 ? clean.slice(dashIdx + 1) : '';
  const rawSegs = coreStr.split('.');
  const core: number[] = [];
  for (let i = 0; i < rawSegs.length; i++) {
    if (!/^\d+$/.test(rawSegs[i])) return null;
    const n = Number.parseInt(rawSegs[i], 10);
    if (Number.isNaN(n) || n < 0) return null;
    core.push(n);
  }
  while (core.length < 3) core.push(0);
  const pre = preStr.length > 0 ? preStr.split('.') : [];
  return { core, pre };
}

function comparePrerelease(a: string[], b: string[]): number {
  if (a.length === 0 && b.length === 0) return 0;
  if (a.length === 0) return 1;
  if (b.length === 0) return -1;
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i++) {
    if (i >= a.length) return -1;
    if (i >= b.length) return 1;
    const sa = a[i];
    const sb = b[i];
    const na = /^\d+$/.test(sa) ? Number.parseInt(sa, 10) : -1;
    const nb = /^\d+$/.test(sb) ? Number.parseInt(sb, 10) : -1;
    if (na >= 0 && nb >= 0) {
      if (na !== nb) return na > nb ? 1 : -1;
    } else if (na >= 0) {
      return -1;
    } else if (nb >= 0) {
      return 1;
    } else if (sa !== sb) {
      return sa > sb ? 1 : -1;
    }
  }
  return 0;
}

export function compareSemver(a: string, b: string): number {
  const pa = parseSemverInfo(a);
  const pb = parseSemverInfo(b);
  if (!pa && !pb) return 0;
  if (!pa) return -1;
  if (!pb) return 1;
  const len = Math.max(pa.core.length, pb.core.length);
  for (let i = 0; i < len; i++) {
    const va = i < pa.core.length ? pa.core[i] : 0;
    const vb = i < pb.core.length ? pb.core[i] : 0;
    if (va !== vb) return va > vb ? 1 : -1;
  }
  return comparePrerelease(pa.pre, pb.pre);
}

async function fetchJsonText(url: string, accept: string, timeoutMs: number = 8000): Promise<string> {
  const req = http.createHttp();
  try {
    const header: UpdateHeader = {
      'Content-Type': 'application/json',
      'User-Agent': `RemoteDeck-Harmony/${getCurrentAppVersion()}`,
      Accept: accept,
    };
    const res = await req.request(url, {
      method: http.RequestMethod.GET,
      header: header,
      connectTimeout: timeoutMs,
      readTimeout: timeoutMs,
    });
    if (res.responseCode < 200 || res.responseCode >= 300) {
      throw new Error(`HTTP ${res.responseCode}`);
    }
    const text = typeof res.result === 'string' ? res.result.trim() : '';
    if (text.length === 0 || text.startsWith('<')) {
      throw new Error('返回了非 JSON 响应');
    }
    return text;
  } catch (err) {
    throw (err instanceof Error ? err : new Error(String(err)));
  } finally {
    req.destroy();
  }
}

/**
 * When distributed via Huawei AppGallery / enterprise channel, shows the official in-app update dialog.
 * Returns 'updated' when an update dialog is shown, 'latest' when AppGallery reports no update,
 * or 'unsupported' on sideloaded / self-signed builds or devices without AppGallery update support.
 */
export async function tryAppGalleryUpdate(ctx: common.UIAbilityContext): Promise<AppGalleryUpdateResult> {
  if (!canIUse('SystemCapability.AppGalleryService.Distribution.Update')) {
    return 'unsupported';
  }
  try {
    const res = await updateManager.checkAppUpdate(ctx);
    if (res.updateAvailable === updateManager.UpdateAvailableCode.LATER_VERSION_EXIST) {
      const shown = await updateManager.showUpdateDialog(ctx);
      return shown === updateManager.ShowUpdateResultCode.SHOW_DIALOG_SUCCESS ? 'updated' : 'unsupported';
    }
    return 'latest';
  } catch {
    // Sideloaded / debug-signed HAP or device without AppGallery update support
    return 'unsupported';
  }
}

export async function checkHarmonyUpdate(
  relayServer: string = DEFAULT_SERVER,
  ctx?: common.UIAbilityContext,
): Promise<HarmonyUpdateInfo> {
  const current = getCurrentAppVersion();
  const fallbackReleaseUrl = `https://github.com/${GITHUB_REPO}/releases`;
  let primaryErr = '';

  // Prefer domestic relay update mirror first so users without VPN check and
  // download updates quickly, falling back to GitHub CDN / API only if needed.
  const base = relayServer.trim().replace(/\/+$/, '') || DEFAULT_SERVER;
  const isOfficialRelay = base.startsWith('https://') && isTrustedServerHost(extractHttpsHost(base));
  try {
    const raw = await fetchJsonText(`${base}/api/updates/latest`, 'application/json', 6000);
    const parsed = JSON.parse(raw) as RelayUpdatesPayload;
    const latest = (parsed.version ?? parsed.tag ?? '').trim().replace(/^v/i, '');
    if (parsed.ok === true && latest.length > 0) {
      const hotCfg = isOfficialRelay ? toHotConfig(parsed.hotManifest, latest) : null;
      if (hotCfg && ctx) {
        await saveHotConfig(ctx, hotCfg);
      }
      const pageUrl = safeHttpsUrl(parsed.downloadPageUrl, '', true);
      const releaseUrl = pageUrl.length > 0 ? pageUrl : safeHttpsUrl(parsed.releaseUrl, fallbackReleaseUrl, true);
      const downloadUrl = safeHttpsUrl(parsed.harmony?.url, releaseUrl, true);
      return {
        ok: true,
        currentVersion: current,
        latestVersion: latest,
        hasUpdate: compareSemver(latest, current) > 0,
        releaseUrl,
        downloadUrl,
        assetName: parsed.harmony?.name ?? '',
        assetSize: parsed.harmony?.size ?? 0,
        sha256: (parsed.harmony?.sha256 ?? parsed.hotManifest?.harmonySha256 ?? '').trim().toLowerCase(),
        notes: parsed.notes ?? '',
        error: '',
        hotConfig: hotCfg,
      };
    }
    primaryErr = parsed.error ?? '中继更新清单缺少版本号';
  } catch (err) {
    const e = err as UpdateErrorLike;
    primaryErr = formatNetworkError(e?.message ?? '', '无法连接中继更新服务', e?.code ?? 0);
  }

  // Fallback to GitHub Release CDN hot-manifest.json (rate-limit free).
  try {
    const raw = await fetchJsonText(
      `https://github.com/${GITHUB_REPO}/releases/latest/download/hot-manifest.json`,
      'application/json',
      8000,
    );
    const manifest = JSON.parse(raw) as HotManifestPayload;
    const latest = (manifest.version ?? '').trim().replace(/^v/i, '');
    if (latest.length > 0) {
      const hotCfg = toHotConfig(manifest, latest);
      if (hotCfg && ctx) {
        await saveHotConfig(ctx, hotCfg);
      }
      const tag = `v${latest}`;
      const harmonyName = (manifest.harmonyAsset ?? `RemoteDeck-${latest}-harmony.hap`).trim();
      const releaseUrl = `https://github.com/${GITHUB_REPO}/releases/tag/${tag}`;
      const downloadUrl =
        harmonyName.length > 0
          ? `https://github.com/${GITHUB_REPO}/releases/download/${tag}/${harmonyName}`
          : releaseUrl;
      return {
        ok: true,
        currentVersion: current,
        latestVersion: latest,
        hasUpdate: compareSemver(latest, current) > 0,
        releaseUrl,
        downloadUrl,
        assetName: harmonyName,
        assetSize: manifest.harmonySize ?? 0,
        sha256: (manifest.harmonySha256 ?? '').trim().toLowerCase(),
        notes: (manifest.notes ?? manifest.harmonyNotice ?? manifest.notice ?? '').trim(),
        error: '',
        hotConfig: hotCfg,
      };
    }
    primaryErr = 'GitHub 发布清单缺少版本号';
  } catch (err) {
    if (primaryErr.length === 0) {
      const e = err as UpdateErrorLike;
      primaryErr = formatNetworkError(e?.message ?? '', '无法连接 GitHub CDN', e?.code ?? 0);
    }
  }

  try {
    const raw = await fetchJsonText(
      `https://api.github.com/repos/${GITHUB_REPO}/releases/latest`,
      'application/vnd.github+json',
      8000,
    );
    const parsed = JSON.parse(raw) as GhReleasePayload;
    const latest = (parsed.tag_name ?? '').trim().replace(/^v/i, '');
    if (latest.length > 0) {
      const assets = parsed.assets ?? [];
      let hapAsset: GhAsset | null = null;
      let hotAsset: GhAsset | null = null;
      for (let i = 0; i < assets.length; i++) {
        const name = (assets[i].name ?? '').toLowerCase();
        if (!hapAsset && (name.endsWith('-harmony.hap') || name.endsWith('.hap'))) {
          hapAsset = assets[i];
        } else if (!hotAsset && name === 'hot-manifest.json') {
          hotAsset = assets[i];
        }
      }
      let hotCfg: HotConfig | null = null;
      let sha256 = '';
      const hotUrl = safeHttpsUrl(hotAsset?.browser_download_url, '', true);
      if (hotUrl.length > 0) {
        try {
          const hmRaw = await fetchJsonText(hotUrl, 'application/json', 8000);
          const hmParsed = JSON.parse(hmRaw) as HotManifestPayload;
          sha256 = (hmParsed.harmonySha256 ?? '').trim().toLowerCase();
          hotCfg = toHotConfig(hmParsed, latest);
          if (hotCfg && ctx) {
            await saveHotConfig(ctx, hotCfg);
          }
        } catch {
          // Best-effort hot-config sync
        }
      }
      const releaseUrl = safeHttpsUrl(parsed.html_url, fallbackReleaseUrl, true);
      return {
        ok: true,
        currentVersion: current,
        latestVersion: latest,
        hasUpdate: compareSemver(latest, current) > 0,
        releaseUrl,
        downloadUrl: safeHttpsUrl(hapAsset?.browser_download_url, releaseUrl, true),
        assetName: hapAsset?.name ?? '',
        assetSize: hapAsset?.size ?? 0,
        sha256,
        notes: parsed.body ?? '',
        error: '',
        hotConfig: hotCfg,
      };
    }
    primaryErr = 'GitHub 发布信息缺少版本号';
  } catch (err) {
    if (primaryErr.length === 0) {
      const e = err as UpdateErrorLike;
      primaryErr = formatNetworkError(e?.message ?? '', '无法连接 GitHub', e?.code ?? 0);
    }
  }

  return {
    ok: false,
    currentVersion: current,
    latestVersion: '',
    hasUpdate: false,
    releaseUrl: fallbackReleaseUrl,
    downloadUrl: fallbackReleaseUrl,
    assetName: '',
    assetSize: 0,
    sha256: '',
    notes: '',
    error: primaryErr || '检查更新失败',
    hotConfig: null,
  };
}
