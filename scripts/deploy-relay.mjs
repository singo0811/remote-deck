/**
 * Deploy relay-server / shared / web/dist and sync local release artifacts
 * to the relay server for update checking and installer delivery.
 *
 * Usage:
 *   node scripts/deploy-relay.mjs --host <server-host> [--key <ssh-key>] [--domain <domain>] [--skip-code] [--skip-assets]
 */
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isSafeReleaseTag } from '../packages/shared/src/index.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

function parseArgs(argv) {
  const opts = {
    host: process.env.RELAY_SSH_HOST || '',
    user: process.env.RELAY_SSH_USER || 'root',
    key: process.env.RELAY_SSH_KEY || '',
    appDir: process.env.RELAY_APP_DIR || '/opt/remotedeck-relay',
    domain: process.env.RELAY_DOMAIN || '',
    service: process.env.RELAY_SERVICE || 'remotedeck-relay',
    healthPort: Number(process.env.RELAY_HEALTH_PORT || 19600),
    skipCode: false,
    skipAssets: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--host' && argv[i + 1]) opts.host = argv[++i];
    else if (a === '--user' && argv[i + 1]) opts.user = argv[++i];
    else if (a === '--key' && argv[i + 1]) opts.key = argv[++i];
    else if (a === '--app-dir' && argv[i + 1]) opts.appDir = argv[++i];
    else if (a === '--domain' && argv[i + 1]) opts.domain = argv[++i];
    else if (a === '--health-port' && argv[i + 1]) opts.healthPort = Number(argv[++i]) || 19600;
    else if (a === '--skip-code') opts.skipCode = true;
    else if (a === '--skip-assets') opts.skipAssets = true;
  }
  return opts;
}

function buildSshBaseArgs(opts) {
  const args = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15', '-o', 'StrictHostKeyChecking=accept-new'];
  if (opts.key && existsSync(opts.key)) {
    args.push('-i', opts.key);
  }
  return args;
}

