export const RTC_VIDEO_CHANNEL = 'remotedeck-video-v1';
export const RTC_VIDEO_READY = 'rtc_video_ready';
export const RTC_VIDEO_MAX_FRAME = 2 * 1024 * 1024;
const HEADER_BYTES = 8;
const CHUNK_BYTES = 12 * 1024 - HEADER_BYTES;
const MAX_CHUNKS = Math.ceil(RTC_VIDEO_MAX_FRAME / CHUNK_BYTES);

export function* packetizeRtcVideo(seq, frame) {
  if (frame.byteLength === 0 || frame.byteLength > RTC_VIDEO_MAX_FRAME) return;
  const count = Math.ceil(frame.byteLength / CHUNK_BYTES);
  for (let index = 0; index < count; index += 1) {
    const chunk = frame.subarray(index * CHUNK_BYTES, (index + 1) * CHUNK_BYTES);
    const packet = new Uint8Array(HEADER_BYTES + chunk.byteLength);
    const header = new DataView(packet.buffer);
    header.setUint32(0, seq);
    header.setUint16(4, index);
    header.setUint16(6, count);
    packet.set(chunk, HEADER_BYTES);
    yield packet;
  }
}

export class RtcVideoAssembler {
  constructor() {
    this.frames = new Map();
    this.lastDelivered = 0;
  }

  push(raw, now = performance.now()) {
    const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
    if (bytes.byteLength <= HEADER_BYTES || bytes.byteLength > HEADER_BYTES + CHUNK_BYTES) return null;
    const header = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const seq = header.getUint32(0);
    const index = header.getUint16(4);
    const count = header.getUint16(6);
    if (seq <= this.lastDelivered || count === 0 || count > MAX_CHUNKS || index >= count) return null;
    const payload = bytes.subarray(HEADER_BYTES);
    if (index + 1 < count && payload.byteLength !== CHUNK_BYTES) return null;
    if (index * CHUNK_BYTES + payload.byteLength > RTC_VIDEO_MAX_FRAME) return null;

    for (const [id, frame] of this.frames) {
      if (now - frame.started > 250) this.frames.delete(id);
    }
    let frame = this.frames.get(seq);
    if (!frame) {
      if (this.frames.size >= 4) this.frames.delete(this.frames.keys().next().value);
      frame = { started: now, parts: new Array(count), received: 0, length: 0 };
      this.frames.set(seq, frame);
    }
    if (frame.parts.length !== count || frame.parts[index]) return null;
    frame.parts[index] = payload;
    frame.received += 1;
    frame.length += payload.byteLength;
    if (frame.received !== count) return null;

    const data = new Uint8Array(frame.length);
    let offset = 0;
    for (const part of frame.parts) {
      data.set(part, offset);
      offset += part.byteLength;
    }
    const gap = this.lastDelivered !== 0 && seq !== this.lastDelivered + 1;
    this.lastDelivered = seq;
    for (const id of this.frames.keys()) {
      if (id <= seq) this.frames.delete(id);
    }
    return { data, gap };
  }
}

export const DC_CHUNK_KIND = 9;
export const DC_CHUNK_HEADER_BYTES = 10;
export const DC_CHUNK_PAYLOAD_BYTES = 48 * 1024;
export const DC_MAX_MESSAGE_BYTES = 8 * 1024 * 1024;
const DC_MAX_CHUNKS = Math.ceil(DC_MAX_MESSAGE_BYTES / DC_CHUNK_PAYLOAD_BYTES);

function toChunkBytes(input) {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  return new Uint8Array(0);
}

/**
 * Splits large binary envelopes (e.g. UHD full frames / lossless PNG refine)
 * into SCTP-safe chunks below WebRTC max-message-size (64 KiB / 256 KiB).
 * Format: [1B kind=9][1B flags (bit0=last)][4B BE msgId][2B BE index][2B BE count][payload]
 */
export function* packetizeDcMessage(msgId, payload) {
  const bytes = toChunkBytes(payload);
  if (bytes.byteLength === 0 || bytes.byteLength > DC_MAX_MESSAGE_BYTES) return;
  const id = (Number(msgId) >>> 0);
  const count = Math.ceil(bytes.byteLength / DC_CHUNK_PAYLOAD_BYTES);
  for (let index = 0; index < count; index += 1) {
    const slice = bytes.subarray(index * DC_CHUNK_PAYLOAD_BYTES, (index + 1) * DC_CHUNK_PAYLOAD_BYTES);
    const packet = new Uint8Array(DC_CHUNK_HEADER_BYTES + slice.byteLength);
    const dv = new DataView(packet.buffer);
    packet[0] = DC_CHUNK_KIND;
    packet[1] = index === count - 1 ? 1 : 0;
    dv.setUint32(2, id, false);
    dv.setUint16(6, index, false);
    dv.setUint16(8, count, false);
    packet.set(slice, DC_CHUNK_HEADER_BYTES);
    yield packet;
  }
}

export class DcMessageAssembler {
  constructor() {
    this.pending = new Map();
  }

  push(raw, now = Date.now()) {
    const bytes = toChunkBytes(raw);
    if (bytes.byteLength <= DC_CHUNK_HEADER_BYTES || bytes.byteLength > DC_CHUNK_HEADER_BYTES + DC_CHUNK_PAYLOAD_BYTES) {
      return null;
    }
    if (bytes[0] !== DC_CHUNK_KIND) return null;
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const msgId = dv.getUint32(2, false);
    const index = dv.getUint16(6, false);
    const count = dv.getUint16(8, false);
    if (count === 0 || count > DC_MAX_CHUNKS || index >= count) return null;
    const payload = bytes.subarray(DC_CHUNK_HEADER_BYTES);
    if (index + 1 < count && payload.byteLength !== DC_CHUNK_PAYLOAD_BYTES) return null;
    if (index * DC_CHUNK_PAYLOAD_BYTES + payload.byteLength > DC_MAX_MESSAGE_BYTES) return null;

    for (const [id, entry] of this.pending) {
      if (now - entry.started > 8000) this.pending.delete(id);
    }

    let entry = this.pending.get(msgId);
    if (!entry) {
      while (this.pending.size >= 16) {
        this.pending.delete(this.pending.keys().next().value);
      }
      entry = { started: now, parts: new Array(count), received: 0, length: 0 };
      this.pending.set(msgId, entry);
    }
    if (entry.parts.length !== count || entry.parts[index]) return null;
    entry.parts[index] = payload;
    entry.received += 1;
    entry.length += payload.byteLength;
    if (entry.received !== count) return null;

    this.pending.delete(msgId);
    if (entry.length > DC_MAX_MESSAGE_BYTES) return null;
    const assembled = new Uint8Array(entry.length);
    let offset = 0;
    for (const part of entry.parts) {
      assembled.set(part, offset);
      offset += part.byteLength;
    }
    return assembled;
  }
}
