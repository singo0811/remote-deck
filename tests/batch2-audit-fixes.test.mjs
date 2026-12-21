import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import { HostAgent } from '../packages/host-agent/src/agent.mjs';
import { connectPhoneH264Stream, validatePhoneTextInput } from '../packages/host-agent/src/phone-bridge.mjs';
import { createRelayServer } from '../packages/relay-server/src/server.mjs';
import { MAX_LOCAL_READ_CHUNK, validateLocalReadChunkArgs } from '../apps/desktop/src/service-helpers.mjs';
import { computeMobileVersionCode } from '../scripts/release.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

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

// 1. B2-1: HarmonyOS 9604 USB loopback requires RDPH1 handshake + connectPhoneH264Stream sends it
test('B2-1: Harmony screen_share enforces RDPH1 on USB loopback and connectPhoneH264Stream sends auth header on loopback', async (t) => {
  const cppSrc = await fs.readFile(path.join(repoRoot, 'apps/harmony/entry/src/main/cpp/screen_share.cpp'), 'utf8');
  assert.match(cppSrc, /struct PendingClient[\s\S]*bool isUsb = false;/);
  assert.match(cppSrc, /usbIdx >= 0[\s\S]*pending\.push_back\(PendingClient\{ cfd, NowMs\(\) \+ 3000, "", true \}\)/);
  assert.match(cppSrc, /promoteClient\(p\.fd, p\.isUsb\);/);

  let receivedFirstLine = '';
  const srv = net.createServer((sock) => {
    sock.once('data', (chunk) => {
      receivedFirstLine = chunk.toString('utf8');
    });
  });
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const { port } = srv.address();
  t.after(async () => {
    await new Promise((resolve) => srv.close(resolve));
  });

  const handle = await connectPhoneH264Stream({ host: '127.0.0.1', port, phonePin: '654321', allowLoopbackAnyPort: true });
  await new Promise((r) => setTimeout(r, 40));
  handle.close();
  assert.equal(receivedFirstLine, 'RDPH1 654321\n');

  receivedFirstLine = '';
  const handleNoPin = await connectPhoneH264Stream({ host: '127.0.0.1', port, phonePin: '', allowLoopbackAnyPort: true });
  await new Promise((r) => setTimeout(r, 40));
  handleNoPin.close();
  assert.equal(receivedFirstLine, 'RDPH1\n');
});

// 2. B2-3: Linux & macOS Go fixes (unused imports removed, osascript uses on run argv)
test('B2-3: platform_linux.go and platform_darwin.go remove unused path/filepath and avoid osascript string interpolation', async () => {
  const linuxSrc = await fs.readFile(path.join(repoRoot, 'packages/host-agent/native/platform_linux.go'), 'utf8');
  const darwinSrc = await fs.readFile(path.join(repoRoot, 'packages/host-agent/native/platform_darwin.go'), 'utf8');

  assert.equal(linuxSrc.includes('"path/filepath"'), false);
  assert.equal(darwinSrc.includes('"path/filepath"'), false);
  assert.match(darwinSrc, /on run argv/);
  assert.match(darwinSrc, /keystroke \(item 1 of argv\)/);
  assert.match(darwinSrc, /POSIX file \(item 1 of argv\)/);
});

