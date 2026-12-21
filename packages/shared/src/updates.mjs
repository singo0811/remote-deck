import path from 'node:path';
export { DEFAULT_RELAY_URL, resolveRelayUrl } from './relay-config.mjs';
import { DEFAULT_RELAY_URL } from './relay-config.mjs';

export const DEFAULT_GITHUB_REPO = 'singo0811/remote-deck';

export function isSafeReleaseTag(tag) {
  return /^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(String(tag || '').trim());
}

export function isSafeReleaseAsset(name) {
  return /^(?:RemoteDeck-[0-9A-Za-z._-]+\.(?:exe|zip|hap)|hot-manifest\.json|SHA256SUMS\.txt)$/.test(
    String(name || '').trim(),
  );
}

function sanitizeAsset(asset) {
  if (!asset || typeof asset !== 'object') return null;
  const cleanName = String(asset.name || '').trim();
  if (!isSafeReleaseAsset(cleanName)) return null;
  return {
    ...asset,
    name: cleanName,
    url: String(asset.url || ''),
    size: Number(asset.size || 0),
    sha256: String(asset.sha256 || '').trim().toLowerCase(),
  };
}

function normalizeVersionParts(ver) {
  const raw = String(ver || '').trim().replace(/^v/i, '');
  if (!raw) return null;
  const withoutBuild = raw.split('+', 1)[0];
  const dashIdx = withoutBuild.indexOf('-');
  const core = dashIdx >= 0 ? withoutBuild.slice(0, dashIdx) : withoutBuild;
  const pre = dashIdx >= 0 ? withoutBuild.slice(dashIdx + 1) : '';
  const rawSegs = core.split('.');
  if (rawSegs.length === 0 || rawSegs.length > 3 || rawSegs.some((s) => !/^\d+$/.test(s))) {
    return null;
  }
  const segs = rawSegs.map((s) => Number.parseInt(s, 10));
  while (segs.length < 3) segs.push(0);
  const preIds = pre ? pre.split('.') : [];
  if (preIds.some((id) => id.length === 0)) return null;
  return { major: segs[0], minor: segs[1], patch: segs[2], pre, preIds };
}

/**
 * Compare two semver strings (`1.2.0`, `v1.1.1`, `1.2.0-rc.10`) per SemVer 2.0.0 §11.
 * Returns 1 if a > b, -1 if a < b, 0 if equal.
 */
export function compareSemver(a, b) {
  const pa = normalizeVersionParts(a);
  const pb = normalizeVersionParts(b);
  if (!pa && !pb) return 0;
  if (!pa) return -1;
  if (!pb) return 1;
  if (pa.major !== pb.major) return pa.major > pb.major ? 1 : -1;
  if (pa.minor !== pb.minor) return pa.minor > pb.minor ? 1 : -1;
  if (pa.patch !== pb.patch) return pa.patch > pb.patch ? 1 : -1;
  if (pa.pre === pb.pre) return 0;
  if (!pa.pre) return 1;
  if (!pb.pre) return -1;
  const len = Math.max(pa.preIds.length, pb.preIds.length);
  for (let i = 0; i < len; i += 1) {
    const idA = pa.preIds[i];
    const idB = pb.preIds[i];
    if (idA === undefined) return -1;
    if (idB === undefined) return 1;
    if (idA === idB) continue;
    const numA = /^\d+$/.test(idA);
    const numB = /^\d+$/.test(idB);
    if (numA && numB) {
      const nA = Number.parseInt(idA, 10);
      const nB = Number.parseInt(idB, 10);
      if (nA !== nB) return nA > nB ? 1 : -1;
    } else if (numA !== numB) {
      // SemVer §11.4.3: numeric identifiers always have lower precedence than non-numeric.
      return numA ? -1 : 1;
    } else {
      return idA > idB ? 1 : -1;
    }
  }
  return 0;
}

