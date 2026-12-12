import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { EventEmitter } from 'node:events';
import { WebSocket } from 'ws';
import { RTCPeerConnection } from 'werift';
import { MSG, computeChallengeProof } from '../packages/shared/src/index.mjs';
import { createRelayServer, isTrustedProxy, parseTrustedProxies, resolveClientIp } from '../packages/relay-server/src/server.mjs';
import { createAccountStore } from '../packages/relay-server/src/accounts.mjs';
import { HostAgent } from '../packages/host-agent/src/agent.mjs';
import { buildRobocopyStageCommand, buildServiceAclCommands } from '../apps/desktop/src/service-helpers.mjs';
import { RemoteTransport, filterUsableLanCandidates } from '../apps/web/src/lib/transport.js';

const execFileAsync = promisify(execFile);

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

function nextWsJson(ws, timeoutMs = 6000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('Timed out waiting for WebSocket JSON message'));
    }, timeoutMs);
    const onMsg = (data, isBinary) => {
      if (isBinary) return;
      let parsed;
      try {
        parsed = JSON.parse(data.toString('utf8'));
      } catch {
        return;
      }
      cleanup();
      resolve(parsed);
    };
    const onClose = () => {
      cleanup();
      reject(new Error('WebSocket closed before message arrived'));
    };
    const cleanup = () => {
      clearTimeout(timer);
      ws.off('message', onMsg);
      ws.off('close', onClose);
    };
    ws.on('message', onMsg);
    ws.on('close', onClose);
  });
}

// 1. P0-1 & P0-2: Service ACL isolation + robocopy staging quoting
test('P0-1: buildServiceAclCommands locks down ProgramData and isolates SYSTEM state without S-1-5-11 Modify', () => {
  const cmds = buildServiceAclCommands({
    dir: 'C:\\ProgramData\\RemoteDeck',
    serviceDir: 'C:\\ProgramData\\RemoteDeck\\service',
    systemStateDir: 'C:\\ProgramData\\RemoteDeck\\service\\state',
    mode: 'system',
  });
  const joined = cmds.join('\n');
  assert.equal(joined.includes('S-1-5-11'), false, 'must never grant Authenticated Users write/modify access');
  assert.ok(joined.includes('"*S-1-5-32-545:(OI)(CI)RX"'), 'service dir stays read+execute for standard users');
  assert.ok(
    cmds.some((c) => c.includes('service\\state') && c.includes('*S-1-5-18:(OI)(CI)F') && c.includes('*S-1-5-32-544:(OI)(CI)F') && !c.includes('S-1-5-32-545')),
    'system state directory must only permit SYSTEM and Administrators',
  );
});

test('P0-2: buildRobocopyStageCommand mirrors directories with spaces inside cmd batch without quote corruption', async (t) => {
  const cmdStr = buildRobocopyStageCommand('C:\\App Src\\v1', 'C:\\Program Files\\RemoteDeck');
  assert.equal(cmdStr.includes('""'), false, 'must not use doubled double-quotes that break cmd.exe parsing');

  if (process.platform !== 'win32') return;
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'rd-robocopy-test-'));
  t.after(async () => {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });
  const srcDir = path.join(tmpRoot, 'Source App (1)');
  const dstDir = path.join(tmpRoot, 'Program Files Test');
  await fs.mkdir(srcDir, { recursive: true });
  await fs.writeFile(path.join(srcDir, 'hello.txt'), 'staged-ok', 'utf8');

  const batPath = path.join(tmpRoot, 'run.cmd');
  const stageCmd = buildRobocopyStageCommand(srcDir, dstDir);
  await fs.writeFile(batPath, `@echo off\r\n(${stageCmd})\r\nif errorlevel 1 exit /b 1\r\n`, 'utf8');

  await execFileAsync('cmd.exe', ['/c', batPath], { windowsHide: true });
  const copied = await fs.readFile(path.join(dstDir, 'hello.txt'), 'utf8');
  assert.equal(copied, 'staged-ok');
});

