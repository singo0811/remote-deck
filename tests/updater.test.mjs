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
import { buildZipBuffer, DEFAULT_RELAY_URL } from '../packages/shared/src/index.mjs';
import { createRelayServer } from '../packages/relay-server/src/server.mjs';

test('compareSemver orders stable and prerelease versions accurately', () => {
  assert.equal(DEFAULT_RELAY_URL, 'https://miaosizhineng.online');
  assert.equal(compareSemver('1.2.0', '1.1.1'), 1);
  assert.equal(compareSemver('v1.2.0', '1.2.0'), 0);
  assert.equal(compareSemver('1.1.9', '1.2.0'), -1);
  assert.equal(compareSemver('2.0.0', '1.99.99'), 1);
  assert.equal(compareSemver('1.2.0', '1.2.0-beta.1'), 1);
  assert.equal(compareSemver('1.2.0-beta.1', '1.2.0'), -1);
});

test('parseSha256Sums and pickReleaseAssets prefer .exe over .zip and extract webHot + hotManifestUrl', () => {
  const hashA = 'a'.repeat(64);
  const hashB = 'B'.repeat(64);
  const parsed = parseSha256Sums(`${hashA}  RemoteDeck-1.2.0-Setup-win-x64.exe\n${hashB} *dist/RemoteDeck-1.2.0-harmony.hap\n`);
  assert.equal(parsed['RemoteDeck-1.2.0-Setup-win-x64.exe'], hashA);
  assert.equal(parsed['RemoteDeck-1.2.0-harmony.hap'], 'b'.repeat(64));

  const pickedWithExe = pickReleaseAssets({
    tag_name: 'v1.2.0',
    body: 'Release notes here',
    html_url: 'https://github.com/singo0811/remote-deck/releases/tag/v1.2.0',
    published_at: '2026-12-01T00:00:00Z',
    assets: [
      { name: 'RemoteDeck-1.2.0-win-x64.zip', browser_download_url: 'https://example.invalid/portable.zip', size: 10 },
      { name: 'RemoteDeck-1.2.0-Setup-win-x64.zip', browser_download_url: 'https://example.invalid/setup.zip', size: 20 },
      { name: 'RemoteDeck-1.2.0-Setup-win-x64.exe', browser_download_url: 'https://example.invalid/setup.exe', size: 25 },
      { name: 'RemoteDeck-1.2.0-web-hot.zip', browser_download_url: 'https://example.invalid/web-hot.zip', size: 8 },
      { name: 'RemoteDeck-1.2.0-harmony.hap', browser_download_url: 'https://example.invalid/app.hap', size: 30 },
      { name: 'hot-manifest.json', browser_download_url: 'https://example.invalid/hot-manifest.json', size: 2 },
      { name: 'SHA256SUMS.txt', browser_download_url: 'https://example.invalid/SHA256SUMS.txt', size: 5 },
    ],
  });
  assert.equal(pickedWithExe.version, '1.2.0');
  assert.equal(pickedWithExe.windows.name, 'RemoteDeck-1.2.0-Setup-win-x64.exe');
  assert.equal(pickedWithExe.webHot.name, 'RemoteDeck-1.2.0-web-hot.zip');
  assert.equal(pickedWithExe.harmony.name, 'RemoteDeck-1.2.0-harmony.hap');
  assert.equal(pickedWithExe.hotManifestUrl, 'https://example.invalid/hot-manifest.json');
  assert.equal(pickedWithExe.checksumsUrl, 'https://example.invalid/SHA256SUMS.txt');

  const pickedZipFallback = pickReleaseAssets({
    tag_name: 'v1.2.0',
    assets: [
      { name: 'RemoteDeck-1.2.0-Setup-win-x64.zip', browser_download_url: 'https://example.invalid/setup.zip', size: 20 },
    ],
  });
  assert.equal(pickedZipFallback.windows.name, 'RemoteDeck-1.2.0-Setup-win-x64.zip');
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

test('createDesktopUpdater performs instant Web UI hot-update when minNativeVersion fits, and falls back to full .exe when native bump required', async (t) => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'rd-hot-test-'));
  const hotDir = path.join(tempRoot, 'hot-web');
  t.after(async () => {
    await fs.rm(tempRoot, { recursive: true, force: true }).catch(() => {});
  });

  const webZip = buildZipBuffer([
    { name: 'index.html', data: Buffer.from('<!doctype html><title>Hot 1.2.1</title>', 'utf8') },
    { name: 'app.js', data: Buffer.from('console.log("hot 1.2.1");', 'utf8') },
  ]);
  const webSha = crypto.createHash('sha256').update(webZip).digest('hex');
  const exeBytes = Buffer.from('MZ-fake-setup-exe-1.2.1', 'utf8');
  const exeSha = crypto.createHash('sha256').update(exeBytes).digest('hex');

  let minNativeVersion = '1.2.0';
  let baseUrl = '';

  const srv = http.createServer((req, res) => {
    if (req.url === '/repos/singo0811/remote-deck/releases/latest') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          tag_name: 'v1.2.1',
          body: 'UI hot update 1.2.1',
          html_url: `${baseUrl}/releases/tag/v1.2.1`,
          published_at: '2026-12-01T13:00:00Z',
          assets: [
            { name: 'RemoteDeck-1.2.1-Setup-win-x64.exe', browser_download_url: `${baseUrl}/setup.exe`, size: exeBytes.length },
            { name: 'RemoteDeck-1.2.1-web-hot.zip', browser_download_url: `${baseUrl}/web-hot.zip`, size: webZip.length },
            { name: 'hot-manifest.json', browser_download_url: `${baseUrl}/hot-manifest.json`, size: 100 },
            { name: 'SHA256SUMS.txt', browser_download_url: `${baseUrl}/SHA256SUMS.txt`, size: 200 },
          ],
        }),
      );
      return;
    }
    if (req.url === '/hot-manifest.json') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          version: '1.2.1',
          minNativeVersion,
          webHotAsset: 'RemoteDeck-1.2.1-web-hot.zip',
          webHotSha256: webSha,
        }),
      );
      return;
    }
    if (req.url === '/SHA256SUMS.txt') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end(`${exeSha}  RemoteDeck-1.2.1-Setup-win-x64.exe\n${webSha}  RemoteDeck-1.2.1-web-hot.zip\n`);
      return;
    }
    if (req.url === '/web-hot.zip') {
      res.writeHead(200, { 'content-length': webZip.length });
      res.end(webZip);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  t.after(() => srv.close());
  baseUrl = `http://127.0.0.1:${srv.address().port}`;

  let appliedDir = '';
  let reloaded = false;
  const hotUpdater = createDesktopUpdater({
    currentVersion: '1.2.0',
    hotWebDir: hotDir,
    tempDir: tempRoot,
    apiBaseUrl: baseUrl,
    onHotWebApplied: ({ dir }) => {
      appliedDir = dir;
    },
    onReloadForHotUpdate: () => {
      reloaded = true;
    },
  });

  const avail = await hotUpdater.check();
  assert.equal(avail.status, 'available');
  assert.equal(avail.updateMode, 'hot');
  assert.equal(avail.assetName, 'RemoteDeck-1.2.1-web-hot.zip');
  assert.equal(avail.sha256, webSha);

  const ready = await hotUpdater.download();
  assert.equal(ready.status, 'hot-ready');
  assert.equal(ready.activeWebVersion, '1.2.1');
  assert.ok(appliedDir && existsSync(path.join(appliedDir, 'index.html')));
  assert.ok(existsSync(path.join(hotDir, 'active.json')));

  const reloadRes = await hotUpdater.installAndRestart();
  assert.equal(reloadRes.ok, true);
  assert.equal(reloadRes.hotReloaded, true);
  assert.equal(reloaded, true);

  // Subsequent check with activeWebVersion='1.2.1' reports up-to-date
  const upToDate = await hotUpdater.check();
  assert.equal(upToDate.status, 'up-to-date');

  // If minNativeVersion exceeds current binary, updater switches back to full .exe
  minNativeVersion = '1.2.1';
  const fullUpdater = createDesktopUpdater({
    currentVersion: '1.2.0',
    hotWebDir: hotDir,
    tempDir: tempRoot,
    apiBaseUrl: baseUrl,
  });
  const fullCheck = await fullUpdater.check();
  assert.equal(fullCheck.status, 'available');
  assert.equal(fullCheck.updateMode, 'full');
  assert.equal(fullCheck.assetName, 'RemoteDeck-1.2.1-Setup-win-x64.exe');
});

