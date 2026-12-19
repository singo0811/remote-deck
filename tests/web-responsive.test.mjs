import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { detectDeviceEnvironment } from '../apps/web/src/lib/device.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const distDir = path.resolve(__dirname, '../apps/web/dist');

test('responsive tier detection adapts to Desktop, Tablet, Phone, and manual overrides', () => {
  const prevWindow = globalThis.window;
  const prevNav = globalThis.navigator;

  const mockEnv = (width, height, coarse, touchPoints = 0) => {
    globalThis.window = {
      innerWidth: width,
      innerHeight: height,
      matchMedia: () => ({ matches: coarse }),
    };
    Object.defineProperty(globalThis, 'navigator', {
      value: { maxTouchPoints: touchPoints },
      configurable: true,
    });
  };

  try {
    mockEnv(1440, 900, false, 0);
    assert.equal(detectDeviceEnvironment('auto').tier, 'desktop');

    mockEnv(820, 1180, true, 5);
    assert.equal(detectDeviceEnvironment('auto').tier, 'tablet');

    mockEnv(390, 844, true, 5);
    assert.equal(detectDeviceEnvironment('auto').tier, 'phone');
    assert.equal(detectDeviceEnvironment('desktop').tier, 'desktop');
    assert.equal(detectDeviceEnvironment('tablet').tier, 'tablet');
  } finally {
    globalThis.window = prevWindow;
    if (prevNav !== undefined) {
      Object.defineProperty(globalThis, 'navigator', { value: prevNav, configurable: true });
    }
  }
});

test('built web PWA bundle contains required adaptive assets and manifest', async () => {
  const files = await fs.readdir(distDir);
  for (const required of ['index.html', 'app.js', 'app.css', 'manifest.webmanifest', 'sw.js', 'icon.svg']) {
    assert.ok(files.includes(required), `missing built asset: ${required}`);
  }
  const css = await fs.readFile(path.join(distDir, 'app.css'), 'utf8');
  assert.match(css, /\.tier-phone/);
  assert.match(css, /\.tier-tablet/);
  assert.match(css, /touch-dock/);
});

// Guards the low-latency / interaction features added after the initial PWA
// shell: they live in the bundled app, so a silent build regression would
// otherwise only show up when someone connects from a browser.
test('built web bundle ships separate-cursor, pointer-lock, drag-drop upload and Opus audio', async () => {
  const js = await fs.readFile(path.join(distDir, 'app.js'), 'utf8');
  const css = await fs.readFile(path.join(distDir, 'app.css'), 'utf8');

  for (const marker of [
    'separateCursor',      // host streams a cursor shape separate from the video
    'cursorShape',         // canvas overlay paints the remote cursor
    'requestPointerLock',  // relative mouse mode for remote games/CAD
    'rd-upload-progress',  // drag-and-drop upload progress + cancel UI
    'AudioDecoder',        // WebCodecs Opus decode path
    'roi',                 // ROI frame painting
  ]) {
    assert.ok(js.includes(marker), `app.js is missing feature marker: ${marker}`);
  }
  for (const cls of ['.rd-remote-cursor', '.rd-drop-overlay', '.rd-upload-progress', '.rd-pointer-lock-pill']) {
    assert.ok(css.includes(cls), `app.css is missing: ${cls}`);
  }
});