// 2. P0-3: Relay /api/updates/latest backfills SHAs from real hot-manifest keys
test('P0-3: Relay /api/updates/latest backfills SHAs using real windowsExeAsset/webHotAsset/harmonyAsset keys', async (t) => {
  const winSha = 'a'.repeat(64);
  const webSha = 'b'.repeat(64);
  const hapSha = 'c'.repeat(64);
  const bogusSha = 'd'.repeat(64);

  let manifestWinAsset = 'RemoteDeck-1.2.15-Setup-win-x64.exe';
  const upstream = http.createServer((req, res) => {
    if (req.url === '/repos/owner/repo/releases/latest') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        tag_name: 'v1.2.15',
        body: 'Release notes',
        assets: [
          { name: 'RemoteDeck-1.2.15-Setup-win-x64.exe', browser_download_url: 'https://example.invalid/win.exe', size: 100 },
          { name: 'RemoteDeck-1.2.15-web-hot.zip', browser_download_url: 'https://example.invalid/web-hot.zip', size: 50 },
          { name: 'RemoteDeck-1.2.15-harmony.hap', browser_download_url: 'https://example.invalid/harmony.hap', size: 80 },
          { name: 'hot-manifest.json', browser_download_url: `${upstreamBase}/hot-manifest.json`, size: 10 },
        ],
      }));
      return;
    }
    if (req.url === '/hot-manifest.json') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        version: '1.2.15',
        minNativeVersion: '1.2.15',
        windowsExeAsset: manifestWinAsset,
        windowsExeSha256: winSha,
        webHotAsset: 'RemoteDeck-1.2.15-web-hot.zip',
        webHotSha256: webSha,
        harmonyAsset: 'RemoteDeck-1.2.15-harmony.hap',
        harmonySha256: hapSha,
      }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const upstreamBase = `http://127.0.0.1:${upstream.address().port}`;

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rd-b1-upd-'));
  const relay = createRelayServer({
    port: 0,
    host: '127.0.0.1',
    dataDir: tmpDir,
    githubRepo: 'owner/repo',
    githubApiBase: upstreamBase,
    githubReleaseBase: upstreamBase,
    updatesCacheTtlMs: 0,
    iceServers: [],
  });
  t.after(async () => {
    await relay.stop();
    await new Promise((resolve) => upstream.close(resolve));
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  const { port } = await relay.start();
  const payload = await (await fetch(`http://127.0.0.1:${port}/api/updates/latest`)).json();
  assert.equal(payload.ok, true);
  assert.equal(payload.windows.sha256, winSha);
  assert.equal(payload.webHot.sha256, webSha);
  assert.equal(payload.harmony.sha256, hapSha);

  // Mismatched windowsExeAsset must block SHA backfill
  manifestWinAsset = 'RemoteDeck-9.9.9-Wrong.exe';
  const payloadMismatch = await (await fetch(`http://127.0.0.1:${port}/api/updates/latest`)).json();
  assert.equal(payloadMismatch.windows.sha256, '');
  assert.notEqual(payloadMismatch.windows.sha256, bogusSha);
});

// 3. P0-4: Trusted proxies & rightmost-untrusted X-Forwarded-For
test('P0-4: resolveClientIp uses rightmost untrusted proxy and rejects direct spoofing', () => {
  const loopbackRules = parseTrustedProxies('loopback');
  assert.equal(isTrustedProxy('127.0.0.1', loopbackRules), true);
  assert.equal(isTrustedProxy('203.0.113.10', loopbackRules), false);

  // Client prepended spoofed 1.2.3.4 before trusted proxy appended real client 5.6.7.8
  assert.equal(
    resolveClientIp({
      socket: { remoteAddress: '::ffff:127.0.0.1' },
      headers: { 'x-forwarded-for': '1.2.3.4, 5.6.7.8' },
    }, loopbackRules),
    '5.6.7.8',
  );

  // Direct untrusted peer cannot spoof X-Forwarded-For or X-Real-IP
  assert.equal(
    resolveClientIp({
      socket: { remoteAddress: '198.51.100.22' },
      headers: { 'x-forwarded-for': '1.2.3.4', 'x-real-ip': '9.9.9.9' },
    }, loopbackRules),
    '198.51.100.22',
  );

  // Configured private proxy chain strips trusted hops from right to left
  const privateRules = parseTrustedProxies('10.0.0.0/8, loopback');
  assert.equal(
    resolveClientIp({
      socket: { remoteAddress: '10.2.3.4' },
      headers: { 'x-forwarded-for': '8.8.8.8, 198.51.100.77, 10.9.9.9' },
    }, privateRules),
    '198.51.100.77',
  );
});

