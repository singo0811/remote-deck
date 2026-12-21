/**
 * Unified release helper for RemoteDeck (bump versions, build Win + Harmony artifacts, compute SHA-256, publish GitHub Release).
 *
 * Usage:
 *   node scripts/release.mjs --bump 1.2.0
 *   node scripts/release.mjs --build
 *   node scripts/release.mjs --publish [--notes "..."] [--notes-file path]
 */
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_RELAY_URL } from '../packages/shared/src/relay-config.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const GITHUB_REPO = 'singo0811/remote-deck';

const PACKAGE_JSON_PATHS = [
  'package.json',
  'apps/desktop/package.json',
  'apps/mobile/package.json',
  'apps/web/package.json',
  'packages/cli/package.json',
  'packages/host-agent/package.json',
  'packages/mcp-server/package.json',
  'packages/relay-server/package.json',
  'packages/shared/package.json',
];

function parseArgs(argv) {
  const opts = {
    bump: '',
    minNative: '',
    build: false,
    publish: false,
    syncRelay: false,
    allowUnsignedHap: false,
    notes: '',
    notesFile: '',
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--bump' && argv[i + 1]) {
      opts.bump = argv[++i];
    } else if (a.startsWith('--bump=')) {
      opts.bump = a.slice('--bump='.length);
    } else if (a === '--min-native' && argv[i + 1]) {
      opts.minNative = argv[++i];
    } else if (a.startsWith('--min-native=')) {
      opts.minNative = a.slice('--min-native='.length);
    } else if (a === '--build') {
      opts.build = true;
    } else if (a === '--publish') {
      opts.publish = true;
    } else if (a === '--sync-relay') {
      opts.syncRelay = true;
    } else if (a === '--allow-unsigned-hap') {
      opts.allowUnsignedHap = true;
    } else if (a === '--notes' && argv[i + 1]) {
      opts.notes = argv[++i];
    } else if (a.startsWith('--notes=')) {
      opts.notes = a.slice('--notes='.length);
    } else if (a === '--notes-file' && argv[i + 1]) {
      opts.notesFile = argv[++i];
    } else if (a.startsWith('--notes-file=')) {
      opts.notesFile = a.slice('--notes-file='.length);
    }
  }
  return opts;
}

function runCmd(cmd, args, cwd = repoRoot) {
  console.log(`\n> ${cmd} ${args.join(' ')}`);
  const isWin = process.platform === 'win32';
  const needShell = isWin && /\.(cmd|bat)$/i.test(cmd) || (isWin && cmd.toLowerCase() === 'npm');
  const res = needShell
    ? spawnSync('cmd.exe', ['/d', '/s', '/c', cmd, ...args], { cwd, stdio: 'inherit' })
    : spawnSync(cmd, args, { cwd, stdio: 'inherit' });
  if (res.status !== 0) {
    throw new Error(`Command failed (${res.status}): ${cmd} ${args.join(' ')}`);
  }
}

async function readVersion() {
  const pkg = JSON.parse(await fs.readFile(path.join(repoRoot, 'package.json'), 'utf8'));
  return String(pkg.version || '1.0.0').trim();
}

export function computeHarmonyVersionCode(semver) {
  const m = semver.match(/^(\d+)\.(\d+)\.(\d+)$/);
  if (!m) {
    throw new Error(`Invalid semver "${semver}". Expected x.y.z (e.g. 1.2.0)`);
  }
  const major = Number(m[1]);
  const minor = Number(m[2]);
  const patch = Number(m[3]);
  return major * 1000000 + minor * 1000 + patch;
}

export function computeMobileVersionCode(semver) {
  const m = semver.match(/^(\d+)\.(\d+)\.(\d+)$/);
  if (!m) {
    throw new Error(`Invalid semver "${semver}". Expected x.y.z (e.g. 1.2.0)`);
  }
  const major = Number(m[1]);
  const minor = Number(m[2]);
  const patch = Number(m[3]);
  return major * 10000 + minor * 100 + patch;
}

