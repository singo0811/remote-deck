import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import {
  MSG,
  computeChallengeProof,
  compareSemver,
  isSafeReleaseTag,
  normalizeMacAddress,
  DEFAULT_RELAY_URL,
} from '@remote-deck/shared';
import { RtcVideoAssembler, packetizeRtcVideo } from '@remote-deck/shared/rtc-video';
import { HostAgent } from '../packages/host-agent/src/agent.mjs';
import { validatePhoneTarget, sanitizePhonePin } from '../packages/host-agent/src/phone-bridge.mjs';
import { createRelayServer } from '../packages/relay-server/src/server.mjs';
import { RemoteControllerClient, normalizeWsUrl } from '../packages/mcp-server/src/client.mjs';
import { buildDevecocliArgs } from '../packages/mcp-server/src/phone.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

class MockNativeBridge extends EventEmitter {
  constructor() {
    super();
    this.openedPtys = [];
    this.closedPtys = [];
  }
  async getDisplays() {
    return [{ id: 0, name: 'Primary', left: 0, top: 0, width: 1280, height: 720, primary: true }];
  }
  async getSysInfo() {
    return { elevated: false, videoEncoder: false };
  }
  openPty(opts) {
    this.openedPtys.push(opts);
    queueMicrotask(() => {
      this.emit('pty_opened', { id: opts.id, mode: 'mock' });
    });
  }
  closePty(id) {
    this.closedPtys.push(id);
  }
  stop() {}
  stopVideo() {}
  stopAudio() {}
  setClipboardWatch() {}
}

function waitJsonMsg(ws, predicate, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off('message', onMsg);
      reject(new Error('Timed out waiting for WS JSON message'));
    }, timeoutMs);
    const onMsg = (data, isBinary) => {
      if (isBinary) return;
      let msg;
      try {
        msg = JSON.parse(data.toString('utf8'));
      } catch {
        return;
      }
      if (predicate(msg)) {
        clearTimeout(timer);
        ws.off('message', onMsg);
        resolve(msg);
      }
    };
    ws.on('message', onMsg);
  });
}

async function openAuthedLanSession(port, pin) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  const chPromise = waitJsonMsg(ws, (m) => m.type === MSG.AUTH_CHALLENGE);
  await new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });
  const ch = await chPromise;
  const okPromise = waitJsonMsg(ws, (m) => m.type === MSG.AUTH_OK);
  ws.send(JSON.stringify({
    type: MSG.AUTH_RESPONSE,
    proof: computeChallengeProof(pin, ch.nonce, ch.deviceId),
  }));
  await okPromise;
  return ws;
}

// 1. Batch 1: Phone bridge SSRF & CRLF hardening
test('Batch 1: validatePhoneTarget restricts loopback ports by default and sanitizePhonePin rejects CRLF/spaces', () => {
  assert.throws(() => validatePhoneTarget('127.0.0.1', 8080));
  assert.throws(() => validatePhoneTarget('localhost', 22));
  assert.throws(() => validatePhoneTarget('192.168.1.50', 22));
  assert.throws(() => validatePhoneTarget('8.8.8.8', 9603));

  assert.deepEqual(validatePhoneTarget('127.0.0.1', 9603), { host: '127.0.0.1', port: 9603 });
  assert.deepEqual(validatePhoneTarget('127.0.0.1', 19603), { host: '127.0.0.1', port: 19603 });
  assert.deepEqual(validatePhoneTarget('127.0.0.1', 45123, { allowLoopbackAnyPort: true }), {
    host: '127.0.0.1',
    port: 45123,
  });
  assert.deepEqual(validatePhoneTarget('192.168.1.50', 9603), { host: '192.168.1.50', port: 9603 });

  assert.equal(sanitizePhonePin('AB12CD34'), 'AB12CD34');
  assert.equal(sanitizePhonePin(''), '');
  assert.throws(() => sanitizePhonePin('1234\r\nINJECT'));
  assert.throws(() => sanitizePhonePin('1234\nINJECT'));
  assert.throws(() => sanitizePhonePin('1234 5678'));
});

