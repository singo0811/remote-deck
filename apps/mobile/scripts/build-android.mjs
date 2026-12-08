import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const mobileDir = path.resolve(__dirname, '..');
const repoRoot = path.resolve(mobileDir, '..', '..');
const androidDir = path.join(mobileDir, 'android');

const args = new Set(process.argv.slice(2));
const isDebug = args.has('--debug');
const useMirror = args.has('--mirror') || process.env.REMOTEDECK_GRADLE_MIRROR === '1';

function parseKeystoreSecrets(filePath) {
  if (!existsSync(filePath)) return {};
  const raw = readFileSync(filePath, 'utf8');
  const lines = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'));

  if (lines.length === 1 && !lines[0].includes('=') && !lines[0].includes(':')) {
    return { storePassword: lines[0], keyPassword: lines[0] };
  }

  let storePassword = '';
  let keyPassword = '';
  let keyAlias = '';
  for (const line of lines) {
    const idx = line.includes('=') ? line.indexOf('=') : line.indexOf(':');
    if (idx <= 0) continue;
    const k = line.slice(0, idx).trim().toUpperCase();
    const v = line.slice(idx + 1).trim();
    if (!v) continue;
    if (k.includes('ALIAS')) {
      keyAlias = v;
    } else if (k.includes('STORE') && (k.includes('PASS') || k.includes('PWD'))) {
      storePassword = v;
    } else if (k.includes('KEY') && (k.includes('PASS') || k.includes('PWD'))) {
      keyPassword = v;
    } else if ((k.includes('PASS') || k.includes('PWD')) && !storePassword) {
      storePassword = v;
    }
  }
  return {
    storePassword: storePassword || keyPassword,
    keyPassword: keyPassword || storePassword,
    keyAlias,
  };
}

function resolveJavaHome() {
  const candidates = [
    process.env.JAVA_HOME,
    'D:\\Tools\\java\\jdk-21.0.13+9',
    'C:\\Program Files\\Microsoft\\jdk-17.0.19.10-hotspot',
  ].filter(Boolean);
  for (const dir of candidates) {
    const javaExe = path.join(dir, 'bin', process.platform === 'win32' ? 'java.exe' : 'java');
    if (existsSync(javaExe)) return dir;
  }
  throw new Error('JAVA_HOME not found (expected JDK 17/21).');
}

function resolveAndroidSdk() {
  const candidates = [
    process.env.ANDROID_HOME,
    process.env.ANDROID_SDK_ROOT,
    'D:\\Tools\\android',
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Android', 'Sdk') : '',
  ].filter(Boolean);
  for (const dir of candidates) {
    if (existsSync(path.join(dir, 'platforms'))) return dir;
  }
  throw new Error('Android SDK with platforms/ not found. Set ANDROID_HOME or install platforms.');
}

function runNodeScript(scriptPath, scriptArgs, cwd) {
  execFileSync(process.execPath, [scriptPath, ...scriptArgs], { cwd, stdio: 'inherit' });
}

const pkg = JSON.parse(await fs.readFile(path.join(repoRoot, 'package.json'), 'utf8'));
const version = String(pkg.version || '1.2.15').trim();

console.log('1/4 Building @remote-deck/web bundle...');
runNodeScript(path.join(repoRoot, 'apps', 'web', 'build.mjs'), [], path.join(repoRoot, 'apps', 'web'));

console.log('2/4 Syncing web bundle into Capacitor Android...');
const capCli = path.join(repoRoot, 'node_modules', '@capacitor', 'cli', 'bin', 'capacitor');
if (!existsSync(capCli)) {
  throw new Error(`Missing Capacitor CLI binary at ${capCli}. Run npm install first.`);
}
runNodeScript(capCli, ['sync', 'android'], mobileDir);

const javaHome = resolveJavaHome();
const androidSdk = resolveAndroidSdk();
const env = {
  ...process.env,
  JAVA_HOME: javaHome,
  ANDROID_HOME: androidSdk,
  ANDROID_SDK_ROOT: androidSdk,
  PATH: `${path.join(javaHome, 'bin')}${path.delimiter}${path.join(androidSdk, 'platform-tools')}${path.delimiter}${process.env.PATH || ''}`,
};

