import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { execFile, spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
import {
  DEFAULT_GITHUB_REPO,
  compareSemver,
  isSafeReleaseAsset,
  isSafeReleaseTag,
  parseSha256Sums,
  pickReleaseAssets,
  pickReleaseFromHotManifest,
} from '@remote-deck/shared';

export {
  DEFAULT_GITHUB_REPO,
  compareSemver,
  parseSha256Sums,
  pickReleaseAssets,
  pickReleaseFromHotManifest,
};

async function computeFileSha256(filePath) {
  const hash = crypto.createHash('sha256');
  const fh = await fs.open(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(256 * 1024);
    let offset = 0;
    while (true) {
      const { bytesRead } = await fh.read(buf, 0, buf.length, offset);
      if (bytesRead <= 0) break;
      hash.update(buf.subarray(0, bytesRead));
      offset += bytesRead;
    }
  } finally {
    await fh.close();
  }
  return hash.digest('hex').toLowerCase();
}

async function extractZipArchive(zipPath, destination) {
  await fs.mkdir(destination, { recursive: true });
  // bsdtar is available in the supported Windows and Linux build images and
  // avoids failures when PowerShell is blocked by a restricted test runner.
  try {
    await execFileAsync(
      'tar',
      ['-xf', zipPath, '-C', destination],
      { windowsHide: true, timeout: 60000 },
    );
    return;
  } catch (primaryErr) {
    try {
      await execFileAsync(
        process.platform === 'win32' ? 'powershell.exe' : 'unzip',
        process.platform === 'win32'
          ? [
              '-NoProfile',
              '-NonInteractive',
              '-WindowStyle',
              'Hidden',
              '-Command',
              `Expand-Archive -LiteralPath '${psSingleQuote(zipPath)}' -DestinationPath '${psSingleQuote(destination)}' -Force`,
            ]
          : ['-o', zipPath, '-d', destination],
        { windowsHide: true, timeout: 60000 },
      );
    } catch {
      throw primaryErr;
    }
  }
}

function psSingleQuote(value) {
  return String(value || '').replace(/'/g, "''");
}

function buildApplyUpdatePs1({ version, stageDir, payloadDir, zipPath, parentPid, logPath }) {
  return `$ErrorActionPreference = 'Stop'
$version = '${psSingleQuote(version)}'
$stageDir = '${psSingleQuote(stageDir)}'
$payloadDir = '${psSingleQuote(payloadDir)}'
$zipPath = '${psSingleQuote(zipPath)}'
$parentPid = ${Number(parentPid) || 0}
$logPath = '${psSingleQuote(logPath)}'

function Write-UpdateLog($msg) {
  try {
    $ts = (Get-Date).ToString('s')
    Add-Content -LiteralPath $logPath -Value "[$ts] $msg" -Encoding UTF8
  } catch {}
}

Write-UpdateLog "Starting update to v$version (parentPid=$parentPid)"

if ($parentPid -gt 0) {
  for ($i = 0; $i -lt 24; $i++) {
    $proc = Get-Process -Id $parentPid -ErrorAction SilentlyContinue
    if ($null -eq $proc) { break }
    Start-Sleep -Milliseconds 500
  }
}

$dest = Join-Path $env:LOCALAPPDATA ("Programs\\RemoteDeck-" + $version)
$newExe = Join-Path $dest 'RemoteDeck.exe'
$newIcon = Join-Path $dest 'resources\\app\\apps\\desktop\\assets\\remotedeck.ico'

# Stop boot watchdog and old instances outside $dest so locked binaries don't interfere
try { Start-Process -FilePath 'schtasks.exe' -ArgumentList '/End /TN RemoteDeckBoot' -WindowStyle Hidden -Wait | Out-Null } catch {}
Get-Process -Name 'remote-deck-svc','remote-tsnet','cloudflared' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
Get-Process -Name 'RemoteDeck' -ErrorAction SilentlyContinue | ForEach-Object {
  try {
    $p = $_.Path
    if (-not $p -or -not $p.StartsWith($dest, [StringComparison]::OrdinalIgnoreCase)) {
      Stop-Process -Id $_.Id -Force -ErrorAction SilentlyContinue
    }
  } catch {}
}
Get-Process -Name 'remote-native','remote-native-rs','remotedeck-stun' -ErrorAction SilentlyContinue | ForEach-Object {
  try {
    $p = $_.Path
    if (-not $p -or -not $p.StartsWith($dest, [StringComparison]::OrdinalIgnoreCase)) {
      Stop-Process -Id $_.Id -Force -ErrorAction SilentlyContinue
    }
  } catch {}
}
Start-Sleep -Milliseconds 400

if (Test-Path -LiteralPath $dest) {
  $retired = $dest + '.old-' + [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
  try {
    Move-Item -LiteralPath $dest -Destination $retired -Force
    Start-Process -FilePath 'cmd.exe' -ArgumentList "/c ping 127.0.0.1 -n 3 >nul & rd /s /q \`"$retired\`"" -WindowStyle Hidden | Out-Null
  } catch {
    Write-UpdateLog "Retire existing dest warning: $($_.Exception.Message)"
  }
}

New-Item -ItemType Directory -Path $dest -Force | Out-Null
Copy-Item -Path (Join-Path $payloadDir '*') -Destination $dest -Recurse -Force

$stageUninstall = Join-Path $stageDir '卸载.cmd'
if (Test-Path -LiteralPath $stageUninstall) {
  Copy-Item -LiteralPath $stageUninstall -Destination (Join-Path $dest '卸载.cmd') -Force -ErrorAction SilentlyContinue
}

if (-not (Test-Path -LiteralPath $newExe)) {
  Write-UpdateLog "ABORT: RemoteDeck.exe missing in $dest"
  exit 1
}

try {
  $progData = if ($env:ProgramData) { $env:ProgramData } else { 'C:\\ProgramData' }
  $isSystemBoot = $false
  $svcConfigs = @(
    (Join-Path $progData 'RemoteDeck\\service\\svc-config.json'),
    (Join-Path $progData 'RemoteDeck\\svc-config.json')
  )
  foreach ($svcCfgPath in $svcConfigs) {
    if (Test-Path -LiteralPath $svcCfgPath) {
      $raw = [IO.File]::ReadAllText($svcCfgPath, [Text.Encoding]::UTF8).TrimStart([char]0xFEFF)
      $j = $raw | ConvertFrom-Json
      if (($j.systemSession -eq $true) -or (($j.args -join ' ') -match '--secure-desktop') -or ($j.appPath -like '*\\Program Files\\*')) {
        $isSystemBoot = $true
      } else {
        $j.appPath = $newExe
        [IO.File]::WriteAllText($svcCfgPath, ($j | ConvertTo-Json -Depth 4), (New-Object Text.UTF8Encoding($false)))
      }
    }
  }
  $newSvc = Join-Path $dest 'resources\\app\\node_modules\\@remote-deck\\host-agent\\bin\\remote-deck-svc.exe'
  foreach ($stagedSvc in @(
    (Join-Path $progData 'RemoteDeck\\service\\remote-deck-svc.exe'),
    (Join-Path $progData 'RemoteDeck\\remote-deck-svc.exe')
  )) {
    if ((Test-Path -LiteralPath $newSvc) -and (Test-Path -LiteralPath $stagedSvc)) {
      Copy-Item -LiteralPath $newSvc -Destination $stagedSvc -Force -ErrorAction SilentlyContinue
    }
  }
  if ($isSystemBoot) {
    $pfDir = Join-Path ([Environment]::GetFolderPath('ProgramFiles')) 'RemoteDeck'
    if (Test-Path -LiteralPath $pfDir) {
      Copy-Item -Path (Join-Path $dest '*') -Destination $pfDir -Recurse -Force -ErrorAction SilentlyContinue
    }
  }
  try { Start-Process -FilePath 'schtasks.exe' -ArgumentList '/Run /TN RemoteDeckBoot' -WindowStyle Hidden -Wait | Out-Null } catch {}
} catch {
  Write-UpdateLog "svc-config update skipped: $($_.Exception.Message)"
}

try {
  $ws = New-Object -ComObject WScript.Shell
  $desktop = [Environment]::GetFolderPath('Desktop')
  $startMenu = [Environment]::GetFolderPath('Programs')
  foreach ($lnkPath in @((Join-Path $desktop 'RemoteDeck.lnk'), (Join-Path $startMenu 'RemoteDeck.lnk'))) {
    $s = $ws.CreateShortcut($lnkPath)
    $s.TargetPath = $newExe
    $s.WorkingDirectory = $dest
    if (Test-Path -LiteralPath $newIcon) { $s.IconLocation = "$newIcon,0" }
    $s.Description = 'RemoteDeck 远程桌面'
    $s.Save()
  }
} catch {
  Write-UpdateLog "Shortcut update warning: $($_.Exception.Message)"
}

try {
  $uninstKey = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\RemoteDeck'
  New-Item -Path $uninstKey -Force | Out-Null
  Set-ItemProperty -Path $uninstKey -Name 'DisplayName' -Value 'RemoteDeck'
  Set-ItemProperty -Path $uninstKey -Name 'DisplayVersion' -Value $version
  Set-ItemProperty -Path $uninstKey -Name 'Publisher' -Value 'RemoteDeck'
  if (Test-Path -LiteralPath $newIcon) { Set-ItemProperty -Path $uninstKey -Name 'DisplayIcon' -Value "$newIcon,0" }
  Set-ItemProperty -Path $uninstKey -Name 'InstallLocation' -Value $dest
  Set-ItemProperty -Path $uninstKey -Name 'UninstallString' -Value ("\`"" + (Join-Path $dest '卸载.cmd') + "\`"")
  Set-ItemProperty -Path $uninstKey -Name 'NoModify' -Value 1 -Type DWord
  Set-ItemProperty -Path $uninstKey -Name 'NoRepair' -Value 1 -Type DWord
} catch {
  Write-UpdateLog "Registry update warning: $($_.Exception.Message)"
}

Write-UpdateLog "Launching updated binary: $newExe"
Start-Process -FilePath $newExe -WorkingDirectory $dest | Out-Null

Start-Sleep -Seconds 2
Remove-Item -LiteralPath $stageDir -Recurse -Force -ErrorAction SilentlyContinue
Remove-Item -LiteralPath $zipPath -Force -ErrorAction SilentlyContinue
Write-UpdateLog "Update to v$version completed successfully"
`;
}

function isSafeUpdateUrl(rawUrl) {
  try {
    const u = new URL(String(rawUrl || '').trim());
    if (u.protocol === 'https:') return true;
    if (u.protocol === 'http:') {
      return u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '::1' || u.hostname === '[::1]';
    }
    return false;
  } catch {
    return false;
  }
}

export function createDesktopUpdater(options = {}) {
  const repo = String(options.repo || DEFAULT_GITHUB_REPO);
  const currentVersion = String(options.currentVersion || '0.0.0').replace(/^v/i, '');
  const isPackaged = Boolean(options.isPackaged);
  const tempDir = options.tempDir || os.tmpdir();
  const updateDir = path.join(tempDir, 'RemoteDeck-Updates');
  const hotWebRoot = options.hotWebDir || path.join(tempDir, 'RemoteDeck-HotWeb');
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const customApiBase = Boolean(options.apiBaseUrl);
  const customReleaseBase = Boolean(options.releaseBaseUrl);
  const apiBaseUrl = String(options.apiBaseUrl || 'https://api.github.com').replace(/\/+$/, '');
  const releaseBaseUrl = String(options.releaseBaseUrl || 'https://github.com').replace(/\/+$/, '');
  const getRelayBaseUrl = options.getRelayBaseUrl;
  const downloadIdleTimeoutMs = Math.max(100, Number(options.downloadIdleTimeoutMs || 45000));
  const downloadMaxRetries = Math.max(1, Number(options.downloadMaxRetries || 8));
  const downloadRetryDelayMs = Math.max(0, Number(options.downloadRetryDelayMs ?? 1500));
  const onStateChange = options.onStateChange;
  const canHotUpdate = typeof options.canHotUpdate === 'function' ? options.canHotUpdate : () => true;
  const onHotWebApplied = options.onHotWebApplied;
  const onReloadForHotUpdate = options.onReloadForHotUpdate;
  const onBeforeQuitForUpdate = options.onBeforeQuitForUpdate;

  const state = {
    status: 'idle',
    updateMode: 'full',
    repo,
    currentVersion,
    activeWebVersion: String(options.activeWebVersion || currentVersion).replace(/^v/i, ''),
    latestVersion: '',
    releaseNotes: '',
    releaseUrl: `https://github.com/${repo}/releases`,
    downloadPageUrl: '',
    publishedAt: '',
    assetName: '',
    assetSize: 0,
    downloadUrl: '',
    downloadUrls: [],
    sha256: '',
    hotManifest: null,
    downloadedBytes: 0,
    totalBytes: 0,
    progress: 0,
    downloadedZipPath: '',
    error: '',
    checkedAt: 0,
    autoUpdate: options.autoUpdate !== false,
  };

  let checkingPromise = null;
  let downloadingPromise = null;

  function getState() {
    return { ...state };
  }

  function setState(patch) {
    Object.assign(state, patch);
    try {
      onStateChange?.(getState());
    } catch {}
  }

  function setAutoUpdate(enabled) {
    setState({ autoUpdate: Boolean(enabled) });
    return getState();
  }

  async function readJsonResponse(res, sourceName) {
    const text = await res.text();
    const trimmed = text.trim();
    if (!trimmed || trimmed.startsWith('<')) {
      throw new Error(`${sourceName} 返回了非 JSON 响应`);
    }
    try {
      return JSON.parse(trimmed);
    } catch {
      throw new Error(`${sourceName} 响应解析失败`);
    }
  }

  function resolveRelayBase() {
    const raw = String(getRelayBaseUrl?.() || '').trim().replace(/\/+$/, '');
    return isSafeUpdateUrl(raw) ? raw : '';
  }

  function resolveAssetUrls(asset, tag) {
    if (!asset || typeof asset !== 'object') return [];
    const relayBase = resolveRelayBase();
    const relayAssetUrl =
      relayBase && isSafeReleaseTag(tag) && isSafeReleaseAsset(asset.name)
        ? `${relayBase}/api/updates/download/${encodeURIComponent(tag)}/${encodeURIComponent(asset.name)}`
        : '';
    const extraMirrors = Array.isArray(asset.mirrors) ? asset.mirrors : [];
    const rawList = !customApiBase
      ? [relayAssetUrl, asset.url, asset.fallbackUrl, ...extraMirrors]
      : [asset.url, asset.fallbackUrl, ...extraMirrors, relayAssetUrl];
    const out = [];
    for (const candidate of rawList) {
      const clean = String(candidate || '').trim();
      if (clean && isSafeUpdateUrl(clean) && !out.includes(clean)) {
        out.push(clean);
      }
    }
    return out;
  }

  async function fetchViaRelay() {
    const relayBase = resolveRelayBase();
    if (!relayBase) {
      throw new Error('未配置中继更新服务器');
    }
    const res = await fetchImpl(`${relayBase}/api/updates/latest`, {
      headers: { 'user-agent': `RemoteDeck/${currentVersion}` },
      signal: AbortSignal.timeout(12000),
    });
    if (!res.ok) {
      throw new Error(`中继更新接口 HTTP ${res.status}`);
    }
    const raw = await readJsonResponse(res, '中继更新接口');
    const picked = pickReleaseAssets(raw, repo);
    if (picked && picked.version) {
      if (!picked.downloadPageUrl) picked.downloadPageUrl = `${relayBase}/download`;
      return picked;
    }
    throw new Error(raw?.error || '中继更新接口缺少版本号');
  }

  async function fetchViaReleaseCdn() {
    const res = await fetchImpl(
      `${releaseBaseUrl}/${repo}/releases/latest/download/hot-manifest.json`,
      {
        headers: { 'user-agent': `RemoteDeck/${currentVersion}` },
        signal: AbortSignal.timeout(8000),
      },
    );
    if (!res.ok) {
      throw new Error(`GitHub Release CDN HTTP ${res.status}`);
    }
    const picked = pickReleaseFromHotManifest(
      await readJsonResponse(res, 'GitHub Release CDN'),
      {},
      repo,
      releaseBaseUrl,
    );
    if (picked && picked.version) return picked;
    throw new Error('GitHub Release hot-manifest 缺少版本号');
  }

  async function fetchViaGitHubApi() {
    const headers = {
      'user-agent': `RemoteDeck/${currentVersion}`,
      accept: 'application/vnd.github+json',
    };
    const res = await fetchImpl(`${apiBaseUrl}/repos/${repo}/releases/latest`, {
      headers,
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) {
      throw new Error(`GitHub HTTP ${res.status}`);
    }
    const raw = await readJsonResponse(res, 'GitHub API');
    const picked = pickReleaseAssets(raw, repo);
    if (picked && picked.version) return picked;
    throw new Error('GitHub Release 响应缺少版本号');
  }

  async function fetchReleaseMetadata() {
    // Production mode checks domestic relay mirror first (zero VPN), then falls
    // back to GitHub Release CDN and GitHub API. Custom apiBaseUrl keeps
    // explicit GitHub-first ordering for deterministic unit tests.
    const strategies = !customApiBase
      ? [fetchViaRelay, fetchViaReleaseCdn, fetchViaGitHubApi]
      : [fetchViaGitHubApi, ...(customReleaseBase ? [fetchViaReleaseCdn] : []), fetchViaRelay];

    let primaryErr = null;
    for (const loadMeta of strategies) {
      try {
        return await loadMeta();
      } catch (err) {
        if (!primaryErr) primaryErr = err;
      }
    }

    throw primaryErr || new Error('无法连接更新服务器');
  }

  async function check({ silent = false, autoDownload = false } = {}) {
    if (checkingPromise) return await checkingPromise;
    if (state.status === 'downloading' || state.status === 'installing') {
      return getState();
    }

    checkingPromise = (async () => {
      const wasHotReady = state.status === 'hot-ready';
      setState({ status: wasHotReady ? 'hot-ready' : 'checking', error: '' });
      try {
        const picked = await fetchReleaseMetadata();
        const needChecksums = Boolean(
          picked.checksumsUrl &&
            isSafeUpdateUrl(picked.checksumsUrl) &&
            ((picked.windows && !picked.windows.sha256) || (picked.webHot && !picked.webHot.sha256)),
        );
        if (needChecksums) {
          try {
            const sumRes = await fetchImpl(picked.checksumsUrl, {
              headers: { 'user-agent': `RemoteDeck/${currentVersion}` },
              signal: AbortSignal.timeout(8000),
            });
            if (sumRes.ok) {
              const sums = parseSha256Sums(await sumRes.text());
              if (picked.windows?.name && !picked.windows.sha256 && sums[picked.windows.name]) {
                picked.windows.sha256 = sums[picked.windows.name];
              }
              if (picked.webHot?.name && !picked.webHot.sha256 && sums[picked.webHot.name]) {
                picked.webHot.sha256 = sums[picked.webHot.name];
              }
            }
          } catch {}
        }

        if (picked.hotManifestUrl && isSafeUpdateUrl(picked.hotManifestUrl) && !picked.hotManifest) {
          try {
            const hmRes = await fetchImpl(picked.hotManifestUrl, {
              headers: { 'user-agent': `RemoteDeck/${currentVersion}` },
              signal: AbortSignal.timeout(8000),
            });
            if (hmRes.ok) {
              picked.hotManifest = await readJsonResponse(hmRes, 'hot-manifest');
            }
          } catch {}
        }

        const effectiveCurrent =
          state.activeWebVersion && compareSemver(state.activeWebVersion, currentVersion) > 0
            ? state.activeWebVersion
            : currentVersion;
        const newer = compareSemver(picked.version, effectiveCurrent) > 0;
        const hotManifest = picked.hotManifest || null;
        const hotEligible = Boolean(
          canHotUpdate() &&
            picked.webHot?.url &&
            hotManifest?.minNativeVersion &&
            compareSemver(currentVersion, String(hotManifest.minNativeVersion)) >= 0,
        );
        const selectedMode = hotEligible ? 'hot' : 'full';
        const selectedAsset = hotEligible ? picked.webHot : picked.windows;
        const manifestName = hotEligible
          ? (hotManifest?.webHotAsset || hotManifest?.webHotAssetName)
          : (hotManifest?.windowsExeAsset || hotManifest?.windowsExeName);
        const manifestSha = hotEligible ? hotManifest?.webHotSha256 : hotManifest?.windowsExeSha256;
        if (
          selectedAsset &&
          !/^[a-f0-9]{64}$/i.test(String(selectedAsset.sha256 || '').trim()) &&
          /^[a-f0-9]{64}$/i.test(String(manifestSha || '').trim()) &&
          (!manifestName || !selectedAsset.name || String(manifestName).trim() === String(selectedAsset.name).trim())
        ) {
          selectedAsset.sha256 = String(manifestSha).trim().toLowerCase();
        }
        const resolvedUrls = resolveAssetUrls(selectedAsset, picked.tag || (picked.version ? `v${picked.version}` : ''));
        const primaryUrl = resolvedUrls[0] || '';

        if (!newer || !primaryUrl) {
          if (wasHotReady) {
            setState({
              status: 'hot-ready',
              error: '',
              checkedAt: Date.now(),
            });
            return getState();
          }
          setState({
            status: 'up-to-date',
            updateMode: selectedMode,
            latestVersion: picked.version || effectiveCurrent,
            releaseNotes: picked.notes || '',
            releaseUrl: picked.releaseUrl || `https://github.com/${repo}/releases`,
            downloadPageUrl: picked.downloadPageUrl || '',
            publishedAt: picked.publishedAt || '',
            assetName: selectedAsset?.name || '',
            assetSize: Number(selectedAsset?.size || 0),
            downloadUrl: primaryUrl,
            downloadUrls: resolvedUrls,
            sha256: selectedAsset?.sha256 || '',
            hotManifest,
            downloadedBytes: 0,
            totalBytes: 0,
            progress: 0,
            downloadedZipPath: '',
            error: '',
            checkedAt: Date.now(),
          });
          return getState();
        }

        if (!isSafeReleaseAsset(selectedAsset?.name)) {
          throw new Error('更新清单包含非法安装包文件名');
        }
        const zipPath = path.join(updateDir, selectedAsset.name);
        let alreadyReady = false;
        let existingSize = 0;
        if (selectedMode === 'full' && existsSync(zipPath) && /^[a-f0-9]{64}$/i.test(String(selectedAsset.sha256 || ''))) {
          try {
            const st = await fs.stat(zipPath);
            existingSize = st.size;
            const actual = await computeFileSha256(zipPath);
            alreadyReady = actual === selectedAsset.sha256.toLowerCase();
          } catch {
            alreadyReady = false;
          }
        }

        if (alreadyReady) {
          setState({
            status: 'ready',
            updateMode: 'full',
            latestVersion: picked.version,
            releaseNotes: picked.notes || '',
            releaseUrl: picked.releaseUrl || `https://github.com/${repo}/releases`,
            downloadPageUrl: picked.downloadPageUrl || '',
            publishedAt: picked.publishedAt || '',
            assetName: selectedAsset.name,
            assetSize: Number(selectedAsset.size || existingSize),
            downloadUrl: primaryUrl,
            downloadUrls: resolvedUrls,
            sha256: selectedAsset.sha256 || '',
            hotManifest,
            downloadedBytes: existingSize,
            totalBytes: existingSize,
            progress: 100,
            downloadedZipPath: zipPath,
            error: '',
            checkedAt: Date.now(),
          });
          return getState();
        }

        setState({
          status: 'available',
          updateMode: selectedMode,
          latestVersion: picked.version,
          releaseNotes: picked.notes || '',
          releaseUrl: picked.releaseUrl || `https://github.com/${repo}/releases`,
          downloadPageUrl: picked.downloadPageUrl || '',
          publishedAt: picked.publishedAt || '',
          assetName: selectedAsset.name,
          assetSize: Number(selectedAsset.size || 0),
          downloadUrl: primaryUrl,
          downloadUrls: resolvedUrls,
          sha256: selectedAsset.sha256 || '',
          hotManifest,
          downloadedBytes: 0,
          totalBytes: Number(selectedAsset.size || 0),
          progress: 0,
          downloadedZipPath: '',
          error: '',
          checkedAt: Date.now(),
        });

        if (autoDownload) {
          void download();
        }
        return getState();
      } catch (err) {
        const msg = err?.message || '检查更新失败';
        setState({
          status: wasHotReady
            ? 'hot-ready'
            : silent
              ? (state.downloadedZipPath ? 'ready' : 'idle')
              : 'error',
          error: silent ? '' : msg,
          checkedAt: Date.now(),
        });
        return getState();
      } finally {
        checkingPromise = null;
      }
    })();

    return await checkingPromise;
  }

  async function download() {
    if (downloadingPromise) return await downloadingPromise;
    const candidates = [];
    for (const u of [...(Array.isArray(state.downloadUrls) ? state.downloadUrls : []), state.downloadUrl]) {
      const clean = String(u || '').trim();
      if (clean && isSafeUpdateUrl(clean) && !candidates.includes(clean)) {
        candidates.push(clean);
      }
    }
    if (candidates.length === 0 || !state.assetName) {
      setState({ status: 'error', error: '暂无可下载的新版本' });
      return getState();
    }
    if (!isSafeReleaseAsset(state.assetName)) {
      setState({ status: 'error', error: '更新包文件名不合法' });
      return getState();
    }
    if (!/^[a-f0-9]{64}$/i.test(String(state.sha256 || ''))) {
      setState({ status: 'error', error: '缺少有效的安装包 SHA-256 校验值' });
      return getState();
    }
    if (state.status === 'ready' && state.downloadedZipPath && existsSync(state.downloadedZipPath)) {
      return getState();
    }
    if (state.status === 'hot-ready') {
      return getState();
    }

    downloadingPromise = (async () => {
      await fs.mkdir(updateDir, { recursive: true });
      const zipPath = path.join(updateDir, state.assetName);
      const partPath = `${zipPath}.part`;
      const metaPath = `${partPath}.meta.json`;
      const expectedSize = Number(state.assetSize || 0);

      async function removePartFiles() {
        await fs.rm(partPath, { force: true }).catch(() => {});
        await fs.rm(metaPath, { force: true }).catch(() => {});
      }

      async function readValidPartInfo() {
        try {
          const [st, rawMeta] = await Promise.all([fs.stat(partPath), fs.readFile(metaPath, 'utf8')]);
          const meta = JSON.parse(rawMeta);
          if (
            !st.isFile() ||
            meta?.assetName !== state.assetName ||
            meta?.version !== state.latestVersion ||
            String(meta?.sha256 || '').toLowerCase() !== String(state.sha256 || '').toLowerCase() ||
            st.size <= 0 ||
            (expectedSize > 0 && st.size > expectedSize)
          ) {
            return null;
          }
          return {
            offset: st.size,
            totalBytes: Number(meta.totalBytes || expectedSize || 0),
          };
        } catch {
          return null;
        }
      }

      async function writePartMeta(resolvedTotal) {
        try {
          await fs.writeFile(
            metaPath,
            JSON.stringify({
              assetName: state.assetName,
              version: state.latestVersion,
              sha256: String(state.sha256 || '').toLowerCase(),
              totalBytes: Number(resolvedTotal || expectedSize || 0),
            }),
            'utf8',
          );
        } catch {}
      }

      const existingPart = await readValidPartInfo();
      let downloadedBytes = existingPart ? existingPart.offset : 0;
      let totalBytes = existingPart && existingPart.totalBytes > 0 ? existingPart.totalBytes : expectedSize;
      if (!existingPart) {
        await removePartFiles();
      }

      let actualHash = '';
      let downloadSucceeded = false;

      if (existingPart && expectedSize > 0 && existingPart.offset === expectedSize) {
        try {
          const candidateHash = await computeFileSha256(partPath);
          if (candidateHash === state.sha256.toLowerCase()) {
            actualHash = candidateHash;
            await fs.rm(metaPath, { force: true }).catch(() => {});
            downloadSucceeded = true;
          } else {
            await removePartFiles();
            downloadedBytes = 0;
          }
        } catch {
          await removePartFiles();
          downloadedBytes = 0;
        }
      }

      const initialPct = totalBytes > 0 ? Math.min(99, Math.round((downloadedBytes / totalBytes) * 100)) : 0;
      setState({
        status: 'downloading',
        downloadedBytes,
        totalBytes,
        progress: initialPct,
        downloadedZipPath: '',
        error: '',
      });

      async function downloadAttempt(url, offset) {
        const ac = new AbortController();
        let idleTimer = null;
        const resetIdleTimer = () => {
          if (idleTimer) clearTimeout(idleTimer);
          idleTimer = setTimeout(() => {
            ac.abort(new Error('下载连接超时'));
          }, downloadIdleTimeoutMs);
        };
        resetIdleTimer();

        try {
          const reqHeaders = { 'user-agent': `RemoteDeck/${currentVersion}` };
          if (offset > 0) {
            reqHeaders.range = `bytes=${offset}-`;
          }
          const res = await fetchImpl(url, {
            headers: reqHeaders,
            redirect: 'follow',
            signal: ac.signal,
          });
          resetIdleTimer();

          if (res.status === 416) {
            const cr = String(res.headers?.get?.('content-range') || '');
            const m = cr.match(/bytes\s+\*\/(\d+)/i);
            const rangeTotal = m ? Number(m[1]) : 0;
            if (
              offset > 0 &&
              ((rangeTotal > 0 && offset === rangeTotal) || (expectedSize > 0 && offset === expectedSize))
            ) {
              downloadedBytes = offset;
              totalBytes = rangeTotal || expectedSize;
              return;
            }
            await removePartFiles();
            const rangeErr = new Error('断点信息已失效，正在重新下载');
            rangeErr.resetOffset = true;
            throw rangeErr;
          }

          if (res.status === 403 || res.status === 404 || res.status === 410) {
            const fatalErr = new Error(`下载失败 (HTTP ${res.status})`);
            fatalErr.fatalForCandidate = true;
            throw fatalErr;
          }
          if (!res.ok || !res.body) {
            const httpErr = new Error(`下载失败 (HTTP ${res.status})`);
            httpErr.httpStatus = res.status;
            throw httpErr;
          }
          const ct = String(res.headers?.get?.('content-type') || '');
          if (/^text\/html/i.test(ct)) {
            const htmlErr = new Error('下载源返回了非安装包响应');
            htmlErr.fatalForCandidate = true;
            throw htmlErr;
          }

          const headerLen = Number(res.headers?.get?.('content-length') || 0);
          let writePos = 0;
          let resolvedTotal = totalBytes;
          let openFlags = 'w';

          if (offset > 0 && res.status === 206) {
            const cr = String(res.headers?.get?.('content-range') || '');
            const m = cr.match(/^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i);
            const rangeStart = m ? Number(m[1]) : -1;
            const rangeTotal = m && m[3] !== '*' ? Number(m[3]) : 0;
            if (!m || rangeStart !== offset) {
              await removePartFiles();
              const mismatchErr = new Error('服务端断点范围不匹配，正在重新下载');
              mismatchErr.resetOffset = true;
              throw mismatchErr;
            }
            resolvedTotal = rangeTotal > 0 ? rangeTotal : headerLen > 0 ? offset + headerLen : expectedSize;
            writePos = offset;
            openFlags = 'r+';
          } else {
            resolvedTotal = headerLen > 0 ? headerLen : expectedSize;
            writePos = 0;
            openFlags = 'w';
            if (offset > 0) {
              await removePartFiles();
            }
          }

          await writePartMeta(resolvedTotal);
          downloadedBytes = writePos;
          totalBytes = resolvedTotal;
          let lastEmitAt = Date.now();

          const fh = await fs.open(partPath, openFlags);
          try {
            for await (const rawChunk of res.body) {
              resetIdleTimer();
              const buf = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
              if (buf.length > 0) {
                await fh.write(buf, 0, buf.length, downloadedBytes);
                downloadedBytes += buf.length;
              }
              const now = Date.now();
              if (now - lastEmitAt >= 150) {
                lastEmitAt = now;
                const pct = totalBytes > 0 ? Math.min(99, Math.round((downloadedBytes / totalBytes) * 100)) : 0;
                setState({
                  status: 'downloading',
                  downloadedBytes,
                  totalBytes,
                  progress: pct,
                });
              }
            }
          } finally {
            await fh.close();
          }

          if (totalBytes > 0 && downloadedBytes < totalBytes) {
            throw new Error(`下载连接中断 (${downloadedBytes}/${totalBytes})`);
          }
        } finally {
          if (idleTimer) clearTimeout(idleTimer);
        }
      }

      try {
        let lastErr = null;

        for (let idx = 0; !downloadSucceeded && idx < candidates.length; idx += 1) {
          const url = candidates[idx];
          for (let attempt = 0; attempt < downloadMaxRetries; attempt += 1) {
            const saved = await readValidPartInfo();
            const currentOffset = saved ? saved.offset : 0;
            downloadedBytes = currentOffset;
            if (saved?.totalBytes > 0) {
              totalBytes = saved.totalBytes;
            }

            try {
              await downloadAttempt(url, currentOffset);
              actualHash = await computeFileSha256(partPath);
              if (actualHash !== state.sha256.toLowerCase()) {
                await removePartFiles();
                const shaErr = new Error('安装包 SHA-256 校验失败，请重试');
                shaErr.fatalForCandidate = true;
                shaErr.shaMismatch = true;
                throw shaErr;
              }

              await fs.rm(metaPath, { force: true }).catch(() => {});
              downloadSucceeded = true;
              break;
            } catch (attemptErr) {
              lastErr = attemptErr;
              if (attemptErr?.shaMismatch) {
                downloadedBytes = 0;
              } else {
                const post = await readValidPartInfo();
                downloadedBytes = post ? post.offset : 0;
                if (post?.totalBytes > 0) totalBytes = post.totalBytes;
              }
              const pct = totalBytes > 0 ? Math.min(99, Math.round((downloadedBytes / totalBytes) * 100)) : 0;
              setState({ status: 'downloading', downloadedBytes, totalBytes, progress: pct });

              if (
                attemptErr?.fatalForCandidate ||
                (attemptErr?.httpStatus >= 500 && currentOffset === 0 && idx + 1 < candidates.length)
              ) {
                break;
              }
              if (attempt + 1 < downloadMaxRetries) {
                const delay = Math.min(5000, downloadRetryDelayMs * (attempt + 1));
                if (delay > 0) {
                  await new Promise((resolve) => setTimeout(resolve, delay));
                }
              }
            }
          }
        }

        if (!downloadSucceeded) {
          throw lastErr || new Error('下载更新失败');
        }

        await fs.rm(zipPath, { force: true }).catch(() => {});
        await fs.rename(partPath, zipPath);

        if (state.updateMode === 'hot') {
          const safeVer = state.latestVersion.replace(/[^0-9A-Za-z._-]/g, '') || 'hot';
          const hotTargetDir = path.join(hotWebRoot, `v${safeVer}`);
          await fs.rm(hotTargetDir, { recursive: true, force: true }).catch(() => {});
          await fs.mkdir(hotTargetDir, { recursive: true });
          await extractZipArchive(zipPath, hotTargetDir);
          if (!existsSync(path.join(hotTargetDir, 'index.html')) || !existsSync(path.join(hotTargetDir, 'app.js'))) {
            await fs.rm(hotTargetDir, { recursive: true, force: true }).catch(() => {});
            throw new Error('热更新包缺少必要的静态资源文件');
          }
          try {
            await onHotWebApplied?.({ dir: hotTargetDir, version: state.latestVersion });
          } catch (applyErr) {
            await fs.rm(hotTargetDir, { recursive: true, force: true }).catch(() => {});
            throw applyErr;
          }
          await fs.writeFile(
            path.join(hotWebRoot, 'active.json'),
            JSON.stringify(
              {
                version: state.latestVersion,
                minNativeVersion: String(state.hotManifest?.minNativeVersion || currentVersion),
                dir: hotTargetDir,
                appliedAt: Date.now(),
              },
              null,
              2,
            ),
            'utf8',
          );
          await fs.rm(zipPath, { force: true }).catch(() => {});
          setState({
            status: 'hot-ready',
            activeWebVersion: state.latestVersion,
            downloadedBytes,
            totalBytes: totalBytes || downloadedBytes,
            progress: 100,
            downloadedZipPath: '',
            sha256: state.sha256 || actualHash,
            error: '',
          });
          return getState();
        }

        setState({
          status: 'ready',
          downloadedBytes,
          totalBytes: totalBytes || downloadedBytes,
          progress: 100,
          downloadedZipPath: zipPath,
          sha256: state.sha256 || actualHash,
          error: '',
        });
        return getState();
      } catch (err) {
        if (err?.shaMismatch) {
          await removePartFiles();
          downloadedBytes = 0;
        }
        const saved = err?.shaMismatch ? null : await readValidPartInfo();
        const savedBytes = saved ? saved.offset : 0;
        const savedTotal = saved?.totalBytes > 0 ? saved.totalBytes : totalBytes;
        const savedPct = savedTotal > 0 ? Math.min(99, Math.round((savedBytes / savedTotal) * 100)) : 0;
        setState({
          status: 'error',
          error: err?.message || '下载更新失败',
          downloadedBytes: savedBytes,
          totalBytes: savedTotal,
          progress: savedPct,
          downloadedZipPath: '',
        });
        return getState();
      } finally {
        downloadingPromise = null;
      }
    })();

    return await downloadingPromise;
  }

  async function installAndRestart() {
    if (state.status === 'hot-ready') {
      await onReloadForHotUpdate?.();
      setState({
        status: 'up-to-date',
        progress: 100,
        error: '',
      });
      return { ok: true, hotReloaded: true };
    }
    if (process.platform !== 'win32') {
      return {
        ok: false,
        ...(isPackaged ? {} : { devMode: true }),
        error: '当前平台暂不支持自动安装',
      };
    }
    if (state.status !== 'ready' || !state.downloadedZipPath || !existsSync(state.downloadedZipPath)) {
      return { ok: false, error: '更新包尚未准备就绪' };
    }
    if (!isPackaged) {
      return {
        ok: false,
        devMode: true,
        zipPath: state.downloadedZipPath,
        error: '当前为源码开发模式，已下载安装包，请通过打包版运行自动升级',
      };
    }

    if (/\.exe$/i.test(state.downloadedZipPath)) {
      setState({ status: 'installing', error: '' });
      try {
        spawn(state.downloadedZipPath, ['/S', '--wait-pid', String(process.pid)], {
          detached: true,
          stdio: 'ignore',
          windowsHide: true,
        }).unref();
        await onBeforeQuitForUpdate?.();
        return { ok: true };
      } catch (err) {
        const msg = err?.message || '启动单文件升级程序失败';
        setState({ status: 'error', error: msg });
        return { ok: false, error: msg };
      }
    }

    const safeVer = state.latestVersion.replace(/[^0-9A-Za-z._-]/g, '') || 'latest';
    const stageDir = path.join(updateDir, `stage-${safeVer}`);
    const logPath = path.join(updateDir, 'last-update.log');
    setState({ status: 'installing', error: '' });

    try {
      await fs.rm(stageDir, { recursive: true, force: true }).catch(() => {});
      await fs.mkdir(stageDir, { recursive: true });
      await execFileAsync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-WindowStyle',
          'Hidden',
          '-Command',
          `Expand-Archive -LiteralPath '${psSingleQuote(state.downloadedZipPath)}' -DestinationPath '${psSingleQuote(stageDir)}' -Force`,
        ],
        { windowsHide: true, timeout: 120000 },
      );

      const nestedPayload = path.join(stageDir, 'payload');
      const payloadDir = existsSync(path.join(nestedPayload, 'RemoteDeck.exe'))
        ? nestedPayload
        : existsSync(path.join(stageDir, 'RemoteDeck.exe'))
          ? stageDir
          : '';
      if (!payloadDir) {
        throw new Error('解压后的更新包缺少 RemoteDeck.exe');
      }

      const psPath = path.join(updateDir, `apply-update-${safeVer}.ps1`);
      const psScript = buildApplyUpdatePs1({
        version: safeVer,
        stageDir,
        payloadDir,
        zipPath: state.downloadedZipPath,
        parentPid: process.pid,
        logPath,
      });
      await fs.writeFile(psPath, `\ufeff${psScript}`, 'utf8');

      spawn(
        'powershell.exe',
        ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', psPath],
        { detached: true, stdio: 'ignore', windowsHide: true },
      ).unref();

      await onBeforeQuitForUpdate?.();
      return { ok: true };
    } catch (err) {
      const msg = err?.message || '启动升级安装失败';
      setState({ status: 'error', error: msg });
      return { ok: false, error: msg };
    }
  }

  function clearActiveWebVersion() {
    setState({
      activeWebVersion: currentVersion,
      ...(state.status === 'hot-ready' ? { status: 'idle', progress: 0 } : {}),
    });
  }

  return {
    getState,
    setAutoUpdate,
    clearActiveWebVersion,
    check,
    download,
    installAndRestart,
  };
}