// 4. P0-4: Relay WS hardening + Account HTTP status & ownership
test('P0-4: Relay enforces relaySecret on CONTROLLER_CONNECT, validates AGENT_REGISTER, and hardens /api/auth/bind & /device', async (t) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rd-b1-sec-'));
  const relaySecret = 'b1-secret-xyz';
  const relay = createRelayServer({
    port: 0,
    host: '127.0.0.1',
    relaySecret,
    dataDir: tmpDir,
    iceServers: [],
  });
  const { port } = await relay.start();
  const baseHttp = `http://127.0.0.1:${port}`;
  const baseWs = `ws://127.0.0.1:${port}/ws`;
  const sockets = [];
  t.after(async () => {
    for (const s of sockets) {
      try { s.terminate(); } catch {}
    }
    await relay.stop();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  // Register a valid agent with owner key
  const agentKey = 'host-owner-secret-key';
  const agentWs = new WebSocket(baseWs);
  sockets.push(agentWs);
  await new Promise((resolve) => agentWs.once('open', resolve));
  agentWs.send(JSON.stringify({
    type: MSG.AGENT_REGISTER,
    relaySecret,
    deviceId: 'RD-SEC1-0001',
    deviceName: 'X'.repeat(120),
    platform: 'win32',
    agentKey,
    tunnelUrl: 'javascript:alert(1)',
    lanEndpoints: Array.from({ length: 25 }, (_, i) => ({ ip: `192.168.1.${i}`, wsUrl: `ws://192.168.1.${i}:9601/ws` })),
  }));
  const regAck = await nextWsJson(agentWs);
  assert.equal(regAck.type, MSG.AGENT_REGISTERED);

  // Verify sanitization on registered device metadata
  const devRes = await (await fetch(`${baseHttp}/api/devices`, {
    headers: { 'x-relay-secret': relaySecret },
  })).json();
  const regDev = devRes.devices.find((d) => d.deviceId === 'RD-SEC1-0001');
  assert.ok(regDev);
  assert.equal(regDev.deviceName.length, 64);
  assert.equal(regDev.lanEndpoints.length, 16);
  assert.equal(regDev.tunnelUrl, null);

  // Bad deviceId format rejected
  const badIdWs = new WebSocket(baseWs);
  sockets.push(badIdWs);
  await new Promise((resolve) => badIdWs.once('open', resolve));
  badIdWs.send(JSON.stringify({
    type: MSG.AGENT_REGISTER,
    relaySecret,
    deviceId: 'bad id with spaces!',
  }));
  const badIdErr = await nextWsJson(badIdWs);
  assert.equal(badIdErr.type, MSG.ERROR);
  assert.equal(badIdErr.code, 'invalid_device_id');

  // CONTROLLER_CONNECT without relaySecret must fail and never leak ROUTE_CANDIDATES
  const unauthCtrl = new WebSocket(baseWs);
  sockets.push(unauthCtrl);
  await new Promise((resolve) => unauthCtrl.once('open', resolve));
  unauthCtrl.send(JSON.stringify({ type: MSG.CONTROLLER_CONNECT, deviceId: 'RD-SEC1-0001' }));
  const unauthErr = await nextWsJson(unauthCtrl);
  assert.equal(unauthErr.type, MSG.ERROR);
  assert.equal(unauthErr.code, 'invalid_relay_secret');

  // CONTROLLER_CONNECT with matching relaySecret succeeds
  const authCtrl = new WebSocket(baseWs);
  sockets.push(authCtrl);
  await new Promise((resolve) => authCtrl.once('open', resolve));
  authCtrl.send(JSON.stringify({ type: MSG.CONTROLLER_CONNECT, deviceId: 'RD-SEC1-0001', relaySecret }));
  const candidates = await nextWsJson(authCtrl);
  assert.equal(candidates.type, MSG.ROUTE_CANDIDATES);
  assert.equal(candidates.deviceId, 'RD-SEC1-0001');

  // Account HTTP validation + cross-account device protection
  const alice = await (await fetch(`${baseHttp}/api/auth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'alice_b1', password: 'password123' }),
  })).json();
  const bob = await (await fetch(`${baseHttp}/api/auth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'bob_b1', password: 'password123' }),
  })).json();

  // Unauthenticated bind -> 401
  const noAuthBind = await fetch(`${baseHttp}/api/auth/bind`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ deviceId: 'RD-SEC1-0001' }),
  });
  assert.equal(noAuthBind.status, 401);

  // Authenticated bind/device with empty deviceId -> 400 (not 401 '未登录')
  const emptyBind = await fetch(`${baseHttp}/api/auth/bind`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${alice.token}` },
    body: JSON.stringify({ deviceId: '' }),
  });
  assert.equal(emptyBind.status, 400);

  const emptyDev = await fetch(`${baseHttp}/api/auth/device`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${alice.token}` },
    body: JSON.stringify({ deviceId: '' }),
  });
  assert.equal(emptyDev.status, 400);

  // Alice signs in PC host device
  const aliceUp = await fetch(`${baseHttp}/api/auth/device`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${alice.token}` },
    body: JSON.stringify({ deviceId: 'RD-SEC1-0001', name: 'AlicePC', platform: 'win32', kind: 'pc', agentKey }),
  });
  assert.equal(aliceUp.status, 200);

  // Bob cannot claim signed-in RD-SEC1-0001 without valid agentKey -> 403
  const bobNoKey = await fetch(`${baseHttp}/api/auth/device`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${bob.token}` },
    body: JSON.stringify({ deviceId: 'RD-SEC1-0001', name: 'BobHijack', platform: 'win32', kind: 'pc' }),
  });
  assert.equal(bobNoKey.status, 403);

  // Wrong agentKey -> 403
  const bobWrongKey = await fetch(`${baseHttp}/api/auth/device`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${bob.token}` },
    body: JSON.stringify({ deviceId: 'RD-SEC1-0001', name: 'BobWrongKey', platform: 'win32', kind: 'pc', agentKey: 'wrong' }),
  });
  assert.equal(bobWrongKey.status, 403);

  // Valid agentKey proof transfers signed-in ownership to Bob -> 200
  const bobValidKey = await fetch(`${baseHttp}/api/auth/device`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${bob.token}` },
    body: JSON.stringify({ deviceId: 'RD-SEC1-0001', name: 'BobTransferred', platform: 'win32', kind: 'pc', agentKey }),
  });
  assert.equal(bobValidKey.status, 200);

  // Also test direct store unit contract
  const store = await createAccountStore({ dataDir: tmpDir, secret: 'acct-sec' });
  await store.init();
  const directReg = await store.register('direct_b1', 'password123');
  const emptyStoreRes = store.bindDevice(directReg.token, '');
  assert.equal(emptyStoreRes.ok, false);
  assert.equal(emptyStoreRes.status, 400);
});