test('updater falls back to GitHub Release CDN hot-manifest.json when api.github.com returns 403', async (t) => {
  const exeSha = crypto.createHash('sha256').update(Buffer.from('fake-setup-exe')).digest('hex');
  const webSha = crypto.createHash('sha256').update(Buffer.from('fake-web-hot')).digest('hex');

  let baseUrl = '';
  const srv = http.createServer((req, res) => {
    if (req.url === '/repos/singo0811/remote-deck/releases/latest') {
      res.writeHead(403, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ message: 'API rate limit exceeded' }));
      return;
    }
    if (req.url === '/singo0811/remote-deck/releases/latest/download/hot-manifest.json') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          version: '1.2.0',
          minNativeVersion: '1.2.0',
          webHotAsset: 'RemoteDeck-1.2.0-web-hot.zip',
          webHotSha256: webSha,
        }),
      );
      return;
    }
    if (req.url === '/singo0811/remote-deck/releases/download/v1.2.0/SHA256SUMS.txt') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end(`${exeSha}  RemoteDeck-1.2.0-Setup-win-x64.exe\n${webSha}  RemoteDeck-1.2.0-web-hot.zip\n`);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  t.after(() => srv.close());
  baseUrl = `http://127.0.0.1:${srv.address().port}`;

  const updater = createDesktopUpdater({
    currentVersion: '1.1.1',
    apiBaseUrl: baseUrl,
    releaseBaseUrl: baseUrl,
  });

  const result = await updater.check();
  assert.equal(result.status, 'available');
  assert.equal(result.latestVersion, '1.2.0');
  assert.equal(result.updateMode, 'full');
  assert.equal(result.assetName, 'RemoteDeck-1.2.0-Setup-win-x64.exe');
  assert.equal(result.sha256, exeSha);
  assert.equal(result.downloadUrl, `${baseUrl}/singo0811/remote-deck/releases/download/v1.2.0/RemoteDeck-1.2.0-Setup-win-x64.exe`);

  const relay = createRelayServer({
    port: 0,
    host: '127.0.0.1',
    githubApiBase: baseUrl,
    githubReleaseBase: baseUrl,
  });
  const addr = await relay.start();
  t.after(() => relay.stop());

  const relayRes = await fetch(`http://127.0.0.1:${addr.port}/api/updates/latest`);
  const relayJson = await relayRes.json();
  assert.equal(relayJson.ok, true);
  assert.equal(relayJson.version, '1.2.0');
  assert.equal(relayJson.windows?.sha256, exeSha);
});

