import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveRelayUrl } from '../packages/shared/src/relay-config.mjs';
import {
  DEFAULT_RELAY_DATA_DIR,
  MIN_RELAY_SECRET_BYTES,
  createRelayServer,
  validateRelaySecret,
} from '../packages/relay-server/src/server.mjs';

test('production relay rejects missing and weak secrets before listening', async () => {
  assert.throws(
    () => validateRelaySecret('', 'production'),
    new RegExp(`at least ${MIN_RELAY_SECRET_BYTES} bytes`),
  );
  assert.throws(
    () => validateRelaySecret('x'.repeat(MIN_RELAY_SECRET_BYTES - 1), 'production'),
    /refusing to start in production/,
  );

  const relay = createRelayServer({ port: 0, host: '127.0.0.1', nodeEnv: 'production', dataDir: process.cwd() });
  await assert.rejects(relay.start(), /RELAY_SECRET must be at least 32 bytes/);
});

test('relay defaults to a persistent data path and accepts relay URL overrides', () => {
  assert.equal(DEFAULT_RELAY_DATA_DIR.endsWith('data'), true);
  assert.equal(DEFAULT_RELAY_DATA_DIR.includes('\\tmp') || DEFAULT_RELAY_DATA_DIR.includes('/tmp'), false);
  assert.equal(resolveRelayUrl('https://relay.example.test/custom'), 'https://relay.example.test/custom');
});