// 5. P1-5: Capacitor Android retains ws:// LAN/Tailscale candidates under https://localhost
test('P1-5: filterUsableLanCandidates preserves ws:// candidates on Capacitor native under https', (t) => {
  const mixed = [
    { wsUrl: 'ws://192.168.1.50:9601/ws', ip: '192.168.1.50', kind: 'lan' },
    { wsUrl: 'ws://100.64.0.9:9601/ws', ip: '100.64.0.9', kind: 'tailscale' },
    { wsUrl: 'wss://tun.example.com/ws', kind: 'tunnel' },
  ];

  // Standard HTTPS browser filters ws://
  const browserFiltered = filterUsableLanCandidates(mixed, { isPageHttps: true });
  assert.deepEqual(browserFiltered.map((c) => c.wsUrl), ['wss://tun.example.com/ws']);

  // Capacitor Android serves assets at https://localhost with allowMixedContent: true
  const prevWindow = globalThis.window;
  globalThis.window = {
    location: { protocol: 'https:', host: 'localhost', origin: 'https://localhost' },
    Capacitor: { isNativePlatform: () => true },
  };
  t.after(() => {
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
  });

  const capFiltered = filterUsableLanCandidates(mixed);
  assert.equal(capFiltered.length, 3);
  assert.ok(capFiltered.some((c) => c.wsUrl === 'ws://192.168.1.50:9601/ws'));
  assert.ok(capFiltered.some((c) => c.wsUrl === 'ws://100.64.0.9:9601/ws'));
});

