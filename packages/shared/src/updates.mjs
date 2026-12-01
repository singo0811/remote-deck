import path from 'node:path';

export const DEFAULT_GITHUB_REPO = 'singo0811/remote-deck';

function normalizeVersionParts(ver) {
  const clean = String(ver || '').trim().replace(/^v/i, '');
  if (!clean) return null;
  const [core, pre = ''] = clean.split('-', 2);
  const segs = core.split('.').map((s) => Number.parseInt(s, 10));
  if (segs.some((n) => !Number.isFinite(n) || n < 0)) return null;
  while (segs.length < 3) segs.push(0);
  return { major: segs[0], minor: segs[1], patch: segs[2], pre };
}

/**
 * Compare two semver strings (`1.2.0`, `v1.1.1`). Returns 1 if a > b, -1 if a < b, 0 if equal.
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
  return pa.pre > pb.pre ? 1 : -1;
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
export function pickReleaseAssets(releaseJson, repo = DEFAULT_GITHUB_REPO) {
  if (!releaseJson || typeof releaseJson !== 'object') return null;

  if ('windows' in releaseJson || 'harmony' in releaseJson || 'webHot' in releaseJson) {
    const version = String(releaseJson.version || releaseJson.tag || '').trim().replace(/^v/i, '');
    return {
      repo: String(releaseJson.repo || repo),
      tag: String(releaseJson.tag || (version ? `v${version}` : '')),
      version,
      notes: String(releaseJson.notes || ''),
      releaseUrl: String(releaseJson.releaseUrl || `https://github.com/${repo}/releases`),
      publishedAt: String(releaseJson.publishedAt || ''),
      checksumsUrl: '',
      hotManifestUrl: '',
      hotManifest: releaseJson.hotManifest || null,
      windows: releaseJson.windows || null,
      webHot: releaseJson.webHot || null,
      harmony: releaseJson.harmony || null,
    };
  }

  const tag = String(releaseJson.tag_name || '').trim();
  const version = tag.replace(/^v/i, '');
  const assets = Array.isArray(releaseJson.assets) ? releaseJson.assets : [];

  const toAsset = (a) =>
    a
      ? {
          name: String(a.name || ''),
          url: String(a.browser_download_url || a.url || ''),
          size: Number(a.size || 0),
          sha256: String(a.sha256 || '').toLowerCase(),
        }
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
    publishedAt: String(releaseJson.published_at || ''),
    checksumsUrl: checksumsAsset ? String(checksumsAsset.browser_download_url || '') : '',
    hotManifestUrl: hotManifestAsset ? String(hotManifestAsset.browser_download_url || '') : '',
    hotManifest: null,
    windows: toAsset(winExe || winSetup || winPortable),
    webHot: toAsset(webHotZip),
    harmony: toAsset(harmonyHap),
  };
}
