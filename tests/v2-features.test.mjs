import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { EventEmitter } from 'node:events';
import { WebSocket } from 'ws';
import {
  MSG,
  buildWolMagicPacket,
  computeChallengeProof,
  normalizeMacAddress,
} from '../packages/shared/src/index.mjs';
import { HostAgent, FileService } from '../packages/host-agent/src/agent.mjs';
import { classifyPhoneStreamError, connectPhoneH264Stream } from '../packages/host-agent/src/phone-bridge.mjs';
import { createRelayServer } from '../packages/relay-server/src/server.mjs';
import { RemoteTransport } from '../apps/web/src/lib/transport.js';

class MockNativeBridge extends EventEmitter {
  async getDisplays() {
    return [{ id: 0, name: 'Primary', left: 0, top: 0, width: 1280, height: 720, primary: true }];
  }
  async getSysInfo() {
    return { elevated: false, videoEncoder: false };
  }
  stop() {}
  stopVideo() {}
  stopAudio() {}
  setClipboardWatch() {}
}

function connectWsAndAuth(port, secret) {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    const inbox = [];
    let deviceId = '';
    ws.on('message', (raw, isBinary) => {
      if (isBinary) return;
      const msg = JSON.parse(raw.toString('utf8'));
      if (msg.type === MSG.AUTH_CHALLENGE) {
        deviceId = msg.deviceId;
        const proof = computeChallengeProof(secret, msg.nonce, msg.deviceId);
        ws.send(JSON.stringify({ type: MSG.AUTH_RESPONSE, proof }));
        return;
      }
      if (msg.type === MSG.AUTH_OK) {
        resolve({ ws, ok: true, msg, deviceId, inbox });
        return;
      }
      if (msg.type === MSG.AUTH_ERROR) {
        resolve({ ws, ok: false, msg, deviceId, inbox });
        return;
      }
      inbox.push(msg);
    });
    ws.on('error', (err) => resolve({ ws, ok: false, error: err?.message || 'ws error', inbox }));
  });
}

test('buildWolMagicPacket produces 102-byte IEEE 802.3 magic packet and validates MACs', () => {
  assert.equal(normalizeMacAddress('aa-bb-cc-dd-ee-ff'), 'AA:BB:CC:DD:EE:FF');
  const pkt = buildWolMagicPacket('AA:BB:CC:DD:EE:FF');
  assert.equal(pkt.length, 102);
  for (let i = 0; i < 6; i += 1) {
    assert.equal(pkt[i], 0xff);
  }
  const macBytes = [0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0xff];
  for (let rep = 0; rep < 16; rep += 1) {
    const base = 6 + rep * 6;
    for (let j = 0; j < 6; j += 1) {
      assert.equal(pkt[base + j], macBytes[j]);
    }
  }
  assert.throws(() => buildWolMagicPacket('invalid-mac'), /Invalid MAC/i);
});

