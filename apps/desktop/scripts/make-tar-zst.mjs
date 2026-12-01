import { createReadStream, createWriteStream } from 'node:fs';
import fs from 'node:fs/promises';
import { once } from 'node:events';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import zlib from 'node:zlib';

const TAR_BLOCK = 512;
const SKIP_ROOT_FILES = new Set(['安装.cmd', '使用说明.txt']);

function writeOctal(buf, offset, length, value) {
  const oct = Math.max(0, Math.floor(value)).toString(8);
  const str = oct.padStart(length - 1, '0').slice(-(length - 1)) + '\0';
  buf.write(str, offset, length, 'ascii');
}

function buildTarHeader({ name, size = 0, mode = 0o644, mtimeSec = 1, typeflag = '0' }) {
  const hdr = Buffer.alloc(TAR_BLOCK, 0);
  hdr.write(String(name).slice(0, 99), 0, 100, 'ascii');
  writeOctal(hdr, 100, 8, mode);
  writeOctal(hdr, 108, 8, 0);
  writeOctal(hdr, 116, 8, 0);
  writeOctal(hdr, 124, 12, size);
  writeOctal(hdr, 136, 12, mtimeSec);
  hdr.fill(0x20, 148, 156);
  hdr.write(typeflag, 156, 1, 'ascii');
  hdr.write('ustar\0', 257, 6, 'ascii');
  hdr.write('00', 263, 2, 'ascii');

  let sum = 0;
  for (let i = 0; i < TAR_BLOCK; i++) {
    sum += hdr[i];
  }
  const chk = (sum >>> 0).toString(8).padStart(6, '0') + '\0 ';
  hdr.write(chk, 148, 8, 'ascii');
  return hdr;
}

function formatPaxRecord(key, value) {
  const body = Buffer.from(` ${key}=${value}\n`, 'utf8');
  let len = body.length + 1;
  while (true) {
    const next = body.length + Buffer.byteLength(String(len), 'utf8');
    if (next === len) break;
    len = next;
  }
  return Buffer.concat([Buffer.from(String(len), 'utf8'), body]);
}

async function writeChunk(stream, buf) {
  if (!buf || buf.length === 0) return;
  if (!stream.write(buf)) {
    await once(stream, 'drain');
  }
}

async function collectEntries(rootDir, baseDir = rootDir, out = []) {
  const items = await fs.readdir(baseDir, { withFileTypes: true });
  items.sort((a, b) => a.name.localeCompare(b.name));
  for (const item of items) {
    const abs = path.join(baseDir, item.name);
    const rel = path.relative(rootDir, abs).replace(/\\/g, '/');
    if (baseDir === rootDir && SKIP_ROOT_FILES.has(item.name)) {
      continue;
    }
    if (item.isDirectory()) {
      const st = await fs.stat(abs);
      out.push({ abs, rel, isDir: true, size: 0, mtimeSec: Math.max(1, Math.floor(st.mtimeMs / 1000)) });
      await collectEntries(rootDir, abs, out);
    } else if (item.isFile()) {
      const st = await fs.stat(abs);
      out.push({ abs, rel, isDir: false, size: st.size, mtimeSec: Math.max(1, Math.floor(st.mtimeMs / 1000)) });
    }
  }
  return out;
}

/**
 * Create a deterministic, solid-compressed POSIX PAX `.tar.zst` payload for the Go SFX installer.
 */
export async function buildInstallerTarZst({
  setupDir,
  outPath,
  level = Number(process.env.REMOTEDECK_ZSTD_LEVEL || 16),
}) {
  const entries = await collectEntries(setupDir);
  // Avoid ZSTD_c_nbWorkers due to Node 26 ZstdCompress ERR_STREAM_PUSH_AFTER_EOF on worker teardown.
  const zstd = zlib.createZstdCompress({
    params: {
      [zlib.constants.ZSTD_c_compressionLevel]: level,
    },
  });
  const tarStream = new PassThrough();
  const outStream = createWriteStream(outPath);
  const donePipe = pipeline(tarStream, zstd, outStream);

  let fileCount = 0;
  try {
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      const tarPath = entry.isDir ? `${entry.rel.replace(/\/+$/, '')}/` : entry.rel;
      const needsPax = Buffer.byteLength(tarPath, 'utf8') > 99 || /[^\x20-\x7e]/.test(tarPath);
      const safeAsciiName = needsPax ? `entry-${i}` : tarPath;

      if (needsPax) {
        const paxData = formatPaxRecord('path', tarPath);
        const paxHdr = buildTarHeader({
          name: `PaxHeader/entry-${i}`,
          size: paxData.length,
          mode: 0o644,
          mtimeSec: entry.mtimeSec,
          typeflag: 'x',
        });
        await writeChunk(tarStream, paxHdr);
        await writeChunk(tarStream, paxData);
        const remPax = paxData.length % TAR_BLOCK;
        if (remPax !== 0) {
          await writeChunk(tarStream, Buffer.alloc(TAR_BLOCK - remPax, 0));
        }
      }

      const mode = entry.isDir || /\.(exe|cmd|bat|dll)$/i.test(tarPath) ? 0o755 : 0o644;
      const hdr = buildTarHeader({
        name: safeAsciiName,
        size: entry.size,
        mode,
        mtimeSec: entry.mtimeSec,
        typeflag: entry.isDir ? '5' : '0',
      });
      await writeChunk(tarStream, hdr);

      if (!entry.isDir) {
        fileCount += 1;
        for await (const chunk of createReadStream(entry.abs)) {
          await writeChunk(tarStream, chunk);
        }
        const rem = entry.size % TAR_BLOCK;
        if (rem !== 0) {
          await writeChunk(tarStream, Buffer.alloc(TAR_BLOCK - rem, 0));
        }
      }
    }

    await writeChunk(tarStream, Buffer.alloc(TAR_BLOCK * 2, 0));
    tarStream.end();
    await donePipe;
  } catch (err) {
    tarStream.destroy(err);
    await donePipe.catch(() => {});
    throw err;
  }

  const st = await fs.stat(outPath);
  return {
    fileCount,
    compressedBytes: st.size,
  };
}