async function bumpVersions(nextVersion) {
  const versionCode = computeHarmonyVersionCode(nextVersion);
  const mobileCode = computeMobileVersionCode(nextVersion);

  for (const rel of PACKAGE_JSON_PATHS) {
    const abs = path.join(repoRoot, rel);
    const raw = await fs.readFile(abs, 'utf8');
    const json = JSON.parse(raw);
    json.version = nextVersion;
    await fs.writeFile(abs, `${JSON.stringify(json, null, 2)}\n`, 'utf8');
    console.log(`Updated ${rel} -> ${nextVersion}`);
  }

  const appJson5Path = path.join(repoRoot, 'apps/harmony/AppScope/app.json5');
  const appJson5 = JSON.parse(await fs.readFile(appJson5Path, 'utf8'));
  appJson5.app.versionName = nextVersion;
  appJson5.app.versionCode = versionCode;
  await fs.writeFile(appJson5Path, `${JSON.stringify(appJson5, null, 2)}\n`, 'utf8');
  console.log(`Updated apps/harmony/AppScope/app.json5 -> versionName=${nextVersion}, versionCode=${versionCode}`);

  const updaterEtsPath = path.join(repoRoot, 'apps/harmony/entry/src/main/ets/protocol/Updater.ets');
  if (existsSync(updaterEtsPath)) {
    const etsRaw = await fs.readFile(updaterEtsPath, 'utf8');
    const updated = etsRaw.replace(
      /export const CURRENT_VERSION: string = '[^']*';/,
      `export const CURRENT_VERSION: string = '${nextVersion}';`,
    );
    await fs.writeFile(updaterEtsPath, updated, 'utf8');
    console.log(`Updated apps/harmony/entry/src/main/ets/protocol/Updater.ets -> ${nextVersion}`);
  }

  const gradlePath = path.join(repoRoot, 'apps/mobile/android/app/build.gradle');
  if (existsSync(gradlePath)) {
    const gradleRaw = await fs.readFile(gradlePath, 'utf8');
    const updatedGradle = gradleRaw
      .replace(/versionCode\s+\d+/, `versionCode ${mobileCode}`)
      .replace(/versionName\s+"[^"]+"/, `versionName "${nextVersion}"`);
    await fs.writeFile(gradlePath, updatedGradle, 'utf8');
    console.log(`Updated apps/mobile/android/app/build.gradle -> versionName=${nextVersion}, versionCode=${mobileCode}`);
  }

  const iosPlistPath = path.join(repoRoot, 'apps/mobile/ios/App/App/Info.plist');
  if (existsSync(iosPlistPath)) {
    const plistRaw = await fs.readFile(iosPlistPath, 'utf8');
    const updatedPlist = plistRaw
      .replace(/(<key>CFBundleShortVersionString<\/key>\s*<string>)[^<]*(<\/string>)/, `$1${nextVersion}$2`)
      .replace(/(<key>CFBundleVersion<\/key>\s*<string>)[^<]*(<\/string>)/, `$1${mobileCode}$2`);
    await fs.writeFile(iosPlistPath, updatedPlist, 'utf8');
    console.log(`Updated apps/mobile/ios/App/App/Info.plist -> ${nextVersion} (${mobileCode})`);
  }

  const pbxprojPath = path.join(repoRoot, 'apps/mobile/ios/App/App.xcodeproj/project.pbxproj');
  if (existsSync(pbxprojPath)) {
    const pbxRaw = await fs.readFile(pbxprojPath, 'utf8');
    const updatedPbx = pbxRaw
      .replace(/CURRENT_PROJECT_VERSION\s*=\s*\d+;/g, `CURRENT_PROJECT_VERSION = ${mobileCode};`)
      .replace(/MARKETING_VERSION\s*=\s*[^;]+;/g, `MARKETING_VERSION = ${nextVersion};`);
    await fs.writeFile(pbxprojPath, updatedPbx, 'utf8');
    console.log(`Updated apps/mobile/ios/App/App.xcodeproj/project.pbxproj -> ${nextVersion} (${mobileCode})`);
  }

  const cargoTomlPath = path.join(repoRoot, 'Cargo.toml');
  if (existsSync(cargoTomlPath)) {
    const cargoRaw = await fs.readFile(cargoTomlPath, 'utf8');
    const updatedCargo = cargoRaw.replace(
      /(\[workspace\.package\][\s\S]*?\bversion\s*=\s*")[^"]+(")/,
      `$1${nextVersion}$2`,
    );
    await fs.writeFile(cargoTomlPath, updatedCargo, 'utf8');
    console.log(`Updated Cargo.toml workspace.package.version -> ${nextVersion}`);
  }
}

