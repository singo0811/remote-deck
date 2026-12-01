import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {
  compareSemver,
  parseSha256Sums,
  pickReleaseAssets,
  createDesktopUpdater,
} from '../apps/desktop/src/updater.mjs';
import { createRelayServer } from '../packages/relay-server/src/server.mjs';

test('compareSemver orders stable and prerelease versions accurately', () => {
  assert.equal(compareSemver('1.2.0', '1.1.1'), 1);
  assert.equal(compareSemver('v1.2.0', '1.2.0'), 0);
  assert.equal(compareSemver('1.1.9', '1.2.0'), -1);
  assert.equal(compareSemver('2.0.0', '1.99.99'), 1);
  assert.equal(compareSemver('1.2.0', '1.2.0-beta.1'), 1);
  assert.equal(compareSemver('1.2.0-beta.1', '1.2.0'), -1);
});

test('parseSha256Sums and pickReleaseAssets extract Windows Setup + Harmony HAP', () => {
  const hashA = 'a'.repeat(64);
  const hashB = 'B'.repeat(64);
  const parsed = parseSha256Sums(`${hashA}  RemoteDeck-1.2.0-Setup-win-x64.zip\n${hashB} *dist/RemoteDeck-1.2.0-harmony.hap\n`);
  assert.equal(parsed['RemoteDeck-1.2.0-Setup-win-x64.zip'], hashA);
  assert.equal(parsed['RemoteDeck-1.2.0-harmony.hap'], 'b'.repeat(64));

  const picked = pickReleaseAssets({
    tag_name: 'v1.2.0',
    body: 'Release notes here',
    html_url: 'https://github.com/singo0811/remote-deck/releases/tag/v1.2.0',
    published_at: '2026-12-01T00:00:00Z',
    assets: [
      { name: 'RemoteDeck-1.2.0-win-x64.zip', browser_download_url: 'https://example.invalid/portable.zip', size: 10 },
      { name: 'RemoteDeck-1.2.0-Setup-win-x64.zip', browser_download_url: 'https://example.invalid/setup.zip', size: 20 },
      { name: 'RemoteDeck-1.2.0-harmony.hap', browser_download_url: 'https://example.invalid/app.hap', size: 30 },
      { name: 'SHA256SUMS.txt', browser_download_url: 'https://example.invalid/SHA256SUMS.txt', size: 5 },
    ],
  });
  assert.equal(picked.version, '1.2.0');
  assert.equal(picked.windows.name, 'RemoteDeck-1.2.0-Setup-win-x64.zip');
  assert.equal(picked.harmony.name, 'RemoteDeck-1.2.0-harmony.hap');
  assert.equal(picked.checksumsUrl, 'https://example.invalid/SHA256SUMS.txt');
});

test('createDesktopUpdater checks, downloads, verifies SHA-256, reuses cached zip, and rejects tampered downloads', async (t) => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'rd-updater-test-'));
  t.after(async () => {
    await fs.rm(tempRoot, { recursive: true, force: true }).catch(() => {});
  });

  const payloadBytes = Buffer.from('mock-zip-binary-payload-1.2.0', 'utf8');
  const expectedSha = crypto.createHash('sha256').update(payloadBytes).digest('hex');
  let serveCorrupt = false;
  let baseUrl = '';

  const srv = http.createServer((req, res) => {
    if (req.url === '/repos/singo0811/remote-deck/releases/latest') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          tag_name: 'v1.2.0',
          body: 'Auto-update test build',
          html_url: `${baseUrl}/releases/tag/v1.2.0`,
          published_at: '2026-12-01T12:00:00Z',
          assets: [
            {
              name: 'RemoteDeck-1.2.0-Setup-win-x64.zip',
              browser_download_url: `${baseUrl}/download/RemoteDeck-1.2.0-Setup-win-x64.zip`,
              size: payloadBytes.length,
            },
            {
              name: 'SHA256SUMS.txt',
              browser_download_url: `${baseUrl}/download/SHA256SUMS.txt`,
              size: 120,
            },
          ],
        }),
      );
      return;
    }
    if (req.url === '/download/SHA256SUMS.txt') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end(`${expectedSha}  RemoteDeck-1.2.0-Setup-win-x64.zip\n`);
      return;
    }
    if (req.url === '/download/RemoteDeck-1.2.0-Setup-win-x64.zip') {
      res.writeHead(200, { 'content-length': payloadBytes.length });
      res.end(serveCorrupt ? Buffer.from('tampered-zip-binary-payload!!') : payloadBytes);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  t.after(() => srv.close());
  baseUrl = `http://127.0.0.1:${srv.address().port}`;

  // 1. Check + download valid artifact
  const updater = createDesktopUpdater({
    currentVersion: '1.1.1',
    isPackaged: false,
    tempDir: tempRoot,
    apiBaseUrl: baseUrl,
  });

  const avail = await updater.check();
  assert.equal(avail.status, 'available');
  assert.equal(avail.latestVersion, '1.2.0');
  assert.equal(avail.sha256, expectedSha);

  const ready = await updater.download();
  assert.equal(ready.status, 'ready');
  assert.equal(ready.progress, 100);
  assert.ok(existsSync(ready.downloadedZipPath));

  // Dev mode should refuse self-overwrite gracefully
  const installRes = await updater.installAndRestart();
  assert.equal(installRes.ok, false);
  assert.equal(installRes.devMode, true);

  // 2. Subsequent check sees valid cached zip and lands directly on 'ready'
  const updaterCached = createDesktopUpdater({
    currentVersion: '1.1.1',
    isPackaged: true,
    tempDir: tempRoot,
    apiBaseUrl: baseUrl,
  });
  const cachedCheck = await updaterCached.check();
  assert.equal(cachedCheck.status, 'ready');
  assert.equal(cachedCheck.downloadedZipPath, ready.downloadedZipPath);

  // 3. Tampered payload fails SHA-256 verification and cleans up .part
  await fs.rm(ready.downloadedZipPath, { force: true });
  serveCorrupt = true;
  const updaterBad = createDesktopUpdater({
    currentVersion: '1.1.1',
    isPackaged: true,
    tempDir: tempRoot,
    apiBaseUrl: baseUrl,
  });
  await updaterBad.check();
  const badRes = await updaterBad.download();
  assert.equal(badRes.status, 'error');
  assert.match(badRes.error, /SHA-256/);
  assert.equal(existsSync(`${ready.downloadedZipPath}.part`), false);
});

