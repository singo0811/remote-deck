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

const cliArgs = process.argv.slice(2);
const agcMode = cliArgs.includes('--agc');
const appMode = agcMode || cliArgs.includes('--app');
const unsignedMode = cliArgs.includes('--unsigned');
const buildMode = cliArgs.includes('--debug') ? 'debug' : 'release';
const bundleIdx = cliArgs.indexOf('--bundle-name');
const agcBundleName =
  (bundleIdx >= 0 && cliArgs[bundleIdx + 1])
    || (cliArgs.find((a) => a.startsWith('--bundle-name=')) || '').slice('--bundle-name='.length)
    || process.env.HARMONY_AGC_BUNDLE_NAME
    || 'online.miaosizhineng.remotedeck';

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

const localDataDir = path.join(process.env.LOCALAPPDATA || os.homedir(), 'RemoteDeck');
const localSigningCache = path.join(localDataDir, 'harmony-signing-configs.json');
const releaseSigningCache = process.env.HARMONY_RELEASE_SIGNING_CONFIG || path.join(localDataDir, 'harmony-release-signing.json');

function parseJson5Loose(raw) {
  let out = '';
  let i = 0;
  const n = raw.length;

  const isIdentStart = (c) => /[A-Za-z_$]/.test(c);
  const isIdentChar = (c) => /[A-Za-z0-9_$-]/.test(c);

  while (i < n) {
    const ch = raw[i];
    const next = raw[i + 1];

    if (/\s/.test(ch)) {
      out += ch;
      i += 1;
      continue;
    }
    if (ch === '/' && next === '/') {
      while (i < n && raw[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < n && !(raw[i] === '*' && raw[i + 1] === '/')) i += 1;
      i += 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const q = ch;
      let strVal = '';
      i += 1;
      while (i < n) {
        const c = raw[i];
        if (c === '\\' && i + 1 < n) {
          const esc = raw[i + 1];
          if (esc === 'n') strVal += '\n';
          else if (esc === 'r') strVal += '\r';
          else if (esc === 't') strVal += '\t';
          else if (esc === '\\') strVal += '\\';
          else if (esc === '"') strVal += '"';
          else if (esc === "'") strVal += "'";
          else strVal += esc;
          i += 2;
          continue;
        }
        if (c === q) {
          i += 1;
          break;
        }
        strVal += c;
        i += 1;
      }
      out += JSON.stringify(strVal);
      continue;
    }
    if (isIdentStart(ch)) {
      let j = i + 1;
      while (j < n && isIdentChar(raw[j])) j += 1;
      const ident = raw.slice(i, j);
      let k = j;
      while (k < n && /\s/.test(raw[k])) k += 1;
      if (raw[k] === ':') {
        out += JSON.stringify(ident);
      } else {
        out += ident;
      }
      i = j;
      continue;
    }
    out += ch;
    i += 1;
  }

  const noTrailingCommas = out.replace(/,\s*([}\]])/g, '$1');
  return JSON.parse(noTrailingCommas);
}

console.log(`Staging HarmonyOS project (${appMode ? (agcMode ? 'AGC APP' : 'APP') : (unsignedMode ? 'Unsigned HAP' : 'HAP')}, mode=${buildMode}) -> ${stageDir}`);
const stageProfilePath = path.join(stageDir, 'build-profile.json5');
let preservedDebugSigning = null;
if (!unsignedMode && existsSync(stageProfilePath)) {
  try {
    const existingProfile = parseJson5Loose(await fs.readFile(stageProfilePath, 'utf8'));
    if (Array.isArray(existingProfile?.app?.signingConfigs) && existingProfile.app.signingConfigs.length > 0) {
      const firstKeyAlias = String(existingProfile.app.signingConfigs[0]?.material?.keyAlias || '');
      if (!appMode || !firstKeyAlias.toLowerCase().includes('debug')) {
        preservedDebugSigning = existingProfile.app.signingConfigs;
        if (firstKeyAlias.toLowerCase().includes('debug') || !agcMode) {
          await fs.mkdir(path.dirname(localSigningCache), { recursive: true });
          await fs.writeFile(localSigningCache, `${JSON.stringify(preservedDebugSigning, null, 2)}\n`, 'utf8');
        }
      }
    }
  } catch (err) {
    console.warn(`Warning: failed to read signingConfigs from staged build-profile.json5: ${err?.message || err}`);
  }
}

let activeSigningConfigs = null;
if (unsignedMode) {
  activeSigningConfigs = null;
} else if (appMode) {
  if (existsSync(releaseSigningCache)) {
    try {
      const rawRel = parseJson5Loose(await fs.readFile(releaseSigningCache, 'utf8'));
      const arr = Array.isArray(rawRel) ? rawRel : rawRel?.signingConfigs;
      if (Array.isArray(arr) && arr.length > 0) {
        activeSigningConfigs = arr;
        console.log(`Loaded release signingConfigs from ${releaseSigningCache}`);
      }
    } catch (err) {
      console.warn(`Warning: corrupt release signing config ${releaseSigningCache}: ${err?.message || err}`);
    }
  }
} else {
  if (preservedDebugSigning) {
    activeSigningConfigs = preservedDebugSigning;
  } else if (existsSync(localSigningCache)) {
    try {
      const cached = JSON.parse(await fs.readFile(localSigningCache, 'utf8'));
      if (Array.isArray(cached) && cached.length > 0) {
        activeSigningConfigs = cached;
      }
    } catch (err) {
      console.warn(`Warning: corrupt local signingConfigs cache: ${err?.message || err}`);
    }
  }
}

