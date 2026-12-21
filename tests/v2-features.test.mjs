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
import { createAccountStore } from '../packages/relay-server/src/accounts.mjs';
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
    const infoRes = await fetch(`http://127.0.0.1:${status.lanPort}/api/info`, {
      headers: { 'X-RemoteDeck-Pin': 'TEMP8888' },
    });
    const info = await infoRes.json();
    assert.equal(info.hasPermanentPin, true);
    assert.equal(info.passwordMode, 'both');
    assert.equal('permanentPin' in info, false);
    assert.equal(typeof info.requireApproval, 'boolean');
    assert.equal(typeof info.autoRotatePin, 'boolean');
    assert.equal(typeof info.activeSessions, 'number');
    // The PIN authenticates this request but is never echoed back by /api/info.
    assert.equal('pin' in info, false);

    const secRes = await fetch(`http://127.0.0.1:${status.lanPort}/api/host/security`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ requireApproval: true, autoRotatePin: true }),
    });
    const secData = await secRes.json();
    assert.equal(secData.ok, true);
    assert.equal(secData.status?.requireApproval, true);
    assert.equal(secData.status?.autoRotatePin, true);
    const infoAfter = await (await fetch(`http://127.0.0.1:${status.lanPort}/api/info`, {
      headers: { 'X-RemoteDeck-Pin': 'TEMP8888' },
    })).json();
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

    // Case B2: allowRelayFallback=false never falls back to relay media WS and reports P2P_FAILED cleanly
    const p2pOnlyChannels = [];
    const tP2pOnly = new RemoteTransport({
      onAuthenticated: (info, ch) => p2pOnlyChannels.push(ch),
    });
    await assert.rejects(
      tP2pOnly.connect({
        mode: 'auto',
        deviceId: 'RD-7000-0001',
        pin: 'AUTO1234',
        lanCandidates: [{ httpUrl: `http://127.0.0.1:${closedPort}`, kind: 'lan' }],
        relayUrl: relayHttpUrl,
        allowRelayFallback: false,
      }),
      (err) => err?.code === 'P2P_FAILED',
    );
    assert.deepEqual(p2pOnlyChannels, []);
    tP2pOnly.disconnect(true);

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
    await connectPhoneH264Stream({ host: '127.0.0.1', port: closedPort, allowLoopbackAnyPort: true });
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
      allowLoopbackAnyPort: true,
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

    // Legacy /api/info probing remains a minimal public host-origin check and withholds ACA-Origin
    const crossInfoRes = await fetch(`${base}/api/info`, { headers: { Origin: 'https://evil.example' } });
    assert.equal(crossInfoRes.status, 200);
    assert.equal(crossInfoRes.headers.get('access-control-allow-origin'), null);
    const crossInfo = await crossInfoRes.json();
    assert.equal('deviceId' in crossInfo, false);
    assert.equal('mac' in crossInfo, false);
    assert.equal('lanEndpoints' in crossInfo, false);
    assert.equal('tunnelUrl' in crossInfo, false);

    // Reverse-proxy / Cloudflare Tunnel receives only the same minimal probe
    const cfInfoRes = await fetch(`${base}/api/info`, { headers: { 'cf-ray': 'abc-ray' } });
    assert.equal(cfInfoRes.status, 200);
    const cfInfo = await cfInfoRes.json();
    assert.equal('deviceId' in cfInfo, false);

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