test('updater guards against HTML relay fallback and relay returns JSON 404 for unknown /api/* routes', async (t) => {
  const tmpWeb = await fs.mkdtemp(path.join(os.tmpdir(), 'rd-relay-api404-'));
  t.after(() => fs.rm(tmpWeb, { recursive: true, force: true }));
  await fs.writeFile(path.join(tmpWeb, 'index.html'), '<!doctype html><html><body>SPA</body></html>', 'utf8');

  let baseUrl = '';
  const srv = http.createServer((req, res) => {
    if (req.url === '/repos/singo0811/remote-deck/releases/latest') {
      res.writeHead(403, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ message: 'API rate limit exceeded' }));
      return;
    }
    if (req.url === '/api/updates/latest') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><html></html>');
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  t.after(() => srv.close());
  baseUrl = `http://127.0.0.1:${srv.address().port}`;

  const updater = createDesktopUpdater({
    currentVersion: '1.1.1',
    apiBaseUrl: baseUrl,
    getRelayBaseUrl: () => baseUrl,
  });

  const checkRes = await updater.check();
  assert.equal(checkRes.status, 'error');
  assert.equal(checkRes.error, 'GitHub HTTP 403');
  assert.equal(checkRes.error.includes("Unexpected token '<'"), false);

  const relay = createRelayServer({
    port: 0,
    host: '127.0.0.1',
    webDistDir: tmpWeb,
  });
  const addr = await relay.start();
  t.after(() => relay.stop());

  const api404 = await fetch(`http://127.0.0.1:${addr.port}/api/nonexistent`);
  assert.equal(api404.status, 404);
  assert.match(api404.headers.get('content-type') || '', /application\/json/i);
  const body = await api404.json();
  assert.equal(body.ok, false);
});

