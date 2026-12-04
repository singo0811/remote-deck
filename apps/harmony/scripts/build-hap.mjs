import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const harmonyRoot = path.resolve(__dirname, '..');
const repoRoot = path.resolve(harmonyRoot, '../..');
const stageDir = path.join(os.tmpdir(), 'remotedeck-harmony-build');
const outDir = path.join(repoRoot, 'dist/RemoteDeck-harmony');

const devEcoCandidates = [
  'C:\\Program Files\\Huawei\\DevEco Studio',
  'D:\\Program Files\\Huawei\\DevEco Studio',
];
const devEcoDetected = devEcoCandidates.find((dir) => existsSync(path.join(dir, 'tools/hvigor/bin/hvigorw.bat'))) || devEcoCandidates[0];
const devEcoHome = process.env.DEVECO_STUDIO_HOME || devEcoDetected;
const ohpmBin = path.join(devEcoHome, 'tools/ohpm/bin/ohpm.bat');
const hvigorwBin = path.join(devEcoHome, 'tools/hvigor/bin/hvigorw.bat');
const sdkHome = process.env.DEVECO_SDK_HOME || path.join(devEcoHome, 'sdk');

if (!existsSync(hvigorwBin) || !existsSync(ohpmBin)) {
  throw new Error(
    `DevEco Studio CLI tools not found under "${devEcoHome}". Set DEVECO_STUDIO_HOME if installed elsewhere.`,
  );
}

const localSigningCache = path.join(process.env.LOCALAPPDATA || os.homedir(), 'RemoteDeck', 'harmony-signing-configs.json');

function parseJson5Loose(raw) {
  let out = '';
  let inStr = false;
  let quote = '';
  let esc = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    const next = raw[i + 1];
    if (inStr) {
      out += ch;
      if (esc) {
        esc = false;
      } else if (ch === '\\') {
        esc = true;
      } else if (ch === quote) {
        inStr = false;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      inStr = true;
      quote = ch;
      out += ch;
      continue;
    }
    if (ch === '/' && next === '/') {
      while (i < raw.length && raw[i] !== '\n') i++;
      out += '\n';
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < raw.length && !(raw[i] === '*' && raw[i + 1] === '/')) i++;
      i++;
      continue;
    }
    out += ch;
  }
  const noTrailingCommas = out.replace(/,\s*([}\]])/g, '$1');
  return JSON.parse(noTrailingCommas);
}

console.log(`Staging HarmonyOS project -> ${stageDir}`);
const stageProfilePath = path.join(stageDir, 'build-profile.json5');
let preservedSigningConfigs = null;
if (existsSync(stageProfilePath)) {
  try {
    const existingProfile = parseJson5Loose(await fs.readFile(stageProfilePath, 'utf8'));
    if (Array.isArray(existingProfile?.app?.signingConfigs) && existingProfile.app.signingConfigs.length > 0) {
      preservedSigningConfigs = existingProfile.app.signingConfigs;
      await fs.mkdir(path.dirname(localSigningCache), { recursive: true });
      await fs.writeFile(localSigningCache, `${JSON.stringify(preservedSigningConfigs, null, 2)}\n`, 'utf8');
    }
  } catch (err) {
    console.warn(`Warning: failed to read signingConfigs from staged build-profile.json5: ${err?.message || err}`);
  }
}
if (!preservedSigningConfigs && existsSync(localSigningCache)) {
  try {
    const cached = JSON.parse(await fs.readFile(localSigningCache, 'utf8'));
    if (Array.isArray(cached) && cached.length > 0) {
      preservedSigningConfigs = cached;
    }
  } catch (err) {
    console.warn(`Warning: corrupt local signingConfigs cache: ${err?.message || err}`);
  }
}

await fs.mkdir(stageDir, { recursive: true });
await fs.rm(path.join(stageDir, 'entry/src'), { recursive: true, force: true });
await fs.rm(path.join(stageDir, 'AppScope'), { recursive: true, force: true });
await fs.cp(harmonyRoot, stageDir, {
  recursive: true,
  force: true,
  filter: (src) => {
    const rel = path.relative(harmonyRoot, src);
    if (!rel) return true;
    const parts = rel.split(path.sep);
    return !parts.includes('build') && !parts.includes('.hvigor') && !parts.includes('oh_modules') && parts[0] !== 'scripts';
  },
});

if (preservedSigningConfigs) {
  try {
    const stagedProfile = parseJson5Loose(await fs.readFile(stageProfilePath, 'utf8'));
    if (!Array.isArray(stagedProfile?.app?.signingConfigs) || stagedProfile.app.signingConfigs.length === 0) {
      stagedProfile.app.signingConfigs = preservedSigningConfigs;
      await fs.writeFile(stageProfilePath, `${JSON.stringify(stagedProfile, null, 2)}\n`, 'utf8');
      console.log('Preserved existing DevEco Studio signingConfigs in staged build-profile.json5');
    }
  } catch (err) {
    console.warn(`Warning: could not restore signingConfigs in staged build-profile.json5: ${err?.message || err}`);
  }
}

const env = {
  ...process.env,
  DEVECO_SDK_HOME: sdkHome,
};

function runTool(cmd, args) {
  const res = spawnSync('cmd.exe', ['/c', cmd, ...args], {
    cwd: stageDir,
    env,
    stdio: 'inherit',
  });
  if (res.status !== 0) {
    throw new Error(`Command failed (${res.status}): ${cmd} ${args.join(' ')}`);
  }
}

await fs.rm(path.join(stageDir, 'entry/build/default/outputs/default/entry-default-signed.hap'), { force: true });
await fs.rm(path.join(outDir, 'RemoteDeck-entry-default-signed.hap'), { force: true });

runTool(ohpmBin, ['install', '--all']);
try {
  runTool(hvigorwBin, ['assembleHap', '-p', 'product=default', '--no-daemon']);
} finally {
  if (existsSync(stageProfilePath)) {
    try {
      const profile = parseJson5Loose(await fs.readFile(stageProfilePath, 'utf8'));
      if (profile?.app?.signingConfigs) {
        delete profile.app.signingConfigs;
        await fs.writeFile(stageProfilePath, `${JSON.stringify(profile, null, 2)}\n`, 'utf8');
      }
    } catch {}
  }
}

const hapSrc = path.join(stageDir, 'entry/build/default/outputs/default/entry-default-unsigned.hap');
if (!existsSync(hapSrc)) {
  throw new Error(`Expected HAP output missing at ${hapSrc}`);
}

await fs.mkdir(outDir, { recursive: true });
const hapDst = path.join(outDir, 'RemoteDeck-entry-default-unsigned.hap');
await fs.copyFile(hapSrc, hapDst);
const st = await fs.stat(hapDst);
console.log(`Built HarmonyOS HAP (${st.size} bytes) -> ${hapDst}`);

const signedSrc = path.join(stageDir, 'entry/build/default/outputs/default/entry-default-signed.hap');
if (existsSync(signedSrc)) {
  const signedDst = path.join(outDir, 'RemoteDeck-entry-default-signed.hap');
  await fs.copyFile(signedSrc, signedDst);
  const signedSt = await fs.stat(signedDst);
  console.log(`Built signed HarmonyOS HAP (${signedSt.size} bytes) -> ${signedDst}`);
}
