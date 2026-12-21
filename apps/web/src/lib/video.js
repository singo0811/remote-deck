/**
 * WebCodecs H.264 / HEVC player: decodes Annex-B access units produced by the
 * host's ffmpeg pipeline straight onto the remote canvas. Any failure falls
 * back gracefully (4:4:4 -> 4:2:0 -> H.264 -> JPEG).
 */
function avcCodecFromKeyframe(bytes) {
  for (let i = 0; i + 6 < bytes.length; i += 1) {
    if (bytes[i] === 0 && bytes[i + 1] === 0 && bytes[i + 2] === 1 && (bytes[i + 3] & 31) === 7) {
      const profile = bytes.subarray(i + 4, i + 7);
      return `avc1.${Array.from(profile, (byte) => byte.toString(16).padStart(2, '0').toUpperCase()).join('')}`;
    }
  }
  return 'avc1.42E01E';
}

function hevcLevelForResolution(width, height, fps = 30) {
  const pixels = width * height;
  const pps = pixels * Math.max(15, fps);
  if (pixels > 4096 * 2160 || pps > 534_773_760) return 'L156';
  if (pixels > 2048 * 1080 || pps > 267_386_880) return 'L153';
  if (pixels > 1920 * 1080 || pps > 133_693_440) return 'L150';
  return 'L120';
}

export class H264Player {
  constructor() {
    this.decoder = null;
    this.canvas = null;
    this.ctx = null;
    this.onError = null;
    this.onNeedKeyFrame = null;
    this.onCanvasResize = null;
    this.decoded = 0;
    this.codedWidth = 0;
    this.codedHeight = 0;
    this.configKey = '';
    this.metaByTs = new Map();
    this.lastTsUs = 0;
    this.lastKeyReqAt = 0;
    this.lastDecodedAt = 0;
    this.waitingForKey = true;
    this.hevcCodec = 'hev1.1.6.L150.90';
    this.hevc444Codec = 'hev1.4.10.L150.90';
  }

  static async capabilities() {
    if (typeof VideoDecoder === 'undefined') {
      return { h264: false, h264_444: false, hevc: false, hevc_444: false, hevcCodec: '', hevc444Codec: '' };
    }
    const probe = async (cfg) => {
      try {
        const res = await VideoDecoder.isConfigSupported(cfg);
        return Boolean(res?.supported);
      } catch {
        return false;
      }
    };
    const [h264, h264_444_hi, h264_444_lo, hev1_150, hev1_120, hvc1_120, hev1_444, hvc1_444] = await Promise.all([
      probe({ codec: 'avc1.42E01E', avc: { format: 'annexb' } }),
      probe({ codec: 'avc1.F40033', avc: { format: 'annexb' } }),
      probe({ codec: 'avc1.F40028', avc: { format: 'annexb' } }),
      probe({ codec: 'hev1.1.6.L150.90', hevc: { format: 'annexb' } }),
      probe({ codec: 'hev1.1.6.L120.90', hevc: { format: 'annexb' } }),
      probe({ codec: 'hvc1.1.6.L120.90', hevc: { format: 'annexb' } }),
      probe({ codec: 'hev1.4.10.L150.90', hevc: { format: 'annexb' } }),
      probe({ codec: 'hvc1.4.10.L120.90', hevc: { format: 'annexb' } }),
    ]);
    return {
      h264,
      h264_444: h264_444_hi || h264_444_lo,
      hevc: hev1_150 || hev1_120 || hvc1_120,
      hevc_444: hev1_444 || hvc1_444,
      hevcCodec: hev1_150 ? 'hev1.1.6.L150.90' : hev1_120 ? 'hev1.1.6.L120.90' : hvc1_120 ? 'hvc1.1.6.L120.90' : '',
      hevc444Codec: hev1_444 ? 'hev1.4.10.L150.90' : hvc1_444 ? 'hvc1.4.10.L120.90' : '',
    };
  }

  static async supported() {
    const caps = await H264Player.capabilities();
    return Boolean(caps.h264);
  }

  attach(canvas) {
    this.canvas = canvas || null;
    this.ctx = this.canvas ? this.canvas.getContext('2d', { alpha: false }) : null;
    if (this.ctx) {
      this.ctx.imageSmoothingEnabled = true;
      this.ctx.imageSmoothingQuality = 'high';
    }
  }

  reset() {
    if (this.decoder) {
      try {
        this.decoder.close();
      } catch {}
      this.decoder = null;
    }
    this.configKey = '';
    this.codedWidth = 0;
    this.codedHeight = 0;
    this.metaByTs.clear();
    this.waitingForKey = true;
    this.lastDecodedAt = 0;
  }