test('HostAgent enforces dual-password modes without exposing raw permanent password', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rd-v2-auth-'));
  const configPath = path.join(tmpDir, 'identity.json');
  const agent = new HostAgent({
    lanPort: 0,
    lanHost: '127.0.0.1',
    discoveryPort: 0,
    deviceId: 'RD-2222-3333',
    pin: 'TEMP8888',
    permanentPin: 'FIXED999',
    passwordMode: 'both',
    configPath,
    nativeBridge: new MockNativeBridge(),
  });

  try {
    const status = await agent.start();
    assert.equal(status.hasPermanentPin, true);
    assert.equal(status.passwordMode, 'both');
    assert.equal('permanentPin' in status, false);

    // Info endpoint must never leak permanentPin, while loopback receives full host panel state
    const infoRes = await fetch(`http://127.0.0.1:${status.lanPort}/api/info`);
    const info = await infoRes.json();
    assert.equal(info.hasPermanentPin, true);
    assert.equal(info.passwordMode, 'both');
    assert.equal('permanentPin' in info, false);
    assert.equal(typeof info.requireApproval, 'boolean');
    assert.equal(typeof info.autoRotatePin, 'boolean');
    assert.equal(typeof info.activeSessions, 'number');
    assert.equal(info.pin, 'TEMP8888');

    const secRes = await fetch(`http://127.0.0.1:${status.lanPort}/api/host/security`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ requireApproval: true, autoRotatePin: true }),
    });
    const secData = await secRes.json();
    assert.equal(secData.ok, true);
    assert.equal(secData.status?.requireApproval, true);
    assert.equal(secData.status?.autoRotatePin, true);
    const infoAfter = await (await fetch(`http://127.0.0.1:${status.lanPort}/api/info`)).json();
    assert.equal(infoAfter.requireApproval, true);
    assert.equal(infoAfter.autoRotatePin, true);
    await fetch(`http://127.0.0.1:${status.lanPort}/api/host/security`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ requireApproval: false, autoRotatePin: false }),
    });

    // mode='both': both temp & fixed passwords pass; wrong fails
    const c1 = await connectWsAndAuth(status.lanPort, 'TEMP8888');
    assert.equal(c1.ok, true);
    c1.ws.close();

    const c2 = await connectWsAndAuth(status.lanPort, 'FIXED999');
    assert.equal(c2.ok, true);
    c2.ws.close();

    const cBad = await connectWsAndAuth(status.lanPort, 'WRONG111');
    assert.equal(cBad.ok, false);
    cBad.ws.close();

    // mode='temp': only temporary password passes
    await agent.setPermanentPassword(undefined, 'temp');
    const cTempOnly = await connectWsAndAuth(status.lanPort, 'TEMP8888');
    assert.equal(cTempOnly.ok, true);
    cTempOnly.ws.close();

    const cPermDenied = await connectWsAndAuth(status.lanPort, 'FIXED999');
    assert.equal(cPermDenied.ok, false);
    cPermDenied.ws.close();

    // mode='permanent': only permanent password passes
    await agent.setPermanentPassword(undefined, 'permanent');
    const cPermOnly = await connectWsAndAuth(status.lanPort, 'FIXED999');
    assert.equal(cPermOnly.ok, true);
    cPermOnly.ws.close();

    const cTempDenied = await connectWsAndAuth(status.lanPort, 'TEMP8888');
    assert.equal(cTempDenied.ok, false);
    cTempDenied.ws.close();
  } finally {
    await agent.stop();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('HostAgent relays bidirectional live chat messages between remote and host', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rd-v2-chat-'));
  const receivedByHost = [];
  const agent = new HostAgent({
    lanPort: 0,
    lanHost: '127.0.0.1',
    discoveryPort: 0,
    deviceId: 'RD-4444-5555',
    pin: 'CHAT2026',
    configPath: path.join(tmpDir, 'identity.json'),
    nativeBridge: new MockNativeBridge(),
    onChatMessage: (msg) => receivedByHost.push(msg),
  });

  try {
    const status = await agent.start();
    const client = await connectWsAndAuth(status.lanPort, 'CHAT2026');
    assert.equal(client.ok, true);

    client.ws.send(JSON.stringify({
      type: MSG.CHAT_SEND,
      id: 'm1',
      sender: '技术支持',
      text: '你好，准备检修',
      ts: 123456,
    }));

    await new Promise((r) => setTimeout(r, 80));
    assert.equal(receivedByHost.length, 1);
    assert.equal(receivedByHost[0].text, '你好，准备检修');
    assert.equal(receivedByHost[0].from, 'remote');
    assert.ok(client.inbox.some((m) => m.type === MSG.CHAT_MESSAGE && m.id === 'm1'));

    const sent = agent.sendHostChat('好的，已就绪');
    assert.equal(sent?.from, 'host');
    await new Promise((r) => setTimeout(r, 80));
    assert.ok(client.inbox.some((m) => m.type === MSG.CHAT_MESSAGE && m.from === 'host' && m.text === '好的，已就绪'));

    client.ws.close();
  } finally {
    await agent.stop();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

async function getClosedPort() {
  const srv = net.createServer();
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const { port } = srv.address();
  await new Promise((resolve) => srv.close(resolve));
  return port;
}

test('RemoteTransport mode=auto routes LAN first, falls back to Relay, and stops on auth error', { timeout: 20_000 }, async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rd-v2-auto-'));
  const relay = createRelayServer({ port: 0, host: '127.0.0.1', iceServers: [] });
  const { port: relayPort } = await relay.start();
  const relayWsUrl = `ws://127.0.0.1:${relayPort}/ws`;
  const relayHttpUrl = `http://127.0.0.1:${relayPort}`;

  const agent = new HostAgent({
    lanPort: 0,
    lanHost: '127.0.0.1',
    discoveryPort: 0,
    deviceId: 'RD-7000-0001',
    pin: 'AUTO1234',
    relayUrl: relayWsUrl,
    configPath: path.join(tmpDir, 'identity.json'),
    nativeBridge: new MockNativeBridge(),
  });

  const prevRtc = globalThis.RTCPeerConnection;
  globalThis.RTCPeerConnection = undefined;
  let tLan;
  let tRelay;
  let tBad;
  try {
    agent.getLanEndpoints = () => [];
    const status = await agent.start();
    const deadline = Date.now() + 8000;
    while (!agent.relayConnected && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.equal(agent.relayConnected, true);

    // Case A: Reachable LAN candidate connects directly without touching relay
    const closedPort = await getClosedPort();
    const lanChannels = [];
    tLan = new RemoteTransport({
      onAuthenticated: (info, ch) => lanChannels.push({ deviceId: info.deviceId, channel: ch }),
    });
    await tLan.connect({
      mode: 'auto',
      deviceId: 'RD-7000-0001',
      pin: 'AUTO1234',
      lanCandidates: [{ httpUrl: `http://127.0.0.1:${status.lanPort}`, kind: 'lan' }],
      relayUrl: `http://127.0.0.1:${closedPort}`,
    });
    assert.deepEqual(lanChannels, [{ deviceId: 'RD-7000-0001', channel: 'lan' }]);
    tLan.disconnect(true);

    // Case B: Unreachable LAN candidate falls back smoothly to Relay server
    const relayChannels = [];
    tRelay = new RemoteTransport({
      onAuthenticated: (info, ch) => relayChannels.push({ deviceId: info.deviceId, channel: ch }),
    });
    await tRelay.connect({
      mode: 'auto',
      deviceId: 'RD-7000-0001',
      pin: 'AUTO1234',
      lanCandidates: [{ httpUrl: `http://127.0.0.1:${closedPort}`, kind: 'lan' }],
      relayUrl: relayHttpUrl,
    });
    assert.equal(relayChannels.length, 1);
    assert.equal(relayChannels[0].deviceId, 'RD-7000-0001');
    assert.equal(relayChannels[0].channel, 'relay');
    tRelay.disconnect(true);

    // Case C: Wrong password on reachable LAN stops immediately instead of masking with relay fallback
    tBad = new RemoteTransport();
    await assert.rejects(
      tBad.connect({
        mode: 'auto',
        deviceId: 'RD-7000-0001',
        pin: 'WRONG999',
        lanCandidates: [{ httpUrl: `http://127.0.0.1:${status.lanPort}`, kind: 'lan' }],
        relayUrl: relayHttpUrl,
      }),
      /密码|PIN|配对码|拒绝/,
    );
    tBad.disconnect(true);
  } finally {
    globalThis.RTCPeerConnection = prevRtc;
    tLan?.disconnect(true);
    tRelay?.disconnect(true);
    tBad?.disconnect(true);
    await agent.stop();
    await relay.stop();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('Relay /api/devices isolates anonymous callers, bound accounts, and secret-authorized admin queries', { timeout: 15_000 }, async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rd-v2-relay-sec-'));
  const relaySecret = 'top-secret-relay-key';
  const relay = createRelayServer({ port: 0, host: '127.0.0.1', relaySecret, dataDir: tmpDir, iceServers: [] });
  const { port: relayPort } = await relay.start();
  const relayHttp = `http://127.0.0.1:${relayPort}`;
  const relayWs = `ws://127.0.0.1:${relayPort}/ws`;

  const agentBound = new HostAgent({
    lanPort: 0,
    lanHost: '127.0.0.1',
    discoveryPort: 0,
    deviceId: 'RD-8001-0001',
    pin: 'SEC11111',
    relayUrl: relayWs,
    relaySecret,
    configPath: path.join(tmpDir, 'id1.json'),
    nativeBridge: new MockNativeBridge(),
  });
  const agentOther = new HostAgent({
    lanPort: 0,
    lanHost: '127.0.0.1',
    discoveryPort: 0,
    deviceId: 'RD-8002-0002',
    pin: 'SEC22222',
    relayUrl: relayWs,
    relaySecret,
    configPath: path.join(tmpDir, 'id2.json'),
    nativeBridge: new MockNativeBridge(),
  });

  try {
    await agentBound.start();
    await agentOther.start();
    const deadline = Date.now() + 8000;
    while ((!agentBound.relayConnected || !agentOther.relayConnected) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.equal(agentBound.relayConnected, true);
    assert.equal(agentOther.relayConnected, true);

    // 1. Anonymous caller sees empty device list
    const anonRes = await fetch(`${relayHttp}/api/devices`);
    assert.equal(anonRes.status, 200);
    const anonData = await anonRes.json();
    assert.deepEqual(anonData.devices, []);

    // 2. Registered & logged-in user sees only bound devices
    const regRes = await fetch(`${relayHttp}/api/auth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'sec_tester', password: 'password123' }),
    });
    const regData = await regRes.json();
    assert.equal(regData.ok, true);
    assert.ok(regData.token);

    const bindRes = await fetch(`${relayHttp}/api/auth/bind`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${regData.token}`,
      },
      body: JSON.stringify({ deviceId: 'RD-8001-0001' }),
    });
    const bindData = await bindRes.json();
    assert.equal(bindData.ok, true);

    const userDevRes = await fetch(`${relayHttp}/api/devices`, {
      headers: { authorization: `Bearer ${regData.token}` },
    });
    const userDevData = await userDevRes.json();
    assert.deepEqual(userDevData.devices.map((d) => d.deviceId), ['RD-8001-0001']);

    // /api/auth/devices ("My Devices") excludes bind-only remote machines and WEB-* entries
    const acctDevsBefore = await (await fetch(`${relayHttp}/api/auth/devices`, {
      headers: { authorization: `Bearer ${regData.token}` },
    })).json();
    assert.deepEqual(acctDevsBefore.devices, []);

    const webRegRes = await (await fetch(`${relayHttp}/api/auth/device`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${regData.token}`,
      },
      body: JSON.stringify({ deviceId: 'WEB-127.0.0.1', name: '网页', platform: 'web', kind: 'web' }),
    })).json();
    assert.equal(webRegRes.ok, true);
    assert.equal(webRegRes.ignored, true);

    const pcRegRes = await (await fetch(`${relayHttp}/api/auth/device`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${regData.token}`,
      },
      body: JSON.stringify({ deviceId: 'RD-8001-0001', name: 'My-PC', platform: 'win32', kind: 'pc' }),
    })).json();
    assert.equal(pcRegRes.ok, true);

    const acctDevsAfter = await (await fetch(`${relayHttp}/api/auth/devices`, {
      headers: { authorization: `Bearer ${regData.token}` },
    })).json();
    assert.equal(acctDevsAfter.ok, true);
    assert.equal(acctDevsAfter.devices.length, 1);
    assert.equal(acctDevsAfter.devices[0].deviceId, 'RD-8001-0001');
    assert.equal(acctDevsAfter.devices[0].name, 'My-PC');
    assert.equal(acctDevsAfter.devices[0].online, true);

    // 3. Matching X-Relay-Secret sees all connected devices
    const secretDevRes = await fetch(`${relayHttp}/api/devices`, {
      headers: { 'x-relay-secret': relaySecret },
    });
    const secretDevData = await secretDevRes.json();
    const allIds = secretDevData.devices.map((d) => d.deviceId).sort();
    assert.deepEqual(allIds, ['RD-8001-0001', 'RD-8002-0002']);
  } finally {
    await agentBound.stop();
    await agentOther.stop();
    await relay.stop();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('HostAgent locks out brute-force auth failures and disconnectAllSessions closes active clients', { timeout: 15_000 }, async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rd-v2-lock-'));
  const agent = new HostAgent({
    lanPort: 0,
    lanHost: '127.0.0.1',
    discoveryPort: 0,
    deviceId: 'RD-9000-1111',
    pin: 'VALID999',
    maxAuthFailures: 3,
    authLockoutMs: 900,
    configPath: path.join(tmpDir, 'identity.json'),
    nativeBridge: new MockNativeBridge(),
  });

  try {
    const status = await agent.start();

    for (let i = 0; i < 3; i += 1) {
      const bad = await connectWsAndAuth(status.lanPort, 'BAD00000');
      assert.equal(bad.ok, false);
      bad.ws.close();
    }

    // Even valid PIN is blocked while locked out
    const locked = await connectWsAndAuth(status.lanPort, 'VALID999');
    assert.equal(locked.ok, false);
    assert.equal(locked.msg?.code, 'auth_locked');
    locked.ws.close();

    // After lockout duration expires, valid PIN succeeds
    await new Promise((r) => setTimeout(r, 1000));
    const ok = await connectWsAndAuth(status.lanPort, 'VALID999');
    assert.equal(ok.ok, true);
    assert.equal(agent.getHostStatus().activeSessions, 1);

    // disconnectAllSessions closes active authenticated sessions cleanly
    const disc = agent.disconnectAllSessions();
    assert.equal(disc.ok, true);
    assert.equal(disc.disconnected, 1);
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(agent.getHostStatus().activeSessions, 0);
    ok.ws.close();
  } finally {
    await agent.stop();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('classifyPhoneStreamError sanitizes raw IP:port TCP errors and connectPhoneH264Stream awaits TCP connect', { timeout: 15_000 }, async () => {
  const refused = classifyPhoneStreamError({ code: 'ECONNREFUSED', message: 'connect ECONNREFUSED 192.168.3.52:9603' });
  assert.equal(refused.waiting, true);
  assert.equal(refused.code, 'waiting_share');
  assert.doesNotMatch(refused.message, /192\.168\.3\.52|9603|ECONNREFUSED/i);

  const timedOut = classifyPhoneStreamError({ code: 'ETIMEDOUT', message: 'connect ETIMEDOUT 10.0.0.5:9603' });
  assert.equal(timedOut.waiting, true);
  assert.equal(timedOut.code, 'phone_unreachable');
  assert.doesNotMatch(timedOut.message, /10\.0\.0\.5|9603|ETIMEDOUT/i);

  const reset = classifyPhoneStreamError({ code: 'ECONNRESET', message: 'read ECONNRESET' });
  assert.equal(reset.waiting, true);
  assert.equal(reset.code, 'share_stopped');

  const closedPort = await getClosedPort();
  let gotErr = null;
  try {
    await connectPhoneH264Stream({ host: '127.0.0.1', port: closedPort });
  } catch (err) {
    gotErr = err;
  }
  assert.ok(gotErr, 'expected connection to closed port to reject before returning handle');
  assert.equal(gotErr.phoneStatus?.waiting, true);
  assert.doesNotMatch(gotErr.message, /127\.0\.0\.1|ECONNREFUSED/i);
  assert.equal(gotErr.message.includes(String(closedPort)), false);

  const srv = net.createServer((sock) => {
    sock.resume();
  });
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const { port: livePort } = srv.address();
  let handle = null;
  let closed = false;
  try {
    handle = await connectPhoneH264Stream({
      host: '127.0.0.1',
      port: livePort,
      onClose: () => {
        closed = true;
      },
    });
    assert.deepEqual(handle.target, { host: '127.0.0.1', port: livePort });
  } finally {
    handle?.close();
    await new Promise((r) => setTimeout(r, 40));
    await new Promise((resolve) => srv.close(resolve));
  }
});

test('HostAgent static server handles case-mismatched webDistDir with no-store headers and blocks encoded traversal', async () => {
  const { default: http } = await import('node:http');
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'rd-static-test-'));
  const webDir = path.join(tmpRoot, 'WebDist');
  await fs.mkdir(webDir, { recursive: true });
  await fs.writeFile(path.join(tmpRoot, 'secret.txt'), 'top-secret', 'utf8');
  await fs.writeFile(path.join(webDir, 'index.html'), '<html><body>ok</body></html>', 'utf8');
  await fs.writeFile(path.join(webDir, 'app.js'), 'console.log("ok");', 'utf8');

  // Flip drive-letter casing on Windows to simulate mixed-case webDistDir paths.
  const oddCaseWebDir = webDir.replace(/^[A-Za-z]:/, (m) => (m === m.toUpperCase() ? m.toLowerCase() : m.toUpperCase()));
  const agent = new HostAgent({
    lanPort: 0,
    lanHost: '127.0.0.1',
    discoveryPort: 0,
    deviceId: 'RD-8888-9999',
    pin: 'ABCD1234',
    webDistDir: oddCaseWebDir,
    configPath: path.join(tmpRoot, 'identity.json'),
    nativeBridge: new MockNativeBridge(),
  });

  try {
    const info = await agent.start();
    const port = info.lanPort;

    const indexRes = await fetch(`http://127.0.0.1:${port}/`);
    assert.equal(indexRes.status, 200);
    assert.equal(indexRes.headers.get('cache-control'), 'no-store');
    assert.equal(await indexRes.text(), '<html><body>ok</body></html>');

    const jsRes = await fetch(`http://127.0.0.1:${port}/app.js`);
    assert.equal(jsRes.status, 200);
    assert.equal(jsRes.headers.get('cache-control'), 'no-store');

    const fetchRaw = (rawPath) =>
      new Promise((resolve, reject) => {
        const req = http.get({ host: '127.0.0.1', port, path: rawPath }, (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
        });
        req.on('error', reject);
      });

    const dotRes = await fetchRaw('/%2e%2e/secret.txt');
    assert.ok(dotRes.status === 403 || dotRes.status === 404, `expected 403/404, got ${dotRes.status}`);
    assert.equal(dotRes.body.includes('top-secret'), false);

    if (process.platform === 'win32') {
      const backslashRes = await fetchRaw('/%5c..%5csecret.txt');
      assert.equal(backslashRes.status, 403);
      assert.equal(backslashRes.body.includes('top-secret'), false);
    }
  } finally {
    await agent.stop();
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

test('HostAgent omits pin across CORS/tunnel, fixes tunnel endpoint, isolates unauth WS, and hardens FileService', async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'rd-sec-test-'));
  const allowedDir = path.join(tmpRoot, 'allowed');
  const outsideDir = path.join(tmpRoot, 'outside');
  await fs.mkdir(allowedDir, { recursive: true });
  await fs.mkdir(outsideDir, { recursive: true });
  await fs.writeFile(path.join(allowedDir, 'ok.txt'), 'ok-data', 'utf8');
  await fs.writeFile(path.join(outsideDir, 'secret.txt'), 'secret-data', 'utf8');

  const agent = new HostAgent({
    lanPort: 0,
    lanHost: '127.0.0.1',
    discoveryPort: 0,
    deviceId: 'RD-7777-8888',
    pin: 'PIN77889',
    deviceName: 'SecHost',
    allowedRoots: [allowedDir],
    configPath: path.join(tmpRoot, 'identity.json'),
    nativeBridge: new MockNativeBridge(),
  });

  try {
    const status = await agent.start();
    const base = `http://127.0.0.1:${status.lanPort}`;

    // Cross-origin GET /api/info omits pin and withholds ACA-Origin
    const crossInfoRes = await fetch(`${base}/api/info`, { headers: { Origin: 'https://evil.example' } });
    assert.equal(crossInfoRes.status, 200);
    assert.equal(crossInfoRes.headers.get('access-control-allow-origin'), null);
    const crossInfo = await crossInfoRes.json();
    assert.equal('pin' in crossInfo, false);

    // Reverse-proxy / Cloudflare Tunnel header omits pin on /api/info and blocks POST /api/host/*
    const cfInfo = await (await fetch(`${base}/api/info`, { headers: { 'cf-ray': 'abc-ray' } })).json();
    assert.equal('pin' in cfInfo, false);

    const cfHostPost = await fetch(`${base}/api/host/security`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-ray': 'abc-ray' },
      body: JSON.stringify({ requireApproval: true }),
    });
    assert.equal(cfHostPost.status, 403);

    // Simple-request text/plain CSRF blocked
    const csrfPost = await fetch(`${base}/api/host/security`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: JSON.stringify({ requireApproval: true }),
    });
    assert.equal(csrfPost.status, 403);

    // POST /api/host/tunnel disabling quick tunnel no longer throws synchronous .catch TypeError
    const tunPost = await fetch(`${base}/api/host/tunnel`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    });
    assert.equal(tunPost.status, 200);
    const tunJson = await tunPost.json();
    assert.equal(tunJson.ok, true);

    // Unauthenticated WS does not increment activeSessions or receive host chat messages
    const unauthWs = new WebSocket(`ws://127.0.0.1:${status.lanPort}/ws`);
    const unauthMsgs = [];
    await new Promise((resolve) => unauthWs.once('open', resolve));
    unauthWs.on('message', (d, isBin) => {
      if (!isBin) unauthMsgs.push(JSON.parse(d.toString('utf8')));
    });
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(agent.getHostStatus().activeSessions, 0);
    agent.sendHostChat('secret host chat');
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(unauthMsgs.some((m) => m.type === MSG.CHAT_MESSAGE), false);
    unauthWs.close();

    // FileService rejects invalid/dot filenames safely and ignores symlinks/junctions in streamZip
    const files = new FileService({ allowedRoots: [allowedDir] });
    await assert.rejects(() => files.startUpload({ transferId: 'bad1', dirPath: allowedDir, fileName: '..' }));
    if (process.platform === 'win32') {
      await files.startUpload({ transferId: 'badwin', dirPath: allowedDir, fileName: 'bad*name?.txt' });
      await new Promise((r) => setTimeout(r, 50));
      await assert.rejects(() => files.finishUpload('badwin'));
    }

    let junctionCreated = false;
    try {
      await fs.symlink(outsideDir, path.join(allowedDir, 'escape-link'), process.platform === 'win32' ? 'junction' : 'dir');
      junctionCreated = true;
    } catch {}
    const zipChunks = [];
    const zipSummary = await files.streamZip([allowedDir], 'z1', async (_meta, chunk) => {
      zipChunks.push(Buffer.from(chunk));
      return true;
    });
    assert.equal(zipSummary.files, 1);
    const zipText = Buffer.concat(zipChunks).toString('utf8');
    assert.ok(zipText.includes('ok.txt'));
    if (junctionCreated) {
      assert.equal(zipText.includes('secret.txt'), false);
    }
  } finally {
    await agent.stop();
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});