test('relay update mirror rewrites URLs, caches pull-through assets, serves HEAD/Range, and renders /download', async (t) => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'rd-relay-mirror-'));
  t.after(() => fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {}));

  const exePayload = Buffer.from('ABCDEFGHIJKLMNOPQRST', 'utf8'); // 20 bytes
  const exeSha = crypto.createHash('sha256').update(exePayload).digest('hex');
  const hapPayload = Buffer.from('HAP-BYTES-V124', 'utf8');
  const hapSha = crypto.createHash('sha256').update(hapPayload).digest('hex');
  let exeUpstreamHits = 0;
  let upBase = '';

  const upstream = http.createServer((req, res) => {
    if (req.url === '/singo0811/remote-deck/releases/latest/download/hot-manifest.json') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          version: '1.2.4',
          minNativeVersion: '1.2.4',
          windowsExeAsset: 'RemoteDeck-1.2.4-Setup-win-x64.exe',
          windowsExeSize: exePayload.length,
          windowsExeSha256: exeSha,
          harmonyAsset: 'RemoteDeck-1.2.4-harmony.hap',
          harmonySize: hapPayload.length,
          harmonySha256: hapSha,
          notes: '修复已知问题，提升稳定性',
        }),
      );
      return;
    }
    if (req.url === '/singo0811/remote-deck/releases/download/v1.2.4/RemoteDeck-1.2.4-Setup-win-x64.exe') {
      exeUpstreamHits += 1;
      res.writeHead(200, {
        'content-type': 'application/octet-stream',
        'content-length': exePayload.length,
      });
      res.end(req.method === 'HEAD' ? undefined : exePayload);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => upstream.close());
  upBase = `http://127.0.0.1:${upstream.address().port}`;

  const relay = createRelayServer({
    port: 0,
    host: '127.0.0.1',
    dataDir: tmpRoot,
    githubApiBase: upBase,
    githubReleaseBase: upBase,
    updatesCacheTtlMs: 60000,
  });
  const addr = await relay.start();
  t.after(() => relay.stop());
  const relayBase = `http://127.0.0.1:${addr.port}`;

  // 1. /api/updates/latest localizes download URLs and sets fallbackUrl + downloadPageUrl
  const latestRes = await fetch(`${relayBase}/api/updates/latest`);
  assert.equal(latestRes.status, 200);
  const latest = await latestRes.json();
  assert.equal(latest.ok, true);
  assert.equal(latest.version, '1.2.4');
  assert.equal(latest.downloadPageUrl, `${relayBase}/download`);
  assert.equal(latest.windows.url, `${relayBase}/api/updates/download/v1.2.4/RemoteDeck-1.2.4-Setup-win-x64.exe`);
  assert.equal(
    latest.windows.fallbackUrl,
    `${upBase}/singo0811/remote-deck/releases/download/v1.2.4/RemoteDeck-1.2.4-Setup-win-x64.exe`,
  );
  assert.equal(latest.harmony.url, `${relayBase}/api/updates/download/v1.2.4/RemoteDeck-1.2.4-harmony.hap`);

  // 2. /api/updates/hot-manifest.json and /download page
  const hmRes = await fetch(`${relayBase}/api/updates/hot-manifest.json`);
  assert.equal(hmRes.status, 200);
  const hmJson = await hmRes.json();
  assert.equal(hmJson.version, '1.2.4');

  const dlPage = await fetch(`${relayBase}/download`);
  assert.equal(dlPage.status, 200);
  const dlHtml = await dlPage.text();
  assert.ok(dlHtml.includes('v1.2.4'));
  assert.ok(dlHtml.includes('/api/updates/download/v1.2.4/RemoteDeck-1.2.4-Setup-win-x64.exe'));
  assert.equal(dlHtml.includes('·'), false);
  assert.equal(dlHtml.toUpperCase().includes('VPN'), false);
  assert.equal(dlHtml.includes('免加速'), false);
  assert.equal(dlHtml.toLowerCase().includes('github.com'), false);

  // 3. Invalid traversal / disallowed filenames return HTTP 400
  const bad1 = await fetch(`${relayBase}/api/updates/download/v1.2.4/..%2Fsecret`);
  assert.equal(bad1.status, 400);
  const bad2 = await fetch(`${relayBase}/api/updates/download/badtag/RemoteDeck-1.2.4-Setup-win-x64.exe`);
  assert.equal(bad2.status, 400);

  // 4. First download pulls through upstream once & persists disk cache; second hit uses disk
  const dlUrl = `${relayBase}/api/updates/download/v1.2.4/RemoteDeck-1.2.4-Setup-win-x64.exe`;
  const r1 = await fetch(dlUrl);
  assert.equal(r1.status, 200);
  assert.deepEqual(Buffer.from(await r1.arrayBuffer()), exePayload);
  assert.equal(exeUpstreamHits, 1);
  assert.ok(existsSync(path.join(tmpRoot, 'releases', 'v1.2.4', 'RemoteDeck-1.2.4-Setup-win-x64.exe')));

  const r2 = await fetch(dlUrl);
  assert.equal(r2.status, 200);
  assert.deepEqual(Buffer.from(await r2.arrayBuffer()), exePayload);
  assert.equal(exeUpstreamHits, 1);

  // 5. HEAD and Range 206 work against cached asset without hitting upstream
  const headRes = await fetch(dlUrl, { method: 'HEAD' });
  assert.equal(headRes.status, 200);
  assert.equal(Number(headRes.headers.get('content-length')), exePayload.length);
  assert.equal(exeUpstreamHits, 1);

  const rangeRes = await fetch(dlUrl, { headers: { Range: 'bytes=0-9' } });
  assert.equal(rangeRes.status, 206);
  assert.equal(rangeRes.headers.get('content-range'), 'bytes 0-9/20');
  assert.deepEqual(Buffer.from(await rangeRes.arrayBuffer()), exePayload.subarray(0, 10));

  const badRange = await fetch(dlUrl, { headers: { Range: 'bytes=99-120' } });
  assert.equal(badRange.status, 416);
});