// 3. B2-4: CLI controlToken, hotWebAllowedRoots default-deny, and /ws/phone-stream permissions.control gate
test('B2-4: HostAgent denies hot-web without hotWebAllowedRoots, /ws/phone-stream requires control perm, CLI configures controlToken', async (t) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rd-b2-host-'));
  const validBundle = path.join(tmpDir, 'allowed-web');
  await fs.mkdir(validBundle, { recursive: true });
  await fs.writeFile(path.join(validBundle, 'index.html'), '<html>ok</html>', 'utf8');
  await fs.writeFile(path.join(validBundle, 'app.js'), 'console.log(1);', 'utf8');

  const outsideBundle = path.join(tmpDir, 'outside-web');
  await fs.mkdir(outsideBundle, { recursive: true });
  await fs.writeFile(path.join(outsideBundle, 'index.html'), '<html>bad</html>', 'utf8');
  await fs.writeFile(path.join(outsideBundle, 'app.js'), 'console.log(2);', 'utf8');

  const controlToken = 'b2-ctrl-tok';
  const agentDefaultDeny = new HostAgent({
    lanPort: 0,
    lanHost: '127.0.0.1',
    discoveryPort: 0,
    deviceId: 'RD-B2HW-0001',
    pin: 'B2PIN111',
    controlToken,
    configPath: path.join(tmpDir, 'id1.json'),
    nativeBridge: new MockNativeBridge(),
  });
  const agentRestricted = new HostAgent({
    lanPort: 0,
    lanHost: '127.0.0.1',
    discoveryPort: 0,
    deviceId: 'RD-B2HW-0002',
    pin: 'B2PIN222',
    controlToken,
    hotWebAllowedRoots: [validBundle],
    permissions: { view: true, control: false, terminal: false, files: false, audio: false },
    configPath: path.join(tmpDir, 'id2.json'),
    nativeBridge: new MockNativeBridge(),
  });
  t.after(async () => {
    await agentDefaultDeny.stop();
    await agentRestricted.stop();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  await agentDefaultDeny.start();
  await agentRestricted.start();

  // hotWebAllowedRoots omitted -> default-deny 403
  const resDeny = await fetch(`http://127.0.0.1:${agentDefaultDeny.lanPort}/api/host/hot-web`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-remotedeck-control-token': controlToken },
    body: JSON.stringify({ dir: validBundle }),
  });
  assert.equal(resDeny.status, 403);

  // Outside allowed root -> 403, inside allowed root -> 200
  const resOutside = await fetch(`http://127.0.0.1:${agentRestricted.lanPort}/api/host/hot-web`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-remotedeck-control-token': controlToken },
    body: JSON.stringify({ dir: outsideBundle }),
  });
  assert.equal(resOutside.status, 403);

  const resInside = await fetch(`http://127.0.0.1:${agentRestricted.lanPort}/api/host/hot-web`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-remotedeck-control-token': controlToken },
    body: JSON.stringify({ dir: validBundle }),
  });
  assert.equal(resInside.status, 200);

  // Non-loopback /ws/phone-stream with valid PIN rejected when permissions.control is false
  const deniedWs = new WebSocket(
    `ws://127.0.0.1:${agentRestricted.lanPort}/ws/phone-stream?pin=B2PIN222&host=127.0.0.1&port=9603`,
    { headers: { 'cf-ray': 'b2-proxy', 'x-forwarded-for': '203.0.113.9' } },
  );
  await new Promise((resolve) => {
    deniedWs.once('close', resolve);
    deniedWs.once('error', resolve);
  });

  const cliSrc = await fs.readFile(path.join(repoRoot, 'packages/host-agent/src/cli.mjs'), 'utf8');
  assert.match(cliSrc, /ensureCliControlToken/);
  assert.match(cliSrc, /controlToken,/);
  assert.match(cliSrc, /hotWebAllowedRoots,/);
});

