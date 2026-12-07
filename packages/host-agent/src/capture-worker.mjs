/**
 * Capture worker: owns the native child process (stdout pipe, JSON parsing,
 * child lifecycle) so the main thread never has to drain hundreds of KB of
 * frames. The pacing loop stays on the main thread, where its timers are now
 * punctual; frames arrive as zero-copy transferable ArrayBuffers.
 */
import { parentPort, workerData } from 'node:worker_threads';
import { NativeBridge } from './native-bridge.mjs';

const bridge = new NativeBridge({ binaryPath: workerData?.binaryPath });
let seq = 0;

bridge.on('video_packet', ({ meta, data }) => {
  const buf = data && data.length ? Buffer.from(data) : null;
  if (buf) {
    const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    parentPort.postMessage({ type: 'video_packet', meta, data: ab }, [ab]);
  } else {
    parentPort.postMessage({ type: 'video_packet', meta, data: null });
  }
});

bridge.on('json_event', (msg) => {
  if (msg) {
    parentPort.postMessage({ type: 'json_event', msg });
  }
});

parentPort.on('message', async (msg) => {
  if (!msg) return;
  if (msg.type === 'capture') {
    try {
      const { meta, jpeg, frames } = await bridge.captureFrame(msg.req);
      const rawFrames = Array.isArray(frames) && frames.length > 0 ? frames : [{ meta, jpeg }];
      const transfers = [];
      const outFrames = rawFrames.map((f) => {
        const buf = f?.jpeg && f.jpeg.length ? Buffer.from(f.jpeg) : null;
        if (buf) {
          const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
          transfers.push(ab);
          return { meta: f.meta, jpeg: ab };
        }
        return { meta: f.meta, jpeg: null };
      });
      const last = outFrames[outFrames.length - 1];
      parentPort.postMessage(
        { type: 'frame', id: msg.id, meta: last.meta, jpeg: last.jpeg, frames: outFrames },
        transfers,
      );
    } catch (err) {
      parentPort.postMessage({ type: 'error', id: msg.id, message: String(err?.message || err) });
    }
    return;
  }
  if (msg.type === 'stopVideo') {
    try {
      bridge.stopVideo();
    } catch {}
    return;
  }
  if (msg.type === 'dispose') {
    try {
      bridge.stop();
    } catch {}
    process.exit(0);
  }
  if (msg.type === 'ping') {
    seq += 1;
    parentPort.postMessage({ type: 'pong', seq });
  }
});

parentPort.postMessage({ type: 'ready' });