// 2. Batch 1: HostAgent isolates PTYs across concurrent sessions with identical client IDs
test('Batch 1: HostAgent namespaces PTY IDs per session so disconnecting one client does not kill another', async (t) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rd-v1220-pty-'));
  const nativeBridge = new MockNativeBridge();
  const agent = new HostAgent({
    lanPort: 0,
    lanHost: '127.0.0.1',
    discoveryPort: 0,
    deviceId: 'RD-PTYI-0001',
    pin: 'PTYPIN99',
    configPath: path.join(tmpDir, 'id.json'),
    nativeBridge,
  });
  t.after(async () => {
    await agent.stop();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });
  await agent.start();

  const wsA = await openAuthedLanSession(agent.lanPort, 'PTYPIN99');
  const wsB = await openAuthedLanSession(agent.lanPort, 'PTYPIN99');
  t.after(() => {
    try { wsA.close(); } catch {}
    try { wsB.close(); } catch {}
  });

  const openedA = waitJsonMsg(wsA, (m) => m.type === MSG.PTY_OPENED);
  wsA.send(JSON.stringify({ type: MSG.PTY_OPEN, id: 'term-1', shell: 'powershell', cols: 80, rows: 24 }));
  const msgA = await openedA;
  assert.equal(msgA.id, 'term-1');

  const openedB = waitJsonMsg(wsB, (m) => m.type === MSG.PTY_OPENED);
  wsB.send(JSON.stringify({ type: MSG.PTY_OPEN, id: 'term-1', shell: 'powershell', cols: 80, rows: 24 }));
  const msgB = await openedB;
  assert.equal(msgB.id, 'term-1');

  assert.equal(nativeBridge.openedPtys.length, 2);
  const internalA = nativeBridge.openedPtys[0].id;
  const internalB = nativeBridge.openedPtys[1].id;
  assert.notEqual(internalA, internalB, 'concurrent sessions must receive distinct native PTY keys');

  wsA.close();
  await new Promise((r) => setTimeout(r, 80));
  assert.ok(nativeBridge.closedPtys.includes(internalA), 'closing session A should close session A PTY');
  assert.equal(nativeBridge.closedPtys.includes(internalB), false, 'closing session A must not close session B PTY');
});

// 3. Batch 2 & 3: Shared SemVer §11, strict MAC normalization, and RtcVideoAssembler sliced views
test('Batch 3: compareSemver follows SemVer 2.0.0 §11, normalizeMacAddress rejects noise, RtcVideoAssembler accepts DataView', () => {
  assert.equal(compareSemver('1.2.0', '1.2.0-rc.10'), 1);
  assert.equal(compareSemver('1.2.0-rc.10', '1.2.0-rc.2'), 1);
  assert.equal(compareSemver('1.2.0-alpha.1', '1.2.0-alpha.beta'), -1);
  assert.equal(compareSemver('v1.2.20', '1.2.20+build.5'), 0);
  assert.equal(isSafeReleaseTag('v1.2.20-rc.1'), true);
  assert.equal(isSafeReleaseTag('v1.2.20/../evil'), false);

  assert.equal(normalizeMacAddress('aa-bb-cc-dd-ee-ff'), 'AA:BB:CC:DD:EE:FF');
  assert.equal(normalizeMacAddress('aabbccddeeff'), 'AA:BB:CC:DD:EE:FF');
  assert.equal(normalizeMacAddress('prefix-aa:bb:cc:dd:ee:ff-suffix'), '');
  assert.equal(normalizeMacAddress('a:b:c:d:e:f'), '');

  const payload = Buffer.from('hello-rtc-video-slice-check');
  const assembler = new RtcVideoAssembler();
  let assembled = null;
  for (const pkt of packetizeRtcVideo(1, payload)) {
    const padded = Buffer.alloc(pkt.byteLength + 12);
    Buffer.from(pkt).copy(padded, 7);
    const dv = new DataView(padded.buffer, padded.byteOffset + 7, pkt.byteLength);
    assembled = assembler.push(dv, 100);
  }
  assert.ok(assembled);
  assert.deepEqual(Buffer.from(assembled.data), payload);
});

