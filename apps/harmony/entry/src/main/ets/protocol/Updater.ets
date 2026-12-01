import { http } from '@kit.NetworkKit';
import { bundleManager } from '@kit.AbilityKit';
import { DEFAULT_SERVER } from './Protocol';

export const CURRENT_VERSION: string = '1.2.0';
export const GITHUB_REPO: string = 'singo0811/remote-deck';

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

interface RelayUpdatesPayload {
  ok?: boolean;
  version?: string;
  tag?: string;
  releaseUrl?: string;
  notes?: string;
  harmony?: RelayAssetPayload;
  error?: string;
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

async function fetchJsonText(url: string, accept: string): Promise<string> {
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
      connectTimeout: 10000,
      readTimeout: 10000,
    });
    if (res.responseCode < 200 || res.responseCode >= 300) {
      throw new Error(`HTTP ${res.responseCode}`);
    }
    return typeof res.result === 'string' ? res.result : '';
  } finally {
    req.destroy();
  }
}

export async function checkHarmonyUpdate(relayServer: string = DEFAULT_SERVER): Promise<HarmonyUpdateInfo> {
  const current = getCurrentAppVersion();
  const fallbackReleaseUrl = `https://github.com/${GITHUB_REPO}/releases`;
  let primaryErr = '';

  try {
    const raw = await fetchJsonText(
      `https://api.github.com/repos/${GITHUB_REPO}/releases/latest`,
      'application/vnd.github+json',
    );
    const parsed = JSON.parse(raw) as GhReleasePayload;
    const latest = (parsed.tag_name ?? '').trim().replace(/^v/i, '');
    if (latest.length > 0) {
      const assets = parsed.assets ?? [];
      let hapAsset: GhAsset | null = null;
      for (let i = 0; i < assets.length; i++) {
        const name = assets[i].name ?? '';
        if (name.toLowerCase().endsWith('-harmony.hap') || name.toLowerCase().endsWith('.hap')) {
          hapAsset = assets[i];
          break;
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
      };
    }
    primaryErr = 'GitHub 发布信息缺少版本号';
  } catch (err) {
    primaryErr = (err as Error)?.message ?? '无法连接 GitHub';
  }

  const base = relayServer.trim().replace(/\/+$/, '') || DEFAULT_SERVER;
  try {
    const raw = await fetchJsonText(`${base}/api/updates/latest`, 'application/json');
    const parsed = JSON.parse(raw) as RelayUpdatesPayload;
    const latest = (parsed.version ?? parsed.tag ?? '').trim().replace(/^v/i, '');
    if (parsed.ok === true && latest.length > 0) {
      const releaseUrl = parsed.releaseUrl ?? fallbackReleaseUrl;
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
      };
    }
    primaryErr = parsed.error ?? primaryErr;
  } catch {
    // Keep primaryErr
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
  };
}