await fs.mkdir(stageDir, { recursive: true });
await fs.rm(path.join(stageDir, 'entry/src'), { recursive: true, force: true });
await fs.rm(path.join(stageDir, 'entry/libs'), { recursive: true, force: true });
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

if (agcMode) {
  await fs.rm(path.join(stageDir, 'entry/libs/arm64-v8a/libtsnet_bridge.so'), { force: true });
  await fs.writeFile(
    path.join(stageDir, 'entry/src/main/ets/protocol/AppChannel.ets'),
    'export const IS_AGC_RELEASE: boolean = true;\n',
    'utf8',
  );
  const stageAppJsonPath = path.join(stageDir, 'AppScope/app.json5');
  const stageAppJson = parseJson5Loose(await fs.readFile(stageAppJsonPath, 'utf8'));
  stageAppJson.app = stageAppJson.app || {};
  stageAppJson.app.bundleName = agcBundleName;
  await fs.writeFile(stageAppJsonPath, `${JSON.stringify(stageAppJson, null, 2)}\n`, 'utf8');
  console.log(`Applied AGC release stage mutations (bundleName=${agcBundleName}, IS_AGC_RELEASE=true, omitted libtsnet_bridge.so)`);
}

try {
  const stagedProfile = parseJson5Loose(await fs.readFile(stageProfilePath, 'utf8'));
  stagedProfile.app = stagedProfile.app || {};
  if (activeSigningConfigs && activeSigningConfigs.length > 0) {
    stagedProfile.app.signingConfigs = activeSigningConfigs;
    if (Array.isArray(stagedProfile.app.products) && stagedProfile.app.products.length > 0) {
      stagedProfile.app.products[0].signingConfig = activeSigningConfigs[0]?.name || 'default';
    }
    console.log('Injected signingConfigs into staged build-profile.json5');
  } else {
    stagedProfile.app.signingConfigs = [];
    if ((appMode || unsignedMode) && Array.isArray(stagedProfile.app.products)) {
      for (const prod of stagedProfile.app.products) {
        if (prod && typeof prod === 'object') {
          delete prod.signingConfig;
        }
      }
      console.log(unsignedMode ? 'Unsigned mode (--unsigned); building unsigned package' : 'No release signingConfigs found; building unsigned Release .app');
    }
  }
  await fs.writeFile(stageProfilePath, `${JSON.stringify(stagedProfile, null, 2)}\n`, 'utf8');
} catch (err) {
  console.warn(`Warning: could not configure signingConfigs in staged build-profile.json5: ${err?.message || err}`);
}

const env = {
  ...process.env,
  DEVECO_SDK_HOME: sdkHome,
};
const bundledNodeDir = path.join(devEcoHome, 'tools/node');
if (existsSync(path.join(bundledNodeDir, 'node.exe'))) {
  const pathKey = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') || 'PATH';
  env[pathKey] = `${bundledNodeDir}${path.delimiter}${env[pathKey] || ''}`;
  env.NODE_HOME = bundledNodeDir;
}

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
await fs.rm(path.join(stageDir, 'entry/build/default/outputs/default/entry-default-unsigned.hap'), { force: true });
await fs.rm(path.join(stageDir, 'build/outputs/default'), { recursive: true, force: true });

runTool(ohpmBin, ['install', '--all']);
try {
  const task = appMode ? 'assembleApp' : 'assembleHap';
  runTool(hvigorwBin, [task, '-p', 'product=default', '-p', `buildMode=${buildMode}`, '--no-daemon']);
} finally {
  if (existsSync(stageProfilePath)) {
    try {
      const profile = parseJson5Loose(await fs.readFile(stageProfilePath, 'utf8'));
      if (profile?.app) {
        profile.app.signingConfigs = [];
        await fs.writeFile(stageProfilePath, `${JSON.stringify(profile, null, 2)}\n`, 'utf8');
      }
    } catch {}
  }
}

await fs.mkdir(outDir, { recursive: true });

if (appMode) {
  const appOutDir = path.join(stageDir, 'build/outputs/default');
  const entries = existsSync(appOutDir) ? await fs.readdir(appOutDir) : [];
  const prefix = agcMode ? `RemoteDeck-agc-${buildMode}` : `RemoteDeck-${buildMode}`;
  const unsignedName = entries.find((f) => f.endsWith('-unsigned.app')) || entries.find((f) => f.endsWith('.app') && !f.includes('-signed'));
  const signedName = entries.find((f) => f.endsWith('-signed.app'));
  if (!unsignedName && !signedName) {
    throw new Error(`Expected .app output missing in ${appOutDir} (found: ${entries.join(', ') || 'none'})`);
  }
  if (unsignedName) {
    const dst = path.join(outDir, `${prefix}-unsigned.app`);
    await fs.copyFile(path.join(appOutDir, unsignedName), dst);
    const st = await fs.stat(dst);
    console.log(`Built unsigned HarmonyOS APP (${st.size} bytes) -> ${dst}`);
  }
  if (signedName) {
    const dst = path.join(outDir, `${prefix}-signed.app`);
    await fs.copyFile(path.join(appOutDir, signedName), dst);
    const st = await fs.stat(dst);
    console.log(`Built signed HarmonyOS APP (${st.size} bytes) -> ${dst}`);
  }
} else {
  const hapSrc = path.join(stageDir, 'entry/build/default/outputs/default/entry-default-unsigned.hap');
  if (!existsSync(hapSrc)) {
    throw new Error(`Expected HAP output missing at ${hapSrc}`);
  }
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
}