// 4. Batch 3: Relay WS TURN gating, private ROUTE_CANDIDATES stripping, and corrupt device-owners.json guard
test('Batch 3: Relay gates TURN/private route candidates by auth and refuses to overwrite corrupt device-owners.json', async (t) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rd-v1220-relay-'));
  const ownersPath = path.join(tmpDir, 'device-owners.json');
  const corruptRaw = '{not-valid-json';
  await fs.writeFile(ownersPath, corruptRaw, 'utf8');

  const relay = createRelayServer({
    port: 0,
    host: '127.0.0.1',
    dataDir: tmpDir,
    iceServers: [
      { urls: 'stun:stun.example.org:3478' },
      { urls: 'turn:turn.example.org:3478', username: 'u', credential: 'p' },
    ],
  });
  const { port } = await relay.start();
  const baseWs = `ws://127.0.0.1:${port}/ws`;
  const baseHttp = `http://127.0.0.1:${port}`;
  t.after(async () => {
    await relay.stop();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  // Register a real account & bind device via /api/auth/register + /api/auth/device
  const regRes = await fetch(`${baseHttp}/api/auth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'owner1', password: 'password123' }),
  });
  const regJson = await regRes.json();
  assert.equal(regJson.ok, true);
  const ownerToken = regJson.token;

  // Register an agent on WS with private LAN endpoints and tunnel URL
  const agentWs = new WebSocket(baseWs);
  t.after(() => { try { agentWs.close(); } catch {} });
  await new Promise((resolve, reject) => {
    agentWs.once('open', resolve);
    agentWs.once('error', reject);
  });
  const agentAckP = waitJsonMsg(agentWs, (m) => m.type === MSG.AGENT_REGISTERED);
  agentWs.send(JSON.stringify({
    type: MSG.AGENT_REGISTER,
    deviceId: 'RD-GATE-0001',
    deviceName: 'SecretOfficePC',
    platform: 'win32',
    agentKey: 'agent-secret-key-1234',
    lanEndpoints: [{ ip: '192.168.10.5', kind: 'lan', wsUrl: 'ws://192.168.10.5:9601/ws', httpUrl: 'http://192.168.10.5:9601' }],
    tunnelUrl: 'https://private-box.trycloudflare.com',
  }));
  const agentAck = await agentAckP;
  assert.equal(agentAck.deviceId, 'RD-GATE-0001');
  // Anonymous agent (no relaySecret) receives STUN-only ICE servers
  assert.ok(agentAck.iceServers.every((s) => !JSON.stringify(s).includes('turn:')), 'anonymous agent must get STUN-only ICE');

  // Bind RD-GATE-0001 to owner1 using matching agentKey
  const bindRes = await fetch(`${baseHttp}/api/auth/device`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${ownerToken}` },
    body: JSON.stringify({ deviceId: 'RD-GATE-0001', name: 'SecretOfficePC', platform: 'win32', agentKey: 'agent-secret-key-1234' }),
  });
  assert.equal((await bindRes.json()).ok, true);

  // Anonymous controller connecting to RD-GATE-0001: stripped private metadata & STUN-only ICE
  const anonCtrl = new WebSocket(baseWs);
  t.after(() => { try { anonCtrl.close(); } catch {} });
  await new Promise((resolve, reject) => {
    anonCtrl.once('open', resolve);
    anonCtrl.once('error', reject);
  });
  const anonRouteP = waitJsonMsg(anonCtrl, (m) => m.type === MSG.ROUTE_CANDIDATES);
  anonCtrl.send(JSON.stringify({ type: MSG.CONTROLLER_CONNECT, deviceId: 'RD-GATE-0001' }));
  const anonRoute = await anonRouteP;
  assert.deepEqual(anonRoute.lanEndpoints, []);
  assert.equal(anonRoute.tunnelUrl, null);
  assert.equal(anonRoute.deviceName, 'RD-GATE-0001');
  assert.ok(anonRoute.iceServers.every((s) => !JSON.stringify(s).includes('turn:')), 'anonymous controller must get STUN-only ICE');

  // Authenticated owner controller: receives private LAN endpoints, tunnelUrl, and TURN ICE
  const ownerCtrl = new WebSocket(baseWs);
  t.after(() => { try { ownerCtrl.close(); } catch {} });
  await new Promise((resolve, reject) => {
    ownerCtrl.once('open', resolve);
    ownerCtrl.once('error', reject);
  });
  const ownerRouteP = waitJsonMsg(ownerCtrl, (m) => m.type === MSG.ROUTE_CANDIDATES);
  ownerCtrl.send(JSON.stringify({ type: MSG.CONTROLLER_CONNECT, deviceId: 'RD-GATE-0001', accountToken: ownerToken }));
  const ownerRoute = await ownerRouteP;
  assert.equal(ownerRoute.lanEndpoints.length, 1);
  assert.equal(ownerRoute.tunnelUrl, 'https://private-box.trycloudflare.com');
  assert.equal(ownerRoute.deviceName, 'SecretOfficePC');
  assert.ok(ownerRoute.iceServers.some((s) => JSON.stringify(s).includes('turn:')), 'owner controller should receive TURN ICE');

  // Corrupt device-owners.json must NOT have been overwritten
  const afterRaw = await fs.readFile(ownersPath, 'utf8');
  assert.equal(afterRaw, corruptRaw);
});

