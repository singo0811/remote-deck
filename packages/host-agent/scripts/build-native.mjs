import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..', '..', '..');
const nativeDir = path.resolve(__dirname, '..', 'native');
const binDir = path.resolve(__dirname, '..', 'bin');
fs.mkdirSync(binDir, { recursive: true });

const exeName = process.platform === 'win32' ? 'remote-native.exe' : 'remote-native';
const outPath = path.join(binDir, exeName);

function findCargoBin() {
  const probe = spawnSync('cargo', ['--version'], { stdio: 'ignore' });
  if (probe.status === 0) return 'cargo';
  const candidates = [
    process.env.CARGO_HOME && path.join(process.env.CARGO_HOME, 'bin', process.platform === 'win32' ? 'cargo.exe' : 'cargo'),
    'D:\\Tools\\rust\\toolchain\\bin\\cargo.exe',
    process.env.USERPROFILE && path.join(process.env.USERPROFILE, '.cargo', 'bin', 'cargo.exe'),
  ].filter(Boolean);
  return candidates.find((p) => fs.existsSync(p)) || null;
}

if (!process.env.REMOTEDECK_SKIP_GO_NATIVE) {
  console.log(`Building Go native helper -> ${outPath}`);
  execFileSync('go', ['build', '-o', outPath, '.'], {
    cwd: nativeDir,
    stdio: 'inherit',
    env: { ...process.env, CGO_ENABLED: '0' },
  });
  console.log('Go native helper built successfully.');

  // Boot watchdog (LocalSystem) that keeps the agent alive in the user session.
  if (process.platform === 'win32') {
    const svcOut = path.join(binDir, 'remote-deck-svc.exe');
    console.log(`Building boot watchdog -> ${svcOut}`);
    execFileSync('go', ['build', '-o', svcOut, './svc'], {
      cwd: nativeDir,
      stdio: 'inherit',
      env: { ...process.env, CGO_ENABLED: '0' },
    });
    console.log('Boot watchdog built successfully.');
  }
}

// Build Rust native core + multi-STUN racer when cargo is available.
const cargoBin = findCargoBin();
if (cargoBin && fs.existsSync(path.join(repoRoot, 'Cargo.toml'))) {
  console.log(`Building Rust workspace binaries via ${cargoBin}...`);
  execFileSync(
    cargoBin,
    ['build', '--release', '-p', 'remotedeck-native', '-p', 'remotedeck-stun'],
    { cwd: repoRoot, stdio: 'inherit' },
  );
  const ext = process.platform === 'win32' ? '.exe' : '';
  for (const name of [`remote-native-rs${ext}`, `remotedeck-stun${ext}`]) {
    const src = path.join(repoRoot, 'target', 'release', name);
    if (fs.existsSync(src)) {
      const dst = path.join(binDir, name);
      fs.copyFileSync(src, dst);
      console.log(`Copied Rust binary -> ${dst}`);
    }
  }
} else {
  console.log('Rust cargo toolchain not detected; skipping optional remote-native-rs build.');
}
