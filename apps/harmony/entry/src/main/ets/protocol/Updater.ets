import { http } from '@kit.NetworkKit';
import { bundleManager, common } from '@kit.AbilityKit';
import { preferences } from '@kit.ArkData';
import { updateManager } from '@kit.StoreKit';
import { DEFAULT_SERVER } from './Protocol';

export const CURRENT_VERSION: string = '1.2.10';
export const GITHUB_REPO: string = 'singo0811/remote-deck';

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
  notes: string;
  error: string;
  hotConfig: HotConfig | null;
}

interface UpdateHeader {
  'Content-Type': string;
  'User-Agent': string;
  Accept?: string;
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
}

interface HotManifestPayload {
  version?: string;
  windowsExeAsset?: string;
  harmonyAsset?: string;
  harmonySize?: number;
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

function toHotConfig(manifest: HotManifestPayload | null | undefined, versionFallback: string): HotConfig | null {
  if (!manifest) return null;
  const server = (manifest.defaultServer ?? DEFAULT_SERVER).trim().replace(/\/+$/, '') || DEFAULT_SERVER;
  return {
    version: (manifest.version ?? versionFallback).trim().replace(/^v/i, ''),
    defaultServer: server,
    preferHevc: manifest.preferHevc !== false,
    defaultQuality: manifest.defaultQuality ?? 'auto',
    notice: (manifest.harmonyNotice ?? manifest.notice ?? '').trim(),
    updatedAt: Date.now(),
  };
}

function parseSemverParts(ver: string): number[] | null {
  const clean = ver.trim().replace(/^v/i, '');
  if (clean.length === 0) return null;
  const core = clean.split('-')[0];
  const rawSegs = core.split('.');
  const out: number[] = [];
  for (let i = 0; i < rawSegs.length; i++) {
    const n = Number.parseInt(rawSegs[i], 10);
    if (Number.isNaN(n) || n < 0) return null;
    out.push(n);
  }
  while (out.length < 3) out.push(0);
  return out;
}

export function compareSemver(a: string, b: string): number {
  const pa = parseSemverParts(a);
  const pb = parseSemverParts(b);
  if (!pa && !pb) return 0;
  if (!pa) return -1;
  if (!pb) return 1;
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const va = i < pa.length ? pa[i] : 0;
    const vb = i < pb.length ? pb[i] : 0;
    if (va !== vb) return va > vb ? 1 : -1;
  }
  return 0;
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
  } finally {
    req.destroy();
  }
}

/**
 * When distributed via Huawei AppGallery / enterprise channel, shows the official in-app update dialog.
 * Returns false on sideloaded / self-signed builds so callers seamlessly fall back to GitHub Releases.
 */
export async function tryAppGalleryUpdate(ctx: common.UIAbilityContext): Promise<boolean> {
  try {
    const res = await updateManager.checkAppUpdate(ctx);
    if (res.updateAvailable === updateManager.UpdateAvailableCode.LATER_VERSION_EXIST) {
      const shown = await updateManager.showUpdateDialog(ctx);
      return shown === updateManager.ShowUpdateResultCode.SHOW_DIALOG_SUCCESS;
    }
  } catch {
    // Sideloaded / debug-signed HAP or device without AppGallery update support
  }
  return false;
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
  try {
    const raw = await fetchJsonText(`${base}/api/updates/latest`, 'application/json', 6000);
    const parsed = JSON.parse(raw) as RelayUpdatesPayload;
    const latest = (parsed.version ?? parsed.tag ?? '').trim().replace(/^v/i, '');
    if (parsed.ok === true && latest.length > 0) {
      const hotCfg = toHotConfig(parsed.hotManifest, latest);
      if (hotCfg && ctx) {
        await saveHotConfig(ctx, hotCfg);
      }
      const pageUrl = parsed.downloadPageUrl ?? '';
      const releaseUrl = pageUrl.length > 0 ? pageUrl : (parsed.releaseUrl ?? fallbackReleaseUrl);
      return {
        ok: true,
        currentVersion: current,
        latestVersion: latest,
        hasUpdate: compareSemver(latest, current) > 0,
        releaseUrl,
        downloadUrl: parsed.harmony?.url ?? releaseUrl,
        assetName: parsed.harmony?.name ?? '',
        assetSize: parsed.harmony?.size ?? 0,
        notes: parsed.notes ?? '',
        error: '',
        hotConfig: hotCfg,
      };
    }
    primaryErr = parsed.error ?? '中继更新清单缺少版本号';
  } catch (err) {
    primaryErr = (err as Error)?.message ?? '无法连接中继更新服务';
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
        notes: (manifest.notes ?? manifest.harmonyNotice ?? manifest.notice ?? '').trim(),
        error: '',
        hotConfig: hotCfg,
      };
    }
    primaryErr = 'GitHub 发布清单缺少版本号';
  } catch (err) {
    if (primaryErr.length === 0) {
      primaryErr = (err as Error)?.message ?? '无法连接 GitHub CDN';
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
      if (hotAsset?.browser_download_url) {
        try {
          const hmRaw = await fetchJsonText(hotAsset.browser_download_url, 'application/json', 8000);
          hotCfg = toHotConfig(JSON.parse(hmRaw) as HotManifestPayload, latest);
          if (hotCfg && ctx) {
            await saveHotConfig(ctx, hotCfg);
          }
        } catch {
          // Best-effort hot-config sync
        }
      }
      const releaseUrl = parsed.html_url ?? fallbackReleaseUrl;
      return {
        ok: true,
        currentVersion: current,
        latestVersion: latest,
        hasUpdate: compareSemver(latest, current) > 0,
        releaseUrl,
        downloadUrl: hapAsset?.browser_download_url ?? releaseUrl,
        assetName: hapAsset?.name ?? '',
        assetSize: hapAsset?.size ?? 0,
        notes: parsed.body ?? '',
        error: '',
        hotConfig: hotCfg,
      };
    }
    primaryErr = 'GitHub 发布信息缺少版本号';
  } catch (err) {
    if (primaryErr.length === 0) {
      primaryErr = (err as Error)?.message ?? '无法连接 GitHub';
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
    notes: '',
    error: primaryErr || '检查更新失败',
    hotConfig: null,
  };
}
