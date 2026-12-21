import electron from 'electron';
const { app, BrowserWindow, Menu, Tray, clipboard, dialog, ipcMain, nativeImage, Notification, powerSaveBlocker, screen, shell } = electron;
import crypto from 'node:crypto';
import { execFile, execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { HostAgent, FileService } from '@remote-deck/host-agent';

const execFileAsync = promisify(execFile);
import { sendWakeOnLan, compareSemver, DEFAULT_RELAY_URL } from '@remote-deck/shared';
import { buildAppIconPng } from './tray-icon.mjs';
import { DEFAULT_GITHUB_REPO, createDesktopUpdater } from './updater.mjs';
import { buildRobocopyStageCommand, buildServiceAclCommands, validateLocalReadChunkArgs } from './service-helpers.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const bundledWebDistDir = path.resolve(__dirname, '../../web/dist');
const preloadPath = path.join(__dirname, 'preload.cjs');
const preloadPillPath = path.join(__dirname, 'preload-pill.cjs');
const isSmokeTest = process.argv.includes('--smoke-test') || process.env.REMOTEDECK_SMOKE_TEST === '1';

function resolveDesktopVersion() {
  for (const rel of ['../package.json', '../../../package.json']) {
    try {
      const p = path.resolve(__dirname, rel);
      if (existsSync(p)) {
        const ver = JSON.parse(readFileSync(p, 'utf8')).version;
        if (ver) return String(ver).replace(/^v/i, '');
      }
    } catch {}
  }
  try {
    return String(app.getVersion() || '0.0.0').replace(/^v/i, '');
  } catch {
    return '0.0.0';
  }
}

const appVersion = resolveDesktopVersion();
const hotWebBaseDir = path.join(process.env.LOCALAPPDATA || app.getPath('temp'), 'RemoteDeck', 'hot-web');

function resolveInitialHotWeb() {
  try {
    const activePath = path.join(hotWebBaseDir, 'active.json');
    if (!existsSync(activePath)) return { dir: bundledWebDistDir, version: appVersion };
    const active = JSON.parse(readFileSync(activePath, 'utf8'));
    if (
      active?.dir &&
      active?.version &&
      existsSync(path.join(active.dir, 'index.html')) &&
      existsSync(path.join(active.dir, 'app.js')) &&
      compareSemver(active.version, appVersion) > 0 &&
      compareSemver(appVersion, active.minNativeVersion || appVersion) >= 0
    ) {
      return { dir: active.dir, version: String(active.version) };
    }
  } catch {}
  return { dir: bundledWebDistDir, version: appVersion };
}

async function rollbackHotWeb() {
  try {
    await fs.rm(path.join(hotWebBaseDir, 'active.json'), { force: true });
  } catch {}
  updater?.clearActiveWebVersion?.();
  webDistDir = bundledWebDistDir;
  if (agent) {
    agent.setWebDistDir(bundledWebDistDir);
  } else if (reusedHostStatus) {
    await callReusedHost('hot-web', { dir: bundledWebDistDir }).catch(() => {});
  }
}

const initialHotWeb = resolveInitialHotWeb();
let webDistDir = initialHotWeb.dir;

// Launched by the SYSTEM-session watchdog: let the native helper follow the
// secure (lock-screen) desktop for capture and input injection.
const isSecureDesktopInstance = process.argv.includes('--secure-desktop') || process.env.REMOTEDECK_SECURE_DESKTOP === '1';
if (isSecureDesktopInstance) {
  process.env.REMOTEDECK_SECURE_DESKTOP = '1';
}

// A second GUI launch wakes the existing window via `second-instance` and exits
// immediately instead of creating a duplicate Tray + BrowserWindow. The headless
// boot-service instance skips `requestSingleInstanceLock()`, so GUI launches
// started after boot-service still obtain the lock and reuse the port client.
const isHeadlessInstance = process.argv.includes('--headless') || isSecureDesktopInstance;

function writeDesktopLog(msg) {
  try {
    const logDir = path.join(app.getPath('temp'), 'RemoteDeck-Updates');
    mkdirSync(logDir, { recursive: true });
    appendFileSync(path.join(logDir, 'desktop.log'), `[${new Date().toISOString()}] ${msg}\n`, 'utf8');
  } catch {}
}

// Win11 fixes: prevent proxy clients from hijacking loopback 127.0.0.1 and avoid
// shader disk cache Access Denied / corruption errors on multi-session or locked paths.
app.commandLine.appendSwitch('proxy-bypass-list', '127.0.0.1;localhost;[::1];<local>');
app.commandLine.appendSwitch('disable-gpu-shader-disk-cache');

const gpuFallbackPath = path.join(app.getPath('userData'), 'gpu-fallback.json');
let gpuDisabledMode = process.argv.includes('--disable-gpu');
if (!gpuDisabledMode) {
  try {
    if (existsSync(gpuFallbackPath)) {
      const cfg = JSON.parse(readFileSync(gpuFallbackPath, 'utf8'));
      if (cfg?.disableGpu === true) gpuDisabledMode = true;
    }
  } catch {}
}
if (gpuDisabledMode) {
  app.disableHardwareAcceleration();
  app.commandLine.appendSwitch('disable-gpu');
  writeDesktopLog('[startup] software GPU mode active');
}

let gpuFallbackTriggered = false;
async function triggerGpuFallbackRelaunch(reason) {
  try {
    mkdirSync(path.dirname(gpuFallbackPath), { recursive: true });
    writeFileSync(gpuFallbackPath, JSON.stringify({ disableGpu: true, reason, ts: Date.now() }, null, 2), 'utf8');
  } catch {}
  writeDesktopLog(`[gpu-fallback] relaunching with --disable-gpu (${reason})`);
  isQuitting = true;
  quitFinalizing = true;
  stopReusedStatusPolling();
  syncPowerSaveBlocker(0);
  const owned = agent;
  agent = null;
  if (owned) {
    await owned.stop().catch(() => {});
  }
  const nextArgs = process.argv.slice(1).filter((a) => a !== '--disable-gpu');
  nextArgs.push('--disable-gpu');
  app.relaunch({ args: nextArgs });
  app.exit(0);
}

async function restoreHardwareGpuRelaunch() {
  try {
    await fs.rm(gpuFallbackPath, { force: true });
  } catch {}
  writeDesktopLog('[gpu-fallback] restoring hardware acceleration and relaunching');
  isQuitting = true;
  quitFinalizing = true;
  stopReusedStatusPolling();
  syncPowerSaveBlocker(0);
  const owned = agent;
  agent = null;
  if (owned) {
    await owned.stop().catch(() => {});
  }
  const nextArgs = process.argv.slice(1).filter((a) => a !== '--disable-gpu');
  app.relaunch({ args: nextArgs });
  app.exit(0);
}

if (isHeadlessInstance || isSmokeTest) {
  try {
    const isolatedSessionDir = path.join(
      app.getPath('temp'),
      isHeadlessInstance ? 'RemoteDeck-headless-session' : 'RemoteDeck-smoke-session',
    );
    mkdirSync(isolatedSessionDir, { recursive: true });
    app.setPath('sessionData', isolatedSessionDir);
  } catch {}
}

const gpuCrashTimes = [];
app.on('child-process-gone', (_ev, details) => {
  writeDesktopLog(`[child-process-gone] type=${details?.type} reason=${details?.reason} exitCode=${details?.exitCode}`);
  if (details?.type === 'GPU' && details?.reason !== 'clean-exit') {
    const now = Date.now();
    gpuCrashTimes.push(now);
    while (gpuCrashTimes.length > 0 && now - gpuCrashTimes[0] > 120_000) {
      gpuCrashTimes.shift();
    }
    if (!gpuDisabledMode && !isSmokeTest && !isHeadlessInstance && gpuCrashTimes.length >= 2 && !gpuFallbackTriggered) {
      gpuFallbackTriggered = true;
      void triggerGpuFallbackRelaunch(`child-gpu:${details.reason || 'unknown'}`);
    }
  }
});

const gotLock = isSmokeTest || isHeadlessInstance ? true : app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
}

let mainWindow = null;
let sessionPillWindow = null;
let pillExpanded = false;
let pillHiddenForSession = false;
let pillDragging = false;
let pillLastActiveCount = 0;
let tray = null;

const PILL_COLLAPSED_W = 24;
const PILL_COLLAPSED_H = 48;
const PILL_EXPANDED_W = 300;
const PILL_EXPANDED_H = 36;
let agent = null;
let reusedHostStatus = null;
let reusedStatusTimer = null;
let reusedControlToken = '';
let powerBlockerId = null;

function controlTokenPaths(identityDir = '') {
  const out = [];
  if (identityDir) out.push(path.join(identityDir, 'control-token'));
  try {
    out.push(path.join(app.getPath('userData'), 'control-token'));
  } catch {}
  try {
    out.push(path.join(servicePaths().systemStateDir, 'control-token'));
  } catch {}
  return [...new Set(out)];
}

async function ensureHostControlToken(identityPath) {
  const sysDir = servicePaths().systemStateDir;
  // Normal user GUI keeps its own control-token inside userData (user-private),
  // while the SYSTEM-session secure-desktop instance keeps its control-token
  // exclusively inside ACL-locked service\state (SYSTEM + Administrators only).
  const primaryPath = isSecureDesktopInstance
    ? path.join(sysDir, 'control-token')
    : path.join(app.getPath('userData'), 'control-token');
  const writeTargets = [primaryPath];

  try {
    const existing = (await fs.readFile(primaryPath, 'utf8')).trim();
    if (existing) {
      reusedControlToken = existing;
      return existing;
    }
  } catch {}

  const token = crypto.randomBytes(24).toString('hex');
  for (const target of [...new Set(writeTargets)]) {
    try {
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, `${token}\n`, { encoding: 'utf8', mode: 0o600 });
      break;
    } catch {}
  }
  reusedControlToken = token;
  return token;
}

async function readSharedControlTokens(forceRefresh = false) {
  const tokens = [];
  if (reusedControlToken && !forceRefresh) tokens.push(reusedControlToken);
  for (const p of controlTokenPaths()) {
    try {
      const tok = (await fs.readFile(p, 'utf8')).trim();
      if (tok && !tokens.includes(tok)) tokens.push(tok);
    } catch {}
  }
  if (tokens.length > 0 && !reusedControlToken) {
    reusedControlToken = tokens[0];
  }
  return tokens;
}

async function readSharedControlToken(forceRefresh = false) {
  const all = await readSharedControlTokens(forceRefresh);
  return all[0] || '';
}

function stopReusedStatusPolling() {
  if (reusedStatusTimer) {
    clearInterval(reusedStatusTimer);
    reusedStatusTimer = null;
  }
}

function syncPowerSaveBlocker(activeCount) {
  if (isSmokeTest) return;
  try {
    if (activeCount > 0 && powerBlockerId === null) {
      powerBlockerId = powerSaveBlocker.start('prevent-app-suspension');
    } else if (activeCount <= 0 && powerBlockerId !== null) {
      if (powerSaveBlocker.isStarted(powerBlockerId)) {
        powerSaveBlocker.stop(powerBlockerId);
      }
      powerBlockerId = null;
    }
  } catch {}
}

/** Status of the host this window drives: ours, or the one already on the port. */
function currentStatus() {
  const st = agent?.getHostStatus() || reusedHostStatus || null;
  return st ? { ...st, uiVersion: appVersion } : null;
}