// 4. B2-5: WeChat OAuth binds state to HttpOnly cookie and rejects missing/mismatched cookie
test('B2-5: Relay binds WeChat OAuth state to HttpOnly SameSite cookie and rejects CSRF callbacks', async (t) => {
  const prevId = process.env.WECHAT_APP_ID;
  const prevSecret = process.env.WECHAT_APP_SECRET;
  process.env.WECHAT_APP_ID = 'wx-b2-test';
  process.env.WECHAT_APP_SECRET = 'wx-b2-secret';

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rd-b2-wx-'));
  const relay = createRelayServer({ port: 0, host: '127.0.0.1', dataDir: tmpDir, iceServers: [] });
  const { port } = await relay.start();
  const baseHttp = `http://127.0.0.1:${port}`;
  t.after(async () => {
    if (prevId === undefined) delete process.env.WECHAT_APP_ID;
    else process.env.WECHAT_APP_ID = prevId;
    if (prevSecret === undefined) delete process.env.WECHAT_APP_SECRET;
    else process.env.WECHAT_APP_SECRET = prevSecret;
    await relay.stop();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  const startRes = await fetch(`${baseHttp}/api/auth/wechat/start`, { redirect: 'manual' });
  assert.equal(startRes.status, 302);
  const setCookie = startRes.headers.get('set-cookie') || '';
  assert.match(setCookie, /rd_wx_oauth=[a-f0-9]{32}/);
  assert.match(setCookie, /HttpOnly/i);
  assert.match(setCookie, /SameSite=Lax/i);
  const loc = new URL(startRes.headers.get('location'));
  const state1 = loc.searchParams.get('state');
  assert.ok(state1);

  // Callback missing cookie -> rejected & cookie cleared
  const noCookieRes = await fetch(`${baseHttp}/api/auth/wechat/callback?code=abc&state=${encodeURIComponent(state1)}`, {
    redirect: 'manual',
  });
  assert.equal(noCookieRes.status, 302);
  assert.equal(noCookieRes.headers.get('location'), '/?login=wechat_failed');
  assert.match(noCookieRes.headers.get('set-cookie') || '', /Max-Age=0/i);

  // Second flow with mismatched cookie -> rejected & cookie cleared
  const startRes2 = await fetch(`${baseHttp}/api/auth/wechat/start`, { redirect: 'manual' });
  const state2 = new URL(startRes2.headers.get('location')).searchParams.get('state');
  const badCookieRes = await fetch(`${baseHttp}/api/auth/wechat/callback?code=abc&state=${encodeURIComponent(state2)}`, {
    redirect: 'manual',
    headers: { cookie: 'rd_wx_oauth=deadbeef' },
  });
  assert.equal(badCookieRes.status, 302);
  assert.equal(badCookieRes.headers.get('location'), '/?login=wechat_failed');
  assert.match(badCookieRes.headers.get('set-cookie') || '', /Max-Age=0/i);
});

// 5. B2-6: devecocli arg injection validation & rd:local-fs-read-chunk guards
test('B2-6: validatePhoneTextInput and validateLocalReadChunkArgs block injection, device paths, and OOM reads', () => {
  // Phone text input
  assert.equal(validatePhoneTextInput('HelloWorld', { isCmd: true, serial: '192.168.1.5:5555' }), 'HelloWorld');
  assert.equal(validatePhoneTextInput('Hello World!', { isCmd: false, serial: 'abc' }), 'Hello World!');
  assert.throws(() => validatePhoneTextInput('hello --device evil', { isCmd: true, serial: 'abc' }));
  assert.throws(() => validatePhoneTextInput('abc&calc', { isCmd: true, serial: 'abc' }));
  assert.throws(() => validatePhoneTextInput('!PATH!', { isCmd: true, serial: 'abc' }));
  assert.throws(() => validatePhoneTextInput('-injected-flag', { isCmd: false, serial: 'abc' }));
  assert.throws(() => validatePhoneTextInput('line1\nline2', { isCmd: false, serial: 'abc' }));
  assert.throws(() => validatePhoneTextInput('a'.repeat(513), { isCmd: false, serial: 'abc' }));

  // Local FS read-chunk validation
  assert.throws(() => validateLocalReadChunkArgs({ filePath: '\\\\.\\PhysicalDrive0' }));
  assert.throws(() => validateLocalReadChunkArgs({ filePath: '\\\\?\\C:\\test.txt' }));
  assert.throws(() => validateLocalReadChunkArgs({ filePath: 'C:\\tmp\\CON' }));
  assert.throws(() => validateLocalReadChunkArgs({ filePath: 'C:\\tmp\\nul.txt' }));
  assert.throws(() => validateLocalReadChunkArgs({ filePath: 'C:\\tmp\\a.bin', offset: -1 }));
  assert.throws(() => validateLocalReadChunkArgs({ filePath: 'C:\\tmp\\a.bin', length: -5 }));

  const clamped = validateLocalReadChunkArgs({ filePath: 'C:\\tmp\\a.bin', offset: 128, length: 999_999_999 });
  assert.equal(clamped.offset, 128);
  assert.equal(clamped.length, MAX_LOCAL_READ_CHUNK);
  assert.equal(MAX_LOCAL_READ_CHUNK, 1024 * 1024);
});

// 6. B2-7 & B2-8: Docker volume persistence + Android/iOS store compliance + release.mjs version sync
test('B2-7 & B2-8: Docker relay persists /data and mobile configs satisfy store compliance & version sync', async () => {
  const dockerfileRelay = await fs.readFile(path.join(repoRoot, 'Dockerfile.relay'), 'utf8');
  assert.match(dockerfileRelay, /USER node/);
  assert.match(dockerfileRelay, /ENV RELAY_DATA_DIR=\/data/);
  assert.match(dockerfileRelay, /VOLUME \["\/data"\]/);

  const compose = await fs.readFile(path.join(repoRoot, 'docker-compose.yml'), 'utf8');
  assert.match(compose, /RELAY_DATA_DIR:\s*"\/data"/);
  assert.match(compose, /relay_data:\/data/);

  const androidManifest = await fs.readFile(path.join(repoRoot, 'apps/mobile/android/app/src/main/AndroidManifest.xml'), 'utf8');
  assert.match(androidManifest, /android:allowBackup="false"/);

  const infoPlist = await fs.readFile(path.join(repoRoot, 'apps/mobile/ios/App/App/Info.plist'), 'utf8');
  assert.match(infoPlist, /<key>ITSAppUsesNonExemptEncryption<\/key>\s*<false\/>/);

  const privacyManifest = await fs.readFile(path.join(repoRoot, 'apps/mobile/ios/App/App/PrivacyInfo.xcprivacy'), 'utf8');
  assert.match(privacyManifest, /NSPrivacyAccessedAPICategoryUserDefaults/);
  assert.match(privacyManifest, /NSPrivacyAccessedAPICategoryFileTimestamp/);
  assert.match(privacyManifest, /NSPrivacyAccessedAPICategorySystemBootTime/);

  const pbxproj = await fs.readFile(path.join(repoRoot, 'apps/mobile/ios/App/App.xcodeproj/project.pbxproj'), 'utf8');
  assert.match(pbxproj, /PrivacyInfo\.xcprivacy in Resources/);
  assert.match(pbxproj, /path = PrivacyInfo\.xcprivacy/);

  assert.equal(computeMobileVersionCode('1.2.15'), 10215);
  const releaseSrc = await fs.readFile(path.join(repoRoot, 'scripts/release.mjs'), 'utf8');
  assert.match(releaseSrc, /apps\/mobile\/package\.json/);
  assert.match(releaseSrc, /apps\/mobile\/android\/app\/build\.gradle/);
  assert.match(releaseSrc, /apps\/mobile\/ios\/App\/App\/Info\.plist/);
  assert.match(releaseSrc, /apps\/mobile\/ios\/App\/App\.xcodeproj\/project\.pbxproj/);
});