/**
 * Parse a `SHA256SUMS.txt` file into a `{ [filename]: sha256Lower }` map.
 */
export function parseSha256Sums(text) {
  const map = {};
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const m = line.match(/^([a-fA-F0-9]{64})\s+[* ]?(.+)$/);
    if (!m) continue;
    const digest = m[1].toLowerCase();
    const rawName = m[2].trim();
    const baseName = path.posix.basename(rawName.replace(/\\/g, '/'));
    if (baseName) map[baseName] = digest;
    if (rawName) map[rawName] = digest;
  }
  return map;
}

/**
 * Normalize either a GitHub Release API payload or a relay `/api/updates/latest` payload.
 */
function isSha256Hex(v) {
  return /^[a-f0-9]{64}$/i.test(String(v || '').trim());
}

function withManifestSha(asset, manifestSha, manifestName = '') {
  if (!asset || isSha256Hex(asset.sha256)) return asset;
  const candidate = String(manifestSha || '').trim().toLowerCase();
  if (!isSha256Hex(candidate)) return asset;
  const expectedName = String(manifestName || '').trim();
  if (expectedName && asset.name && expectedName !== asset.name) return asset;
  return { ...asset, sha256: candidate };
}

export function pickReleaseAssets(releaseJson, repo = DEFAULT_GITHUB_REPO) {
  if (!releaseJson || typeof releaseJson !== 'object') return null;

  if ('windows' in releaseJson || 'harmony' in releaseJson || 'webHot' in releaseJson) {
    const version = String(releaseJson.version || releaseJson.tag || '').trim().replace(/^v/i, '');
    const hm = releaseJson.hotManifest && typeof releaseJson.hotManifest === 'object' ? releaseJson.hotManifest : null;
    return {
      repo: String(releaseJson.repo || repo),
      tag: String(releaseJson.tag || (version ? `v${version}` : '')),
      version,
      notes: String(releaseJson.notes || ''),
      releaseUrl: String(releaseJson.releaseUrl || `https://github.com/${repo}/releases`),
      downloadPageUrl: String(releaseJson.downloadPageUrl || ''),
      publishedAt: String(releaseJson.publishedAt || ''),
      checksumsUrl: String(releaseJson.checksumsUrl || ''),
      hotManifestUrl: String(releaseJson.hotManifestUrl || ''),
      hotManifest: hm,
      windows: withManifestSha(sanitizeAsset(releaseJson.windows), hm?.windowsExeSha256, hm?.windowsExeAsset || hm?.windowsExeName),
      webHot: withManifestSha(sanitizeAsset(releaseJson.webHot), hm?.webHotSha256, hm?.webHotAsset || hm?.webHotAssetName),
      harmony: withManifestSha(sanitizeAsset(releaseJson.harmony), hm?.harmonySha256, hm?.harmonyAsset || hm?.harmonyHapName),
    };
  }

  const tag = String(releaseJson.tag_name || '').trim();
  const version = tag.replace(/^v/i, '');
  const assets = Array.isArray(releaseJson.assets) ? releaseJson.assets : [];

  const toAsset = (a) =>
    a
      ? sanitizeAsset({
          name: String(a.name || ''),
          url: String(a.browser_download_url || a.url || ''),
          size: Number(a.size || 0),
          sha256: String(a.sha256 || '').toLowerCase(),
        })
      : null;

  const checksumsAsset = assets.find((a) => /^SHA256SUMS(\.txt)?$/i.test(String(a?.name || '')));
  const hotManifestAsset = assets.find((a) => /^hot-manifest\.json$/i.test(String(a?.name || '')));
  const winExe = assets.find((a) => /Setup-win-x64\.exe$/i.test(String(a?.name || '')));
  const winSetup = assets.find((a) => /Setup-win-x64\.zip$/i.test(String(a?.name || '')));
  const winPortable = assets.find((a) => /(?<!web-hot\.)win-x64\.zip$/i.test(String(a?.name || '')));
  const webHotZip = assets.find((a) => /-web-hot\.zip$/i.test(String(a?.name || '')));
  const harmonyHap = assets.find((a) => /-harmony\.hap$/i.test(String(a?.name || '')));

  return {
    repo,
    tag,
    version,
    notes: String(releaseJson.body || ''),
    releaseUrl: String(releaseJson.html_url || `https://github.com/${repo}/releases`),
    downloadPageUrl: '',
    publishedAt: String(releaseJson.published_at || ''),
    checksumsUrl: checksumsAsset ? String(checksumsAsset.browser_download_url || '') : '',
    hotManifestUrl: hotManifestAsset ? String(hotManifestAsset.browser_download_url || '') : '',
    hotManifest: null,
    windows: toAsset(winExe || winSetup || winPortable),
    webHot: toAsset(webHotZip),
    harmony: toAsset(harmonyHap),
  };
}

