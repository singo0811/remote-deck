import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import {
  NativeBridge,
  resolveNativeBinaryPath,
  resolveStunBinaryPath,
} from '../packages/host-agent/src/native-bridge.mjs';

test('resolveNativeBinaryPath respects REMOTEDECK_NATIVE_ENGINE overrides and prefers Rust in auto mode', () => {
  const goPath = resolveNativeBinaryPath({ REMOTEDECK_NATIVE_ENGINE: 'go' });
  const rustPath = resolveNativeBinaryPath({ REMOTEDECK_NATIVE_ENGINE: 'rust' });
  assert.match(goPath, /remote-native(\.exe)?$/);
  assert.match(rustPath, /remote-native-rs(\.exe)?$/);
  if (fs.existsSync(rustPath)) {
    assert.equal(resolveNativeBinaryPath({}), rustPath);
  }
  assert.match(resolveStunBinaryPath(), /remotedeck-stun(\.exe)?$/);
});

test('Rust native helper speaks full RemoteDeck IPC protocol when compiled', async (t) => {
  const rustBin = resolveNativeBinaryPath({ REMOTEDECK_NATIVE_ENGINE: 'rust' });
  if (!fs.existsSync(rustBin)) {
    t.skip(`Rust binary not yet built at ${rustBin}`);
    return;
  }
  const bridge = new NativeBridge({ binaryPath: rustBin });
  try {
    const info = await bridge.getSysInfo();
    assert.equal(info.op, 'sysinfo');
    assert.equal(info.engine, 'rust');
    assert.equal(typeof info.videoCapabilities?.h264, 'boolean');
    assert.equal(typeof info.videoCapabilities?.av1, 'boolean');
    assert.ok(Array.isArray(info.features));
    assert.ok(info.features.includes('single_window_capture'));
    assert.ok(info.features.includes('dxgi_capture'));
    assert.ok(info.features.includes('wasapi_audio'));
    assert.ok(info.features.includes('conpty'));

    const displays = await bridge.getDisplays();
    assert.ok(Array.isArray(displays));
    if (process.platform === 'win32') {
      assert.ok(displays.length >= 1, 'expected at least 1 Windows display');
    }

    const windows = await bridge.listWindows();
    assert.ok(Array.isArray(windows));

    // Verify single JPEG frame capture and ConPTY mode on Windows
    if (process.platform === 'win32' && displays.length > 0) {
      const first = await bridge.captureFrame({
        displayId: displays[0].id,
        scale: 0.35,
        quality: 65,
        singleFrame: true,
      });
      assert.equal(first.meta.engine, 'rust');
      assert.ok(['dxgi', 'gdi'].includes(first.meta.backend));
      assert.ok(first.jpeg.length > 1000, 'expected non-empty JPEG frame');
      assert.equal(first.jpeg[0], 0xff);
      assert.equal(first.jpeg[1], 0xd8);

      const ptyMode = await new Promise((resolve) => {
        bridge.once('pty_opened', (m) => resolve(m.mode));
        setTimeout(() => resolve('timeout'), 3000);
        bridge.openPty({ id: 'rust-test-pty', cols: 80, rows: 24, shell: 'cmd' });
      });
      assert.equal(ptyMode, 'conpty');
      bridge.closePty('rust-test-pty');
    }
  } finally {
    bridge.stop();
  }
});

test('Rust multi-STUN binary returns valid JSON NAT probe report when compiled', (t) => {
  const stunBin = resolveStunBinaryPath();
  if (!fs.existsSync(stunBin)) {
    t.skip(`STUN binary not yet built at ${stunBin}`);
    return;
  }
  const res = spawnSync(stunBin, ['--timeout-ms', '1500'], { encoding: 'utf8', timeout: 8000 });
  assert.equal(res.status, 0);
  const report = JSON.parse(res.stdout.trim());
  assert.equal(typeof report.localAddr, 'string');
  assert.ok(Array.isArray(report.results));
  assert.equal(typeof report.symmetricSuspected, 'boolean');
});