// 5. Batch 3: MCP client URL preservation, auto relay mode, and devecocli arg injection defense
test('Batch 3: MCP normalizeWsUrl preserves query, defaults mode=auto to relay with deviceId, and blocks text flag injection', () => {
  assert.equal(
    normalizeWsUrl(`${DEFAULT_RELAY_URL}:8443/sub?token=abc`),
    `wss://${new URL(DEFAULT_RELAY_URL).host}:8443/sub/ws?token=abc`,
  );
  assert.equal(normalizeWsUrl('192.168.1.10:9601'), 'ws://192.168.1.10:9601/ws');

  const relayClient = new RemoteControllerClient({
    url: DEFAULT_RELAY_URL,
    deviceId: 'RD-1111-2222',
    pin: '123456',
  });
  assert.equal(relayClient.mode, 'relay');

  const directClient = new RemoteControllerClient({
    url: 'ws://127.0.0.1:9601/ws',
    pin: '123456',
  });
  assert.equal(directClient.mode, 'direct');

  assert.throws(() => buildDevecocliArgs('text', { text: '--device=evil' }));
  assert.throws(() => buildDevecocliArgs('text', { text: 'hello\nworld' }));
  assert.deepEqual(buildDevecocliArgs('text', { text: '你好RemoteDeck' }), ['ui', 'text', '你好RemoteDeck']);
});