/**
 * Build a normalized release metadata object from `hot-manifest.json` + optional `SHA256SUMS` map
 * fetched via GitHub Release CDN (`/<repo>/releases/latest/download/hot-manifest.json`, rate-limit free).
 */
export function pickReleaseFromHotManifest(
  hotManifest,
  sums = {},
  repo = DEFAULT_GITHUB_REPO,
  releaseBaseUrl = 'https://github.com',
) {
  if (!hotManifest || typeof hotManifest !== 'object') return null;
  const version = String(hotManifest.version || hotManifest.tag || '').trim().replace(/^v/i, '');
  if (!version) return null;
  const tag = String(hotManifest.tag || `v${version}`).trim();
  if (!isSafeReleaseTag(tag)) return null;
  const base = String(releaseBaseUrl || 'https://github.com').replace(/\/+$/, '');
  const dlBase = `${base}/${repo}/releases/download/${tag}`;

  const resolveSha = (name, explicitSha) => {
    const cleanExplicit = String(explicitSha || '').trim().toLowerCase();
    if (cleanExplicit) return cleanExplicit;
    if (name && sums && typeof sums === 'object' && sums[name]) {
      return String(sums[name]).trim().toLowerCase();
    }
    return '';
  };

  const winName = String(hotManifest.windowsExeAsset || `RemoteDeck-${version}-Setup-win-x64.exe`).trim();
  const webHotName = String(hotManifest.webHotAsset || `RemoteDeck-${version}-web-hot.zip`).trim();
  const harmonyName = String(hotManifest.harmonyAsset || `RemoteDeck-${version}-harmony.hap`).trim();

  return {
    repo,
    tag,
    version,
    notes: String(hotManifest.notes || hotManifest.notice || ''),
    releaseUrl: `${base}/${repo}/releases/tag/${tag}`,
    downloadPageUrl: '',
    publishedAt: String(hotManifest.publishedAt || ''),
    checksumsUrl: `${dlBase}/SHA256SUMS.txt`,
    hotManifestUrl: `${dlBase}/hot-manifest.json`,
    hotManifest,
    windows: sanitizeAsset(
      winName
        ? {
            name: winName,
            url: `${dlBase}/${winName}`,
            size: Number(hotManifest.windowsExeSize || 0),
            sha256: resolveSha(winName, hotManifest.windowsExeSha256),
          }
        : null,
    ),
    webHot: sanitizeAsset(
      webHotName
        ? {
            name: webHotName,
            url: `${dlBase}/${webHotName}`,
            size: Number(hotManifest.webHotSize || 0),
            sha256: resolveSha(webHotName, hotManifest.webHotSha256),
          }
        : null,
    ),
    harmony: sanitizeAsset(
      harmonyName
        ? {
            name: harmonyName,
            url: `${dlBase}/${harmonyName}`,
            size: Number(hotManifest.harmonySize || 0),
            sha256: resolveSha(harmonyName, hotManifest.harmonySha256),
          }
        : null,
    ),
  };
}