// 6. P1-6: FilePanel has no window.prompt calls and uses inline React nameDialog modal
test('P1-6: FilePanel.jsx replaces window.prompt() with inline React nameDialog modal', async () => {
  const filePanelPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../apps/web/src/components/FilePanel.jsx');
  const src = await fs.readFile(filePanelPath, 'utf8');
  assert.equal(/\bwindow\.prompt\s*\(/i.test(src), false);
  assert.match(src, /const \[nameDialog, setNameDialog\] = useState/);
  assert.match(src, /openNameDialog\(/);
  assert.match(src, /submitNameDialog/);
});

// 7. P1-8: requireApproval triggers onApproveSession once across concurrent Relay + WebRTC DataChannel
test('P1-8: requireApproval prompts once per session across concurrent Relay WS and WebRTC DataChannel (approve & deny)', async (t) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rd-b1-approve-'));
  const relaySecret = 'b1-approve-sec';
  const pin = 'APPROVE8';
  let nextApproveDecision = true;
  let approveCount = 0;
  let releaseApprovalFn = null;
  let pendingCount = 0;

  const relay = createRelayServer({
    port: 0,
    host: '127.0.0.1',
    relaySecret,
    dataDir: tmpDir,
    iceServers: [],
  });
  const { port: relayPort } = await relay.start();
  const relayWs = `ws://127.0.0.1:${relayPort}/ws`;

  const agent = new HostAgent({
    lanPort: 0,
    lanHost: '127.0.0.1',
    discoveryPort: 0,
    relayUrl: relayWs,
    relaySecret,
    deviceId: 'RD-APR1-0001',
    pin,
    requireApproval: true,
    configPath: path.join(tmpDir, 'host-id.json'),
    nativeBridge: new MockNativeBridge(),
    onApproveSession: () => {
      approveCount += 1;
      if (!releaseApprovalFn) {
        return new Promise((resolve) => setTimeout(() => resolve(nextApproveDecision), 150));
      }
      return new Promise((resolve) => {
        releaseApprovalFn = () => resolve(nextApproveDecision);
        if (pendingCount >= 2) releaseApprovalFn();
      });
    },
  });
  await agent.start();

  const deadline = Date.now() + 8000;
  while (!agent.relayConnected && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 30));
  }
  assert.equal(agent.relayConnected, true);

  t.after(async () => {
    await agent.stop();
    await relay.stop();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  const runDualTransportConnect = async (expectedDecision) => {
    nextApproveDecision = expectedDecision;
    approveCount = 0;
    pendingCount = 0;
    releaseApprovalFn = () => {};
    const ctrlWs = new WebSocket(relayWs);
    const pc = new RTCPeerConnection({ iceServers: [] });
    const dc = pc.createDataChannel('remotedeck', { ordered: true });
    const pendingIce = [];

    try {
      const relaySeen = [];
      const dcSeen = [];
      let relayDone = false;
      let dcDone = false;

      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error(`Timeout: relaySeen=${JSON.stringify(relaySeen)} dcSeen=${JSON.stringify(dcSeen)}`));
        }, 12000);
        const maybeDone = () => {
          if (relayDone && dcDone) {
            clearTimeout(timer);
            resolve();
          }
        };
        const markPending = () => {
          pendingCount += 1;
          if (pendingCount >= 2 && releaseApprovalFn) {
            releaseApprovalFn();
          }
        };

        pc.onicecandidate = (ev) => {
          if (ev.candidate && ctrlWs.readyState === WebSocket.OPEN) {
            ctrlWs.send(JSON.stringify({ type: MSG.RTC_ICE, candidate: ev.candidate }));
          }
        };

        dc.onmessage = (ev) => {
          if (typeof ev.data !== 'string') return;
          const m = JSON.parse(ev.data);
          dcSeen.push(m.type);
          if (m.type === MSG.AUTH_CHALLENGE) {
            dc.send(JSON.stringify({
              type: MSG.AUTH_RESPONSE,
              proof: computeChallengeProof(pin, m.nonce, m.deviceId),
            }));
          } else if (m.type === MSG.AUTH_PENDING) {
            markPending();
          } else if (m.type === MSG.AUTH_OK || m.type === MSG.AUTH_ERROR) {
            dcDone = true;
            maybeDone();
          }
        };

        ctrlWs.on('message', async (data, isBinary) => {
          if (isBinary) return;
          const m = JSON.parse(data.toString('utf8'));
          relaySeen.push(m.type);
          if (m.type === MSG.ROUTE_CANDIDATES) {
            const offer = await pc.createOffer();
            await pc.setLocalDescription(offer);
            ctrlWs.send(JSON.stringify({ type: MSG.RTC_OFFER, sdp: offer.sdp }));
          } else if (m.type === MSG.RTC_ANSWER && m.sdp) {
            await pc.setRemoteDescription({ type: 'answer', sdp: m.sdp });
            for (const c of pendingIce.splice(0)) {
              await pc.addIceCandidate(c).catch(() => {});
            }
          } else if (m.type === MSG.RTC_ICE && m.candidate) {
            if (!pc.remoteDescription) pendingIce.push(m.candidate);
            else await pc.addIceCandidate(m.candidate).catch(() => {});
          } else if (m.type === MSG.AUTH_CHALLENGE) {
            ctrlWs.send(JSON.stringify({
              type: MSG.AUTH_RESPONSE,
              proof: computeChallengeProof(pin, m.nonce, m.deviceId),
            }));
          } else if (m.type === MSG.AUTH_PENDING) {
            markPending();
          } else if (m.type === MSG.AUTH_OK || m.type === MSG.AUTH_ERROR) {
            relayDone = true;
            maybeDone();
          }
        });

        ctrlWs.on('open', () => {
          ctrlWs.send(JSON.stringify({ type: MSG.CONTROLLER_CONNECT, deviceId: 'RD-APR1-0001', relaySecret }));
        });
      });

      assert.equal(approveCount, 1, 'onApproveSession must only be prompted once per session');
      assert.ok(relaySeen.includes(MSG.AUTH_PENDING), 'Relay WS must receive AUTH_PENDING');
      assert.ok(dcSeen.includes(MSG.AUTH_PENDING), 'WebRTC DataChannel must receive AUTH_PENDING');
      if (expectedDecision) {
        assert.ok(relaySeen.includes(MSG.AUTH_OK));
        assert.ok(dcSeen.includes(MSG.AUTH_OK));
      } else {
        assert.ok(relaySeen.includes(MSG.AUTH_ERROR));
        assert.ok(dcSeen.includes(MSG.AUTH_ERROR));
      }
    } finally {
      releaseApprovalFn = null;
      try { dc.close(); } catch {}
      try { pc.close(); } catch {}
      try { ctrlWs.terminate(); } catch {}
    }
  };

  await runDualTransportConnect(true);
  await runDualTransportConnect(false);

  // Also verify RemoteTransport surfaces DataChannel AUTH_PENDING & AUTH_ERROR cleanly
  const prevRtc = globalThis.RTCPeerConnection;
  globalThis.RTCPeerConnection = RTCPeerConnection;
  t.after(() => {
    if (prevRtc === undefined) delete globalThis.RTCPeerConnection;
    else globalThis.RTCPeerConnection = prevRtc;
  });

  nextApproveDecision = false;
  approveCount = 0;
  const statuses = [];
  const transport = new RemoteTransport({
    onStatus: (s) => statuses.push(s),
  });
  await assert.rejects(
    () => transport.connect({ mode: 'relay', serverUrl: relayWs, deviceId: 'RD-APR1-0001', pin, relaySecret }),
    /拒绝/,
  );
  transport.disconnect();
  assert.equal(approveCount, 1);
  assert.ok(statuses.some((s) => s.status === 'connecting' && String(s.detail || '').includes('等待被控端确认')));
});
