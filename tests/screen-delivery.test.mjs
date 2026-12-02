import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { RTCPeerConnection } from 'werift';
import { WebSocket } from 'ws';
import { RemoteTransport } from '../apps/web/src/lib/transport.js';
import { HostAgent } from '../packages/host-agent/src/agent.mjs';
import { NativeBridge } from '../packages/host-agent/src/native-bridge.mjs';
import { createRelayServer } from '../packages/relay-server/src/server.mjs';
import {
  DC_CHUNK_HEADER_BYTES,
  DC_CHUNK_KIND,
  DC_CHUNK_PAYLOAD_BYTES,
  DcMessageAssembler,
  MSG,
  packetizeDcMessage,
} from '../packages/shared/src/index.mjs';

function encodeNativeScreenFrame(meta, jpegBytes) {
  const metaBuf = Buffer.from(JSON.stringify(meta), 'utf8');
  const body = Buffer.allocUnsafe(4 + metaBuf.length + jpegBytes.length);
  body.writeUInt32BE(metaBuf.length, 0);
  metaBuf.copy(body, 4);
  jpegBytes.copy(body, 4 + metaBuf.length);

  const hdr = Buffer.allocUnsafe(5);
  hdr[0] = 0x82; // EVT.SCREEN_FRAME
  hdr.writeUInt32BE(body.length, 1);
  return Buffer.concat([hdr, body]);
}

test('packetizeDcMessage & DcMessageAssembler reassemble large messages out-of-order and prune stale entries', () => {
  const assembler = new DcMessageAssembler();
  const payload = Uint8Array.from({ length: 500 * 1024 }, (_, i) => (i * 17) & 0xff);
  const packets = Array.from(packetizeDcMessage(42, payload));

  assert.ok(packets.length > 1);
  assert.ok(packets.every((p) => p.byteLength <= DC_CHUNK_HEADER_BYTES + DC_CHUNK_PAYLOAD_BYTES));
  assert.ok(packets.every((p) => p[0] === DC_CHUNK_KIND));

  // Partial incomplete message at t=0 gets evicted once t > 8000ms.
  const stalePackets = Array.from(packetizeDcMessage(7, Uint8Array.from({ length: 70 * 1024 }, () => 9)));
  assert.equal(assembler.push(stalePackets[0], 100), null);

  // Deliver packets reversed at t=10000ms.
  const reversed = packets.slice().reverse();
  for (const pkt of reversed.slice(0, -1)) {
    assert.equal(assembler.push(pkt, 10_000), null);
  }
  const result = assembler.push(reversed.at(-1), 10_005);
  assert.deepEqual(result, payload);

  // Late second packet from pruned msgId=7 must not assemble.
  for (const pkt of stalePackets.slice(1)) {
    assert.equal(assembler.push(pkt, 10_010), null);
  }
});

test('NativeBridge preserves all multi-strip dirty frames and isolates concurrent reqIds', async () => {
  const sentReqs = [];
  const bridge = new NativeBridge({ binaryPath: 'unused' });
  bridge.start = () => {};
  bridge.proc = {
    stdin: {
      writable: true,
      write: (chunk) => {
        const len = chunk.readUInt32BE(1);
        const json = JSON.parse(chunk.subarray(5, 5 + len).toString('utf8'));
        sentReqs.push(json);
      },
    },
    stdout: new EventEmitter(),
    kill: () => {},
  };

  const p1 = bridge.captureFrame({ sessionId: 's1', allowDirty: true, lastHash: 'h1', seq: 1 });
  const p2 = bridge.captureFrame({ sessionId: 's2', allowDirty: true, lastHash: 'h2', seq: 2 });
  assert.equal(sentReqs.length, 2);
  assert.equal(sentReqs[0].sessionId, 's1');
  assert.equal(sentReqs[1].sessionId, 's2');

  const req1 = sentReqs[0].reqId;
  const req2 = sentReqs[1].reqId;

  // Emit stray frame for unknown/expired reqId — must not resolve p1 or p2.
  bridge.pushStdoutData(encodeNativeScreenFrame({ reqId: 'expired-req', width: 100, height: 100 }, Buffer.from([1, 2])));

  // Interleave p1's more:true strips and p2's full 2-strip batch.
  bridge.pushStdoutData(encodeNativeScreenFrame({ reqId: req1, width: 1920, height: 1080, dirty: { x: 0, y: 0, w: 1920, h: 270 }, more: true }, Buffer.from([10])));
  bridge.pushStdoutData(encodeNativeScreenFrame({ reqId: req2, width: 1280, height: 720, dirty: { x: 0, y: 0, w: 1280, h: 360 }, more: true }, Buffer.from([20])));
  bridge.pushStdoutData(encodeNativeScreenFrame({ reqId: req1, width: 1920, height: 1080, dirty: { x: 0, y: 270, w: 1920, h: 270 }, more: true }, Buffer.from([11])));
  bridge.pushStdoutData(encodeNativeScreenFrame({ reqId: req2, width: 1280, height: 720, dirty: { x: 0, y: 360, w: 1280, h: 360 } }, Buffer.from([21])));
  bridge.pushStdoutData(encodeNativeScreenFrame({ reqId: req1, width: 1920, height: 1080, dirty: { x: 0, y: 540, w: 1920, h: 270 }, more: true }, Buffer.from([12])));
  bridge.pushStdoutData(encodeNativeScreenFrame({ reqId: req1, width: 1920, height: 1080, dirty: { x: 0, y: 810, w: 1920, h: 270 } }, Buffer.from([13])));

  const [res1, res2] = await Promise.all([p1, p2]);
  assert.equal(res1.frames.length, 4);
  assert.deepEqual(res1.frames.map((f) => Array.from(f.jpeg)), [[10], [11], [12], [13]]);
  assert.equal(res2.frames.length, 2);
  assert.deepEqual(res2.frames.map((f) => Array.from(f.jpeg)), [[20], [21]]);
});