/** Ask the host that owns the LAN port to perform an action for this window. */
async function callReusedHost(action, body = {}) {
  const port = reusedHostStatus?.lanPort || 9601;
  try {
    const tokens = await readSharedControlTokens(true);
    const send = async (t) =>
      await fetch(`http://127.0.0.1:${port}/api/host/${action}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(t ? { 'x-remotedeck-control-token': t } : {}),
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(5000),
      });
    let res = await send(tokens[0] || '');
    if (res.status === 403 && tokens.length > 0) {
      for (let i = 0; i < tokens.length; i++) {
        if (i === 0 && tokens[0]) continue;
        const candidateRes = await send(tokens[i]);
        if (candidateRes.status !== 403) {
          reusedControlToken = tokens[i];
          res = candidateRes;
          break;
        }
      }
    }
    const payload = await res.json().catch(() => ({}));
    await refreshReusedStatus(port);
    return payload;
  } catch (err) {
    return { ok: false, error: err?.message || '宿主未响应' };
  }
}

async function refreshReusedStatus(port) {
  try {
    const tokens = await readSharedControlTokens(false);
    const fetchInfo = async (t) =>
      t ? await fetch(`http://127.0.0.1:${port}/api/info`, {
        headers: { 'x-remotedeck-control-token': t },
        signal: AbortSignal.timeout(3000),
      }) : null;
    let res = await fetchInfo(tokens[0] || '');
    if (!res?.ok) return;
    let info = await res.json();
    if (info && info.deviceId) {
      if (info.pin === undefined) {
        const freshTokens = await readSharedControlTokens(true);
        for (const cand of freshTokens) {
          if (cand === (tokens[0] || '')) continue;
          const retry = await fetchInfo(cand).catch(() => null);
          if (retry?.ok) {
            const retryInfo = await retry.json().catch(() => null);
            if (retryInfo?.deviceId && retryInfo.pin !== undefined) {
              reusedControlToken = cand;
              info = retryInfo;
              break;
            }
          }
        }
      }
      reusedHostStatus = { ...reusedHostStatus, ...info, lanPort: port, reusedHost: true };
      broadcastStatus(reusedHostStatus);
    }
  } catch {}
}
let isQuitting = false;
let quitFinalizing = false;
let updater = null;

function safeOpenExternal(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl || '').trim());
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      shell.openExternal(parsed.toString());
      return true;
    }
  } catch {}
  return false;
}

async function stopOwnedAgentAndQuit(useExit = false) {
  isQuitting = true;
  quitFinalizing = true;
  stopReusedStatusPolling();
  syncPowerSaveBlocker(0);
  if (sessionPillWindow && !sessionPillWindow.isDestroyed()) {
    sessionPillWindow.destroy();
    sessionPillWindow = null;
  }
  const owned = agent;
  agent = null;
  if (owned) {
    await owned.stop().catch(() => {});
  }
  if (useExit) app.exit(0);
  else app.quit();
}
let notifiedReadyVersion = '';
let settingsPath = '';
let desktopSettings = {
  relayUrl: DEFAULT_RELAY_URL,
  relaySecret: '',
  quickTunnel: false,
  tsnetEnabled: false,
  tsnetAuthKey: '',
  requireApproval: false,
  autoRotatePin: false,
  autoUpdate: true,
  deviceName: '',
  permanentPin: '',
  passwordMode: 'both',
  tunnelToken: '',
  tunnelHostname: '',
  pillSide: 'right',
  pillTopRatio: 0.22,
  permissions: { view: true, control: true, terminal: true, files: true, audio: true },
};

const AUTOSTART_TASK = 'RemoteDeckHost';
const BOOT_TASK = 'RemoteDeckBoot';

function servicePaths() {
  const base = process.env.ProgramData || path.join(process.env.SystemDrive || 'C:', 'ProgramData');
  const dir = path.join(base, 'RemoteDeck');
  const serviceDir = path.join(dir, 'service');
  const systemStateDir = path.join(serviceDir, 'state');
  return {
    dir,
    serviceDir,
    systemStateDir,
    config: path.join(serviceDir, 'svc-config.json'),
    legacyConfig: path.join(dir, 'svc-config.json'),
    legacyExe: path.join(dir, 'remote-deck-svc.exe'),
    // Side-by-side with RemoteDeck.exe (installed layout).
    exe: path.join(path.dirname(process.execPath), 'remote-deck-svc.exe'),
    // Inside the packaged app: resources/app/node_modules/@remote-deck/host-agent/bin
    packaged: path.resolve(__dirname, '../../../node_modules/@remote-deck/host-agent/bin/remote-deck-svc.exe'),
    // Electron resourcesPath fallback
    resPackaged: process.resourcesPath
      ? path.join(process.resourcesPath, 'app/node_modules/@remote-deck/host-agent/bin/remote-deck-svc.exe')
      : '',
    // Repo checkout while developing.
    fallbackExe: path.resolve(__dirname, '../../../packages/host-agent/bin/remote-deck-svc.exe'),
  };
}

async function canWriteDir(dirPath) {
  try {
    await fs.mkdir(dirPath, { recursive: true });
    const probe = path.join(dirPath, `.rd-write-probe-${process.pid}-${Date.now()}`);
    await fs.writeFile(probe, 'ok', 'utf8');
    await fs.rm(probe, { force: true }).catch(() => {});
    return true;
  } catch {
    return false;
  }
}

let cachedElevated = null;
function isProcessElevated() {
  if (cachedElevated !== null) return cachedElevated;
  if (process.platform !== 'win32') {
    cachedElevated = typeof process.getuid === 'function' && process.getuid() === 0;
    return cachedElevated;
  }
  try {
    execFileSync('net', ['session'], { stdio: 'ignore', windowsHide: true });
    cachedElevated = true;
  } catch {
    cachedElevated = false;
  }
  return cachedElevated;
}

function resolveSvcExe() {
  const p = servicePaths();
  for (const candidate of [p.exe, p.packaged, p.resPackaged, p.fallbackExe]) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  return '';
}

async function runElevatedBat(commands) {
  const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const batPath = path.join(app.getPath('temp'), `remotedeck-uac-${stamp}.cmd`);
  const logPath = path.join(app.getPath('temp'), `remotedeck-uac-${stamp}.log`);
  const lines = ['@echo off', 'chcp 65001 >nul'];
  for (const cmd of commands) {
    lines.push(`(${cmd}) >> "${logPath}" 2>&1`);
    lines.push('if errorlevel 1 exit /b 1');
  }
  const content = `${lines.join('\r\n')}\r\n`;
  await fs.writeFile(batPath, content, 'utf8');
  try {
    const escaped = batPath.replace(/'/g, "''");
    await execFileAsync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-WindowStyle',
        'Hidden',
        '-Command',
        `$p = Start-Process -FilePath '${escaped}' -Verb RunAs -WindowStyle Hidden -Wait -PassThru; if ($null -eq $p) { exit 1 }; exit $p.ExitCode`,
      ],
      { windowsHide: true, timeout: 180_000 },
    );
  } catch (err) {
    let detail = '';
    try {
      detail = (await fs.readFile(logPath, 'utf8')).trim();
    } catch {}
    throw new Error(detail || String(err?.message || err));
  } finally {
    void fs.rm(batPath, { force: true }).catch(() => {});
    void fs.rm(logPath, { force: true }).catch(() => {});
  }
}

async function taskExists(name) {
  try {
    await execFileAsync('schtasks', ['/Query', '/TN', name], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 8000,
    });
    return true;
  } catch (err) {
    const msg = `${err?.stderr || ''}\n${err?.stdout || ''}\n${err?.message || ''}`;
    if (/access is denied|拒绝访问/i.test(msg)) {
      return true;
    }
    return false;
  }
}

// Another RemoteDeck host may already be serving the preferred LAN port (for
// example the SYSTEM-session boot service). In that case this instance becomes
// a UI-only client of it instead of starting a second "ghost" host on a
// random port that phones cannot discover.
async function probeLocalHost(port) {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1500);
    const tok = await readSharedControlToken(false);
    const res = await fetch(`http://127.0.0.1:${port}/api/health`, {
      headers: tok ? { 'x-remotedeck-control-token': tok } : {},
      signal: controller.signal,
    });
    clearTimeout(timer);
    if (!res.ok) return null;
    const body = await res.json();
    return body && body.service === 'remote-deck-host' ? body : null;
  } catch {
    return null;
  }
}

// Drops the redundant "start RemoteDeck on logon" entries. The boot service is
// the single owner of the host, so these would only fight it for the LAN port.
async function clearLogonAutostart() {
  try {
    await execFileAsync('schtasks', ['/Delete', '/TN', AUTOSTART_TASK, '/F'], {
      windowsHide: true,
      timeout: 8000,
    });
  } catch {}
  // The task may have been registered with RunLevel=HighestAvailable, which a
  // non-elevated process cannot delete; retry through the UAC helper.
  if (await taskExists(AUTOSTART_TASK)) {
    try {
      await runElevatedBat([`schtasks /Delete /TN "${AUTOSTART_TASK}" /F`]);
    } catch (err) {
      console.warn(`[remote-deck] could not remove ${AUTOSTART_TASK}: ${err?.message || err}`);
    }
  }
  try {
    if (app.isPackaged) app.setLoginItemSettings({ openAtLogin: false });
  } catch {}
}

async function svcProcessRunning() {
  try {
    const { stdout } = await execFileAsync('tasklist', ['/FI', 'IMAGENAME eq remote-deck-svc.exe'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 8000,
    });
    return /remote-deck-svc\.exe/i.test(String(stdout || ''));
  } catch {
    return false;
  }
}