if (!isDebug) {
  const defaultKeyDir = path.join(process.env.LOCALAPPDATA || '', 'RemoteDeck', 'android-release-keys');
  const keystorePath = process.env.REMOTEDECK_ANDROID_KEYSTORE || path.join(defaultKeyDir, 'remotedeck-android-release.jks');
  if (!existsSync(keystorePath)) {
    throw new Error(`Android release keystore missing: ${keystorePath}`);
  }
  const secretFile = path.join(path.dirname(keystorePath), 'keystore-password.txt');
  const parsed = parseKeystoreSecrets(secretFile);
  const storePassword = process.env.REMOTEDECK_ANDROID_KEYSTORE_PASSWORD || parsed.storePassword || '';
  const keyPassword = process.env.REMOTEDECK_ANDROID_KEY_PASSWORD || parsed.keyPassword || storePassword;
  const keyAlias = process.env.REMOTEDECK_ANDROID_KEY_ALIAS || parsed.keyAlias || 'remotedeck';
  if (!storePassword) {
    throw new Error('Missing Android release keystore password (set REMOTEDECK_ANDROID_KEYSTORE_PASSWORD or keystore-password.txt).');
  }
  env.REMOTEDECK_ANDROID_KEYSTORE = keystorePath;
  env.REMOTEDECK_ANDROID_KEYSTORE_PASSWORD = storePassword;
  env.REMOTEDECK_ANDROID_KEY_PASSWORD = keyPassword;
  env.REMOTEDECK_ANDROID_KEY_ALIAS = keyAlias;
}

const gradleTask = isDebug ? 'assembleDebug' : 'assembleRelease';
console.log(`3/4 Building Android APK (${gradleTask}${useMirror ? ', mirror' : ''})...`);
let mirrorInitPath = '';
const gradleArgs = [];
if (useMirror) {
  mirrorInitPath = path.join(os.tmpdir(), `remotedeck-gradle-mirror-${process.pid}.gradle`);
  const mirrorInitContent = `def rewriteRepo = { repo ->
  if (repo instanceof org.gradle.api.artifacts.repositories.MavenArtifactRepository && repo.url != null) {
    def u = repo.url.toString().replaceAll('/+$', '')
    if (u == 'https://repo.maven.apache.org/maven2' || u == 'https://repo1.maven.org/maven2') {
      repo.setUrl('https://maven.aliyun.com/repository/public')
    } else if (u == 'https://dl.google.com/dl/android/maven2') {
      repo.setUrl('https://maven.aliyun.com/repository/google')
    } else if (u == 'https://plugins.gradle.org/m2') {
      repo.setUrl('https://maven.aliyun.com/repository/gradle-plugin')
    }
  }
}
gradle.settingsEvaluated { settings ->
  if (settings.pluginManagement?.repositories != null) {
    settings.pluginManagement.repositories.all(rewriteRepo)
  }
}
allprojects {
  buildscript {
    repositories.all(rewriteRepo)
  }
  repositories.all(rewriteRepo)
}
`;
  await fs.writeFile(mirrorInitPath, mirrorInitContent, 'utf8');
  gradleArgs.push('--init-script', mirrorInitPath);
}
gradleArgs.push(gradleTask, '--no-daemon');

let res;
try {
  res = process.platform === 'win32'
    ? spawnSync('cmd.exe', ['/c', 'gradlew.bat', ...gradleArgs], { cwd: androidDir, env, stdio: 'inherit' })
    : spawnSync('./gradlew', gradleArgs, { cwd: androidDir, env, stdio: 'inherit' });
} finally {
  if (mirrorInitPath) {
    await fs.rm(mirrorInitPath, { force: true }).catch(() => {});
  }
}
if (res.status !== 0) {
  throw new Error(`Gradle ${gradleTask} failed with exit code ${res.status}`);
}

const apkRel = isDebug
  ? path.join('app', 'build', 'outputs', 'apk', 'debug', 'app-debug.apk')
  : path.join('app', 'build', 'outputs', 'apk', 'release', 'app-release.apk');
const srcApk = path.join(androidDir, apkRel);
if (!existsSync(srcApk)) {
  throw new Error(`Expected APK output missing: ${srcApk}`);
}

const outDir = path.join(repoRoot, 'dist', 'installers');
await fs.mkdir(outDir, { recursive: true });
const outApkName = isDebug
  ? `RemoteDeck-${version}-android-debug.apk`
  : `RemoteDeck-${version}-android-release.apk`;
const dstApk = path.join(outDir, outApkName);
await fs.copyFile(srcApk, dstApk);
const stat = await fs.stat(dstApk);
console.log(`4/4 Packaged APK -> ${dstApk} (${stat.size} bytes)`);

const keytoolExe = path.join(javaHome, 'bin', process.platform === 'win32' ? 'keytool.exe' : 'keytool');
if (existsSync(keytoolExe)) {
  const kt = spawnSync(keytoolExe, ['-printcert', '-jarfile', dstApk], { encoding: 'utf8' });
  if (kt.status === 0 && kt.stdout) {
    const summary = kt.stdout
      .split(/\r?\n/)
      .filter((l) => /^\s*(Owner:|Certificate fingerprints:|MD5:|SHA1:|SHA256:)/i.test(l));
    if (summary.length > 0) {
      console.log('APK signing verification:\n' + summary.join('\n'));
    }
  }
}