test('desktop updater succeeds without GitHub connectivity and falls back across candidate download URLs', async (t) => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'rd-novpn-upd-'));
  t.after(() => fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {}));

  // Part A: Production-mode updater with all github.com requests blocked (simulating no VPN)
  const exePayload = Buffer.from('LOCAL-MIRROR-SETUP-EXE-V124', 'utf8');
  const exeSha = crypto.createHash('sha256').update(exePayload).digest('hex');
  const relDir = path.join(tmpRoot, 'relay-data', 'releases');
  await fs.mkdir(path.join(relDir, 'v1.2.4'), { recursive: true });
  await fs.writeFile(path.join(relDir, 'v1.2.4', 'RemoteDeck-1.2.4-Setup-win-x64.exe'), exePayload);
  await fs.writeFile(
    path.join(relDir, 'hot-manifest.json'),
    JSON.stringify({
      version: '1.2.4',
      minNativeVersion: '1.2.4',
      windowsExeAsset: 'RemoteDeck-1.2.4-Setup-win-x64.exe',
      windowsExeSize: exePayload.length,
      windowsExeSha256: exeSha,
    }),
    'utf8',
  );

  const relay = createRelayServer({
    port: 0,
    host: '127.0.0.1',
    dataDir: path.join(tmpRoot, 'relay-data'),
    updatesFetchImpl: async () => {
      throw new Error('GitHub unreachable without VPN');
    },
  });
  const addr = await relay.start();
  t.after(() => relay.stop());
  const relayBase = `http://127.0.0.1:${addr.port}`;

  let githubAttempts = 0;
  const noVpnFetch = async (url, init) => {
    if (String(url).includes('github.com')) {
      githubAttempts += 1;
      throw new Error('ETIMEDOUT github.com');
    }
    return await fetch(url, init);
  };

  const updaterNoVpn = createDesktopUpdater({
    currentVersion: '1.2.3',
    tempDir: path.join(tmpRoot, 'client-a'),
    getRelayBaseUrl: () => relayBase,
    fetchImpl: noVpnFetch,
  });
  const checkRes = await updaterNoVpn.check();
  assert.equal(checkRes.status, 'available');
  assert.equal(checkRes.latestVersion, '1.2.4');
  assert.equal(checkRes.downloadUrl, `${relayBase}/api/updates/download/v1.2.4/RemoteDeck-1.2.4-Setup-win-x64.exe`);
  assert.equal(checkRes.downloadPageUrl, `${relayBase}/download`);

  const dlRes = await updaterNoVpn.download();
  assert.equal(dlRes.status, 'ready');
  assert.equal(dlRes.progress, 100);
  assert.equal(githubAttempts, 0);

  // Part B: Multi-source download fallback skips 502 and HTML responses and succeeds on mirror #3
  const fallbackBytes = Buffer.from('MIRROR-3-VALID-EXE', 'utf8');
  const fallbackSha = crypto.createHash('sha256').update(fallbackBytes).digest('hex');
  let mockBase = '';
  const mockSrv = http.createServer((req, res) => {
    if (req.url === '/api/updates/latest') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          version: '1.2.5',
          windows: {
            name: 'RemoteDeck-1.2.5-Setup-win-x64.exe',
            url: `${mockBase}/bad-502`,
            fallbackUrl: `${mockBase}/bad-html`,
            mirrors: [`${mockBase}/good-bin`],
            size: fallbackBytes.length,
            sha256: fallbackSha,
          },
          hotManifest: { version: '1.2.5', minNativeVersion: '1.2.5' },
        }),
      );
      return;
    }
    if (req.url === '/bad-502') {
      res.writeHead(502);
      res.end('Bad Gateway');
      return;
    }
    if (req.url === '/bad-html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><html><body>blocked</body></html>');
      return;
    }
    if (req.url === '/good-bin') {
      res.writeHead(200, { 'content-length': fallbackBytes.length });
      res.end(fallbackBytes);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => mockSrv.listen(0, '127.0.0.1', resolve));
  t.after(() => mockSrv.close());
  mockBase = `http://127.0.0.1:${mockSrv.address().port}`;

  const updaterFallback = createDesktopUpdater({
    currentVersion: '1.2.3',
    tempDir: path.join(tmpRoot, 'client-b'),
    getRelayBaseUrl: () => mockBase,
    fetchImpl: noVpnFetch,
  });
  const fbCheck = await updaterFallback.check();
  assert.equal(fbCheck.status, 'available');
  assert.ok(fbCheck.downloadUrls.includes(`${mockBase}/good-bin`));
  const fbDl = await updaterFallback.download();
  assert.equal(fbDl.status, 'ready');
  assert.equal(Buffer.from(await fs.readFile(fbDl.downloadedZipPath)).toString('utf8'), 'MIRROR-3-VALID-EXE');
});

