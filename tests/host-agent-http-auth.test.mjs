import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { HostAgent } from '../packages/host-agent/src/agent.mjs';

class MockNativeBridge extends EventEmitter {
  constructor() {
    super();
  }
  async getDisplays() {
    return [{ id: 0, name: 'Primary', left: 0, top: 0, width: 1280, height: 720, primary: true }];
  }

  async getSysInfo() {
    return { engine: 'mock' };
  }

  stop() {}
  stopVideo() {}
  stopAudio() {}
  setClipboardWatch() {}
}

test('legacy info probing stays minimal while devices still require credentials', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rd-http-auth-'));
  const agent = new HostAgent({
    lanPort: 0,
    lanHost: '127.0.0.1',
    discoveryPort: 0,
    deviceId: 'RD-AUTH-0001',
    pin: 'PAIR1234',
    controlToken: 'CTRL-TOKEN',
    mac: 'aa:bb:cc:dd:ee:ff',
    tunnelUrl: 'https://tunnel.example.test',
    configPath: path.join(tmpDir, 'identity.json'),
    nativeBridge: new MockNativeBridge(),
  });

  try {
    const status = await agent.start();
    const base = `http://127.0.0.1:${status.lanPort}`;
    const legacyInfoResponse = await fetch(`${base}/api/info`);
    const legacyInfo = await legacyInfoResponse.json();
    assert.equal(legacyInfoResponse.status, 200);
    assert.deepEqual(Object.keys(legacyInfo).sort(), ['hostVersion', 'ok', 'service']);
    assert.doesNotMatch(JSON.stringify(legacyInfo), /RD-AUTH-0001|aa:bb:cc:dd:ee:ff|192\.168\.|tunnel\.example/i);

    const devicesResponseUnauthenticated = await fetch(`${base}/api/devices`);
    const devicesBodyUnauthenticated = await devicesResponseUnauthenticated.text();
    assert.equal(devicesResponseUnauthenticated.status, 401);
    assert.doesNotMatch(devicesBodyUnauthenticated, /RD-AUTH-0001|aa:bb:cc:dd:ee:ff|192\.168\.|tunnel\.example/i);

    const healthResponse = await fetch(`${base}/api/health`);
    const health = await healthResponse.json();
    assert.equal(healthResponse.status, 200);
    assert.equal(health.ok, true);
    assert.equal(health.service, 'remote-deck-host');
    assert.equal(typeof health.hostVersion, 'string');
    assert.equal('deviceId' in health, false);
    assert.equal('mac' in health, false);
    assert.equal('lanEndpoints' in health, false);
    assert.equal('tunnelUrl' in health, false);

    const infoResponse = await fetch(`${base}/api/info`, { headers: { 'X-RemoteDeck-Pin': 'PAIR1234' } });
    const info = await infoResponse.json();
    assert.equal(infoResponse.status, 200);
    assert.equal(info.deviceId, 'RD-AUTH-0001');
    assert.equal(info.mac, 'aa:bb:cc:dd:ee:ff');

    const devicesResponse = await fetch(`${base}/api/devices`, { headers: { 'X-RemoteDeck-Control-Token': 'CTRL-TOKEN' } });
    const devices = await devicesResponse.json();
    assert.equal(devicesResponse.status, 200);
    assert.equal(devices.devices[0].deviceId, 'RD-AUTH-0001');
  } finally {
    await agent.stop();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