test('relay server /api/updates/latest caches release info and serves fallback to desktop updater', async (t) => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'rd-relay-upd-'));
  t.after(async () => {
    await fs.rm(tempRoot, { recursive: true, force: true }).catch(() => {});
  });

  let upstreamHits = 0;
  const shaWin = '1'.repeat(64);
  const shaHap = '2'.repeat(64);
  const mockFetch = async (url) => {
    if (String(url).endsWith('/releases/latest')) {
      upstreamHits += 1;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          tag_name: 'v1.2.0',
          body: 'Relay cached release',
          html_url: 'https://github.com/singo0811/remote-deck/releases/tag/v1.2.0',
          published_at: '2026-12-01T12:00:00Z',
          assets: [
            { name: 'RemoteDeck-1.2.0-Setup-win-x64.zip', browser_download_url: 'https://cdn.example/setup.zip', size: 123 },
            { name: 'RemoteDeck-1.2.0-harmony.hap', browser_download_url: 'https://cdn.example/app.hap', size: 456 },
            { name: 'SHA256SUMS.txt', browser_download_url: 'https://cdn.example/SHA256SUMS.txt', size: 90 },
          ],
        }),
      };
    }
    return {
      ok: true,
      status: 200,
      text: async () => `${shaWin}  RemoteDeck-1.2.0-Setup-win-x64.zip\n${shaHap}  RemoteDeck-1.2.0-harmony.hap\n`,
    };
  };

  const relay = createRelayServer({
    port: 0,
    host: '127.0.0.1',
    dataDir: tempRoot,
    updatesFetchImpl: mockFetch,
    updatesCacheTtlMs: 60000,
  });
  const { port: relayPort } = await relay.start();
  t.after(async () => {
    await relay.stop();
  });

  const relayBase = `http://127.0.0.1:${relayPort}`;
  const res1 = await fetch(`${relayBase}/api/updates/latest`);
  assert.equal(res1.status, 200);
  const json1 = await res1.json();
  assert.equal(json1.ok, true);
  assert.equal(json1.version, '1.2.0');
  assert.equal(json1.windows.sha256, shaWin);
  assert.equal(json1.harmony.sha256, shaHap);

  // Second hit should be served from in-memory TTL cache
  const res2 = await fetch(`${relayBase}/api/updates/latest`);
  assert.equal(res2.status, 200);
  assert.equal(upstreamHits, 1);

  // Desktop updater falls back to relay when direct GitHub endpoint errors out
  const updater = createDesktopUpdater({
    currentVersion: '1.1.1',
    tempDir: tempRoot,
    apiBaseUrl: 'http://127.0.0.1:1', // guaranteed ECONNREFUSED
    getRelayBaseUrl: () => relayBase,
  });
  const checked = await updater.check();
  assert.equal(checked.status, 'available');
  assert.equal(checked.latestVersion, '1.2.0');
  assert.equal(checked.sha256, shaWin);
});