test('desktop updater resumes interrupted downloads via HTTP Range across multiple TCP drops', async (t) => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'rd-range-resume-'));
  t.after(() => fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {}));

  const payload = Buffer.alloc(24 * 1024);
  for (let i = 0; i < payload.length; i += 1) {
    payload[i] = (i * 31 + 7) & 0xff;
  }
  const sha = crypto.createHash('sha256').update(payload).digest('hex');
  const cut1 = 8192;
  const cut2 = 16384;
  const rangeHeaders = [];
  let hits = 0;
  let baseUrl = '';

  const srv = http.createServer((req, res) => {
    if (req.url === '/api/updates/latest') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          version: '1.2.5',
          windows: {
            name: 'RemoteDeck-1.2.5-Setup-win-x64.exe',
            url: `${baseUrl}/dl.exe`,
            size: payload.length,
            sha256: sha,
          },
          hotManifest: { version: '1.2.5', minNativeVersion: '1.2.5' },
        }),
      );
      return;
    }
    if (req.url === '/dl.exe') {
      hits += 1;
      const rh = String(req.headers.range || '');
      if (rh) rangeHeaders.push(rh);

      if (hits === 1) {
        res.writeHead(200, { 'content-length': payload.length, 'accept-ranges': 'bytes' });
        res.write(payload.subarray(0, cut1), () => {
          setTimeout(() => res.destroy(), 15);
        });
        return;
      }
      if (hits === 2) {
        assert.equal(rh, `bytes=${cut1}-`);
        res.writeHead(206, {
          'content-range': `bytes ${cut1}-${payload.length - 1}/${payload.length}`,
          'content-length': payload.length - cut1,
        });
        res.write(payload.subarray(cut1, cut2), () => {
          setTimeout(() => res.destroy(), 15);
        });
        return;
      }
      assert.equal(rh, `bytes=${cut2}-`);
      res.writeHead(206, {
        'content-range': `bytes ${cut2}-${payload.length - 1}/${payload.length}`,
        'content-length': payload.length - cut2,
      });
      res.end(payload.subarray(cut2));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  t.after(() => srv.close());
  baseUrl = `http://127.0.0.1:${srv.address().port}`;

  const updater = createDesktopUpdater({
    currentVersion: '1.2.4',
    tempDir: tmpRoot,
    getRelayBaseUrl: () => baseUrl,
    downloadRetryDelayMs: 10,
  });
  await updater.check();
  const ready = await updater.download();
  assert.equal(ready.status, 'ready');
  assert.equal(ready.progress, 100);
  assert.equal(ready.sha256, sha);
  assert.deepEqual(rangeHeaders, [`bytes=${cut1}-`, `bytes=${cut2}-`]);
  assert.deepEqual(await fs.readFile(ready.downloadedZipPath), payload);
});

test('desktop updater aborts hung streams on idle timeout and resumes cleanly', async (t) => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'rd-stall-resume-'));
  t.after(() => fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {}));

  const payload = Buffer.alloc(16 * 1024, 0x5a);
  for (let i = 0; i < payload.length; i += 1) {
    payload[i] = (i * 17 + 3) & 0xff;
  }
  const sha = crypto.createHash('sha256').update(payload).digest('hex');
  const half = 8192;
  const hungSockets = new Set();
  let hits = 0;
  let baseUrl = '';

  const srv = http.createServer((req, res) => {
    if (req.url === '/api/updates/latest') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          version: '1.2.5',
          windows: {
            name: 'RemoteDeck-1.2.5-Setup-win-x64.exe',
            url: `${baseUrl}/stall.exe`,
            size: payload.length,
            sha256: sha,
          },
          hotManifest: { version: '1.2.5', minNativeVersion: '1.2.5' },
        }),
      );
      return;
    }
    if (req.url === '/stall.exe') {
      hits += 1;
      if (hits === 1) {
        hungSockets.add(res.socket);
        res.on('close', () => hungSockets.delete(res.socket));
        res.writeHead(200, { 'content-length': payload.length, 'accept-ranges': 'bytes' });
        res.write(payload.subarray(0, half));
        return; // intentionally stall without ending
      }
      assert.equal(req.headers.range, `bytes=${half}-`);
      res.writeHead(206, {
        'content-range': `bytes ${half}-${payload.length - 1}/${payload.length}`,
        'content-length': payload.length - half,
      });
      res.end(payload.subarray(half));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    for (const s of hungSockets) s.destroy();
    srv.close();
  });
  baseUrl = `http://127.0.0.1:${srv.address().port}`;

  const updater = createDesktopUpdater({
    currentVersion: '1.2.4',
    tempDir: tmpRoot,
    getRelayBaseUrl: () => baseUrl,
    downloadIdleTimeoutMs: 250,
    downloadRetryDelayMs: 10,
  });
  await updater.check();
  const ready = await updater.download();
  assert.equal(ready.status, 'ready');
  assert.equal(hits, 2);
  assert.deepEqual(await fs.readFile(ready.downloadedZipPath), payload);
});

