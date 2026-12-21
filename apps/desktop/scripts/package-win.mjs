import fs from 'node:fs/promises';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../../..');
const electronDist = path.join(repoRoot, 'node_modules/electron/dist');
const customOutput = process.argv[2];
const outDir = customOutput ? path.resolve(customOutput) : path.join(repoRoot, 'dist/RemoteDeck-win32-x64');
const appDir = path.join(outDir, 'resources/app');
const appVersion = JSON.parse(readFileSync(path.join(repoRoot, 'package.json'), 'utf8')).version || '0.0.0';

if (!existsSync(electronDist)) {
  throw new Error(`Electron dist not found at ${electronDist}`);
}

const nativeExe = path.join(repoRoot, 'packages/host-agent/bin/remote-native.exe');
if (!existsSync(nativeExe)) {
  throw new Error(`Native helper missing at ${nativeExe}. Run "npm run build:native" first.`);
}

const webDist = path.join(repoRoot, 'apps/web/dist');
if (!existsSync(path.join(webDist, 'index.html'))) {
  throw new Error(`Web dist missing at ${webDist}. Run "npm run build" first.`);
}

console.log(`Packaging RemoteDeck -> ${outDir}`);
await fs.rm(outDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
await fs.mkdir(outDir, { recursive: true });

// 1. Copy Electron runtime and rename electron.exe -> RemoteDeck.exe
await fs.cp(electronDist, outDir, { recursive: true });
await fs.rename(path.join(outDir, 'electron.exe'), path.join(outDir, 'RemoteDeck.exe'));
if (process.platform === 'win32') {
  execFileSync(
    'go',
    [
      'run',
      '.',
      '-exe', path.join(outDir, 'RemoteDeck.exe'),
      '-ico', path.join(repoRoot, 'apps/desktop/assets/remotedeck.ico'),
      '-product', 'RemoteDeck',
      '-description', 'RemoteDeck',
      '-company', 'RemoteDeck',
      '-original', 'RemoteDeck.exe',
      '-version', appVersion,
    ],
    {
      cwd: path.join(repoRoot, 'apps/desktop/scripts/patch-win-exe'),
      stdio: 'inherit',
    },
  );
}
await fs.rm(path.join(outDir, 'resources/default_app.asar'), { force: true });
await fs.rm(path.join(outDir, 'LICENSES.chromium.html'), { force: true });

// Keep only Simplified Chinese and English Chromium locale paks (drops ~47 MB across 53 unused locales).
const localesDir = path.join(outDir, 'locales');
if (existsSync(localesDir)) {
  const keepLocales = new Set(['zh-CN.pak', 'en-US.pak']);
  for (const name of await fs.readdir(localesDir)) {
    if (!keepLocales.has(name)) {
      await fs.rm(path.join(localesDir, name), { force: true });
    }
  }
}

// 2. Populate resources/app
await fs.mkdir(appDir, { recursive: true });
await fs.writeFile(
  path.join(appDir, 'package.json'),
  JSON.stringify(
    {
      name: 'remote-deck-desktop',
      version: appVersion,
      private: true,
      type: 'module',
      main: 'apps/desktop/src/main.mjs',
    },
    null,
    2,
  ),
  'utf8',
);

await fs.cp(path.join(repoRoot, 'apps/desktop/src'), path.join(appDir, 'apps/desktop/src'), { recursive: true });
await fs.cp(path.join(repoRoot, 'apps/desktop/assets'), path.join(appDir, 'apps/desktop/assets'), { recursive: true });
await fs.cp(webDist, path.join(appDir, 'apps/web/dist'), { recursive: true });

// Copy workspace packages into node_modules/@remote-deck/* (physical copies, no symlinks)
const sharedDest = path.join(appDir, 'node_modules/@remote-deck/shared');
await fs.mkdir(sharedDest, { recursive: true });
await fs.cp(path.join(repoRoot, 'packages/shared/package.json'), path.join(sharedDest, 'package.json'));
await fs.cp(path.join(repoRoot, 'packages/shared/src'), path.join(sharedDest, 'src'), { recursive: true });

const agentDest = path.join(appDir, 'node_modules/@remote-deck/host-agent');
await fs.mkdir(agentDest, { recursive: true });
await fs.cp(path.join(repoRoot, 'packages/host-agent/package.json'), path.join(agentDest, 'package.json'));
await fs.cp(path.join(repoRoot, 'packages/host-agent/src'), path.join(agentDest, 'src'), { recursive: true });
await fs.cp(path.join(repoRoot, 'packages/host-agent/bin'), path.join(agentDest, 'bin'), { recursive: true });

// Do not bundle 53 MB cloudflared.exe by default (tunnel.mjs downloads it on demand when enabled).
if (process.env.REMOTEDECK_BUNDLE_CLOUDFLARED === '1') {
  const localCloudflared = path.join(
    process.env.LOCALAPPDATA || '',
    'remote-deck',
    'bin',
    'cloudflared.exe',
  );
  const bundledCloudflared = path.join(agentDest, 'bin', 'cloudflared.exe');
  if (!existsSync(bundledCloudflared) && localCloudflared && existsSync(localCloudflared)) {
    await fs.cp(localCloudflared, bundledCloudflared);
    console.log('Bundled cached cloudflared.exe into packaged bin/');
  }
} else {
  await fs.rm(path.join(agentDest, 'bin', 'cloudflared.exe'), { force: true });
}

// 3. Copy runtime dependency closure (ws, werift, etc.) from root node_modules
const rootNodeModules = path.join(repoRoot, 'node_modules');
const appNodeModules = path.join(appDir, 'node_modules');
const visited = new Set();

async function copyPackageClosure(pkgName) {
  if (visited.has(pkgName) || pkgName.startsWith('@remote-deck/')) return;
  visited.add(pkgName);

  const srcPkgDir = path.join(rootNodeModules, pkgName);
  if (!existsSync(srcPkgDir)) return;

  const dstPkgDir = path.join(appNodeModules, pkgName);
  await fs.mkdir(path.dirname(dstPkgDir), { recursive: true });
  await fs.cp(srcPkgDir, dstPkgDir, { recursive: true, dereference: true });

  try {
    const pkgJson = JSON.parse(await fs.readFile(path.join(srcPkgDir, 'package.json'), 'utf8'));
    const deps = Object.keys(pkgJson.dependencies || {});
    for (const dep of deps) {
      await copyPackageClosure(dep);
    }
  } catch {}
}

const agentPkg = JSON.parse(await fs.readFile(path.join(repoRoot, 'packages/host-agent/package.json'), 'utf8'));
for (const dep of Object.keys(agentPkg.dependencies || {})) {
  await copyPackageClosure(dep);
}

// Prune non-runtime dev files (.d.ts, .map, .ts sources, docs, @types) inside third-party node_modules.
await fs.rm(path.join(appNodeModules, '@types'), { recursive: true, force: true });
async function pruneDevFiles(dir) {
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (dir === appNodeModules && entry.name === '@remote-deck') continue;
      await pruneDevFiles(full);
      continue;
    }
    if (!entry.isFile()) continue;
    if (/\.(map|tsbuildinfo|md|markdown)$/i.test(entry.name) || /\.d\.[cm]?ts$/i.test(entry.name) || /\.ts$/i.test(entry.name)) {
      await fs.rm(full, { force: true });
    }
  }
}
await pruneDevFiles(appNodeModules);