async function sha256File(filePath) {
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

async function buildArtifacts(version, { allowUnsignedHap = false, minNative = '', notes = '', notesFile = '' } = {}) {
  const installersDir = path.join(repoRoot, 'dist/installers');
  await fs.mkdir(installersDir, { recursive: true });

  runCmd('npm', ['run', 'build:native']);
  runCmd('npm', ['run', 'build']);
  if (existsSync(path.join(repoRoot, 'apps/mobile/package.json'))) {
    runCmd('npm', ['--prefix', 'apps/mobile', 'run', 'sync']);
  }

  const defaultWinDir = path.join(repoRoot, 'dist/RemoteDeck-win32-x64');
  let portableDir = defaultWinDir;
  let cleanupStageDir = false;
  if (existsSync(defaultWinDir)) {
    const probeDir = path.join(repoRoot, `dist/.RemoteDeck-probe-${process.pid}`);
    try {
      await fs.rename(defaultWinDir, probeDir);
      await fs.rename(probeDir, defaultWinDir);
    } catch {
      portableDir = path.join(repoRoot, `dist/RemoteDeck-win32-x64-stage-${process.pid}`);
      cleanupStageDir = true;
      console.warn(`WARNING: ${defaultWinDir} is in use; building cleanly via staging dir ${portableDir}`);
    }
  }

  const setupZip = path.join(installersDir, `RemoteDeck-${version}-Setup-win-x64.zip`);
  const setupExe = path.join(installersDir, `RemoteDeck-${version}-Setup-win-x64.exe`);
  const portableZip = path.join(installersDir, `RemoteDeck-${version}-win-x64.zip`);

  try {
    runCmd('node', ['apps/desktop/scripts/package-win.mjs', ...(cleanupStageDir ? [portableDir] : [])]);
    runCmd('node', ['apps/desktop/scripts/make-installer.mjs', ...(cleanupStageDir ? [portableDir] : [])]);

    if (!existsSync(setupZip)) {
      throw new Error(`Expected setup archive missing at ${setupZip}`);
    }
    if (!existsSync(setupExe)) {
      throw new Error(`Expected setup installer missing at ${setupExe}`);
    }

    await fs.rm(portableZip, { force: true });
    execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-Command',
        `$ErrorActionPreference = 'Stop'; Compress-Archive -Path '${portableDir}\\*' -DestinationPath '${portableZip}' -CompressionLevel Optimal`,
      ],
      { stdio: 'inherit' },
    );
    if (!existsSync(portableZip)) {
      throw new Error(`Expected portable archive missing at ${portableZip}`);
    }
  } finally {
    if (cleanupStageDir) {
      await fs.rm(portableDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  const webDistDir = path.join(repoRoot, 'apps/web/dist');
  const webHotName = `RemoteDeck-${version}-web-hot.zip`;
  const webHotZip = path.join(installersDir, webHotName);
  await fs.rm(webHotZip, { force: true });
  execFileSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-Command',
      `$ErrorActionPreference = 'Stop'; $min = [DateTime]'1980-01-02'; $now = Get-Date; Get-ChildItem -LiteralPath '${webDistDir}' -Recurse -File | Where-Object { $_.LastWriteTimeUtc -lt $min } | ForEach-Object { $_.LastWriteTimeUtc = $now }; Compress-Archive -Path '${webDistDir}\\*' -DestinationPath '${webHotZip}' -CompressionLevel Optimal`,
    ],
    { stdio: 'inherit' },
  );
  if (!existsSync(webHotZip)) {
    throw new Error(`Expected web hot-update archive missing at ${webHotZip}`);
  }
  const webHotSha256 = await sha256File(webHotZip);

  const signedHap = path.join(repoRoot, 'dist/RemoteDeck-harmony/RemoteDeck-entry-default-signed.hap');
  const unsignedHap = path.join(repoRoot, 'dist/RemoteDeck-harmony/RemoteDeck-entry-default-unsigned.hap');
  const hapOut = path.join(installersDir, `RemoteDeck-${version}-harmony.hap`);

  if (allowUnsignedHap) {
    runCmd('node', ['apps/harmony/scripts/build-hap.mjs', '--unsigned']);
    if (!existsSync(unsignedHap)) {
      throw new Error(`Unsigned HarmonyOS HAP missing at ${unsignedHap}`);
    }
    await fs.copyFile(unsignedHap, hapOut);
    console.warn(`WARNING: Built and copied unsigned HarmonyOS HAP (--allow-unsigned-hap) -> ${hapOut}`);
  } else {
    await fs.rm(signedHap, { force: true });
    runCmd('node', ['apps/harmony/scripts/build-hap.mjs']);
    if (existsSync(signedHap)) {
      await fs.copyFile(signedHap, hapOut);
      console.log(`Copied signed HarmonyOS HAP -> ${hapOut}`);
    } else {
      throw new Error(`Signed HarmonyOS HAP missing at ${signedHap}. Configure signing in DevEco Studio or pass --allow-unsigned-hap.`);
    }
  }

  const setupExeName = `RemoteDeck-${version}-Setup-win-x64.exe`;
  const setupExePath = path.join(installersDir, setupExeName);
  const setupExeStat = await fs.stat(setupExePath);
  const setupExeSha256 = await sha256File(setupExePath);
  const webHotStat = await fs.stat(webHotZip);
  const harmonyName = `RemoteDeck-${version}-harmony.hap`;
  const harmonyStat = await fs.stat(hapOut);
  const harmonySha256 = await sha256File(hapOut);

  let resolvedNotes = String(notes || '').trim();
  if (!resolvedNotes && notesFile) {
    resolvedNotes = (await fs.readFile(path.resolve(repoRoot, notesFile), 'utf8')).trim();
  }

  const hotManifestPath = path.join(installersDir, 'hot-manifest.json');
  const hotManifest = {
    version,
    minNativeVersion: minNative || version,
    windowsExeAsset: setupExeName,
    windowsExeSize: setupExeStat.size,
    windowsExeSha256: setupExeSha256,
    webHotAsset: webHotName,
    webHotSize: webHotStat.size,
    webHotSha256,
    harmonyAsset: harmonyName,
    harmonySize: harmonyStat.size,
    harmonySha256,
    defaultServer: DEFAULT_RELAY_URL,
    preferHevc: true,
    defaultQuality: 'auto',
    notes: resolvedNotes,
    notice: '',
    harmonyNotice: '',
    publishedAt: new Date().toISOString(),
  };
  await fs.writeFile(hotManifestPath, `${JSON.stringify(hotManifest, null, 2)}\n`, 'utf8');
  console.log(`Wrote hot-update manifest -> ${hotManifestPath}`);

  const releaseFiles = [
    `RemoteDeck-${version}-Setup-win-x64.exe`,
    `RemoteDeck-${version}-Setup-win-x64.zip`,
    `RemoteDeck-${version}-win-x64.zip`,
    webHotName,
    `RemoteDeck-${version}-harmony.hap`,
    'hot-manifest.json',
  ];
  const lines = [];
  for (const name of releaseFiles) {
    const abs = path.join(installersDir, name);
    const digest = await sha256File(abs);
    const st = await fs.stat(abs);
    lines.push(`${digest}  ${name}`);
    console.log(`SHA256 ${name} (${st.size} bytes): ${digest}`);
  }
  const sumsPath = path.join(installersDir, 'SHA256SUMS.txt');
  await fs.writeFile(sumsPath, `${lines.join('\n')}\n`, 'utf8');
  console.log(`Wrote checksums -> ${sumsPath}`);
}

