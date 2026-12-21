import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { WebSocket } from 'ws';
import { MSG } from '../packages/shared/src/index.mjs';
import { FileService } from '../packages/host-agent/src/file-service.mjs';
import { connectPhoneH264Stream, sendPhoneInput } from '../packages/host-agent/src/phone-bridge.mjs';
import { createAccountStore } from '../packages/relay-server/src/accounts.mjs';
import { createRelayServer } from '../packages/relay-server/src/server.mjs';

function waitForWsMessage(ws, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('Timed out waiting for WS message')), timeoutMs);
    ws.once('message', (data) => {
      clearTimeout(t);
      resolve(JSON.parse(data.toString('utf8')));
    });
  });
}

test('phone-bridge rejects shell metacharacters in device serial and parses split RDPH_ERR', async () => {
  await assert.rejects(
    () => sendPhoneInput('x&whoami', { action: 'tap', x: 1, y: 1 }),
    /Invalid device serial/i,
  );
  await assert.rejects(
    () => sendPhoneInput('a|b', { action: 'tap', x: 1, y: 1 }),
    /Invalid device serial/i,
  );
  await assert.rejects(
    () => sendPhoneInput('-bad', { action: 'tap', x: 1, y: 1 }),
    /Invalid device serial/i,
  );
  await assert.rejects(
    () => connectPhoneH264Stream({ serial: 'x&whoami' }),
    /Invalid device serial/i,
  );

  // Mock phone stream server sending RDPH_ERR split across two TCP chunks (5B + 4B)
  const server = net.createServer((sock) => {
    sock.once('data', () => {
      sock.write('RDPH_');
      setTimeout(() => {
        sock.write('ERR\n');
      }, 25);
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();

  try {
    let capturedErr = null;
    const errPromise = new Promise((resolve) => {
      void connectPhoneH264Stream({
        host: '127.0.0.1',
        port: addr.port,
        phonePin: 'WRONGPIN',
        allowLoopbackAnyPort: true,
        onError: (err) => {
          capturedErr = err;
          resolve(err);
        },
      }).catch(resolve);
    });
    const err = await errPromise;
    assert.ok(capturedErr, 'expected onError callback on split RDPH_ERR');
    assert.equal(err?.phoneStatus?.code, 'phone_auth_required');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('FileService rejects dangling symlink escape and safely unlinks symlinks without touching targets', async (t) => {
  const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rd-files-sym-'));
  const allowedRoot = path.join(baseDir, 'allowed');
  const outsideDir = path.join(baseDir, 'outside');
  await fs.mkdir(allowedRoot, { recursive: true });
  await fs.mkdir(outsideDir, { recursive: true });
  const outsideFile = path.join(outsideDir, 'secret-target.txt');
  await fs.writeFile(outsideFile, 'keep-me-intact', 'utf8');

  const svc = new FileService({ allowedRoots: [allowedRoot] });

  // Dangling symlink pointing to non-existent file outside allowedRoot
  const danglingTarget = path.join(outsideDir, 'non-existent.txt');
  const danglingLink = path.join(allowedRoot, 'dangling-escape');
  try {
    await fs.symlink(danglingTarget, danglingLink, 'junction');
  } catch (err) {
    if (err?.code === 'EPERM' || err?.code === 'EACCES' || err?.code === 'ENOENT') {
      await fs.rm(baseDir, { recursive: true, force: true });
      t.skip(
        err?.code === 'ENOENT'
          ? 'Windows junction symlinks require an existing target, so a dangling-link security case is unavailable on this host'
          : 'Symlink creation requires elevated or Developer Mode privileges on this host',
      );
      return;
    }
    throw err;
  }

  try {
    await assert.rejects(
      () => svc.assertAllowed(danglingLink),
      /Access denied outside allowed roots/i,
    );

    // Valid directory junction inside allowedRoot pointing to outsideDir:
    // remove() must unlink only the symlink and preserve outsideFile!
    const validLink = path.join(allowedRoot, 'safe-unlink-me');
    await fs.symlink(outsideDir, validLink, 'junction');
    await svc.remove(validLink);

    const linkStillExists = await fs.lstat(validLink).then(() => true).catch(() => false);
    assert.equal(linkStillExists, false);
    const preserved = await fs.readFile(outsideFile, 'utf8');
    assert.equal(preserved, 'keep-me-intact');
  } finally {
    await fs.rm(baseDir, { recursive: true, force: true });
  }
});

test('accounts store handles deleteAccount, tokenVersion invalidation, and corrupt snapshot protection', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rd-acct-1214-'));
  try {
    const store = await createAccountStore({ dataDir: tmpDir, secret: '0123456789abcdef0123456789abcdef' }).init();
    const reg = await store.register('alice_1214', 'SecretPass123');
    assert.equal(reg.ok, true);
    assert.ok(reg.token);
    await store.flush();

    // Wrong password rejected for deleteAccount
    const wrongDel = await store.deleteAccount(reg.token, { password: 'wrong', confirm: true });
    assert.equal(wrongDel.ok, false);
    assert.ok(store.auth(reg.token));

    // Delete with correct password succeeds and invalidates existing token
    const okDel = await store.deleteAccount(reg.token, { password: 'SecretPass123', confirm: true });
    assert.equal(okDel.ok, true);
    assert.equal(store.auth(reg.token), null);

    // tokenVersion invalidation check across reload
    const reg2 = await store.register('bob_1214', 'PassBob123');
    assert.equal(reg2.ok, true);
    await store.flush();
    const snapPath = path.join(tmpDir, 'accounts.json');
    const parsed = JSON.parse(await fs.readFile(snapPath, 'utf8'));
    parsed.users.bob_1214.tokenVersion = 2;
    await fs.writeFile(snapPath, JSON.stringify(parsed, null, 2), 'utf8');

    const store2 = await createAccountStore({ dataDir: tmpDir, secret: '0123456789abcdef0123456789abcdef' }).init();
    assert.equal(store2.auth(reg2.token), null);

    // Corrupt accounts.json must refuse overwrite on mutation + flush
    const corruptDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rd-corrupt-'));
    try {
      const corruptFile = path.join(corruptDir, 'accounts.json');
      await fs.writeFile(corruptFile, '{corrupt json!!!', 'utf8');
      const corruptStore = await createAccountStore({ dataDir: corruptDir, secret: '0123456789abcdef0123456789abcdef' }).init();
      await corruptStore.register('new_user', 'Pass1234');
      await corruptStore.flush();
      assert.equal(await fs.readFile(corruptFile, 'utf8'), '{corrupt json!!!');
    } finally {
      await fs.rm(corruptDir, { recursive: true, force: true });
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('relay server enforces case-insensitive deviceId, agentKey ownership, legal pages without middle dots, and ICE gating', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rd-relay-1214-'));
  const relay = createRelayServer({
    port: 0,
    host: '127.0.0.1',
    dataDir,
    iceServers: [
      { urls: 'stun:stun.example.com:3478' },
      { urls: 'turn:turn.example.com:3478?transport=udp', username: 'u', credential: 'p' },
    ],
  });

  const info = await relay.start();
  const baseHttp = `http://127.0.0.1:${info.port}`;
  const baseWs = `ws://127.0.0.1:${info.port}/ws`;

  let agentWs = null;
  let hijackWs = null;
  let ctrlWs = null;

  try {
    // 1. /privacy & /terms HTML responses and zero middle-dot check
    for (const p of ['/privacy', '/terms']) {
      const res = await fetch(`${baseHttp}${p}`);
      assert.equal(res.status, 200);
      assert.match(res.headers.get('content-type') || '', /text\/html/i);
      const html = await res.text();
      assert.equal(html.includes('\u00b7'), false, `${p} must not contain middle dot`);
    }

    // 2. /api/ice-servers returns STUN-only anonymously and TURN for authenticated account
    const anonIce = await (await fetch(`${baseHttp}/api/ice-servers`)).json();
    assert.ok(Array.isArray(anonIce.iceServers));
    assert.equal(anonIce.iceServers.length, 1);
    assert.equal(anonIce.iceServers[0].urls, 'stun:stun.example.com:3478');

    const reg = await (await fetch(`${baseHttp}/api/auth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'iceuser', password: 'Password123' }),
    })).json();
    assert.equal(reg.ok, true);

    const authIce = await (await fetch(`${baseHttp}/api/ice-servers`, {
      headers: { Authorization: `Bearer ${reg.token}` },
    })).json();
    assert.ok(authIce.iceServers.some((s) => String(s.urls).startsWith('turn:')));

    // 3. AGENT_REGISTER ownership & anti-hijack
    agentWs = new WebSocket(baseWs);
    await new Promise((resolve) => agentWs.once('open', resolve));
    agentWs.send(JSON.stringify({
      type: MSG.AGENT_REGISTER,
      deviceId: 'RD-ABCD-1234',
      deviceName: 'OwnerBox',
      platform: 'win32',
      agentKey: 'owner-secret-key-1',
    }));
    const regAck = await waitForWsMessage(agentWs);
    assert.equal(regAck.type, MSG.AGENT_REGISTERED);

    hijackWs = new WebSocket(baseWs);
    await new Promise((resolve) => hijackWs.once('open', resolve));
    hijackWs.send(JSON.stringify({
      type: MSG.AGENT_REGISTER,
      deviceId: 'rd-abcd-1234',
      deviceName: 'EvilBox',
      platform: 'win32',
      agentKey: 'attacker-wrong-key',
    }));
    const hijackErr = await waitForWsMessage(hijackWs);
    assert.equal(hijackErr.type, MSG.ERROR);
    assert.equal(hijackErr.code, 'device_id_in_use');

    // 4. Case-insensitive CONTROLLER_CONNECT routes to RD-ABCD-1234
    ctrlWs = new WebSocket(baseWs);
    await new Promise((resolve) => ctrlWs.once('open', resolve));
    const agentNextMsg = waitForWsMessage(agentWs);
    ctrlWs.send(JSON.stringify({ type: MSG.CONTROLLER_CONNECT, deviceId: 'rd-abcd-1234' }));
    const routed = await agentNextMsg;
    assert.equal(routed.type, MSG.CONTROLLER_CONNECT);
    assert.ok(routed.sessionId);
  } finally {
    agentWs?.terminate();
    hijackWs?.terminate();
    ctrlWs?.terminate();
    await relay.stop();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test('desktop mainWindow avoids Electron backgroundThrottling:false HWND-hide bug and hooks restore/show recovery', async () => {
  const mainSrc = await fs.readFile(new URL('../apps/desktop/src/main.mjs', import.meta.url), 'utf8');
  const codeOnly = mainSrc.replace(/\/\/.*$/gm, '');
  assert.equal(/backgroundThrottling\s*:\s*false/.test(codeOnly), false, 'backgroundThrottling: false hides Chrome_RenderWidgetHostHWND on Windows restore/show');
  assert.match(mainSrc, /mainWindow\.on\('restore',\s*\(\)\s*=>\s*\{\s*kickMainWindowInteractive\(\);/);
  assert.match(mainSrc, /mainWindow\.on\('show',\s*\(\)\s*=>\s*\{\s*kickMainWindowInteractive\(\);/);
  assert.match(mainSrc, /ipcMain\.handle\('rd:win-minimize',\s*\(\)\s*=>\s*\{\s*setImmediate\(/);
  assert.match(mainSrc, /ipcMain\.handle\('rd:win-close',\s*\(\)\s*=>\s*\{\s*setImmediate\(/);
});