test('v1.2.13 HostAgent enforces controlToken, Host guard, HTTP PIN lockout, tsnet isolation, and FileService hardening', async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'rd-1213-host-'));
  const allowedDir = path.join(tmpRoot, 'allowed');
  const outsideDir = path.join(tmpRoot, 'outside');
  await fs.mkdir(allowedDir, { recursive: true });
  await fs.mkdir(outsideDir, { recursive: true });
  await fs.writeFile(path.join(allowedDir, 'ok.txt'), 'ok', 'utf8');
  await fs.writeFile(path.join(outsideDir, 'secret.txt'), 'secret', 'utf8');

  const agent = new HostAgent({
    lanPort: 0,
    lanHost: '127.0.0.1',
    discoveryPort: 0,
    deviceId: 'RD-9913-0001',
    pin: 'CTRL9913',
    controlToken: 'tok-abc-123',
    maxAuthFailures: 2,
    authLockoutMs: 900,
    allowedRoots: [allowedDir],
    configPath: path.join(tmpRoot, 'identity.json'),
    nativeBridge: new MockNativeBridge(),
  });

  const rawHttp = (port, reqStr) =>
    new Promise((resolve, reject) => {
      const sock = net.connect(port, '127.0.0.1');
      let raw = '';
      sock.on('connect', () => sock.end(reqStr));
      sock.on('data', (chunk) => {
        raw += chunk.toString('utf8');
      });
      sock.on('end', () => {
        const idx = raw.indexOf('\r\n\r\n');
        const head = idx >= 0 ? raw.slice(0, idx) : raw;
        const body = idx >= 0 ? raw.slice(idx + 4) : '';
        const statusMatch = head.match(/^HTTP\/\S+\s+(\d+)/);
        resolve({ status: statusMatch ? Number(statusMatch[1]) : 0, body });
      });
      sock.on('error', reject);
    });

  let tsnetRelaySrv = null;
  try {
    const status = await agent.start();
    const base = `http://127.0.0.1:${status.lanPort}`;

    // 1. Non-loopback Host header (DNS rebinding) loses privileged local trust even with controlToken
    const rebindInfo = await rawHttp(
      status.lanPort,
      `GET /api/info HTTP/1.0\r\nHost: evil.attacker.test:${status.lanPort}\r\nX-RemoteDeck-Control-Token: tok-abc-123\r\nConnection: close\r\n\r\n`,
    );
    assert.equal(rebindInfo.status, 403);
    assert.equal('pin' in JSON.parse(rebindInfo.body), false);

    const rebindBody = JSON.stringify({ requireApproval: true });
    const rebindPost = await rawHttp(
      status.lanPort,
      `POST /api/host/security HTTP/1.0\r\nHost: evil.attacker.test:${status.lanPort}\r\nContent-Type: application/json\r\nX-RemoteDeck-Control-Token: tok-abc-123\r\nContent-Length: ${Buffer.byteLength(rebindBody)}\r\nConnection: close\r\n\r\n${rebindBody}`,
    );
    assert.equal(rebindPost.status, 403);

    // 2. controlToken gates local /api/info pin disclosure and /api/host/* mutations
    const noTokInfoRes = await fetch(`${base}/api/info`);
    assert.equal(noTokInfoRes.status, 200);
    const noTokInfo = await noTokInfoRes.json();
    assert.equal('deviceId' in noTokInfo, false);

    const withTokInfo = await (
      await fetch(`${base}/api/info`, { headers: { 'x-remotedeck-control-token': 'tok-abc-123' } })
    ).json();
    assert.equal(withTokInfo.pin, 'CTRL9913');

    const noTokPost = await fetch(`${base}/api/host/security`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ requireApproval: false }),
    });
    assert.equal(noTokPost.status, 403);

    const withTokPost = await fetch(`${base}/api/host/security`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-remotedeck-control-token': 'tok-abc-123' },
      body: JSON.stringify({ requireApproval: false }),
    });
    assert.equal(withTokPost.status, 200);

    // 3. __rdViaTsnet sockets never receive loopback privilege even with valid controlToken
    tsnetRelaySrv = net.createServer((srvSock) => {
      srvSock.__rdViaTsnet = true;
      agent.httpServer.emit('connection', srvSock);
    });
    await new Promise((r) => tsnetRelaySrv.listen(0, '127.0.0.1', r));
    const tsPort = tsnetRelaySrv.address().port;

    const tsInfo = await rawHttp(
      tsPort,
      `GET /api/info HTTP/1.0\r\nHost: 127.0.0.1:${tsPort}\r\nX-RemoteDeck-Control-Token: tok-abc-123\r\nConnection: close\r\n\r\n`,
    );
    assert.equal(tsInfo.status, 403);
    assert.equal('pin' in JSON.parse(tsInfo.body), false);

    const tsPost = await rawHttp(
      tsPort,
      `POST /api/host/security HTTP/1.0\r\nHost: 127.0.0.1:${tsPort}\r\nContent-Type: application/json\r\nX-RemoteDeck-Control-Token: tok-abc-123\r\nContent-Length: ${Buffer.byteLength(rebindBody)}\r\nConnection: close\r\n\r\n${rebindBody}`,
    );
    assert.equal(tsPost.status, 403);

    // 4. Proxied HTTP endpoints lock out after maxAuthFailures bad PINs
    const lockHeaders = {
      'cf-ray': 'ray-1',
      'x-forwarded-for': '203.0.113.42',
      'x-remotedeck-pin': 'WRONG000',
    };
    assert.equal((await fetch(`${base}/api/phones`, { headers: lockHeaders })).status, 403);
    assert.equal((await fetch(`${base}/api/phones`, { headers: lockHeaders })).status, 429);
    const blockedValid = await fetch(`${base}/api/phones`, {
      headers: { ...lockHeaders, 'x-remotedeck-pin': 'CTRL9913' },
    });
    assert.equal(blockedValid.status, 429);
    const blockedJson = await blockedValid.json();
    assert.equal(blockedJson.code, 'auth_locked');

    // 5. setRelayConfig clears timers cleanly
    agent.setRelayConfig({ relayUrl: 'ws://127.0.0.1:1', relaySecret: 'abc' });
    agent.setRelayConfig({ relayUrl: '', relaySecret: '' });
    assert.equal(agent.relayUrl, '');
    assert.equal(agent.reconnectTimer, null);
    assert.equal(agent.relayHedgeTimer, null);
    assert.equal(agent.relayWatchdog, null);

    // 6. FileService rejects symlink traversal in assertAllowed and removes aborted upload temp file
    const files = new FileService({ allowedRoots: [allowedDir] });
    const linkPath = path.join(allowedDir, 'escape-link');
    let symlinkCreated = false;
    try {
      await fs.symlink(outsideDir, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
      symlinkCreated = true;
    } catch {}
    if (symlinkCreated) {
      await assert.rejects(() => files.assertAllowed(path.join(linkPath, 'secret.txt')));
    }

    const upRes = await files.startUpload({
      transferId: 'up-abort-1213',
      dirPath: allowedDir,
      fileName: 'partial.bin',
      total: 100,
    });
    await files.appendUploadChunk('up-abort-1213', Buffer.from('partial-bytes'));
    assert.equal(await files.abortUpload('up-abort-1213'), true);
    await assert.rejects(() => fs.stat(upRes.path));
  } finally {
    if (tsnetRelaySrv) {
      await new Promise((r) => tsnetRelaySrv.close(r));
    }
    await agent.stop();
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

test('v1.2.13 Relay enforces split login rate limits, origin hardening, stripped /api/devices, and 64-device cap', { timeout: 15_000 }, async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rd-1213-relay-'));
  const relaySecret = 'relay-sec-1213';
  const relay = createRelayServer({ port: 0, host: '127.0.0.1', relaySecret, dataDir: tmpDir, iceServers: [] });
  const { port } = await relay.start();
  const httpBase = `http://127.0.0.1:${port}`;
  const wsBase = `ws://127.0.0.1:${port}/ws`;
  const prevWechatId = process.env.WECHAT_APP_ID;
  let agentWs = null;
  let pinnedRelay = null;

  try {
    // 1. Register user_alpha and user_beta
    const regAlpha = await (
      await fetch(`${httpBase}/api/auth/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: 'user_alpha', password: 'password123' }),
      })
    ).json();
    assert.equal(regAlpha.ok, true);

    const regBeta = await (
      await fetch(`${httpBase}/api/auth/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: 'user_beta', password: 'password123' }),
      })
    ).json();
    assert.equal(regBeta.ok, true);

    // 2. Per-user bucket locks out user_alpha at 21 without blocking user_beta; IP bucket blocks at 61
    let usedIpAttempts = 0;
    for (let i = 0; i < 20; i += 1) {
      const r = await fetch(`${httpBase}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: 'user_alpha', password: 'bad' }),
      });
      assert.equal(r.status, 401);
      usedIpAttempts += 1;
    }
    const alphaLocked = await fetch(`${httpBase}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'user_alpha', password: 'password123' }),
    });
    assert.equal(alphaLocked.status, 429);
    usedIpAttempts += 1;

    // user_beta still allowed on the same IP
    const betaOk = await fetch(`${httpBase}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'user_beta', password: 'password123' }),
    });
    assert.equal(betaOk.status, 200);
    usedIpAttempts += 1;

    // Fill remaining IP quota across synthetic usernames up to 60, then 61st hits IP limit
    let idx = 0;
    while (usedIpAttempts < 60) {
      const r = await fetch(`${httpBase}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: `probe_${idx++}`, password: 'bad' }),
      });
      assert.equal(r.status, 401);
      usedIpAttempts += 1;
    }
    const ipLocked = await fetch(`${httpBase}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'user_fresh_after_60', password: 'bad' }),
    });
    assert.equal(ipLocked.status, 429);

    // 3. AGENT_REGISTER uppercases deviceId; /api/devices omits lanEndpoints/tunnelUrl unless X-Relay-Secret matches
    agentWs = new WebSocket(`${wsBase}?role=agent&deviceId=rd-cap-1213`);
    await new Promise((resolve, reject) => {
      agentWs.once('open', resolve);
      agentWs.once('error', reject);
    });
    const regWait = new Promise((resolve) => {
      agentWs.on('message', (raw) => {
        const m = JSON.parse(raw.toString('utf8'));
        if (m.type === 'agent_registered') resolve(m);
      });
    });
    agentWs.send(JSON.stringify({
      type: 'agent_register',
      deviceId: 'rd-cap-1213',
      deviceName: 'CapHost',
      platform: 'win32',
      lanEndpoints: [{ iface: 'eth0', ip: '192.168.10.2', wsUrl: 'ws://192.168.10.2:9599/ws' }],
      tunnelUrl: 'https://tun-1213.example',
      relaySecret,
    }));
    const regAck = await regWait;
    assert.equal(regAck.deviceId, 'RD-CAP-1213');

    const bindRes = await (
      await fetch(`${httpBase}/api/auth/bind`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${regBeta.token}` },
        body: JSON.stringify({ deviceId: 'RD-CAP-1213' }),
      })
    ).json();
    assert.equal(bindRes.ok, true);

    const clientDevs = await (
      await fetch(`${httpBase}/api/devices`, { headers: { authorization: `Bearer ${regBeta.token}` } })
    ).json();
    assert.equal(clientDevs.devices.length, 1);
    assert.equal(clientDevs.devices[0].deviceId, 'RD-CAP-1213');
    assert.deepEqual(clientDevs.devices[0].lanEndpoints, []);
    assert.equal(clientDevs.devices[0].tunnelUrl, null);

    const adminDevs = await (
      await fetch(`${httpBase}/api/devices`, { headers: { 'x-relay-secret': relaySecret } })
    ).json();
    const matched = adminDevs.devices.find((d) => d.deviceId === 'RD-CAP-1213');
    assert.ok(matched);
    assert.equal(matched.lanEndpoints.length, 1);
    assert.equal(matched.tunnelUrl, 'https://tun-1213.example');

    // 4. resolveRequestOrigin trusts clean loopback X-Forwarded-Host and rejects invalid ones; publicOrigin wins
    process.env.WECHAT_APP_ID = 'wx-test-1213';
    const fwdOk = await fetch(`${httpBase}/api/auth/wechat/start`, {
      redirect: 'manual',
      headers: { 'x-forwarded-host': 'proxy.example', 'x-forwarded-proto': 'https' },
    });
    assert.equal(fwdOk.status, 302);
    assert.ok(decodeURIComponent(fwdOk.headers.get('location') || '').includes('https://proxy.example/api/auth/wechat/callback'));

    const fwdInject = await fetch(`${httpBase}/api/auth/wechat/start`, {
      redirect: 'manual',
      headers: { 'x-forwarded-host': 'evil.example/bad', 'x-forwarded-proto': 'https' },
    });
    assert.equal(fwdInject.status, 302);
    assert.equal(decodeURIComponent(fwdInject.headers.get('location') || '').includes('evil.example/bad'), false);

    const pinnedDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rd-1213-origin-'));
    pinnedRelay = createRelayServer({
      port: 0,
      host: '127.0.0.1',
      dataDir: pinnedDir,
      publicOrigin: 'https://canonical.example',
      iceServers: [],
    });
    const { port: pinnedPort } = await pinnedRelay.start();
    const pinnedRes = await fetch(`http://127.0.0.1:${pinnedPort}/api/auth/wechat/start`, {
      redirect: 'manual',
      headers: { 'x-forwarded-host': 'spoof.example', 'x-forwarded-proto': 'http' },
    });
    assert.equal(pinnedRes.status, 302);
    assert.ok(decodeURIComponent(pinnedRes.headers.get('location') || '').includes('https://canonical.example/api/auth/wechat/callback'));
    await pinnedRelay.stop();
    pinnedRelay = null;
    await fs.rm(pinnedDir, { recursive: true, force: true });

    // 5. Account store caps upserted devices at 64
    const acctDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rd-1213-cap-'));
    try {
      const store = await createAccountStore({ dataDir: acctDir, secret: 'cap-sec' });
      const capReg = await store.register('cap_owner', 'secret123');
      assert.equal(capReg.ok, true);
      for (let i = 0; i < 64; i += 1) {
        const up = store.upsertDevice(capReg.token, { deviceId: `DEV-${i}`, name: `D${i}`, platform: 'win32', kind: 'pc' });
        assert.equal(up.ok, true);
      }
      const over = store.upsertDevice(capReg.token, { deviceId: 'DEV-64', name: 'D64', platform: 'win32', kind: 'pc' });
      assert.equal(over.ok, false);
      assert.match(over.error, /上限/);
    } finally {
      await fs.rm(acctDir, { recursive: true, force: true });
    }
  } finally {
    if (prevWechatId === undefined) delete process.env.WECHAT_APP_ID;
    else process.env.WECHAT_APP_ID = prevWechatId;
    try { agentWs?.close(); } catch {}
    if (pinnedRelay) await pinnedRelay.stop();
    await relay.stop();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