test('built web bundle enforces Scheme 2 device tabs, stops auto-binding, and styles phone mirror status cleanly', async () => {
  const js = await fs.readFile(path.join(distDir, 'app.js'), 'utf8');
  const decodedJs = js.replace(/\\u([0-9a-fA-F]{4})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
  const css = await fs.readFile(path.join(distDir, 'app.css'), 'utf8');

  for (const label of ['我的设备', '最近连接', '常用设备', '附近设备']) {
    assert.ok(decodedJs.includes(label), `app.js is missing Scheme 2 category: ${label}`);
  }
  assert.equal(js.includes('onBindAccount'), false, 'app.js must not auto-bind connected devices via onBindAccount');
  assert.equal(js.includes('bindAccountDevice'), false, 'app.js must not reference bindAccountDevice');

  for (const cls of ['.rd-phone-hint-badge', '.rd-phone-status-pill']) {
    assert.ok(css.includes(cls), `app.css is missing: ${cls}`);
  }
});

test('built web bundle includes Win11 blank-page error boundary, boot capture, and desktop SW guard', async () => {
  const html = await fs.readFile(path.join(distDir, 'index.html'), 'utf8');
  const js = await fs.readFile(path.join(distDir, 'app.js'), 'utf8');
  const decodedJs = js.replace(/\\u([0-9a-fA-F]{4})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
  const sw = await fs.readFile(path.join(distDir, 'sw.js'), 'utf8');

  assert.ok(html.includes('__rdBootError'), 'dist/index.html must initialize __rdBootError trap');
  assert.ok(decodedJs.includes('界面渲染异常'), 'dist/app.js must include AppErrorBoundary fallback UI');
  assert.ok(decodedJs.includes('getRegistrations'), 'dist/app.js must unregister stale service workers in Desktop Electron');
  assert.ok(sw.includes("new Response('Offline'"), 'dist/sw.js must return an explicit Response when cache miss occurs offline');
});

test('v1.2.12 web bundle updates SW cache version, removes Tailscale UI clutter, password fallback, and responsive CSS rules', async () => {
  const js = await fs.readFile(path.join(distDir, 'app.js'), 'utf8');
  const decodedJs = js.replace(/\\u([0-9a-fA-F]{4})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
  const css = await fs.readFile(path.join(distDir, 'app.css'), 'utf8');
  const sw = await fs.readFile(path.join(distDir, 'sw.js'), 'utf8');

  assert.ok(sw.includes('remotedeck-shell-v5'), 'dist/sw.js must bump cache name to remotedeck-shell-v5');
  assert.match(sw, /script|\.js/i, 'dist/sw.js must handle script/JS assets');
  assert.match(sw, /style|\.css/i, 'dist/sw.js must handle style/CSS assets');
  assert.equal(js.includes("'1.2.2'") || js.includes('"1.2.2"'), false, 'dist/app.js must not hardcode stale 1.2.2 version');
  assert.equal(decodedJs.includes('Tailscale 节点授权'), false, 'dist/app.js must not expose Tailscale QR auth clutter');
  assert.equal(decodedJs.includes('Cloudflare 外网临时隧道'), false, 'dist/app.js must not expose Cloudflare Tunnel clutter');
  assert.ok(css.includes('.form-two-col'), 'dist/app.css must include .form-two-col');
  assert.ok(css.includes('.tab-pills'), 'dist/app.css must include .tab-pills');
  assert.match(css, /\.device-actions\s*\{[^}]*flex-wrap:\s*wrap/, 'dist/app.css must allow .device-actions to wrap');
});

test('v1.2.13 web bundle hardens SW query caching and PhoneMirrorPane phoneDims/phonePin', async () => {
  const js = await fs.readFile(path.join(distDir, 'app.js'), 'utf8');
  const decodedJs = js.replace(/\\u([0-9a-fA-F]{4})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
  const sw = await fs.readFile(path.join(distDir, 'sw.js'), 'utf8');

  assert.ok(sw.includes('remotedeck-shell-v5'), 'dist/sw.js must use remotedeck-shell-v5');
  assert.ok(sw.includes('!url.search'), 'dist/sw.js must skip caching responses with query parameters');
  assert.ok(decodedJs.includes('phonePin'), 'dist/app.js must support phonePin wireless mirroring auth');
  assert.ok(decodedJs.includes('无线投屏访问密码'), 'dist/app.js must display wireless phonePin input prompt');
  assert.ok(decodedJs.includes('width') && decodedJs.includes('height'), 'dist/app.js must track phone dimensions');
});