console.log(`Packaged ${visited.size} runtime npm modules + RemoteDeck.exe`);

// DOS/ZIP timestamps cannot represent dates before 1980-01-01 (and Electron dist
// ships files with 1980-01-01T00:00:00Z which shifts to 1979-12-31 in GMT+8/+X).
const minZipTime = Date.UTC(1980, 0, 2);
const maxZipTime = Date.UTC(2099, 11, 31);
const clampTime = new Date();
async function normalizeOutTimestamps(dir) {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await normalizeOutTimestamps(full);
    } else if (entry.isFile()) {
      try {
        const st = await fs.stat(full);
        if (st.mtimeMs < minZipTime || st.mtimeMs > maxZipTime) {
          await fs.utimes(full, clampTime, clampTime);
        }
      } catch {}
    }
  }
}
await normalizeOutTimestamps(outDir);

// Keep the Windows guardian service pointed at the build we just wrote. It
// otherwise keeps relaunching a stale copy from whatever path it was installed
// with, which looks like "the new icon / UI never showed up". The installed
// copy under %LOCALAPPDATA% wins when present, because that is what the Start
// Menu shortcut and the uninstaller use.
if (process.argv.includes('--update-local-service')) {
try {
  const progData = process.env.ProgramData || 'C:\\ProgramData';
  const svcConfigPath = [
    path.join(progData, 'RemoteDeck', 'service', 'svc-config.json'),
    path.join(progData, 'RemoteDeck', 'svc-config.json'),
  ].find((p) => existsSync(p));
  if (svcConfigPath) {
    const raw = readFileSync(svcConfigPath, 'utf8').replace(/^\uFEFF/, '');
    const svcConfig = JSON.parse(raw);
    const exePath = path.join(outDir, 'RemoteDeck.exe');
    const versionedPath = path.join(process.env.LOCALAPPDATA || '', 'Programs', `RemoteDeck-${appVersion}`, 'RemoteDeck.exe');
    const legacyInstalledPath = path.join(process.env.LOCALAPPDATA || '', 'Programs', 'RemoteDeck', 'RemoteDeck.exe');
    const desired = process.env.LOCALAPPDATA && existsSync(versionedPath)
      ? versionedPath
      : process.env.LOCALAPPDATA && existsSync(legacyInstalledPath)
        ? legacyInstalledPath
        : exePath;
    if (svcConfig.appPath !== desired) {
      svcConfig.appPath = desired;
      writeFileSync(svcConfigPath, JSON.stringify(svcConfig, null, 2), 'utf8');
      console.log(`Guardian service now launches: ${desired}`);
    }
  }
} catch (err) {
  console.log(`Guardian config not updated: ${err.message}`);
}
}

console.log(`Done: ${path.join(outDir, 'RemoteDeck.exe')}`);