test('relay returns local updates metadata non-blocking and serves ETag / Last-Modified / If-Range with requestTimeout=0', async (t) => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'rd-relay-fast-'));
  t.after(() => fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {}));

  const exePayload = Buffer.from('REMOTE-DECK-RANGE-IFRANGE-TEST', 'utf8');
  const exeSha = crypto.createHash('sha256').update(exePayload).digest('hex');
  const relDir = path.join(tmpRoot, 'releases');
  await fs.mkdir(path.join(relDir, 'v1.2.5'), { recursive: true });
  await fs.writeFile(path.join(relDir, 'v1.2.5', 'RemoteDeck-1.2.5-Setup-win-x64.exe'), exePayload);
  await fs.writeFile(
    path.join(relDir, 'hot-manifest.json'),
    JSON.stringify({
      version: '1.2.5',
      minNativeVersion: '1.2.5',
      windowsExeAsset: 'RemoteDeck-1.2.5-Setup-win-x64.exe',
      windowsExeSize: exePayload.length,
      windowsExeSha256: exeSha,
      notes: '- 本地镜像更新说明',
    }),
    'utf8',
  );

  const relay = createRelayServer({
    port: 0,
    host: '127.0.0.1',
    dataDir: tmpRoot,
    updatesFetchImpl: (_url, init) =>
      new Promise((_resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('upstream timed out')), 10000);
        timer.unref?.();
        init?.signal?.addEventListener(
          'abort',
          () => {
            clearTimeout(timer);
            reject(new Error('aborted'));
          },
          { once: true },
        );
      }),
  });
  const addr = await relay.start();
  t.after(() => relay.stop());
  const relayBase = `http://127.0.0.1:${addr.port}`;

  assert.equal(relay.httpServer.requestTimeout, 0);

  const t0 = Date.now();
  const latestRes = await fetch(`${relayBase}/api/updates/latest`);
  const elapsedMs = Date.now() - t0;
  assert.equal(latestRes.status, 200);
  assert.ok(elapsedMs < 500, `expected <500ms, got ${elapsedMs}ms`);
  const latest = await latestRes.json();
  assert.equal(latest.version, '1.2.5');
  assert.equal(latest.notes, '- 本地镜像更新说明');

  const assetUrl = `${relayBase}/api/updates/download/v1.2.5/RemoteDeck-1.2.5-Setup-win-x64.exe`;
  const headRes = await fetch(assetUrl, { method: 'HEAD' });
  assert.equal(headRes.status, 200);
  const etag = headRes.headers.get('etag');
  const lastMod = headRes.headers.get('last-modified');
  assert.ok(etag && etag.length > 0);
  assert.ok(lastMod && lastMod.length > 0);
  assert.equal(headRes.headers.get('accept-ranges'), 'bytes');

  const matchRes = await fetch(assetUrl, {
    headers: { Range: 'bytes=7-11', 'If-Range': etag },
  });
  assert.equal(matchRes.status, 206);
  assert.equal(await matchRes.text(), 'DECK-');

  const staleRes = await fetch(assetUrl, {
    headers: { Range: 'bytes=7-11', 'If-Range': '"stale-etag"' },
  });
  assert.equal(staleRes.status, 200);
  assert.equal(await staleRes.text(), 'REMOTE-DECK-RANGE-IFRANGE-TEST');
});

test('updater rejects unsafe asset names, missing sha256, and keeps hot-ready across background checks', async (t) => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'rd-upd-sec-'));
  const hotDir = path.join(tmpRoot, 'hot-web');
  t.after(() => fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {}));

  const pickedUnsafe = pickReleaseAssets({
    version: '1.2.9',
    windows: { name: '../evil.exe', url: 'https://example.invalid/evil.exe', size: 10, sha256: 'a'.repeat(64) },
  });
  assert.equal(pickedUnsafe.windows, null);

  const webZip = buildZipBuffer([
    { name: 'index.html', data: Buffer.from('<!doctype html><div id="root"></div>', 'utf8') },
    { name: 'app.js', data: Buffer.from('console.log("hot 1.2.2");', 'utf8') },
  ]);
  const webSha = crypto.createHash('sha256').update(webZip).digest('hex');

  let baseUrl = '';
  let mode = 'no-sha';
  const srv = http.createServer((req, res) => {
    if (req.url === '/api/updates/latest') {
      if (mode === 'no-sha') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            version: '1.2.2',
            windows: { name: 'RemoteDeck-1.2.2-Setup-win-x64.exe', url: `${baseUrl}/setup.exe`, size: 10 },
            hotManifest: { version: '1.2.2', minNativeVersion: '1.2.2' },
          }),
        );
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          version: '1.2.2',
          webHot: { name: 'RemoteDeck-1.2.2-web-hot.zip', url: `${baseUrl}/web.zip`, size: webZip.length, sha256: webSha },
          hotManifest: { version: '1.2.2', minNativeVersion: '1.2.0', webHotSha256: webSha },
        }),
      );
      return;
    }
    if (req.url === '/web.zip') {
      res.writeHead(200, { 'content-length': webZip.length });
      res.end(webZip);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  t.after(() => srv.close());
  baseUrl = `http://127.0.0.1:${srv.address().port}`;

  const noShaUpdater = createDesktopUpdater({
    currentVersion: '1.2.0',
    tempDir: tmpRoot,
    getRelayBaseUrl: () => baseUrl,
  });
  await noShaUpdater.check();
  const dlNoSha = await noShaUpdater.download();
  assert.equal(dlNoSha.status, 'error');
  assert.match(dlNoSha.error, /SHA-256/);

  mode = 'hot';
  const hotUpdater = createDesktopUpdater({
    currentVersion: '1.2.0',
    hotWebDir: hotDir,
    tempDir: path.join(tmpRoot, 'u2'),
    getRelayBaseUrl: () => baseUrl,
    onReloadForHotUpdate: () => {},
  });
  await hotUpdater.check();
  const ready = await hotUpdater.download();
  assert.equal(ready.status, 'hot-ready');

  const recheck = await hotUpdater.check();
  assert.equal(recheck.status, 'hot-ready');
  const installed = await hotUpdater.installAndRestart();
  assert.equal(installed.ok, true);
  assert.equal(hotUpdater.getState().status, 'up-to-date');
});