function escapeXml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** Boot-time SYSTEM task that runs the watchdog and keeps the agent alive. */
function bootTaskXml(svcExe, args) {
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.4" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>RemoteDeck boot watchdog (keeps the host agent reachable)</Description>
  </RegistrationInfo>
  <Triggers>
    <BootTrigger>
      <Enabled>true</Enabled>
      <Delay>PT8S</Delay>
    </BootTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <UserId>S-1-5-18</UserId>
      <RunLevel>HighestAvailable</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>true</AllowHardTerminate>
    <StartWhenAvailable>true</StartWhenAvailable>
    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
    <Hidden>false</Hidden>
    <RunOnlyIfIdle>false</RunOnlyIfIdle>
    <WakeToRun>false</WakeToRun>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <Priority>4</Priority>
    <RestartOnFailure>
      <Interval>PT1M</Interval>
      <Count>999</Count>
    </RestartOnFailure>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>${escapeXml(svcExe)}</Command>
      <Arguments>${escapeXml(args)}</Arguments>
    </Exec>
  </Actions>
</Task>`;
}

/**
 * LAN clients cannot reach the host unless Windows lets inbound traffic through.
 * The active network is often classified "Public", where inbound is blocked by
 * default — the phone then silently falls back to the Tailscale overlay and every
 * frame takes an extra internet detour (high latency, low throughput).
 *
 * The app runs with highest available privileges, so it can install the rules
 * itself instead of leaving users to discover netsh.
 */
async function ensureLanFirewallRules() {
  if (process.platform !== 'win32') return;
  const rules = [
    { name: 'RemoteDeck Host (TCP 9601)', protocol: 'TCP', port: 9601 },
    { name: 'RemoteDeck Discovery (UDP 9602)', protocol: 'UDP', port: 9602 },
  ];
  for (const rule of rules) {
    try {
      const { stdout } = await execFileAsync('netsh', ['advfirewall', 'firewall', 'show', 'rule', `name=${rule.name}`], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 8000,
      });
      if (/RemoteDeck/i.test(String(stdout || ''))) continue;
    } catch {
      // Not present (or netsh could not read it) — fall through and try to add.
    }
    try {
      await execFileAsync(
        'netsh',
        [
          'advfirewall', 'firewall', 'add', 'rule',
          `name=${rule.name}`,
          'dir=in', 'action=allow',
          `protocol=${rule.protocol}`,
          `localport=${rule.port}`,
          'profile=private,public',
          'remoteip=localsubnet',
        ],
        { encoding: 'utf8', windowsHide: true, timeout: 8000 },
      );
      console.log(`[remote-deck] added firewall rule: ${rule.name}`);
    } catch (err) {
      console.warn(`[remote-deck] could not add firewall rule ${rule.name}: ${err.message}`);
    }
  }
}

/** Write a logon-trigger task that starts RemoteDeck with the highest available privileges. */
async function writeAutostartTaskXml(exePath) {
  const user = `${process.env.USERDOMAIN || ''}\\${process.env.USERNAME || ''}`.replace(/^\\/, '');
  const xml = `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.4" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>RemoteDeck host agent (highest privileges, logon)</Description>
  </RegistrationInfo>
  <Triggers>
    <LogonTrigger>
      <Enabled>true</Enabled>
      <UserId>${escapeXml(user)}</UserId>
    </LogonTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <UserId>${escapeXml(user)}</UserId>
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>HighestAvailable</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>true</AllowHardTerminate>
    <StartWhenAvailable>true</StartWhenAvailable>
    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>
    <IdleSettings>
      <StopOnIdleEnd>false</StopOnIdleEnd>
      <RestartOnIdle>false</RestartOnIdle>
    </IdleSettings>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
    <Hidden>false</Hidden>
    <RunOnlyIfIdle>false</RunOnlyIfIdle>
    <WakeToRun>false</WakeToRun>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <Priority>7</Priority>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>${escapeXml(exePath)}</Command>
    </Exec>
  </Actions>
</Task>`;
  const xmlPath = path.join(app.getPath('temp'), `remotedeck-task-${Date.now()}.xml`);
  await fs.writeFile(xmlPath, Buffer.from(`\ufeff${xml}`, 'utf16le'));
  return xmlPath;
}

async function loadSettings() {
  const userData = app.getPath('userData');
  const perUser = path.join(userData, 'settings.json');
  const p = servicePaths();
  const sysSettings = path.join(p.systemStateDir, 'settings.json');
  const legacyShared = path.join(p.dir, 'settings.json');

  const readJsonFile = async (filePath) => {
    try {
      const st = await fs.stat(filePath);
      const data = JSON.parse(await fs.readFile(filePath, 'utf8'));
      return { data, mtime: st.mtimeMs || 0 };
    } catch {
      return { data: null, mtime: 0 };
    }
  };

  let targetPath = perUser;
  let loaded = false;
  let needsPersist = false;

  if (isSecureDesktopInstance) {
    // SYSTEM-session host must never read/trust world-readable ProgramData\RemoteDeck\settings.json.
    targetPath = sysSettings;
    const sysRes = await readJsonFile(sysSettings);
    if (sysRes.data) {
      desktopSettings = { ...desktopSettings, ...sysRes.data };
      loaded = true;
    } else {
      needsPersist = true;
    }
  } else if (process.platform === 'win32' && isProcessElevated() && existsSync(p.systemStateDir) && (await canWriteDir(p.systemStateDir))) {
    targetPath = sysSettings;
    const sysRes = await readJsonFile(sysSettings);
    const perUserRes = await readJsonFile(perUser);
    if (sysRes.data) {
      desktopSettings = { ...desktopSettings, ...sysRes.data };
      loaded = true;
    } else if (perUserRes.data) {
      desktopSettings = { ...desktopSettings, ...perUserRes.data };
      loaded = true;
      needsPersist = true;
    } else {
      needsPersist = true;
    }
  } else {
    targetPath = perUser;
    const perUserRes = await readJsonFile(perUser);
    if (perUserRes.data) {
      desktopSettings = { ...desktopSettings, ...perUserRes.data };
      loaded = true;
    } else {
      const legacyRes = await readJsonFile(legacyShared);
      if (legacyRes.data) {
        desktopSettings = { ...desktopSettings, ...legacyRes.data };
        loaded = true;
        needsPersist = true;
      } else {
        needsPersist = true;
      }
    }
  }

  settingsPath = targetPath;
  if (!loaded) needsPersist = true;
  if (!String(desktopSettings.relayUrl || '').trim()) {
    desktopSettings.relayUrl = DEFAULT_RELAY_URL;
    needsPersist = true;
  }
  if (needsPersist) {
    try {
      await saveSettings();
    } catch {}
  }
}

async function saveSettings() {
  if (!settingsPath) return;
  try {
    await fs.mkdir(path.dirname(settingsPath), { recursive: true });
    await fs.writeFile(settingsPath, JSON.stringify(desktopSettings, null, 2), 'utf8');
  } catch (err) {
    if (err?.code === 'EACCES' || err?.code === 'EPERM') {
      const fallbackPath = path.join(app.getPath('userData'), 'settings.json');
      if (settingsPath !== fallbackPath) {
        settingsPath = fallbackPath;
        await fs.mkdir(path.dirname(fallbackPath), { recursive: true });
        await fs.writeFile(fallbackPath, JSON.stringify(desktopSettings, null, 2), 'utf8');
        return;
      }
    }
    throw err;
  }
}

function getPillWorkArea(preferWindowDisplay = false) {
  if (preferWindowDisplay && sessionPillWindow && !sessionPillWindow.isDestroyed()) {
    const b = sessionPillWindow.getBounds();
    const disp = screen.getDisplayNearestPoint({
      x: b.x + Math.round(b.width / 2),
      y: b.y + Math.round(b.height / 2),
    });
    if (disp?.workArea) return disp.workArea;
  }
  return screen.getPrimaryDisplay()?.workArea || { x: 0, y: 0, width: 1280, height: 800 };
}

function computePillBounds({ expanded = pillExpanded, preferWindowDisplay = false } = {}) {
  const area = getPillWorkArea(preferWindowDisplay);
  const side = desktopSettings.pillSide === 'left' ? 'left' : 'right';
  const rawRatio = Number(desktopSettings.pillTopRatio);
  const topRatio = Number.isFinite(rawRatio) ? Math.min(0.92, Math.max(0.05, rawRatio)) : 0.22;
  const width = expanded ? PILL_EXPANDED_W : PILL_COLLAPSED_W;
  const height = expanded ? PILL_EXPANDED_H : PILL_COLLAPSED_H;
  const margin = expanded ? 6 : 0;
  const x = side === 'left' ? area.x + margin : area.x + area.width - width - margin;
  const centerY = area.y + Math.round(area.height * topRatio);
  const minY = area.y + 8;
  const maxY = Math.max(minY, area.y + area.height - height - 8);
  const y = Math.max(minY, Math.min(maxY, centerY - Math.round(height / 2)));
  return { x, y, width, height, side, expanded };
}

function sendPillState(extra = {}) {
  if (!sessionPillWindow || sessionPillWindow.isDestroyed()) return;
  const side = desktopSettings.pillSide === 'left' ? 'left' : 'right';
  sessionPillWindow.webContents.send('rd:pill-state', {
    expanded: pillExpanded,
    side,
    hidden: pillHiddenForSession,
    ...extra,
  });
}

function applySessionPillBounds(options = {}) {
  if (!sessionPillWindow || sessionPillWindow.isDestroyed()) return;
  const next = computePillBounds(options);
  sessionPillWindow.setResizable(true);
  sessionPillWindow.setMinimumSize(20, 20);
  sessionPillWindow.setBounds({
    x: next.x,
    y: next.y,
    width: next.width,
    height: next.height,
  });
  sessionPillWindow.setResizable(false);
}

function syncSessionPill(status) {
  if (isSmokeTest || isHeadlessInstance) return;
  const activeCount = Number(status?.activeSessions || 0);
  if (activeCount <= 0) {
    pillLastActiveCount = 0;
    pillHiddenForSession = false;
    pillExpanded = false;
    pillDragging = false;
    if (sessionPillWindow && !sessionPillWindow.isDestroyed()) {
      sessionPillWindow.hide();
    }
    return;
  }

  const becameActive = pillLastActiveCount <= 0;
  pillLastActiveCount = activeCount;
  if (becameActive) {
    pillHiddenForSession = false;
    pillExpanded = true;
  }

  if (pillHiddenForSession) {
    if (sessionPillWindow && !sessionPillWindow.isDestroyed() && sessionPillWindow.isVisible()) {
      sessionPillWindow.hide();
    }
    return;
  }

  if (!sessionPillWindow || sessionPillWindow.isDestroyed()) {
    const initial = computePillBounds({ expanded: pillExpanded, preferWindowDisplay: false });
    sessionPillWindow = new BrowserWindow({
      width: initial.width,
      height: initial.height,
      minWidth: 20,
      minHeight: 20,
      x: initial.x,
      y: initial.y,
      frame: false,
      transparent: true,
      alwaysOnTop: true,
      resizable: false,
      minimizable: false,
      maximizable: false,
      skipTaskbar: true,
      show: false,
      webPreferences: {
        preload: preloadPillPath,
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    sessionPillWindow.setMinimumSize(20, 20);
    sessionPillWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    sessionPillWindow.webContents.on('will-navigate', (ev) => {
      ev.preventDefault();
    });
    sessionPillWindow.on('closed', () => {
      sessionPillWindow = null;
      pillDragging = false;
    });
    sessionPillWindow.webContents.once('did-finish-load', () => {
      if (sessionPillWindow && !sessionPillWindow.isDestroyed()) {
        sessionPillWindow.webContents.send('rd:host-status', currentStatus());
        sendPillState({ peek: true });
        if (!pillHiddenForSession && pillLastActiveCount > 0 && !sessionPillWindow.isVisible()) {
          if (!pillDragging) {
            applySessionPillBounds({ expanded: pillExpanded, preferWindowDisplay: true });
          }
          sessionPillWindow.showInactive();
        }
      }
    });
    void sessionPillWindow.loadFile(path.join(__dirname, 'session-pill.html'));
    return;
  } else {
    sessionPillWindow.webContents.send('rd:host-status', status);
    if (!pillDragging && becameActive) {
      applySessionPillBounds({ expanded: pillExpanded, preferWindowDisplay: true });
      sendPillState({ peek: true });
    }
  }

  if (sessionPillWindow && !sessionPillWindow.isDestroyed() && !sessionPillWindow.isVisible() && !sessionPillWindow.webContents.isLoading()) {
    if (!pillDragging) {
      applySessionPillBounds({ expanded: pillExpanded, preferWindowDisplay: true });
      sendPillState({ peek: becameActive || pillExpanded });
    }
    sessionPillWindow.showInactive();
  }
}

function broadcastUpdateState(st) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('rd:update-state', st);
  }
  refreshTrayMenu();
  if (
    !isSmokeTest &&
    !isHeadlessInstance &&
    (st?.status === 'ready' || st?.status === 'hot-ready') &&
    st.latestVersion &&
    notifiedReadyVersion !== `${st.status}:${st.latestVersion}` &&
    Notification.isSupported()
  ) {
    notifiedReadyVersion = `${st.status}:${st.latestVersion}`;
    try {
      const note = new Notification({
        title: `RemoteDeck v${st.latestVersion} 已就绪`,
        body: st.status === 'hot-ready' ? '前端热更新已就绪，点击热刷新即可生效' : '点击查看并重启完成自动升级',
      });
      note.on('click', () => showMainWindow());
      note.show();
    } catch {}
  }
}

function broadcastStatus(status) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('rd:host-status', status);
  }
  syncPowerSaveBlocker(Number(status?.activeSessions || 0));
  syncSessionPill(status);
  refreshTrayMenu(status);
}

function refreshTrayMenu(status) {
  if (!tray) return;
  const st = status || currentStatus();
  const up = updater?.getState();
  const updateMenuItem =
    up?.status === 'hot-ready'
      ? {
          label: `热刷新界面到 v${up.latestVersion}`,
          click: () => void updater?.installAndRestart(),
        }
      : up?.status === 'ready'
        ? {
            label: `重启升级到 v${up.latestVersion}`,
            click: () => void updater?.installAndRestart(),
          }
        : up?.status === 'available'
          ? {
              label: up.updateMode === 'hot' ? `立即热更新 (v${up.latestVersion})` : `下载更新 (v${up.latestVersion})`,
              click: () => void updater?.download(),
            }
          : up?.status === 'downloading'
            ? {
                label: `正在下载更新 ${up.progress}%`,
                enabled: false,
              }
            : up?.status === 'checking'
              ? {
                  label: '正在检查更新...',
                  enabled: false,
                }
              : {
                  label: `检查更新 (v${appVersion})`,
                  click: () => {
                    showMainWindow();
                    void updater?.check({ silent: false, autoDownload: Boolean(desktopSettings.autoUpdate) });
                  },
                };
  const menu = Menu.buildFromTemplate([
    {
      label: st ? `识别码: ${st.deviceId}` : 'RemoteDeck 运行中',
      enabled: false,
    },
    {
      label: st ? `访问密码: ${st.pin || '-'}` : '',
      visible: Boolean(st),
      enabled: false,
    },
    { type: 'separator' },
    {
      label: '打开主界面',
      click: () => showMainWindow(),
    },
    {
      label: '复制连接信息',
      click: () => {
        if (st) {
          clipboard.writeText(`识别码: ${st.deviceId}\n访问密码: ${st.pin}`);
        }
      },
    },
    {
      label: '刷新临时密码',
      enabled: Boolean(agent || reusedHostStatus),
      click: async () => {
        if (agent) await agent.regeneratePin();
        else if (reusedHostStatus) await callReusedHost('pin');
      },
    },
    {
      label: pillHiddenForSession ? '显示远程悬浮条' : '隐藏远程悬浮条',
      visible: Boolean(st && st.activeSessions > 0),
      click: () => {
        pillHiddenForSession = !pillHiddenForSession;
        if (!pillHiddenForSession) pillExpanded = true;
        else pillExpanded = false;
        syncSessionPill(currentStatus());
        refreshTrayMenu();
      },
    },
    {
      label: '断开全部远程连接',
      visible: Boolean(st && st.activeSessions > 0),
      click: async () => {
        if (agent) agent.disconnectAllSessions();
        else if (reusedHostStatus) await callReusedHost('disconnect-all');
      },
    },
    { type: 'separator' },
    updateMenuItem,
    ...(gpuDisabledMode
      ? [
          {
            label: '恢复硬件加速并重启',
            click: () => void restoreHardwareGpuRelaunch(),
          },
        ]
      : []),
    {
      label: '退出',
      click: () => {
        isQuitting = true;
        app.quit();
      },
    },
  ]);
  tray.setContextMenu(menu);
}

function kickMainWindowInteractive() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  try {
    mainWindow.webContents.focus();
  } catch {}
  try {
    mainWindow.webContents.invalidate();
  } catch {}
  try {
    mainWindow.webContents.send('rd:win-maximized', mainWindow.isMaximized());
  } catch {}
}

function showMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  if (!mainWindow.isVisible()) mainWindow.show();
  mainWindow.focus();
  kickMainWindowInteractive();
}

/** Path of the shared identity file used by both the GUI and the SYSTEM watchdog. */
async function ensureSharedIdentity(userData) {
  const p = servicePaths();
  const sysDir = p.systemStateDir;
  const sysId = path.join(sysDir, 'agent-identity.json');
  const legacyShared = path.join(p.dir, 'agent-identity.json');
  const legacyUser = path.join(userData, 'agent-identity.json');

  if (isSecureDesktopInstance) {
    try {
      await fs.mkdir(sysDir, { recursive: true });
      if (!existsSync(sysId) && existsSync(legacyShared)) {
        await fs.copyFile(legacyShared, sysId);
      }
      return sysId;
    } catch {}
    return sysId;
  }

  if (process.platform === 'win32' && isProcessElevated() && existsSync(sysDir) && (await canWriteDir(sysDir))) {
    try {
      if (!existsSync(sysId) && existsSync(legacyUser)) {
        await fs.copyFile(legacyUser, sysId);
      }
      return sysId;
    } catch {}
  }

  if (!existsSync(legacyUser) && existsSync(legacyShared)) {
    try {
      await fs.mkdir(userData, { recursive: true });
      await fs.copyFile(legacyShared, legacyUser);
    } catch {}
  }
  return legacyUser;
}

async function startHostAgent() {
  void ensureLanFirewallRules().catch(() => {});
  const userData = app.getPath('userData');
  // Identity must be shared: the SYSTEM-session watchdog and the normal desktop
  // app are different accounts, otherwise the device ID / PIN would differ.
  const identityPath = await ensureSharedIdentity(app.getPath('userData'));
  const controlToken = await ensureHostControlToken(identityPath);
  const preferredPort = isSmokeTest ? 0 : 9601;

  const makeAgent = (port) =>
    new HostAgent({
      lanPort: port,
      lanHost: '0.0.0.0',
      controlToken,
      discoveryPort: isSmokeTest ? 0 : 9602,
      relayUrl: desktopSettings.relayUrl || DEFAULT_RELAY_URL,
      relaySecret: desktopSettings.relaySecret || '',
      quickTunnel: desktopSettings.quickTunnel,
      tsnetEnabled: desktopSettings.tsnetEnabled,
      tsnetAuthKey: desktopSettings.tsnetAuthKey,
      tsnetStateDir: path.join(path.dirname(identityPath), 'tsnet-state'),
      tunnelToken: desktopSettings.tunnelToken,
      tunnelHostname: desktopSettings.tunnelHostname,
      deviceName: desktopSettings.deviceName || undefined,
      permanentPin: desktopSettings.permanentPin || '',
      passwordMode: desktopSettings.passwordMode || 'both',
      requireApproval: desktopSettings.requireApproval,
      autoRotatePin: desktopSettings.autoRotatePin,
      permissions: desktopSettings.permissions,
      configPath: identityPath,
      webDistDir,
      hotWebAllowedRoots: [hotWebBaseDir, bundledWebDistDir],
      onStatusChange: (st) => broadcastStatus(st),
      onChatMessage: (msg) => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('rd:host-chat', msg);
        }
        const hiddenOrBlur =
          !mainWindow ||
          mainWindow.isDestroyed() ||
          !mainWindow.isVisible() ||
          mainWindow.isMinimized() ||
          !mainWindow.isFocused();
        if (!isSmokeTest && msg?.from === 'remote' && hiddenOrBlur && Notification.isSupported()) {
          try {
            const note = new Notification({
              title: 'RemoteDeck 收到新消息',
              body: `${msg.sender || '控制端'}: ${String(msg.text || '').slice(0, 120)}`,
            });
            note.on('click', () => showMainWindow());
            note.show();
          } catch {}
        }
      },
      onApproveSession: async ({ channel }) => {
        if (isSmokeTest) return true;
        if (isHeadlessInstance) {
          writeDesktopLog('[approval] rejecting incoming connection: headless/SYSTEM session cannot display interactive approval dialog');
          return false;
        }
        const win = mainWindow && !mainWindow.isDestroyed() ? mainWindow : null;
        if (win) showMainWindow();
        const boxOpts = {
          type: 'question',
          buttons: ['允许远程控制', '拒绝'],
          defaultId: 0,
          cancelId: 1,
          title: 'RemoteDeck 连接请求',
          message: '检测到新的远程设备请求控制本机',
          detail: `连接方式: ${channel === 'webrtc' ? 'P2P 直连' : channel === 'relay' ? '外网中继' : '局域网直连'}`,
          noLink: true,
        };
        const result = await Promise.race([
          win ? dialog.showMessageBox(win, boxOpts) : dialog.showMessageBox(boxOpts),
          new Promise((resolve) => setTimeout(() => resolve({ response: 1 }), 25000)),
        ]);
        return result.response === 0;
      },
    });

  const enterReusedHost = async (other) => {
    console.warn(
      `[remote-deck] port ${preferredPort} is already served by RemoteDeck host ` +
        `${other.deviceId}; this instance will show its UI instead of starting a second agent.`,
    );
    reusedHostStatus = {
      ...other,
      lanPort: preferredPort,
      pin: other.pin || '',
      reusedHost: true,
    };
    if (webDistDir !== bundledWebDistDir) {
      await callReusedHost('hot-web', { dir: webDistDir }).catch(() => {});
    }
    await refreshReusedStatus(preferredPort);
    stopReusedStatusPolling();
    reusedStatusTimer = setInterval(() => {
      void refreshReusedStatus(preferredPort);
    }, 4000);
    reusedStatusTimer.unref?.();
    return reusedHostStatus;
  };

  // The LAN port must stay stable: phones cache the host address and the tsnet
  // tunnel forwards to it. Probe immediately on EADDRINUSE so GUI windows
  // launched while the boot service owns the port connect without stalling.
  if (preferredPort === 0) {
    agent = makeAgent(0);
    return await agent.start();
  }

  const retryDelays = [250, 500, 750, 1000, 1000];
  let lastErr = null;
  for (let attempt = 0; attempt <= retryDelays.length; attempt += 1) {
    const candidate = makeAgent(preferredPort);
    try {
      const status = await candidate.start();
      agent = candidate;
      return status;
    } catch (err) {
      lastErr = err;
      await candidate.stop().catch(() => {});
      if (!err || err.code !== 'EADDRINUSE') throw err;
      if (!isHeadlessInstance) {
        const other = await probeLocalHost(preferredPort);
        if (other && other.deviceId) {
          return await enterReusedHost(other);
        }
      }
      const delay = retryDelays[attempt];
      if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }

  if (isHeadlessInstance) {
    while (!isQuitting) {
      await new Promise((resolve) => setTimeout(resolve, 3000));
      if (isQuitting) break;
      const candidate = makeAgent(preferredPort);
      try {
        const status = await candidate.start();
        agent = candidate;
        return status;
      } catch (err) {
        lastErr = err;
        await candidate.stop().catch(() => {});
        if (!err || err.code !== 'EADDRINUSE') throw err;
      }
    }
    throw lastErr || new Error(`Port ${preferredPort} busy while shutting down`);
  }

  const other = await probeLocalHost(preferredPort);
  if (other && other.deviceId) {
    return await enterReusedHost(other);
  }

  console.warn(
    `[remote-deck] port ${preferredPort} stayed busy (${lastErr?.message || lastErr}); ` +
      'falling back to a random port — the phone must rediscover this host.',
  );
  agent = makeAgent(0);
  return await agent.start();
}

function assertTrustedIpcSender(ev) {
  const url = String(ev?.senderFrame?.url || ev?.sender?.getURL?.() || '');
  const port = currentStatus()?.lanPort;
  if (
    /^file:\/\/\/.*\/session-pill\.html(?:[?#]|$)/i.test(url) ||
    /^data:text\/html[;,]/i.test(url)
  ) {
    return;
  }
  if (/^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?(?:\/|$)/i.test(url)) {
    if (!port || new URL(url).port === String(port)) return;
  }
  throw new Error('Untrusted IPC sender');
}

function registerIpc() {
  const rawIpcHandle = electron.ipcMain.handle.bind(electron.ipcMain);
  const ipcMain = {
    handle: (channel, handler) =>
      rawIpcHandle(channel, (ev, ...args) => {
        assertTrustedIpcSender(ev);
        return handler(ev, ...args);
      }),
  };
  ipcMain.handle('rd:get-host-status', () => currentStatus() || null);
  ipcMain.handle('rd:regenerate-pin', async () =>
    agent ? await agent.regeneratePin() : await callReusedHost('pin'));
  ipcMain.handle('rd:set-permissions', async (_ev, perms) => {
    if (!agent && reusedHostStatus) {
      const res = await callReusedHost('permissions', { permissions: perms });
      if (res?.ok === false) {
        return desktopSettings.permissions;
      }
      const next = { ...desktopSettings.permissions, ...(res?.permissions || perms) };
      desktopSettings.permissions = next;
      await saveSettings();
      return next;
    }
    const next = agent?.setPermissions(perms);
    if (next) {
      desktopSettings.permissions = { ...desktopSettings.permissions, ...next };
      await saveSettings();
    }
    return next || desktopSettings.permissions;
  });
  ipcMain.handle('rd:set-quick-tunnel', async (_ev, enabled) => {
    const nextEnabled = Boolean(enabled);
    if (!agent && reusedHostStatus) {
      const res = await callReusedHost('tunnel', { enabled: nextEnabled });
      if (res?.ok === false) return currentStatus();
      desktopSettings.quickTunnel = nextEnabled;
    } else {
      desktopSettings.quickTunnel = nextEnabled;
      agent?.setQuickTunnel(desktopSettings.quickTunnel);
    }
    await saveSettings();
    return currentStatus();
  });
  ipcMain.handle('rd:set-relay-config', async (_ev, cfg) => {
    const nextRelayUrl = String(cfg?.relayUrl || '').trim() || DEFAULT_RELAY_URL;
    const nextRelaySecret = String(cfg?.relaySecret || '').trim();
    if (!agent && reusedHostStatus) {
      const res = await callReusedHost('relay', {
        relayUrl: nextRelayUrl,
        relaySecret: nextRelaySecret,
      });
      if (res?.ok === false) return currentStatus();
      desktopSettings.relayUrl = nextRelayUrl;
      desktopSettings.relaySecret = nextRelaySecret;
    } else {
      desktopSettings.relayUrl = nextRelayUrl;
      desktopSettings.relaySecret = nextRelaySecret;
      agent?.setRelayConfig({
        relayUrl: desktopSettings.relayUrl,
        relaySecret: desktopSettings.relaySecret,
      });
    }
    await saveSettings();
    return currentStatus();
  });
  ipcMain.handle('rd:get-relay-config', () => ({
    relayUrl: desktopSettings.relayUrl || DEFAULT_RELAY_URL,
    relaySecret: desktopSettings.relaySecret || '',
  }));
  ipcMain.handle('rd:set-tsnet-config', async (_ev, cfg) => {
    const nextEnabled = typeof cfg?.enabled === 'boolean' ? cfg.enabled : desktopSettings.tsnetEnabled;
    const nextAuthKey = typeof cfg?.authKey === 'string' ? cfg.authKey.trim() : desktopSettings.tsnetAuthKey;
    if (!agent && reusedHostStatus) {
      const res = await callReusedHost('tsnet', {
        enabled: nextEnabled,
        authKey: nextAuthKey,
      });
      if (res?.ok === false) return currentStatus();
      desktopSettings.tsnetEnabled = nextEnabled;
      desktopSettings.tsnetAuthKey = nextAuthKey;
    } else {
      desktopSettings.tsnetEnabled = nextEnabled;
      desktopSettings.tsnetAuthKey = nextAuthKey;
      agent?.setTsnetConfig({
        enabled: desktopSettings.tsnetEnabled,
        authKey: desktopSettings.tsnetAuthKey,
      });
    }
    await saveSettings();
    return currentStatus();
  });
  ipcMain.handle('rd:logout-tsnet', async () => {
    if (!agent && reusedHostStatus) {
      const res = await callReusedHost('tsnet-logout', {});
      if (res?.ok === false) return currentStatus();
      desktopSettings.tsnetEnabled = false;
      desktopSettings.tsnetAuthKey = '';
    } else {
      desktopSettings.tsnetEnabled = false;
      desktopSettings.tsnetAuthKey = '';
      agent?.logoutTsnet();
    }
    await saveSettings();
    return currentStatus();
  });
  ipcMain.handle('rd:set-security', async (_ev, sec) => {
    if (!agent && reusedHostStatus) {
      const res = await callReusedHost('security', sec || {});
      if (res?.ok === false) return currentStatus();
      if (typeof sec?.requireApproval === 'boolean') desktopSettings.requireApproval = sec.requireApproval;
      if (typeof sec?.autoRotatePin === 'boolean') desktopSettings.autoRotatePin = sec.autoRotatePin;
      await saveSettings();
      return currentStatus();
    }
    const next = agent?.setSecurityOptions(sec);
    if (typeof next?.requireApproval === 'boolean') desktopSettings.requireApproval = next.requireApproval;
    if (typeof next?.autoRotatePin === 'boolean') desktopSettings.autoRotatePin = next.autoRotatePin;
    await saveSettings();
    return currentStatus();
  });
  ipcMain.handle('rd:set-permanent-password', async (_ev, payload) => {
    const nextPw = payload?.password !== undefined ? String(payload.password || '').trim() : desktopSettings.permanentPin;
    let nextMode = payload?.mode && ['both', 'temp', 'permanent'].includes(payload.mode)
      ? payload.mode
      : desktopSettings.passwordMode;
    if (nextMode === 'permanent' && !nextPw) {
      nextMode = 'both';
    }
    if (!agent && reusedHostStatus) {
      const res = await callReusedHost('security', {
        permanentPassword: nextPw,
        passwordMode: nextMode,
      });
      if (res?.ok === false) return currentStatus();
      desktopSettings.permanentPin = nextPw;
      desktopSettings.passwordMode = nextMode;
    } else {
      desktopSettings.permanentPin = nextPw;
      desktopSettings.passwordMode = nextMode;
      await agent?.setPermanentPassword(desktopSettings.permanentPin, desktopSettings.passwordMode);
    }
    await saveSettings();
    return currentStatus();
  });
  ipcMain.handle('rd:set-device-name', async (_ev, name) => {
    const clean = String(name || '').trim().slice(0, 64);
    if (!clean) return currentStatus();
    if (!agent && reusedHostStatus) {
      const res = await callReusedHost('security', { deviceName: clean });
      if (res?.ok === false) return currentStatus();
      desktopSettings.deviceName = clean;
    } else {
      desktopSettings.deviceName = clean;
      await agent?.setDeviceName(clean);
    }
    await saveSettings();
    return currentStatus();
  });
  ipcMain.handle('rd:send-wol', async (_ev, payload) => {
    try {
      return await sendWakeOnLan(payload?.mac, payload?.broadcast, payload?.port);
    } catch (err) {
      return { ok: false, error: err?.message || 'Wake-on-LAN failed' };
    }
  });
  ipcMain.handle('rd:send-host-chat', async (_ev, payload) => {
    const text = String(payload?.text || '').trim();
    if (!text) return null;
    if (!agent && reusedHostStatus) {
      const res = await callReusedHost('chat', { text, sender: payload?.sender });
      return res?.message || null;
    }
    return agent?.sendHostChat(text, payload?.sender) || null;
  });
  ipcMain.handle('rd:disconnect-all-sessions', async () => {
    if (!agent && reusedHostStatus) return await callReusedHost('disconnect-all');
    return agent ? agent.disconnectAllSessions() : { ok: false, disconnected: 0 };
  });
  ipcMain.handle('rd:probe-nat', async () => {
    const exeName = process.platform === 'win32' ? 'remotedeck-stun.exe' : 'remotedeck-stun';
    const candidates = [
      path.resolve(__dirname, '../../../node_modules/@remote-deck/host-agent/bin', exeName),
      process.resourcesPath ? path.join(process.resourcesPath, 'app/node_modules/@remote-deck/host-agent/bin', exeName) : '',
      path.resolve(__dirname, '../../../packages/host-agent/bin', exeName),
    ].filter(Boolean);
    const stunBin = candidates.find((p) => existsSync(p));
    if (!stunBin) {
      return { ok: false, error: '未找到 STUN 探测组件' };
    }
    return await new Promise((resolve) => {
      execFile(stunBin, ['--timeout-ms', '1500'], { timeout: 6000 }, (err, stdout) => {
        if (err) {
          resolve({ ok: false, error: err.message || '网络探测超时' });
          return;
        }
        try {
          const report = JSON.parse(String(stdout || '{}').trim());
          resolve({ ok: true, report });
        } catch {
          resolve({ ok: false, error: '探测结果解析失败' });
        }
      });
    });
  });
  ipcMain.handle('rd:show-main-window', () => {
    showMainWindow();
    return true;
  });
  ipcMain.handle('rd:pill-set-expanded', (_ev, expanded) => {
    const nextExpanded = Boolean(expanded);
    if (pillDragging) return false;
    pillExpanded = nextExpanded;
    if (sessionPillWindow && !sessionPillWindow.isDestroyed()) {
      applySessionPillBounds({ expanded: pillExpanded, preferWindowDisplay: true });
      sendPillState();
    }
    return pillExpanded;
  });
  ipcMain.handle('rd:pill-hide', (_ev, hidden = true) => {
    pillHiddenForSession = Boolean(hidden);
    if (pillHiddenForSession) pillExpanded = false;
    syncSessionPill(currentStatus());
    refreshTrayMenu();
    return pillHiddenForSession;
  });
  ipcMain.handle('rd:pill-drag-by', (_ev, { dx = 0, dy = 0 } = {}) => {
    if (!sessionPillWindow || sessionPillWindow.isDestroyed()) return null;
    pillDragging = true;
    const b = sessionPillWindow.getBounds();
    const displays = screen.getAllDisplays();
    const rawX = Math.round(b.x + Number(dx || 0));
    const rawY = Math.round(b.y + Number(dy || 0));
    const targetArea =
      screen.getDisplayNearestPoint({
        x: rawX + Math.round(b.width / 2),
        y: rawY + Math.round(b.height / 2),
      })?.workArea || getPillWorkArea(true);
    let minAllX = targetArea.x;
    let maxAllX = targetArea.x + targetArea.width;
    for (const d of displays) {
      if (d?.workArea) {
        minAllX = Math.min(minAllX, d.workArea.x);
        maxAllX = Math.max(maxAllX, d.workArea.x + d.workArea.width);
      }
    }
    const nextX = Math.max(minAllX, Math.min(Math.max(minAllX, maxAllX - b.width), rawX));
    const nextY = Math.max(targetArea.y + 4, Math.min(Math.max(targetArea.y + 4, targetArea.y + targetArea.height - b.height - 4), rawY));
    sessionPillWindow.setPosition(nextX, nextY);
    return { x: nextX, y: nextY };
  });
  ipcMain.handle('rd:pill-snap', async () => {
    pillDragging = false;
    if (!sessionPillWindow || sessionPillWindow.isDestroyed()) return null;
    const b = sessionPillWindow.getBounds();
    const area = getPillWorkArea(true);
    const centerX = b.x + b.width / 2;
    const centerY = b.y + b.height / 2;
    const nextSide = centerX < area.x + area.width / 2 ? 'left' : 'right';
    const nextRatio = Math.max(0.05, Math.min(0.92, (centerY - area.y) / Math.max(1, area.height)));
    desktopSettings.pillSide = nextSide;
    desktopSettings.pillTopRatio = Number(nextRatio.toFixed(4));
    applySessionPillBounds({ expanded: pillExpanded, preferWindowDisplay: true });
    sendPillState();
    try {
      await saveSettings();
    } catch {}
    return { side: nextSide, topRatio: desktopSettings.pillTopRatio, expanded: pillExpanded };
  });
  ipcMain.handle('rd:win-minimize', () => {
    setImmediate(() => {
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.minimize();
    });
  });
  ipcMain.handle('rd:win-toggle-maximize', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return false;
    if (mainWindow.isMaximized()) mainWindow.unmaximize();
    else mainWindow.maximize();
    return mainWindow.isMaximized();
  });
  ipcMain.handle('rd:win-close', () => {
    setImmediate(() => {
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.close();
    });
  });
  ipcMain.handle('rd:win-is-maximized', () => Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isMaximized()));

  const localFiles = new FileService();
  ipcMain.handle('rd:local-fs-roots', async () => localFiles.listRoots());
  ipcMain.handle('rd:local-fs-list', async (_ev, dirPath) => localFiles.listDir(dirPath));
  ipcMain.handle('rd:local-fs-mkdir', async (_ev, dirPath) => localFiles.mkdir(dirPath));
  ipcMain.handle('rd:local-fs-rename', async (_ev, { oldPath, newPath }) => localFiles.rename(oldPath, newPath));
  ipcMain.handle('rd:local-fs-delete', async (_ev, targetPath) => localFiles.remove(targetPath));
  ipcMain.handle('rd:local-fs-read-chunk', async (_ev, { filePath, offset = 0, length = 65536 }) => {
    const validated = validateLocalReadChunkArgs({ filePath, offset, length });
    const safePath = await localFiles.assertAllowed(validated.filePath);
    const fh = await fs.open(safePath, 'r');
    try {
      const st = await fh.stat();
      if (!st.isFile()) {
        throw new Error('只能读取普通文件');
      }
      const readLen = validated.offset >= st.size
        ? 0
        : Math.min(validated.length, st.size - validated.offset);
      const buf = Buffer.alloc(readLen);
      const { bytesRead } = readLen > 0 ? await fh.read(buf, 0, readLen, validated.offset) : { bytesRead: 0 };
      return { ok: true, size: st.size, bytes: new Uint8Array(buf.subarray(0, bytesRead)) };
    } finally {
      await fh.close();
    }
  });
  ipcMain.handle('rd:local-fs-write-chunk', async (_ev, { filePath, offset = 0, bytes, truncate = false, baseDir = '' }) => {
    if (typeof filePath !== 'string' || !filePath.trim() || /^\\\\[.?]\\/.test(filePath.trim())) {
      throw new Error('无效的写入路径');
    }
    const writeOffset = Number(offset);
    if (!Number.isFinite(writeOffset) || writeOffset < 0) {
      throw new Error('无效的写入偏移量');
    }
    const safePath = await localFiles.assertAllowed(filePath);
    if (baseDir) {
      const safeBase = await localFiles.assertAllowed(baseDir);
      const rel = path.relative(safeBase, safePath);
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
        throw new Error('拒绝写入目标目录之外的路径');
      }
    }
    await fs.mkdir(path.dirname(safePath), { recursive: true });
    let fh;
    try {
      fh = await fs.open(safePath, truncate ? 'w' : 'r+');
    } catch {
      fh = await fs.open(safePath, 'w+');
    }
    try {
      const buf = Buffer.from(bytes || []);
      const { bytesWritten } = buf.length > 0 ? await fh.write(buf, 0, buf.length, writeOffset) : { bytesWritten: 0 };
      return { ok: true, written: bytesWritten };
    } finally {
      await fh.close();
    }
  });
  ipcMain.handle('rd:set-privacy', async (_ev, enabled) => {
    try {
      if (!agent && reusedHostStatus) {
        const res = await callReusedHost('privacy', { enabled: Boolean(enabled) });
        return { ok: res?.ok !== false, error: res?.error, status: currentStatus() };
      }
      await agent?.setPrivacy(Boolean(enabled));
      return { ok: true, status: currentStatus() };
    } catch (err) {
      return { ok: false, error: err?.message || '隐私黑屏开启失败', status: currentStatus() };
    }
  });
  ipcMain.handle('rd:relaunch-admin', async () => {
    if (process.platform !== 'win32') return false;
    const exe = process.execPath.replace(/'/g, "''");
    const extraArgv = app.isPackaged ? [] : process.argv.slice(1);
    const args = extraArgv.length > 0
      ? ` -ArgumentList '${extraArgv.map((a) => a.replace(/'/g, "''")).join("','")}'`
      : '';
    // Release single-instance lock before prompting UAC so the elevated child can take over,
    // while keeping our current agent alive until UAC actually succeeds.
    app.releaseSingleInstanceLock();
    try {
      await execFileAsync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-WindowStyle',
          'Hidden',
          '-Command',
          `$p = Start-Process -FilePath '${exe}'${args} -Verb RunAs -PassThru; if ($null -eq $p) { exit 1 }`,
        ],
        { windowsHide: true, timeout: 60_000 },
      );
      await stopOwnedAgentAndQuit(true);
      return true;
    } catch {
      app.requestSingleInstanceLock();
      return false;
    }
  });
  ipcMain.handle('rd:set-tunnel-config', async (_ev, cfg) => {
    const nextToken = String(cfg?.token || '').trim();
    const nextHostname = String(cfg?.hostname || '').trim();
    if (!agent && reusedHostStatus) {
      const res = await callReusedHost('tunnel-config', {
        token: nextToken,
        hostname: nextHostname,
      });
      if (res?.ok === false) return currentStatus();
      desktopSettings.tunnelToken = nextToken;
      desktopSettings.tunnelHostname = nextHostname;
    } else {
      desktopSettings.tunnelToken = nextToken;
      desktopSettings.tunnelHostname = nextHostname;
      agent?.setTunnelConfig({
        token: desktopSettings.tunnelToken,
        hostname: desktopSettings.tunnelHostname,
      });
    }
    await saveSettings();
    return currentStatus();
  });
  ipcMain.handle('rd:get-tunnel-config', () => ({
    token: desktopSettings.tunnelToken || '',
    hostname: desktopSettings.tunnelHostname || '',
    named: Boolean(desktopSettings.tunnelToken),
  }));
  ipcMain.handle('rd:get-admin-autostart', async () => {
    if (process.platform !== 'win32') return false;
    return await taskExists(AUTOSTART_TASK);
  });
  ipcMain.handle('rd:set-admin-autostart', async (_ev, enabled) => {
    if (process.platform !== 'win32') return false;
    try {
      if (enabled) {
        // Register via task XML so quoting and RunLevel are exact (schtasks /TR
        // mangles paths with spaces on some Windows builds).
        const xmlPath = await writeAutostartTaskXml(process.execPath);
        try {
          try {
            await execFileAsync('schtasks', ['/Create', '/TN', AUTOSTART_TASK, '/XML', xmlPath, '/F'], {
              windowsHide: true,
              timeout: 15_000,
            });
          } catch {
            await runElevatedBat([
              `schtasks /Create /TN "${AUTOSTART_TASK}" /XML "${xmlPath}" /F`,
            ]);
          }
        } finally {
          await fs.rm(xmlPath, { force: true }).catch(() => {});
        }
      } else {
        try {
          await execFileAsync('schtasks', ['/Delete', '/TN', AUTOSTART_TASK, '/F'], {
            windowsHide: true,
            timeout: 15_000,
          });
        } catch {
          await runElevatedBat([
            `schtasks /Delete /TN "${AUTOSTART_TASK}" /F`,
          ]);
        }
      }
      return await taskExists(AUTOSTART_TASK);
    } catch {
      return false;
    }
  });
  ipcMain.handle('rd:get-service-status', async () => {
    if (process.platform !== 'win32') return { supported: false };
    const p = servicePaths();
    let mode = 'user';
    for (const cfgPath of [p.config, p.legacyConfig]) {
      try {
        const raw = JSON.parse(await fs.readFile(cfgPath, 'utf8'));
        if (raw.systemSession) mode = 'system';
        break;
      } catch {}
    }
    const [running, hasBootTask] = await Promise.all([svcProcessRunning(), taskExists(BOOT_TASK)]);
    return {
      supported: true,
      installed: hasBootTask || running,
      running,
      mode,
      elevated: Boolean(currentStatus()?.elevated),
      exeAvailable: Boolean(resolveSvcExe()),
    };
  });

  ipcMain.handle('rd:install-service', async (_ev, mode = 'user') => {
    if (process.platform !== 'win32') return { ok: false, error: '仅支持 Windows' };
    const p = servicePaths();
    const svcExe = resolveSvcExe();
    if (!svcExe) return { ok: false, error: '未找到 remote-deck-svc.exe（请先运行 npm run build:native）' };
    const programFilesAppDir = path.join(process.env.ProgramFiles || 'C:\\Program Files', 'RemoteDeck');
    const currentAppDir = path.dirname(process.execPath);
    const needProgramFilesStage = Boolean(app.isPackaged && mode === 'system');
    const desiredAppPath = needProgramFilesStage
      ? path.join(programFilesAppDir, 'RemoteDeck.exe')
      : process.execPath;
    const cfgPayload = JSON.stringify(
      {
        appPath: desiredAppPath,
        args: mode === 'system' ? ['--secure-desktop'] : ['--headless'],
        restart: true,
        systemSession: mode === 'system',
      },
      null,
      2,
    );
    try {
      const stagedSvcExe = path.join(p.serviceDir, 'remote-deck-svc.exe');
      const sameSvcPath = path.resolve(svcExe).toLowerCase() === path.resolve(stagedSvcExe).toLowerCase();
      const args = `--config "${p.config}"${mode === 'system' ? ' --system-session' : ''}`;
      const xml = bootTaskXml(stagedSvcExe, args);
      const xmlPath = path.join(app.getPath('temp'), `remotedeck-boot-${Date.now()}.xml`);
      const tempCfgPath = path.join(app.getPath('temp'), `remotedeck-svc-cfg-${Date.now()}.json`);
      await fs.writeFile(xmlPath, Buffer.from(`\ufeff${xml}`, 'utf16le'));
      await fs.writeFile(tempCfgPath, cfgPayload, 'utf8');
      try {
        const cmds = [
          `schtasks /End /TN "${BOOT_TASK}" || ver >nul`,
          `taskkill /IM remote-deck-svc.exe /T /F || ver >nul`,
          `mkdir "${p.dir}" 2>nul || ver >nul`,
          `mkdir "${p.serviceDir}" 2>nul || ver >nul`,
          `del /F /Q "${path.join(p.dir, 'control-token')}" 2>nul || ver >nul`,
        ];
        if (mode === 'system') {
          cmds.push(`mkdir "${p.systemStateDir}" 2>nul || ver >nul`);
          const userDataDir = app.getPath('userData');
          const seedIdentity = [
            path.join(userDataDir, 'agent-identity.json'),
            path.join(p.dir, 'agent-identity.json'),
          ].find((c) => existsSync(c));
          const targetSysIdentity = path.join(p.systemStateDir, 'agent-identity.json');
          if (seedIdentity) {
            cmds.push(`if not exist "${targetSysIdentity}" copy /Y "${seedIdentity}" "${targetSysIdentity}"`);
          }
          const seedSettings = [
            path.join(userDataDir, 'settings.json'),
            path.join(p.dir, 'settings.json'),
          ].find((c) => existsSync(c));
          const targetSysSettings = path.join(p.systemStateDir, 'settings.json');
          if (seedSettings) {
            cmds.push(`if not exist "${targetSysSettings}" copy /Y "${seedSettings}" "${targetSysSettings}"`);
          }
        }
        if (needProgramFilesStage && path.resolve(currentAppDir).toLowerCase() !== path.resolve(programFilesAppDir).toLowerCase()) {
          cmds.push(
            `mkdir "${programFilesAppDir}" 2>nul || ver >nul`,
            buildRobocopyStageCommand(currentAppDir, programFilesAppDir),
          );
        }
        if (needProgramFilesStage) {
          cmds.push(
            `icacls "${programFilesAppDir}" /setowner "*S-1-5-32-544" /T /C /Q`,
            `icacls "${programFilesAppDir}" /inheritance:r /grant:r "*S-1-5-18:(OI)(CI)F" "*S-1-5-32-544:(OI)(CI)F" "*S-1-5-32-545:(OI)(CI)RX" /T /C /Q`,
          );
        }
        cmds.push(
          `del /F /Q "${p.legacyConfig}" 2>nul || ver >nul`,
          `del /F /Q "${p.legacyExe}" 2>nul || ver >nul`,
          `copy /Y "${tempCfgPath}" "${p.config}"`,
        );
        if (!sameSvcPath) {
          cmds.push(`copy /Y "${svcExe}" "${stagedSvcExe}"`);
        }
        cmds.push(
          ...buildServiceAclCommands({
            dir: p.dir,
            serviceDir: p.serviceDir,
            systemStateDir: p.systemStateDir,
            mode,
          }),
          `schtasks /Create /TN "${BOOT_TASK}" /XML "${xmlPath}" /F`,
          `schtasks /Run /TN "${BOOT_TASK}"`,
        );

        if (isProcessElevated()) {
          const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
          const batPath = path.join(app.getPath('temp'), `remotedeck-admin-${stamp}.cmd`);
          const lines = ['@echo off', 'chcp 65001 >nul'];
          for (const cmd of cmds) {
            lines.push(`(${cmd})`, 'if errorlevel 1 exit /b 1');
          }
          await fs.writeFile(batPath, `${lines.join('\r\n')}\r\n`, 'utf8');
          try {
            await execFileAsync('cmd.exe', ['/c', batPath], { encoding: 'utf8', windowsHide: true, timeout: 180_000 });
          } finally {
            await fs.rm(batPath, { force: true }).catch(() => {});
          }
        } else {
          await runElevatedBat(cmds);
        }
      } finally {
        await fs.rm(xmlPath, { force: true }).catch(() => {});
        await fs.rm(tempCfgPath, { force: true }).catch(() => {});
      }
      if (!(await taskExists(BOOT_TASK))) {
        return { ok: false, error: '计划任务未创建（可能未授予管理员权限）' };
      }
      // The boot service is now the single owner of the host; remove the logon
      // autostart entries so a second instance cannot fight it for the LAN port.
      await clearLogonAutostart();
      return { ok: true };
    } catch (err) {
      return { ok: false, error: String(err?.message || err) };
    }
  });

  ipcMain.handle('rd:uninstall-service', async () => {
    if (process.platform !== 'win32') return { ok: false, error: '仅支持 Windows' };
    const p = servicePaths();
    try {
      const restoreCmds = [
        `schtasks /End /TN "${BOOT_TASK}" || ver >nul`,
        `schtasks /Delete /TN "${BOOT_TASK}" /F || ver >nul`,
        `taskkill /IM remote-deck-svc.exe /T /F || ver >nul`,
        `rmdir /S /Q "${p.serviceDir}" 2>nul || ver >nul`,
        `del /F /Q "${path.join(p.dir, 'control-token')}" 2>nul || ver >nul`,
        `del /F /Q "${p.legacyConfig}" 2>nul || ver >nul`,
        `del /F /Q "${p.legacyExe}" 2>nul || ver >nul`,
        `if exist "${p.dir}" icacls "${p.dir}" /setowner "*S-1-5-32-544" /T /C /Q || ver >nul`,
        `if exist "${p.dir}" icacls "${p.dir}" /inheritance:r /grant:r "*S-1-5-18:(OI)(CI)F" "*S-1-5-32-544:(OI)(CI)F" "*S-1-5-32-545:(OI)(CI)RX" /T /C /Q || ver >nul`,
      ];
      if (isProcessElevated()) {
        for (const c of restoreCmds) {
          try { await execFileAsync('cmd.exe', ['/c', c], { windowsHide: true, timeout: 30_000 }); } catch {}
        }
      } else {
        await runElevatedBat(restoreCmds);
      }
      return { ok: true };
    } catch (err) {
      return { ok: false, error: String(err?.message || err) };
    }
  });

  ipcMain.handle('rd:get-auto-launch', () => {
    if (!app.isPackaged) return false;
    return Boolean(app.getLoginItemSettings().openAtLogin);
  });
  ipcMain.handle('rd:set-auto-launch', (_ev, enabled) => {
    const openAtLogin = Boolean(enabled);
    if (app.isPackaged) {
      app.setLoginItemSettings({ openAtLogin });
      return Boolean(app.getLoginItemSettings().openAtLogin);
    }
    return false;
  });
  ipcMain.handle('rd:update-get-state', () => updater?.getState() || null);
  ipcMain.handle('rd:update-check', async () => {
    if (!updater) return null;
    return await updater.check({ silent: false, autoDownload: Boolean(desktopSettings.autoUpdate !== false) });
  });
  ipcMain.handle('rd:update-download', async () => (updater ? await updater.download() : null));
  ipcMain.handle('rd:update-install', async () => (updater ? await updater.installAndRestart() : { ok: false, error: 'Updater not ready' }));
  ipcMain.handle('rd:update-open-release', () => {
    const st = updater?.getState();
    const url = st?.downloadPageUrl || st?.releaseUrl || `https://github.com/${DEFAULT_GITHUB_REPO}/releases`;
    return safeOpenExternal(url);
  });
  ipcMain.handle('rd:update-set-auto', async (_ev, enabled) => {
    desktopSettings.autoUpdate = Boolean(enabled);
    await saveSettings();
    return updater ? updater.setAutoUpdate(desktopSettings.autoUpdate) : null;
  });
  ipcMain.handle('rd:relaunch-safe-gpu', async () => {
    await triggerGpuFallbackRelaunch('manual');
    return true;
  });
}

