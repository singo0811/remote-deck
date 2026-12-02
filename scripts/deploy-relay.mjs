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
import path from 'node:path';
import { fileURLToPath } from 'node:url';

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

function runTool(cmd, args, label) {
  console.log(`\n> ${label || `${cmd} ${args.join(' ')}`}`);
  const res = spawnSync(cmd, args, { cwd: repoRoot, stdio: 'inherit' });
  if (res.status !== 0) {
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

  if (!opts.skipCode) {
    const relayFiles = await listRelativeFiles('packages/relay-server/src');
    const sharedFiles = await listRelativeFiles('packages/shared/src');
    const webFiles = await listRelativeFiles('apps/web/dist');
    if (webFiles.length === 0) {
      throw new Error('apps/web/dist is empty; run npm run build first.');
    }

    runTool(
      'ssh',
      [
        ...sshBase,
        target,
        `install -d -m 0755 "${appDir}/packages/relay-server/src" "${appDir}/packages/shared/src" "${appDir}/node_modules/@remote-deck/shared/src" "${appDir}/apps/web/dist"`,
      ],
      `Preparing remote directories on ${opts.host}`,
    );

    runTool(
      'scp',
      [...sshBase, ...relayFiles, `${target}:${appDir}/packages/relay-server/src/`],
      'Uploading packages/relay-server/src',
    );
    runTool(
      'scp',
      [...sshBase, 'packages/shared/package.json', `${target}:${appDir}/packages/shared/`],
      'Uploading packages/shared/package.json',
    );
    runTool(
      'scp',
      [...sshBase, ...sharedFiles, `${target}:${appDir}/packages/shared/src/`],
      'Uploading packages/shared/src',
    );
    runTool(
      'scp',
      [...sshBase, ...webFiles, `${target}:${appDir}/apps/web/dist/`],
      'Uploading apps/web/dist',
    );

    runTool(
      'ssh',
      [
        ...sshBase,
        target,
        [
          `cp -a "${appDir}/packages/shared/." "${appDir}/node_modules/@remote-deck/shared/"`,
          `systemctl restart "${opts.service}"`,
          'sleep 2',
          `systemctl is-active "${opts.service}"`,
          'curl -fsS "http://127.0.0.1:19600/api/health"',
        ].join(' && '),
      ],
      `Syncing @remote-deck/shared & restarting ${opts.service}`,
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
    const tag = `v${version}`;
    const candidateAssets = [
      'hot-manifest.json',
      'SHA256SUMS.txt',
      manifest.windowsExeAsset,
      manifest.webHotAsset,
      manifest.harmonyAsset,
    ].filter(Boolean);

    const uploadRels = [];
    for (const name of candidateAssets) {
      const rel = path.posix.join('dist/installers', String(name));
      if (existsSync(path.join(repoRoot, rel))) {
        uploadRels.push(rel);
      }
    }
    if (uploadRels.length === 0) {
      throw new Error('No release assets found in dist/installers to sync.');
    }

    const remoteReleaseDir = `${appDir}/data/releases/${tag}`;
    runTool(
      'ssh',
      [...sshBase, target, `install -d -m 0755 "${appDir}/data/releases" "${remoteReleaseDir}"`],
      `Preparing remote release directory ${tag}`,
    );
    runTool(
      'scp',
      [...sshBase, ...uploadRels, `${target}:${remoteReleaseDir}/`],
      `Uploading ${uploadRels.length} release artifacts for ${tag}`,
    );
    runTool(
      'ssh',
      [
        ...sshBase,
        target,
        [
          `cp -f "${remoteReleaseDir}/hot-manifest.json" "${appDir}/data/releases/hot-manifest.json"`,
          `chmod 644 "${remoteReleaseDir}"/* "${appDir}/data/releases/hot-manifest.json"`,
          `curl -fsS "http://127.0.0.1:19600/api/updates/latest" | head -c 500`,
        ].join(' && '),
      ],
      `Activating ${tag} on ${opts.domain || opts.host}`,
    );
  }

  console.log(`\nRelay deploy/sync complete (${opts.domain || opts.host}).`);
}

main().catch((err) => {
  console.error(err?.stack || err?.message || err);
  process.exit(1);
});
