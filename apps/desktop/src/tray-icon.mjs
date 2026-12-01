import zlib from 'node:zlib';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) {
      c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.allocUnsafe(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.allocUnsafe(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

/**
 * Generate a crisp 32x32 RGBA PNG icon buffer with no external image files required.
 */
let cachedIcon = null;

/** Brand icon shipped with the desktop app (falls back to the drawn mark). */
export function buildAppIconPng(size = 32) {
  try {
    if (!cachedIcon) {
      const file = fileURLToPath(new URL('../assets/tray-64.png', import.meta.url));
      cachedIcon = fs.readFileSync(file);
    }
    return cachedIcon;
  } catch {
    return drawFallbackIcon(size);
  }
}

function drawFallbackIcon(size = 32) {
  const raw = Buffer.alloc(size * (1 + size * 4));
  const r = size / 2;

  for (let y = 0; y < size; y++) {
    const rowOff = y * (1 + size * 4);
    raw[rowOff] = 0; // filter None
    for (let x = 0; x < size; x++) {
      const pxOff = rowOff + 1 + x * 4;
      const dx = Math.abs(x + 0.5 - r);
      const dy = Math.abs(y + 0.5 - r);
      const corner = Math.max(dx - (r - 6), 0) ** 2 + Math.max(dy - (r - 6), 0) ** 2;
      if (corner > 36) {
        // transparent outside rounded square
        continue;
      }

      // Royal Cobalt Blue gradient plate (#2870FF -> #0E44C8)
      const t = (x + y) / (2 * size);
      let R = Math.round(40 * (1 - t) + 14 * t);
      let G = Math.round(112 * (1 - t) + 68 * t);
      let B = Math.round(255 * (1 - t) + 200 * t);
      const A = 255;

      // Upper-left translucent back deck
      const inBackDeck = x >= 6 && x <= 19 && y >= 6 && y <= 17;
      // Lower-right crisp front control deck
      const inFrontDeck = x >= 12 && x <= 26 && y >= 13 && y <= 26;
      // Blue pointer diamond/arrow core inside front deck
      const inPointer =
        inFrontDeck &&
        x >= 16 && x <= 22 && y >= 16 && y <= 23 &&
        (x - 16) + (y - 16) <= 7;

      if (inBackDeck) {
        R = Math.round(R * 0.62 + 255 * 0.38);
        G = Math.round(G * 0.62 + 255 * 0.38);
        B = Math.round(B * 0.62 + 255 * 0.38);
      }
      if (inFrontDeck) {
        R = 248;
        G = 250;
        B = 255;
      }
      if (inPointer) {
        R = 22;
        G = 93;
        B = 255;
      }

      raw[pxOff + 0] = R;
      raw[pxOff + 1] = G;
      raw[pxOff + 2] = B;
      raw[pxOff + 3] = A;
    }
  }

  const ihdr = Buffer.allocUnsafe(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const idat = zlib.deflateSync(raw);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}