test('WebRTC P2P delivers 400 KiB frames and multi-strip batches without superseding count inflation', { timeout: 20_000 }, async (t) => {
  // Default maxMessageSize is 65,536 B on BrowserPeer to exercise DataChannel chunking end-to-end.
  class Strict64KPeer extends RTCPeerConnection {
    constructor() {
      super({ iceServers: [] });
    }
  }
  const prevRtc = globalThis.RTCPeerConnection;
  globalThis.RTCPeerConnection = Strict64KPeer;
  t.after(() => { globalThis.RTCPeerConnection = prevRtc; });

  const relay = createRelayServer({ port: 0, host: '127.0.0.1', iceServers: [] });
  const { port } = await relay.start();
  const serverUrl = `ws://127.0.0.1:${port}/ws`;
  const pin = 'P2PTEST9';
  const deviceId = 'RD-9090-9090';
  const agent = new HostAgent({ lanPort: 0, lanHost: '127.0.0.1', discoveryPort: 0, relayUrl: serverUrl, deviceId, pin });
  agent.getLanEndpoints = () => [];

  const connections = [];
  const receivedFrames = [];
  const transport = new RemoteTransport({
    onAuthenticated: (_auth, channel) => {
      connections.push(channel);
      if (channel === 'webrtc') {
        transport.sendJson({ type: MSG.SCREEN_START, codec: 'jpeg', allowDirty: true, fps: 24, quality: 95 });
      }
    },
    onScreenFrame: (meta, bytes) => {
      receivedFrames.push({ meta, bytes: Uint8Array.from(bytes) });
    },
  });

  const bigKeyframe = Buffer.from(Uint8Array.from({ length: 400 * 1024 }, (_, i) => (i * 31) & 0xff));
  const stripPayloads = [0, 1, 2, 3].map((i) => Buffer.from(Uint8Array.from({ length: 1200 }, () => i + 1)));
  let captureCount = 0;

  async function waitFor(condition, message) {
    const deadline = Date.now() + 8_000;
    while (!condition()) {
      assert.ok(Date.now() < deadline, message);
      await delay(20);
    }
  }

  try {
    agent.captureBridge = {
      captureFrame: async (req) => {
        captureCount += 1;
        await delay(15);
        if (captureCount === 1) {
          return {
            meta: { width: 1920, height: 1080, seq: req.seq, hash: 'h-key' },
            jpeg: bigKeyframe,
            frames: [{ meta: { width: 1920, height: 1080, seq: req.seq, hash: 'h-key' }, jpeg: bigKeyframe }],
          };
        }
        if (captureCount === 2) {
          const stripH = 270;
          const frames = stripPayloads.map((buf, idx) => ({
            meta: {
              width: 1920,
              height: 1080,
              seq: req.seq,
              hash: 'h-strips',
              dirty: { x: 0, y: idx * stripH, w: 1920, h: stripH },
              ...(idx < stripPayloads.length - 1 ? { more: true } : {}),
            },
            jpeg: buf,
          }));
          return { meta: frames[3].meta, jpeg: frames[3].jpeg, frames };
        }
        return {
          meta: { width: 1920, height: 1080, seq: req.seq, hash: 'h-strips', unchanged: true },
          jpeg: Buffer.alloc(0),
          frames: [{ meta: { width: 1920, height: 1080, seq: req.seq, hash: 'h-strips', unchanged: true }, jpeg: Buffer.alloc(0) }],
        };
      },
    };

    await agent.start();
    await waitFor(() => agent.relayConnected, 'host did not register');
    await transport.connect({ mode: 'relay', serverUrl, deviceId, pin });
    await waitFor(() => connections.includes('webrtc'), 'did not upgrade to WebRTC');
    await waitFor(() => receivedFrames.length >= 5, 'did not receive 400 KiB keyframe + 4 strips');

    assert.deepEqual(connections, ['relay', 'webrtc']);
    assert.equal(transport.signalingWs.readyState, WebSocket.OPEN);
    assert.equal(agent.getHostStatus().activeSessions, 1, 'superseded relay session must not count as a second active session');

    // Frame 0 is the 400 KiB keyframe intact despite 64 KiB SCTP limit.
    assert.equal(receivedFrames[0].bytes.byteLength, bigKeyframe.length);
    assert.deepEqual(receivedFrames[0].bytes, Uint8Array.from(bigKeyframe));

    // Frames 1..4 are all 4 strips in exact order.
    for (let i = 0; i < 4; i += 1) {
      assert.equal(receivedFrames[1 + i].meta.dirty?.y, i * 270);
      assert.deepEqual(receivedFrames[1 + i].bytes, Uint8Array.from(stripPayloads[i]));
    }
  } finally {
    transport.disconnect();
    await agent.stop();
    await relay.stop();
  }
});