// 6. Batch 4: Web, Mobile, HarmonyOS parity, Capacitor sync, and dead-code cleanup contracts
test('Batch 4: Web/Mobile/HarmonyOS bundles, native configs, security allowlists, and dead-code cleanup stay intact', async () => {
  const [webHtml, webCss, webJs] = await Promise.all([
    fs.readFile(path.join(repoRoot, 'apps/web/dist/index.html'), 'utf8'),
    fs.readFile(path.join(repoRoot, 'apps/web/dist/app.css'), 'utf8'),
    fs.readFile(path.join(repoRoot, 'apps/web/dist/app.js'), 'utf8'),
  ]);

  assert.match(webHtml, /remotedeck\.theme\.v3/);
  assert.match(webHtml, /#0e151b/);
  assert.match(webCss, /--hud-text:/);
  assert.match(webCss, /env\(safe-area-inset-top\)/);
  assert.match(webCss, /@media\s*\(max-width:\s*600px\)/);

  assert.equal(webJs.includes('relay.example.test'), false, 'mobile relay URL must use the shared relay config');
  assert.ok(webJs.includes('rd_mobile_privacy_accepted_v1'), 'mobile privacy consent modal must be bundled');
  assert.ok(webJs.includes('viewOnly'), 'watch-only mode must be wired into SessionWorkspace');
  assert.ok(webJs.includes('backButton'), 'Capacitor hardware back button handler must be bundled');

  for (const mobileSyncedRel of [
    'apps/mobile/android/app/src/main/assets/public/app.js',
    'apps/mobile/ios/App/App/public/app.js',
  ]) {
    const mobileSyncedPath = path.join(repoRoot, mobileSyncedRel);
    try {
      const syncedJs = await fs.readFile(mobileSyncedPath, 'utf8');
      assert.equal(syncedJs, webJs, `${mobileSyncedRel} must be synced with apps/web/dist/app.js`);
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err;
    }
  }

  const mobileConfig = JSON.parse(await fs.readFile(path.join(repoRoot, 'apps/mobile/capacitor.config.json'), 'utf8'));
  const activityPath = path.join(
    repoRoot,
    'apps/mobile/android/app/src/main/java',
    ...String(mobileConfig.appId).split('.'),
    'MainActivity.java',
  );
  const [xcprivacy, infoPlist, netSec, manifest, mainActivity] = await Promise.all([
    fs.readFile(path.join(repoRoot, 'apps/mobile/ios/App/App/PrivacyInfo.xcprivacy'), 'utf8'),
    fs.readFile(path.join(repoRoot, 'apps/mobile/ios/App/App/Info.plist'), 'utf8'),
    fs.readFile(path.join(repoRoot, 'apps/mobile/android/app/src/main/res/xml/network_security_config.xml'), 'utf8'),
    fs.readFile(path.join(repoRoot, 'apps/mobile/android/app/src/main/AndroidManifest.xml'), 'utf8'),
    fs.readFile(activityPath, 'utf8'),
  ]);
  assert.match(xcprivacy, /NSPrivacyCollectedDataTypeEmailAddress/);
  assert.match(xcprivacy, /NSPrivacyCollectedDataTypeDeviceID/);
  assert.match(infoPlist, /<string>arm64<\/string>/);
  assert.equal(infoPlist.includes('<string>armv7</string>'), false);
  assert.match(netSec, /github\.com/);
  assert.equal(manifest.includes('WAKE_LOCK'), false);
  assert.equal(manifest.includes('ACCESS_WIFI_STATE'), false);
  assert.equal(manifest.includes('MODIFY_AUDIO_SETTINGS'), false);
  assert.match(mainActivity, /WindowInsetsCompat/);

  const [audioEts, updaterEts, protoEts, clientEts, screenEts, shareCpp, tsnetCpp] = await Promise.all([
    fs.readFile(path.join(repoRoot, 'apps/harmony/entry/src/main/ets/protocol/AudioPlayer.ets'), 'utf8'),
    fs.readFile(path.join(repoRoot, 'apps/harmony/entry/src/main/ets/protocol/Updater.ets'), 'utf8'),
    fs.readFile(path.join(repoRoot, 'apps/harmony/entry/src/main/ets/protocol/Protocol.ets'), 'utf8'),
    fs.readFile(path.join(repoRoot, 'apps/harmony/entry/src/main/ets/protocol/RemoteClient.ets'), 'utf8'),
    fs.readFile(path.join(repoRoot, 'apps/harmony/entry/src/main/ets/components/ScreenPane.ets'), 'utf8'),
    fs.readFile(path.join(repoRoot, 'apps/harmony/entry/src/main/cpp/screen_share.cpp'), 'utf8'),
    fs.readFile(path.join(repoRoot, 'apps/harmony/entry/src/main/cpp/tsnet_napi.cpp'), 'utf8'),
  ]);
  assert.match(audioEts, /releaseRendererOnly/);
  assert.match(updaterEts, /isTrustedUpdateHost/);
  assert.match(updaterEts, /harmonySha256/);
  assert.match(protoEts, /generateSecurePin/);
  assert.match(clientEts, /onAppBackground/);
  assert.match(clientEts, /waitForUploadDone/);
  assert.match(clientEts, /downloadCacheDir/);
  assert.match(screenEts, /IME_SENTINEL/);
  assert.match(screenEts, /meta\.ts \* 1000/);
  assert.match(shareCpp, /authFails/);
  assert.match(shareCpp, /sendCv\.wait/);
  assert.match(tsnetCpp, /g_logoutMu/);

  for (const deadRel of [
    'packages/host-agent/src/proxy-agent.mjs',
    'packages/host-agent/src/pacer-worker.mjs',
    'packages/host-agent/native/native',
    'apps/web/src/components/TopHud.jsx',
    'apps/web/src/components/DeskHubView.jsx',
  ]) {
    await assert.rejects(fs.access(path.join(repoRoot, deadRel)), `dead file should be removed: ${deadRel}`);
  }
});