test('pickReleaseAssets backfills missing asset sha256 from hotManifest only when asset name matches', () => {
  const winSha = '1'.repeat(64);
  const hotSha = '2'.repeat(64);
  const hapSha = '3'.repeat(64);
  const picked = pickReleaseAssets({
    version: '1.2.15',
    tag: 'v1.2.15',
    windows: { name: 'RemoteDeck-1.2.15-Setup-win-x64.exe', url: 'https://example.invalid/setup.exe', sha256: '' },
    webHot: { name: 'RemoteDeck-1.2.15-web-hot.zip', url: 'https://example.invalid/web-hot.zip', sha256: '' },
    harmony: { name: 'RemoteDeck-1.2.15-harmony.hap', url: 'https://example.invalid/app.hap', sha256: '' },
    hotManifest: {
      windowsExeName: 'RemoteDeck-1.2.15-Setup-win-x64.exe',
      windowsExeSha256: winSha.toUpperCase(),
      webHotAssetName: 'RemoteDeck-1.2.15-web-hot.zip',
      webHotSha256: hotSha,
      harmonyHapName: 'OTHER-MISMATCH.hap',
      harmonySha256: hapSha,
    },
  });

  assert.equal(picked.windows.sha256, winSha);
  assert.equal(picked.webHot.sha256, hotSha);
  assert.equal(picked.harmony.sha256, '');
});

test('updater full-installer path backfills sha256 from hotManifest.windowsExeSha256 and enforces name match', async (t) => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'rd-updater-sha-'));
  const installerBytes = Buffer.from('MZ-dummy-installer-1.2.15');
  const installerSha = crypto.createHash('sha256').update(installerBytes).digest('hex');

  let manifestWinName = 'RemoteDeck-1.2.15-Setup-win-x64.exe';
  let server = null;
  await new Promise((resolve) => {
    server = http.createServer((req, res) => {
      if (req.url === '/api/updates/latest') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            version: '1.2.15',
            tag: 'v1.2.15',
            windows: {
              name: 'RemoteDeck-1.2.15-Setup-win-x64.exe',
              url: `${baseUrl}/RemoteDeck-1.2.15-Setup-win-x64.exe`,
              size: installerBytes.length,
              sha256: '',
            },
            webHot: {
              name: 'RemoteDeck-1.2.15-web-hot.zip',
              url: `${baseUrl}/RemoteDeck-1.2.15-web-hot.zip`,
              size: 16,
              sha256: 'a'.repeat(64),
            },
            hotManifest: {
              version: '1.2.15',
              minNativeVersion: '1.2.15',
              windowsExeName: manifestWinName,
              windowsExeSha256: installerSha,
              webHotAssetName: 'RemoteDeck-1.2.15-web-hot.zip',
              webHotSha256: 'a'.repeat(64),
            },
          }),
        );
        return;
      }
      if (req.url === '/RemoteDeck-1.2.15-Setup-win-x64.exe') {
        res.writeHead(200, {
          'content-type': 'application/octet-stream',
          'content-length': String(installerBytes.length),
        });
        res.end(installerBytes);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    server.listen(0, '127.0.0.1', resolve);
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  const updaterOk = createDesktopUpdater({
    currentVersion: '1.2.14',
    hotWebDir: path.join(tmpRoot, 'hot-1'),
    tempDir: path.join(tmpRoot, 'tmp-1'),
    getRelayBaseUrl: () => baseUrl,
  });
  const avail = await updaterOk.check();
  assert.equal(avail.status, 'available');
  assert.equal(avail.updateMode, 'full');
  assert.equal(avail.sha256, installerSha);

  const ready = await updaterOk.download();
  assert.equal(ready.status, 'ready');
  assert.equal(existsSync(ready.downloadedZipPath), true);

  manifestWinName = 'RemoteDeck-1.2.99-Setup-win-x64.exe';
  const updaterMismatch = createDesktopUpdater({
    currentVersion: '1.2.14',
    hotWebDir: path.join(tmpRoot, 'hot-2'),
    tempDir: path.join(tmpRoot, 'tmp-2'),
    getRelayBaseUrl: () => baseUrl,
  });
  await updaterMismatch.check();
  const failed = await updaterMismatch.download();
  assert.equal(failed.status, 'error');
  assert.match(failed.error, /缺少有效的安装包 SHA-256 校验值/);
});