async function publishRelease(version, { notes, notesFile }) {
  const installersDir = path.join(repoRoot, 'dist/installers');
  const tag = `v${version}`;
  const assets = [
    path.join(installersDir, 'SHA256SUMS.txt'),
    path.join(installersDir, 'hot-manifest.json'),
    path.join(installersDir, `RemoteDeck-${version}-Setup-win-x64.exe`),
    path.join(installersDir, `RemoteDeck-${version}-Setup-win-x64.zip`),
    path.join(installersDir, `RemoteDeck-${version}-win-x64.zip`),
    path.join(installersDir, `RemoteDeck-${version}-web-hot.zip`),
    path.join(installersDir, `RemoteDeck-${version}-harmony.hap`),
  ];
  for (const file of assets) {
    if (!existsSync(file)) {
      throw new Error(`Release asset missing: ${file}. Run "node scripts/release.mjs --build" first.`);
    }
  }

  const checkExisting = spawnSync('gh', ['release', 'view', tag, '--repo', GITHUB_REPO], {
    cwd: repoRoot,
    stdio: 'ignore',
  });

  if (checkExisting.status === 0) {
    console.log(`Release ${tag} already exists on GitHub; uploading assets with --clobber...`);
    runCmd('gh', ['release', 'upload', tag, ...assets, '--repo', GITHUB_REPO, '--clobber']);
    if (notesFile) {
      runCmd('gh', ['release', 'edit', tag, '--repo', GITHUB_REPO, '--title', `RemoteDeck ${version}`, '--notes-file', notesFile]);
    } else if (notes) {
      runCmd('gh', ['release', 'edit', tag, '--repo', GITHUB_REPO, '--title', `RemoteDeck ${version}`, '--notes', notes]);
    }
    return;
  }

  const args = ['release', 'create', tag, ...assets, '--repo', GITHUB_REPO, '--title', `RemoteDeck ${version}`, '--draft'];
  if (notesFile) {
    args.push('--notes-file', notesFile);
  } else {
    args.push('--notes', notes || `RemoteDeck ${version}`);
  }
  runCmd('gh', args);
  runCmd('gh', ['release', 'edit', tag, '--repo', GITHUB_REPO, '--draft=false']);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.bump && !opts.build && !opts.publish && !opts.syncRelay) {
    console.log('Usage: node scripts/release.mjs [--bump x.y.z] [--min-native x.y.z] [--build] [--publish] [--sync-relay] [--notes "..."] [--notes-file path]');
    process.exit(1);
  }

  if (opts.bump) {
    await bumpVersions(opts.bump);
  }
  const version = await readVersion();
  if (opts.build) {
    await buildArtifacts(version, {
      allowUnsignedHap: opts.allowUnsignedHap,
      minNative: opts.minNative,
      notes: opts.notes,
      notesFile: opts.notesFile,
    });
  }
  if (opts.publish) {
    await publishRelease(version, opts);
  }
  if (opts.syncRelay) {
    runCmd('node', ['scripts/deploy-relay.mjs']);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err?.stack || err?.message || err);
    process.exit(1);
  });
}
