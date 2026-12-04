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
    this.pendingMetas = [];
    this.waitingForKey = true;
    this.hevcCodec = 'hev1.1.6.L120.90';
    this.hevc444Codec = 'hev1.4.10.L120.90';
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
    const [h264, h264_444_hi, h264_444_lo, hev1, hvc1, hev1_444, hvc1_444] = await Promise.all([
      probe({ codec: 'avc1.42E01E', avc: { format: 'annexb' } }),
      probe({ codec: 'avc1.F40033', avc: { format: 'annexb' } }),
      probe({ codec: 'avc1.F40028', avc: { format: 'annexb' } }),
      probe({ codec: 'hev1.1.6.L120.90', hevc: { format: 'annexb' } }),
      probe({ codec: 'hvc1.1.6.L120.90', hevc: { format: 'annexb' } }),
      probe({ codec: 'hev1.4.10.L120.90', hevc: { format: 'annexb' } }),
      probe({ codec: 'hvc1.4.10.L120.90', hevc: { format: 'annexb' } }),
    ]);
    return {
      h264,
      h264_444: h264_444_hi || h264_444_lo,
      hevc: hev1 || hvc1,
      hevc_444: hev1_444 || hvc1_444,
      hevcCodec: hev1 ? 'hev1.1.6.L120.90' : hvc1 ? 'hvc1.1.6.L120.90' : '',
      hevc444Codec: hev1_444 ? 'hev1.4.10.L120.90' : hvc1_444 ? 'hvc1.4.10.L120.90' : '',
    };
  }

  static async supported() {
    const caps = await H264Player.capabilities();
    return Boolean(caps.h264);
  }

  attach(canvas) {
    this.canvas = canvas || null;
    this.ctx = this.canvas ? this.canvas.getContext('2d') : null;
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
    this.pendingMetas = [];
    this.waitingForKey = true;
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
      decoder.configure({
        codec,
        ...formatOpt,
        codedWidth: width,
        codedHeight: height,
        optimizeForLatency: true,
      });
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

  #draw(frame) {
    const meta = this.pendingMetas.shift();
    try {
      const canvas = this.canvas;
      const ctx = this.ctx || canvas?.getContext('2d');
      if (canvas && ctx) {
        let resized = false;
        if (meta?.roi && meta.fullWidth > 0 && meta.fullHeight > 0) {
          if (canvas.width !== meta.fullWidth) { canvas.width = meta.fullWidth; resized = true; }
          if (canvas.height !== meta.fullHeight) { canvas.height = meta.fullHeight; resized = true; }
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
    } finally {
      frame.close();
    }
  }

  push(meta, bytes) {
    if (!bytes || bytes.byteLength === 0) return false;
    const width = Number(meta?.width) || 0;
    const height = Number(meta?.height) || 0;
    const isKey = Boolean(meta?.key);
    if (meta?.codecData && !isKey) return false;
    const streamCodec = meta?.codec === 'hevc' ? 'hevc' : 'h264';
    if (isKey && width > 0 && height > 0) {
      const codecStr = streamCodec === 'hevc'
        ? (meta?.chroma444 ? (this.hevc444Codec || 'hev1.4.10.L120.90') : (this.hevcCodec || 'hev1.1.6.L120.90'))
        : avcCodecFromKeyframe(bytes);
      if (!this.configure(width, height, codecStr, streamCodec)) return false;
    }
    if (!this.decoder) return false;
    // Resolution changed without a keyframe: pause deltas and ask host for an IDR.
    if (!isKey && width > 0 && height > 0 && this.codedWidth > 0 && (width !== this.codedWidth || height !== this.codedHeight)) {
      this.waitingForKey = true;
      this.onNeedKeyFrame?.();
      return false;
    }
    if (this.waitingForKey) {
      if (!isKey) return false;
      this.waitingForKey = false;
    }
    // Bound decode queue depth to avoid slow-motion backlog on low-end GPUs.
    if (!isKey && this.decoder.decodeQueueSize > 4) {
      this.waitingForKey = true;
      this.onNeedKeyFrame?.();
      return false;
    }
    try {
      this.pendingMetas.push(meta || null);
      if (this.pendingMetas.length > 24) this.pendingMetas.shift();
      this.decoder.decode(
        new EncodedVideoChunk({
          type: isKey ? 'key' : 'delta',
          timestamp: Number(meta?.ts) || Math.round(performance.now() * 1000),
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