app.on('window-all-closed', (e) => {
  if (!isQuitting && !isSmokeTest) {
    e.preventDefault();
  }
});

if (gotLock) {
  app.on('second-instance', () => {
    if (!isHeadlessInstance) showMainWindow();
  });

  app.whenReady().then(async () => {
  await loadSettings();
  updater = createDesktopUpdater({
    repo: DEFAULT_GITHUB_REPO,
    currentVersion: appVersion,
    activeWebVersion: initialHotWeb.version,
    hotWebDir: hotWebBaseDir,
    isPackaged: app.isPackaged,
    tempDir: app.getPath('temp'),
    autoUpdate: desktopSettings.autoUpdate !== false,
    getRelayBaseUrl: () => {
      const r = String(desktopSettings.relayUrl || '').trim();
      if (!r) return DEFAULT_RELAY_URL;
      return r.replace(/^wss:/i, 'https:').replace(/^ws:/i, 'http:').replace(/\/ws$/i, '');
    },
    canHotUpdate: () => Boolean(agent) || !reusedHostStatus,
    onStateChange: (st) => broadcastUpdateState(st),
    onHotWebApplied: async ({ dir }) => {
      if (agent) {
        agent.setWebDistDir(dir);
        webDistDir = dir;
      } else if (reusedHostStatus) {
        const res = await callReusedHost('hot-web', { dir });
        if (!res?.ok) {
          throw new Error(res?.error || '热更新未能应用到宿主进程');
        }
        webDistDir = dir;
      } else {
        webDistDir = dir;
      }
    },
    onReloadForHotUpdate: () => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.reloadIgnoringCache();
      }
    },
    onBeforeQuitForUpdate: async () => {
      await stopOwnedAgentAndQuit(false);
    },
  });
  registerIpc();
  const status = await startHostAgent();

  // Windows groups taskbar buttons by AppUserModelID; without an explicit one
  // the packaged app inherits electron.exe's identity and shows its icon.
  if (process.platform === 'win32') {
    app.setAppUserModelId('com.remotedeck.desktop');
  }
  app.setName('RemoteDeck');

  if (isHeadlessInstance && !isSmokeTest) {
    return;
  }

  const iconPath = path.join(__dirname, '..', 'assets', 'remotedeck.ico');
  const hasIco = existsSync(iconPath);
  const iconImg = hasIco
    ? nativeImage.createFromPath(iconPath)
    : nativeImage.createFromBuffer(buildAppIconPng(64));

  if (!isSmokeTest) {
    tray = new Tray(iconImg);
    tray.setToolTip(`RemoteDeck (${status.deviceId})`);
    tray.on('double-click', () => showMainWindow());
    refreshTrayMenu(status);
    if (!isHeadlessInstance) {
      const redockPill = () => {
        if (pillDragging) return;
        if (sessionPillWindow && !sessionPillWindow.isDestroyed() && sessionPillWindow.isVisible()) {
          applySessionPillBounds({ expanded: pillExpanded, preferWindowDisplay: true });
          sendPillState();
        }
      };
      screen.on('display-metrics-changed', redockPill);
      screen.on('display-removed', redockPill);
    }
  }

  mainWindow = new BrowserWindow({
    width: 1180,
    height: 820,
    minWidth: 380,
    minHeight: 560,
    show: !isSmokeTest,
    frame: process.platform !== 'win32',
    backgroundColor: '#f4f5f7',
    title: 'RemoteDeck',
    icon: process.platform === 'win32' && hasIco ? iconPath : iconImg,
    autoHideMenuBar: true,
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      // Keep Chromium's default backgroundThrottling (true): HostAgent runs in
      // the Node main process (protected by powerSaveBlocker), whereas setting
      // backgroundThrottling: false triggers an Electron 44/45 Windows bug
      // (#54694 / #56379) that skips OnShowWithPageVisibility on restore/show
      // and leaves Chrome_RenderWidgetHostHWND permanently hidden (vis=False).
    },
  });

  // Keep page zoom locked at 100% so remote canvas pixels stay aligned to physical DPR.
  mainWindow.webContents.setZoomFactor(1);
  mainWindow.webContents.setVisualZoomLevelLimits(1, 1).catch(() => {});

  mainWindow.on('maximize', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('rd:win-maximized', true);
    }
  });
  mainWindow.on('unmaximize', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('rd:win-maximized', false);
    }
  });
  mainWindow.on('restore', () => {
    kickMainWindowInteractive();
  });
  mainWindow.on('show', () => {
    kickMainWindowInteractive();
  });

  mainWindow.webContents.session.webRequest.onBeforeSendHeaders(
    { urls: [`http://127.0.0.1:${status.lanPort}/*`, `http://localhost:${status.lanPort}/*`, `ws://127.0.0.1:${status.lanPort}/*`, `ws://localhost:${status.lanPort}/*`] },
    (details, callback) => {
      try {
        const u = new URL(details.url);
        const port = currentStatus()?.lanPort || status.lanPort;
        if (
          mainWindow &&
          !mainWindow.isDestroyed() &&
          details.webContentsId === mainWindow.webContents.id &&
          (u.hostname === '127.0.0.1' || u.hostname === 'localhost') &&
          String(u.port || '80') === String(port) &&
          reusedControlToken
        ) {
          callback({ requestHeaders: { ...details.requestHeaders, 'x-remotedeck-control-token': reusedControlToken } });
          return;
        }
      } catch {}
      callback({ requestHeaders: details.requestHeaders });
    },
  );

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    safeOpenExternal(url);
    return { action: 'deny' };
  });

  mainWindow.webContents.on('will-navigate', (ev, navUrl) => {
    const allowed =
      navUrl.startsWith(`http://127.0.0.1:${status.lanPort}/`) ||
      navUrl.startsWith(`http://localhost:${status.lanPort}/`);
    if (!allowed) {
      ev.preventDefault();
      safeOpenExternal(navUrl);
    }
  });

  mainWindow.on('close', (e) => {
    if (!isQuitting && !isSmokeTest) {
      e.preventDefault();
      mainWindow.hide();
    }
  });

  const targetUrl = `http://127.0.0.1:${status.lanPort}/`;
  let loadFailCount = 0;
  let renderCrashCount = 0;
  let blankDomRetried = false;
  let blankDomTimer = null;

  const clearBlankDomWatch = () => {
    if (blankDomTimer) {
      clearTimeout(blankDomTimer);
      blankDomTimer = null;
    }
  };

  mainWindow.on('closed', () => clearBlankDomWatch());

  const loadRecoveryPage = (reasonTitle, detailText) => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    clearBlankDomWatch();
    const esc = (s) =>
      String(s || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
    const safeTargetLit = JSON.stringify(targetUrl).replace(/</g, '\\u003c');
    const dragBarHtml = process.platform === 'win32'
      ? '<div class="titlebar"><span>RemoteDeck</span><button type="button" id="btn-win-close" title="关闭窗口">关闭</button></div>'
      : '';
    const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>RemoteDeck</title><style>body{margin:0;min-height:100vh;display:flex;flex-direction:column;background:#f4f5f7;color:#1f2329;font-family:"Microsoft YaHei UI",system-ui,sans-serif;box-sizing:border-box}.titlebar{height:38px;display:flex;align-items:center;justify-content:space-between;padding:0 14px;-webkit-app-region:drag;background:#e9edf3;font-size:13px;font-weight:600;user-select:none}.titlebar button{-webkit-app-region:no-drag;padding:4px 10px;font-size:12px}.wrap{flex:1;display:flex;align-items:center;justify-content:center;padding:24px}.card{max-width:460px;width:100%;background:#fff;border-radius:12px;padding:24px;box-shadow:0 6px 24px rgba(15,23,42,.08)}h2{margin:0 0 8px;font-size:18px}p{margin:0 0 12px;font-size:13px;color:#64748b;line-height:1.6}pre{margin:0 0 16px;padding:10px;border-radius:8px;background:#f8fafc;font-size:12px;white-space:pre-wrap;word-break:break-word;max-height:140px;overflow:auto}.row{display:flex;gap:10px;flex-wrap:wrap}button{padding:8px 14px;border-radius:8px;border:1px solid #cbd5e1;background:#fff;color:#1f2329;cursor:pointer;font-size:13px}button.primary{background:#2563eb;border-color:#2563eb;color:#fff}</style></head><body>${dragBarHtml}<div class="wrap"><div class="card"><h2>${esc(reasonTitle)}</h2><p>窗口页面未能正常显示，可尝试重新连接本地界面或关闭硬件加速后重启。</p><pre>${esc(detailText)}</pre><div class="row"><button class="primary" id="btn-retry">重新加载</button><button id="btn-gpu">关闭硬件加速并重启</button></div></div></div><script>document.getElementById('btn-retry').onclick=function(){location.href=${safeTargetLit};};var c=document.getElementById('btn-win-close');if(c){c.onclick=function(){window.close();};}var g=document.getElementById('btn-gpu');if(window.remoteDeckDesktop&&window.remoteDeckDesktop.relaunchSafeGpu){g.onclick=function(){window.remoteDeckDesktop.relaunchSafeGpu();};}else{g.style.display='none';}</script></body></html>`;
    mainWindow.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`).catch(() => {});
  };

  mainWindow.webContents.on('did-fail-load', async (_ev, errorCode, errorDescription, validatedURL, isMainFrame) => {
    if (!isMainFrame || errorCode === -3) return;
    if (String(validatedURL || '').startsWith('data:')) return;
    writeDesktopLog(`[did-fail-load] code=${errorCode} desc=${errorDescription} url=${validatedURL}`);
    loadFailCount += 1;
    if (loadFailCount <= 3) {
      try {
        await mainWindow.webContents.session.setProxy({ mode: 'direct' });
        await mainWindow.webContents.session.clearCache();
      } catch {}
      setTimeout(() => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.loadURL(targetUrl).catch(() => {});
        }
      }, 350 * loadFailCount);
      return;
    }
    loadRecoveryPage('本地页面加载失败', `错误码: ${errorCode} (${errorDescription || 'unknown'})`);
  });

  mainWindow.webContents.on('render-process-gone', (_ev, details) => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (details?.reason === 'clean-exit') return;
    writeDesktopLog(`[render-process-gone] reason=${details?.reason} exitCode=${details?.exitCode}`);
    renderCrashCount += 1;
    if (renderCrashCount <= 2) {
      setTimeout(() => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.loadURL(targetUrl).catch(() => {});
        }
      }, 300);
      return;
    }
    if (!gpuDisabledMode && !isSmokeTest && !isHeadlessInstance && !gpuFallbackTriggered) {
      gpuFallbackTriggered = true;
      void triggerGpuFallbackRelaunch(`render-gone:${details?.reason || 'unknown'}`);
      return;
    }
    loadRecoveryPage('渲染进程异常退出', `原因: ${details?.reason || 'unknown'}`);
  });

  mainWindow.webContents.on('did-finish-load', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      try {
        mainWindow.webContents.setZoomFactor(1);
      } catch {}
    }
    if (isSmokeTest || isHeadlessInstance || !mainWindow || mainWindow.isDestroyed()) return;
    const loadedUrl = mainWindow.webContents.getURL();
    if (!loadedUrl.startsWith(`http://127.0.0.1:${status.lanPort}`)) return;
    clearBlankDomWatch();
    blankDomTimer = setTimeout(async () => {
      if (!mainWindow || mainWindow.isDestroyed()) return;
      try {
        const probe = await mainWindow.webContents.executeJavaScript(
          `(() => {
            const r = document.getElementById('root');
            const len = r ? r.innerHTML.trim().length : -1;
            return { len, bootErr: window.__rdBootError || null, ready: document.readyState };
          })()`,
        );
        if (probe && probe.len > 0) {
          loadFailCount = 0;
          renderCrashCount = 0;
          blankDomRetried = false;
          return;
        }
        if (probe && probe.len === 0) {
          writeDesktopLog(`[blank-dom] root empty ready=${probe.ready} err=${probe.bootErr || 'none'}`);
          if (webDistDir !== bundledWebDistDir) {
            writeDesktopLog('[hot-web] blank DOM detected; rolling back to bundled Web UI');
            await rollbackHotWeb();
            try {
              await mainWindow.webContents.session.clearCache();
            } catch {}
            mainWindow.webContents.reloadIgnoringCache();
            return;
          }
          if (!blankDomRetried) {
            blankDomRetried = true;
            try {
              await mainWindow.webContents.session.setProxy({ mode: 'direct' });
              await mainWindow.webContents.session.clearCache();
            } catch {}
            mainWindow.webContents.reloadIgnoringCache();
            return;
          }
          loadRecoveryPage('界面初始化空白', probe.bootErr || '前端脚本未完成渲染');
        }
      } catch (err) {
        writeDesktopLog(`[blank-dom-probe-error] ${err?.message || err}`);
      }
    }, 2200);
  });

  try {
    await mainWindow.loadURL(targetUrl);
  } catch (err) {
    writeDesktopLog(`[loadURL-error] ${err?.message || err}`);
    loadRecoveryPage('无法打开本地界面', err?.message || String(err));
  }

  if (!isSmokeTest && !isHeadlessInstance) {
    setTimeout(() => {
      if (desktopSettings.autoUpdate !== false) {
        void updater.check({ silent: true, autoDownload: true });
      }
    }, 8000).unref?.();
    setInterval(() => {
      if (desktopSettings.autoUpdate !== false) {
        void updater.check({ silent: true, autoDownload: true });
      }
    }, 6 * 3600 * 1000).unref?.();
  }

  if (isSmokeTest) {
    const check = await mainWindow.webContents.executeJavaScript(
      `Promise.all([
        window.remoteDeckDesktop.getHostStatus(),
        new Promise(r => setTimeout(() => r({
          hasHostCard: !!document.querySelector('.uu-shell, .host-desk-card'),
          hasQrImg: !!document.querySelector('.qr-img, .uu-shell'),
          title: document.title,
          deviceIdText: document.body.innerText.includes(${JSON.stringify(status.deviceId)})
        }), 500))
      ])`,
    );
    console.log('SMOKE_TEST_OK:', JSON.stringify(check));
    await stopOwnedAgentAndQuit(false);
  }
  }).catch((err) => {
    const msg = err?.stack || err?.message || String(err);
    writeDesktopLog(`[startup-error] ${msg}`);
    if (!isSmokeTest && !isHeadlessInstance) {
      try {
        dialog.showErrorBox('RemoteDeck 启动失败', `程序初始化失败，请尝试重新安装或关闭硬件加速后启动。\n\n${err?.message || msg}`);
      } catch {}
    }
    if (isSmokeTest) {
      console.error('SMOKE_TEST_FAIL:', msg);
      process.exitCode = 1;
    }
    isQuitting = true;
    app.quit();
  });
}

app.on('before-quit', (e) => {
  isQuitting = true;
  stopReusedStatusPolling();
  syncPowerSaveBlocker(0);
  if (sessionPillWindow && !sessionPillWindow.isDestroyed()) {
    sessionPillWindow.destroy();
    sessionPillWindow = null;
  }
  if (agent && !quitFinalizing) {
    e.preventDefault();
    void stopOwnedAgentAndQuit(true);
  }
});