function shQuote(val) {
  return `'${String(val || '').replace(/'/g, `'\\''`)}'`;
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function runTool(cmd, args, label, cwd = repoRoot) {
  const maxAttempts = cmd === 'ssh' || cmd === 'scp' ? 3 : 1;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const suffix = attempt > 1 ? ` (retry ${attempt}/${maxAttempts})` : '';
    console.log(`\n> ${(label || `${cmd} ${args.join(' ')}`)}${suffix}`);
    const res = spawnSync(cmd, args, { cwd, stdio: 'inherit' });
    if (res.status === 0) return;
    if (attempt < maxAttempts && res.status === 255) {
      const waitMs = attempt * 5000;
      console.warn(`${cmd} exited 255; waiting ${waitMs / 1000}s before retry...`);
      sleepSync(waitMs);
      continue;
    }
    throw new Error(`${cmd} failed with exit code ${res.status}`);
  }
}

async function listRelativeFiles(relDir) {
  const absDir = path.join(repoRoot, relDir);
  const entries = await fs.readdir(absDir, { withFileTypes: true });
  const out = [];
  for (const e of entries) {
    if (e.isFile()) {
      out.push(path.posix.join(relDir.replace(/\\/g, '/'), e.name));
    }
  }
  return out;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.host) {
    throw new Error('Missing relay host. Pass --host <host> or set RELAY_SSH_HOST.');
  }
  const sshBase = buildSshBaseArgs(opts);
  const target = `${opts.user}@${opts.host}`;
  const appDir = opts.appDir.replace(/\/+$/, '');
  const stageDir = await fs.mkdtemp(path.join(os.tmpdir(), 'remotedeck-deploy-'));

  try {
    let uploadRels = [];
    let tag = '';
    let remoteReleaseDir = '';
    const remoteTarName = `remotedeck-code-${process.pid}.tar.gz`;

    if (!opts.skipCode) {
      const webFiles = await listRelativeFiles('apps/web/dist');
      if (webFiles.length === 0) {
        throw new Error('apps/web/dist is empty; run npm run build first.');
      }
      runTool(
        'tar',
        [
          '-C',
          repoRoot,
          '-czf',
          'remotedeck-code.tar.gz',
          'packages/relay-server/package.json',
          'packages/relay-server/src',
          'packages/shared/package.json',
          'packages/shared/src',
          'apps/web/dist',
        ],
        'Bundling relay, shared, and web/dist archive',
        stageDir,
      );
    }

    if (!opts.skipAssets) {
      const manifestRel = 'dist/installers/hot-manifest.json';
      const manifestAbs = path.join(repoRoot, manifestRel);
      if (!existsSync(manifestAbs)) {
        throw new Error(`Missing ${manifestRel}. Run "node scripts/release.mjs --build" first.`);
      }
      const manifest = JSON.parse(await fs.readFile(manifestAbs, 'utf8'));
      const version = String(manifest.version || '').trim().replace(/^v/i, '');
      if (!version) {
        throw new Error('hot-manifest.json missing version');
      }
      tag = `v${version}`;
      if (!isSafeReleaseTag(tag)) {
        throw new Error(`Invalid release tag: ${tag}`);
      }
      const requiredAssets = [
        'hot-manifest.json',
        'SHA256SUMS.txt',
        manifest.windowsExeAsset,
        manifest.webHotAsset,
        manifest.harmonyAsset,
      ].filter(Boolean);

      for (const name of requiredAssets) {
        const rel = path.posix.join('dist/installers', String(name));
        if (!existsSync(path.join(repoRoot, rel))) {
          throw new Error(`Declared release asset missing in dist/installers: ${name}`);
        }
        uploadRels.push(rel);
      }
      if (uploadRels.length === 0) {
        throw new Error('No release assets found in dist/installers to sync.');
      }
      remoteReleaseDir = `${appDir}/data/releases/${tag}`;
    }

    const qApp = shQuote(appDir);
    const qService = shQuote(opts.service);
    const qTar = shQuote(`/tmp/${remoteTarName}`);
    const qRelDir = shQuote(remoteReleaseDir);
    const healthPort = Number.isInteger(opts.healthPort) && opts.healthPort > 0 && opts.healthPort <= 65535
      ? opts.healthPort
      : 19600;

    if (!opts.skipAssets) {
      const prepDirs = [
        shQuote(`${appDir}/data/releases`),
        qRelDir,
      ];
      if (!opts.skipCode) {
        prepDirs.push(
          shQuote(`${appDir}/packages/relay-server/src`),
          shQuote(`${appDir}/packages/shared/src`),
          shQuote(`${appDir}/node_modules/@remote-deck/shared/src`),
          shQuote(`${appDir}/apps/web/dist`),
        );
      }
      runTool(
        'ssh',
        [...sshBase, target, `install -d -m 0755 ${prepDirs.join(' ')}`],
        `Preparing remote directories on ${opts.host}`,
      );
    }

    if (!opts.skipCode) {
      runTool(
        'scp',
        [...sshBase, 'remotedeck-code.tar.gz', `${target}:/tmp/${remoteTarName}`],
        'Uploading bundled code & web/dist archive',
        stageDir,
      );
    }

    if (!opts.skipAssets) {
      runTool(
        'scp',
        [...sshBase, ...uploadRels, `${target}:${remoteReleaseDir}/`],
        `Uploading ${uploadRels.length} release artifacts for ${tag}`,
      );
    }

    const finalCmds = [];
    if (!opts.skipCode) {
      finalCmds.push(
        `install -d -m 0755 ${shQuote(`${appDir}/packages/relay-server/src`)} ${shQuote(`${appDir}/packages/shared/src`)} ${shQuote(`${appDir}/node_modules/@remote-deck/shared/src`)} ${shQuote(`${appDir}/apps/web/dist`)}`,
        `tar -xzf ${qTar} -C ${qApp}`,
        `rm -f ${qTar}`,
        `if [ ! -L ${shQuote(`${appDir}/node_modules/@remote-deck/shared`)} ]; then cp -a ${shQuote(`${appDir}/packages/shared/.`)} ${shQuote(`${appDir}/node_modules/@remote-deck/shared/`)}; fi`,
        `systemctl restart ${qService}`,
        'sleep 2',
        `systemctl is-active ${qService}`,
        `curl -fsS ${shQuote(`http://127.0.0.1:${healthPort}/api/health`)}`,
      );
    }
    if (!opts.skipAssets) {
      const hotManifestDest = `${appDir}/data/releases/hot-manifest.json`;
      const hotManifestTmp = `${hotManifestDest}.tmp`;
      finalCmds.push(
        `cp -f ${shQuote(`${remoteReleaseDir}/hot-manifest.json`)} ${shQuote(hotManifestTmp)} && chmod 644 ${shQuote(hotManifestTmp)} && mv -f ${shQuote(hotManifestTmp)} ${shQuote(hotManifestDest)}`,
        `chmod 644 ${qRelDir}/*`,
        `curl -fsS ${shQuote(`http://127.0.0.1:${healthPort}/api/updates/latest`)} -o /tmp/rd-upd-check && head -c 500 /tmp/rd-upd-check && rm -f /tmp/rd-upd-check`,
      );
    }

    if (finalCmds.length > 0) {
      runTool(
        'ssh',
        [...sshBase, target, finalCmds.join(' && ')],
        `Finalizing deploy on ${opts.domain || opts.host}`,
      );
    }

    console.log(`\nRelay deploy/sync complete (${opts.domain || opts.host}).`);
  } finally {
    await fs.rm(stageDir, { recursive: true, force: true }).catch(() => {});
  }
}

main().catch((err) => {
  console.error(err?.stack || err?.message || err);
  process.exit(1);
});