  configure(width, height, codec, streamCodec = 'h264') {
    const key = `${streamCodec}:${width}x${height}:${codec}`;
    if (this.decoder && this.configKey === key) return true;
    this.reset();
    try {
      const decoder = new VideoDecoder({
        output: (frame) => this.#draw(frame),
        error: (err) => {
          this.reset();
          this.onError?.(err);
        },
      });
      const formatOpt = streamCodec === 'hevc'
        ? { hevc: { format: 'annexb' } }
        : { avc: { format: 'annexb' } };
      const baseCfg = {
        codec,
        ...formatOpt,
        codedWidth: width,
        codedHeight: height,
        optimizeForLatency: true,
      };
      try {
        decoder.configure({
          ...baseCfg,
          hardwareAcceleration: 'prefer-hardware',
          colorSpace: {
            primaries: 'bt709',
            transfer: 'bt709',
            matrix: 'bt709',
            fullRange: true,
          },
        });
      } catch {
        decoder.configure(baseCfg);
      }
      this.decoder = decoder;
      this.configKey = key;
      this.codedWidth = width;
      this.codedHeight = height;
      this.waitingForKey = true;
      return true;
    } catch (err) {
      this.onError?.(err);
      return false;
    }
  }

  #requestKeyFrame() {
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    if (now - this.lastKeyReqAt < 2000) return;
    this.lastKeyReqAt = now;
    this.onNeedKeyFrame?.();
  }

  #draw(frame) {
    const meta = this.metaByTs.get(frame.timestamp);
    if (meta !== undefined) {
      this.metaByTs.delete(frame.timestamp);
    }
    try {
      const canvas = this.canvas;
      const ctx = this.ctx || canvas?.getContext('2d', { alpha: false });
      if (canvas && ctx) {
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        let resized = false;
        if (meta?.roi && meta.fullWidth > 0 && meta.fullHeight > 0) {
          if (canvas.width !== meta.fullWidth || canvas.height !== meta.fullHeight) {
            // Avoid transparent black flash outside ROI when full size changes.
            this.#requestKeyFrame();
            return;
          }
          ctx.drawImage(
            frame,
            meta.roi.x * canvas.width,
            meta.roi.y * canvas.height,
            meta.roi.w * canvas.width,
            meta.roi.h * canvas.height,
          );
        } else {
          if (canvas.width !== frame.displayWidth) { canvas.width = frame.displayWidth; resized = true; }
          if (canvas.height !== frame.displayHeight) { canvas.height = frame.displayHeight; resized = true; }
          ctx.drawImage(frame, 0, 0, frame.displayWidth, frame.displayHeight);
        }
        if (resized) {
          this.onCanvasResize?.(canvas.width, canvas.height);
        }
      }
      this.decoded += 1;
      this.lastDecodedAt = Date.now();
    } finally {
      frame.close();
    }
  }

  #nextTimestampUs(meta) {
    // Host sends `meta.ts` in milliseconds; WebCodecs requires microseconds.
    const rawMs = Number(meta?.ts);
    let tsUs = Number.isFinite(rawMs) && rawMs > 0
      ? Math.round(rawMs * 1000)
      : Math.round(performance.now() * 1000);
    if (tsUs <= this.lastTsUs) {
      tsUs = this.lastTsUs + 1;
    }
    this.lastTsUs = tsUs;
    return tsUs;
  }

  push(meta, bytes) {
    if (!bytes || bytes.byteLength === 0) return false;
    const width = Number(meta?.width) || 0;
    const height = Number(meta?.height) || 0;
    const isKey = Boolean(meta?.key);
    if (meta?.codecData && !isKey) return false;
    const streamCodec = meta?.codec === 'hevc' ? 'hevc' : 'h264';
    if (isKey && width > 0 && height > 0) {
      if (this.decoder && this.decoder.decodeQueueSize > 3) {
        // Recreate a wedged hardware decoder instead of keeping queued frames stuck.
        this.reset();
      }
      let codecStr;
      if (streamCodec === 'hevc') {
        const lvl = hevcLevelForResolution(width, height, Number(meta?.fps) || 30);
        const base = meta?.chroma444 ? (this.hevc444Codec || 'hev1.4.10.L150.90') : (this.hevcCodec || 'hev1.1.6.L150.90');
        codecStr = base.replace(/L\d+/, lvl);
      } else {
        codecStr = avcCodecFromKeyframe(bytes);
      }
      if (!this.configure(width, height, codecStr, streamCodec)) return false;
    }
    if (!this.decoder) {
      this.#requestKeyFrame();
      return false;
    }
    // Resolution changed without a keyframe: pause deltas and ask host for an IDR.
    if (!isKey && width > 0 && height > 0 && this.codedWidth > 0 && (width !== this.codedWidth || height !== this.codedHeight)) {
      this.waitingForKey = true;
      this.#requestKeyFrame();
      return false;
    }
    if (this.waitingForKey) {
      if (!isKey) {
        this.#requestKeyFrame();
        return false;
      }
      this.waitingForKey = false;
    }
    // Bound decode queue depth: reset a wedged decoder so the next IDR starts clean.
    if (!isKey && this.decoder.decodeQueueSize > 5) {
      this.reset();
      this.#requestKeyFrame();
      return false;
    }
    try {
      const timestamp = this.#nextTimestampUs(meta);
      this.metaByTs.set(timestamp, meta || null);
      if (this.metaByTs.size > 32) {
        const oldestKey = this.metaByTs.keys().next().value;
        if (oldestKey !== undefined) this.metaByTs.delete(oldestKey);
      }
      this.decoder.decode(
        new EncodedVideoChunk({
          type: isKey ? 'key' : 'delta',
          timestamp,
          data: bytes,
        }),
      );
      return true;
    } catch (err) {
      this.reset();
      this.onError?.(err);
      return false;
    }
  }
}
