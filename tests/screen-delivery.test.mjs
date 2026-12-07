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
  FRAME_KIND,
  MSG,
  RTC_VIDEO_CHANNEL,
  decodeBinaryEnvelope,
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
    const deadline = Date.now() + 15_000;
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

test('HostAgent quality switch & PRIVACY_SET force IDR + 3 kick frames on static desktop and ack privacy', { timeout: 15_000 }, async () => {
  const agent = new HostAgent({ lanPort: 0, lanHost: '127.0.0.1', discoveryPort: 0, deviceId: 'RD-KICK-0001', pin: 'KICKTEST' });
  agent.native.getSysInfo = async () => ({
    elevated: false,
    videoEncoder: true,
    videoCapabilities: { h264: true, hevc: false, chroma444: false },
  });
  agent.native.listDisplays = async () => [{ id: 0, width: 1280, height: 720, primary: true }];
  agent.native.setPrivacy = async (enabled) => Boolean(enabled);

  const recordedReqs = [];
  let seqCounter = 0;
  agent.captureBridge = {
    captureFrame: async (req) => {
      recordedReqs.push({
        idx: recordedReqs.length,
        forceKey: Boolean(req.forceKey),
        lastHash: req.lastHash,
        quality: req.quality,
        scale: req.scale,
      });
      seqCounter += 1;
      await delay(15);
      return {
        meta: {
          width: 1280,
          height: 720,
          seq: seqCounter,
          hash: 'static-hash',
          video: true,
          unchanged: Boolean(req.lastHash && !req.forceKey),
        },
        jpeg: Buffer.alloc(0),
      };
    },
  };

  const serverMessages = [];
  const transport = new RemoteTransport({
    onAuthenticated: () => {
      transport.sendJson({ type: MSG.SCREEN_START, codec: 'h264', quality: 80, fps: 30, scale: 1 });
    },
    onMessage: (msg) => {
      serverMessages.push(msg);
    },
  });

  async function waitFor(condition, message) {
    const deadline = Date.now() + 15_000;
    while (!condition()) {
      assert.ok(Date.now() < deadline, message);
      await delay(20);
    }
  }

  try {
    await agent.start();
    await transport.connect({
      mode: 'direct',
      serverUrl: `ws://127.0.0.1:${agent.lanPort}/ws`,
      deviceId: agent.deviceId,
      pin: 'KICKTEST',
    });

    await waitFor(
      () => recordedReqs.some((r) => r.lastHash === 'static-hash'),
      'initial video kick frames did not settle onto static hash',
    );

    const beforeQualityIdx = recordedReqs.length;
    transport.sendJson({ type: MSG.SCREEN_CONFIG, quality: 86, scale: 0.85, forceKey: true });

    let qIdx = -1;
    await waitFor(() => {
      qIdx = recordedReqs.findIndex((r, i) => i >= beforeQualityIdx && r.forceKey && r.quality === 86);
      return qIdx !== -1 && recordedReqs.length >= qIdx + 3;
    }, 'quality switch did not trigger forceKey + 3 kick frames');

    assert.equal(recordedReqs[qIdx].lastHash, '');
    assert.equal(recordedReqs[qIdx + 1].lastHash, '');
    assert.equal(recordedReqs[qIdx + 2].lastHash, '');

    await waitFor(
      () => recordedReqs.slice(qIdx + 3).some((r) => r.lastHash === 'static-hash'),
      'video stream did not return to static hash after quality switch kick',
    );

    const beforePrivacyIdx = recordedReqs.length;
    transport.sendJson({ type: MSG.PRIVACY_SET, enabled: true });

    await waitFor(
      () => serverMessages.some((m) => m.type === MSG.PRIVACY_SET),
      'host did not acknowledge PRIVACY_SET',
    );
    const ack = serverMessages.find((m) => m.type === MSG.PRIVACY_SET);
    assert.deepEqual(ack, { type: MSG.PRIVACY_SET, ok: true, enabled: true });
    assert.equal(agent.privacyEnabled, true);

    let pIdx = -1;
    await waitFor(() => {
      pIdx = recordedReqs.findIndex((r, i) => i >= beforePrivacyIdx && r.forceKey);
      return pIdx !== -1 && recordedReqs.length >= pIdx + 3;
    }, 'PRIVACY_SET did not force keyframe + 3 kick frames');
    assert.equal(recordedReqs[pIdx].lastHash, '');
    assert.equal(recordedReqs[pIdx + 1].lastHash, '');
    assert.equal(recordedReqs[pIdx + 2].lastHash, '');
  } finally {
    transport.disconnect();
    await agent.stop();
  }
});

test('RemoteTransport requests throttled forceKey when unreliable WebRTC video detects packet gap', { timeout: 20_000 }, async (t) => {
  const prevRtc = globalThis.RTCPeerConnection;
  class CleanPeer extends RTCPeerConnection {
    constructor() {
      super({ iceServers: [] });
    }
  }
  globalThis.RTCPeerConnection = CleanPeer;
  t.after(() => { globalThis.RTCPeerConnection = prevRtc; });

  const relay = createRelayServer({ port: 0, host: '127.0.0.1', iceServers: [] });
  const { port } = await relay.start();
  const serverUrl = `ws://127.0.0.1:${port}/ws`;
  const pin = 'GAPTEST1';
  const deviceId = 'RD-7070-7070';
  const agent = new HostAgent({ lanPort: 0, lanHost: '127.0.0.1', discoveryPort: 0, relayUrl: serverUrl, deviceId, pin });
  agent.getLanEndpoints = () => [];
  agent.native.getSysInfo = async () => ({
    elevated: false,
    videoEncoder: true,
    videoCapabilities: { h264: true, hevc: false, chroma444: false },
  });
  agent.native.listDisplays = async () => [{ id: 0, width: 1280, height: 720, primary: true }];

  const frames = [];
  const discontinuityEvents = [];
  const transport = new RemoteTransport({
    onAuthenticated: (_auth, channel) => {
      if (channel === 'webrtc') {
        transport.sendJson({ type: MSG.SCREEN_START, codec: 'h264' });
      }
    },
    onVideoDiscontinuity: () => discontinuityEvents.push(Date.now()),
    onVideoFrame: (meta, bytes) => frames.push({ meta, bytes: Uint8Array.from(bytes) }),
  });

  const sentJson = [];
  const origSendJson = transport.sendJson.bind(transport);
  transport.sendJson = (obj) => {
    sentJson.push(obj);
    return origSendJson(obj);
  };

  async function waitFor(condition, message) {
    const deadline = Date.now() + 15_000;
    while (!condition()) {
      assert.ok(Date.now() < deadline, message);
      await delay(20);
    }
  }

  try {
    agent.captureBridge = {
      captureFrame: async () => {
        await delay(25);
        return { meta: { video: true, unchanged: true } };
      },
    };
    await agent.start();
    await waitFor(() => agent.relayConnected, 'host did not register');
    await transport.connect({ mode: 'relay', serverUrl, deviceId, pin });
    await waitFor(() => agent.videoOwner?.videoTransport?.isOpen(), 'unreliable video channel did not activate');

    // Packet seq=1 establishes baseline delivery cleanly.
    agent.native.emit('video_packet', { meta: { key: true, seq: 1 }, data: Uint8Array.of(1, 2, 3, 4) });
    await waitFor(() => frames.length >= 1, 'baseline video frame did not arrive');

    const forceKeysBeforeGap = sentJson.filter((m) => m.type === MSG.SCREEN_CONFIG && m.forceKey === true).length;
    assert.equal(forceKeysBeforeGap, 0);

    // Oversized packet takes seq=2 and is dropped by sender budget, creating a gap when seq=3 arrives.
    agent.native.emit('video_packet', { meta: { key: false, seq: 2 }, data: new Uint8Array(2 * 1024 * 1024 + 64) });
    assert.equal(sentJson.filter((m) => m.type === MSG.SCREEN_CONFIG && m.forceKey === true).length, 0);

    const discBefore = discontinuityEvents.length;
    agent.native.emit('video_packet', { meta: { key: true, seq: 3 }, data: Uint8Array.of(5, 6, 7, 8) });
    await waitFor(
      () => frames.length >= 2 && sentJson.filter((m) => m.type === MSG.SCREEN_CONFIG && m.forceKey === true).length === 1,
      'video packet gap did not trigger throttled forceKey request',
    );
    assert.ok(discontinuityEvents.length > discBefore);

    // A second gap immediately inside the 900 ms cooldown must be throttled client-side.
    agent.native.emit('video_packet', { meta: { key: false, seq: 4 }, data: new Uint8Array(2 * 1024 * 1024 + 64) });
    agent.native.emit('video_packet', { meta: { key: true, seq: 5 }, data: Uint8Array.of(9, 10) });
    await waitFor(() => frames.length >= 3, 'third video frame did not arrive');
    assert.equal(sentJson.filter((m) => m.type === MSG.SCREEN_CONFIG && m.forceKey === true).length, 1);
  } finally {
    transport.disconnect();
    await agent.stop();
    await relay.stop();
  }
});

test('HostAgent keeps JPEG dirty-rect lastHash intact under moderate buffer pressure below screenBudget', { timeout: 15_000 }, async () => {
  const agent = new HostAgent({ lanPort: 0, lanHost: '127.0.0.1', discoveryPort: 0, deviceId: 'RD-JPEG-0001', pin: 'JPEGTEST' });
  agent.native.getSysInfo = async () => ({
    elevated: false,
    videoEncoder: false,
    videoCapabilities: { h264: false, hevc: false, chroma444: false },
  });
  agent.native.listDisplays = async () => [{ id: 0, width: 1280, height: 720, primary: true }];

  let frameNum = 0;
  const reqHashes = [];
  agent.captureBridge = {
    captureFrame: async (req) => {
      reqHashes.push(req.lastHash);
      frameNum += 1;
      await delay(15);
      const isDirty = frameNum > 1 && Boolean(req.lastHash);
      const meta = {
        width: 1280,
        height: 720,
        seq: req.seq,
        hash: `h-${frameNum}`,
        ...(isDirty ? { dirty: { x: 0, y: 0, w: 64, h: 64 } } : {}),
      };
      return {
        meta,
        jpeg: Buffer.from([0xff, 0xd8, frameNum & 0xff]),
      };
    },
  };

  const transport = new RemoteTransport({
    onAuthenticated: () => {
      transport.sendJson({ type: MSG.SCREEN_START, codec: 'jpeg', allowDirty: true, fps: 30, quality: 85 });
    },
  });

  async function waitFor(condition, message) {
    const deadline = Date.now() + 15_000;
    while (!condition()) {
      assert.ok(Date.now() < deadline, message);
      await delay(20);
    }
  }

  try {
    await agent.start();
    await transport.connect({
      mode: 'direct',
      serverUrl: `ws://127.0.0.1:${agent.lanPort}/ws`,
      deviceId: agent.deviceId,
      pin: 'JPEGTEST',
    });

    await waitFor(() => agent.sessions.size === 1 && reqHashes.length >= 1, 'session did not start JPEG capture');
    // Simulate moderate socket backlog: > 75% of LAN 1024 KiB screenBudget (768 KiB) but <= 1024 KiB.
    for (const s of agent.sessions) {
      s.transport.getBufferedAmount = () => 800 * 1024;
    }

    await waitFor(() => reqHashes.length >= 5, 'did not capture subsequent dirty-rect frames under congestion');
    assert.equal(reqHashes[0], '');
    for (let i = 1; i < 5; i += 1) {
      assert.ok(reqHashes[i] && reqHashes[i].startsWith('h-'), `expected preserved lastHash at frame ${i}, got "${reqHashes[i]}"`);
    }
  } finally {
    transport.disconnect();
    await agent.stop();
  }
});

test('Relay sends WebSocket ping frames and returns MSG.PONG ACK on AGENT_HEARTBEAT', { timeout: 10_000 }, async () => {
  const relay = createRelayServer({ port: 0, host: '127.0.0.1', wsPingIntervalMs: 60 });
  const { port } = await relay.start();
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);

  try {
    let pingCount = 0;
    const messages = [];
    ws.on('ping', () => {
      pingCount += 1;
    });
    ws.on('message', (data, isBinary) => {
      if (!isBinary) messages.push(JSON.parse(data.toString('utf8')));
    });

    await new Promise((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('error', reject);
    });

    ws.send(JSON.stringify({ type: MSG.AGENT_REGISTER, deviceId: 'RD-PING-0001', deviceName: 'ping-test' }));
    const deadline = Date.now() + 3_000;
    while (!messages.some((m) => m.type === MSG.AGENT_REGISTERED) || pingCount < 2) {
      assert.ok(Date.now() < deadline, 'did not receive AGENT_REGISTERED and >= 2 server pings');
      await delay(25);
    }

    ws.send(JSON.stringify({ type: MSG.AGENT_HEARTBEAT, ts: 424242, displays: [], lanEndpoints: [] }));
    const pongDeadline = Date.now() + 2_000;
    while (!messages.some((m) => m.type === MSG.PONG && m.ts === 424242)) {
      assert.ok(Date.now() < pongDeadline, 'did not receive MSG.PONG ACK for AGENT_HEARTBEAT');
      await delay(20);
    }
    const pong = messages.find((m) => m.type === MSG.PONG && m.ts === 424242);
    assert.ok(typeof pong.serverTs === 'number');
  } finally {
    ws.close();
    await relay.stop();
  }
});

test('Signaling WebSocket close (PEER_LEFT) does not kill an active healthy WebRTC P2P session', { timeout: 25_000 }, async (t) => {
  const prevRtc = globalThis.RTCPeerConnection;
  class CleanPeer extends RTCPeerConnection {
    constructor() {
      super({ iceServers: [] });
    }
  }
  globalThis.RTCPeerConnection = CleanPeer;
  t.after(() => { globalThis.RTCPeerConnection = prevRtc; });

  const relay = createRelayServer({ port: 0, host: '127.0.0.1', iceServers: [] });
  const { port } = await relay.start();
  const serverUrl = `ws://127.0.0.1:${port}/ws`;
  const pin = 'P2PKEEP1';
  const deviceId = 'RD-7171-7171';
  const agent = new HostAgent({ lanPort: 0, lanHost: '127.0.0.1', discoveryPort: 0, relayUrl: serverUrl, deviceId, pin });
  agent.getLanEndpoints = () => [];
  agent.native.getSysInfo = async () => ({
    elevated: false,
    videoEncoder: true,
    videoCapabilities: { h264: true, hevc: false, chroma444: false },
  });
  agent.native.listDisplays = async () => [{ id: 0, width: 1280, height: 720, primary: true }];

  const statuses = [];
  const videoFrames = [];
  const transport = new RemoteTransport({
    onStatus: ({ status }) => statuses.push(status),
    onAuthenticated: (_auth, channel) => {
      if (channel === 'webrtc') {
        transport.sendJson({ type: MSG.SCREEN_START, codec: 'h264' });
      }
    },
    onVideoFrame: (meta, bytes) => videoFrames.push({ meta, bytes: Uint8Array.from(bytes) }),
  });

  async function waitFor(condition, message) {
    const deadline = Date.now() + 15_000;
    while (!condition()) {
      assert.ok(Date.now() < deadline, message);
      await delay(25);
    }
  }

  try {
    agent.captureBridge = {
      captureFrame: async () => {
        await delay(25);
        return { meta: { video: true, unchanged: true } };
      },
    };
    await agent.start();
    await waitFor(() => agent.relayConnected, 'host did not register');
    await transport.connect({ mode: 'relay', serverUrl, deviceId, pin });
    await waitFor(
      () => transport.activeChannel?.kind === 'webrtc' && agent.videoOwner?.videoTransport?.isOpen(),
      'did not upgrade to WebRTC',
    );

    // Drop signaling WS to simulate NAT/proxy idle eviction while WebRTC is live.
    const oldSig = transport.signalingWs;
    oldSig.close();
    await waitFor(() => oldSig.readyState === WebSocket.CLOSED, 'signaling socket did not close');
    await delay(200);

    // WebRTC P2P must remain active and keep delivering video frames without reconnecting.
    assert.equal(transport.activeChannel?.kind, 'webrtc');
    assert.equal(statuses.includes('reconnecting'), false);
    assert.equal(statuses.includes('disconnected'), false);

    agent.native.emit('video_packet', { meta: { key: true, seq: 11 }, data: Uint8Array.of(9, 8, 7, 6) });
    await waitFor(() => videoFrames.length >= 1, 'WebRTC stopped delivering video after signaling drop');
    assert.deepEqual(videoFrames[0].bytes, Uint8Array.of(9, 8, 7, 6));
    assert.equal(agent.getHostStatus().activeSessions, 1);
  } finally {
    transport.disconnect();
    await agent.stop();
    await relay.stop();
  }
});

test('WebRTC drop falls back seamlessly to open Relay channel without reconnecting or double-counting', { timeout: 25_000 }, async (t) => {
  const prevRtc = globalThis.RTCPeerConnection;
  class CleanPeer extends RTCPeerConnection {
    constructor() {
      super({ iceServers: [] });
    }
  }
  globalThis.RTCPeerConnection = CleanPeer;
  t.after(() => { globalThis.RTCPeerConnection = prevRtc; });

  const relay = createRelayServer({ port: 0, host: '127.0.0.1', iceServers: [] });
  const { port } = await relay.start();
  const serverUrl = `ws://127.0.0.1:${port}/ws`;
  const pin = 'FALLBACK';
  const deviceId = 'RD-7272-7272';
  const agent = new HostAgent({ lanPort: 0, lanHost: '127.0.0.1', discoveryPort: 0, relayUrl: serverUrl, deviceId, pin });
  agent.getLanEndpoints = () => [];
  agent.native.getSysInfo = async () => ({
    elevated: false,
    videoEncoder: false,
    videoCapabilities: { h264: false, hevc: false, chroma444: false },
  });
  agent.native.listDisplays = async () => [{ id: 0, width: 1280, height: 720, primary: true }];

  const statuses = [];
  const upgrades = [];
  const receivedFrames = [];
  let seqNum = 0;

  const transport = new RemoteTransport({
    onStatus: ({ status }) => statuses.push(status),
    onChannelUpgrade: (ch) => upgrades.push(ch),
    onAuthenticated: () => {
      transport.sendJson({ type: MSG.SCREEN_START, codec: 'jpeg', allowDirty: false, fps: 24, quality: 80 });
    },
    onScreenFrame: (meta, bytes) => {
      receivedFrames.push({ channel: transport.activeChannel?.kind, meta, len: bytes.byteLength });
    },
  });

  async function waitFor(condition, message) {
    const deadline = Date.now() + 15_000;
    while (!condition()) {
      assert.ok(Date.now() < deadline, message);
      await delay(25);
    }
  }

  try {
    agent.captureBridge = {
      captureFrame: async (req) => {
        seqNum += 1;
        await delay(20);
        return {
          meta: { width: 1280, height: 720, seq: req.seq, hash: `f-${seqNum}` },
          jpeg: Buffer.from([0xff, 0xd8, seqNum & 0xff, 0xd9]),
        };
      },
    };
    await agent.start();
    await waitFor(() => agent.relayConnected, 'host did not register');
    await transport.connect({ mode: 'relay', serverUrl, deviceId, pin });
    await waitFor(
      () => transport.activeChannel?.kind === 'webrtc' && receivedFrames.some((f) => f.channel === 'webrtc'),
      'did not upgrade to WebRTC and receive frames',
    );

    const beforeCount = receivedFrames.length;
    // Close WebRTC DataChannel while signalingWs backup Relay channel stays open.
    transport.rtcDc.close();

    await waitFor(
      () => transport.activeChannel?.kind === 'relay' && receivedFrames.slice(beforeCount).some((f) => f.channel === 'relay'),
      'did not seamlessly fall back to Relay and resume frames',
    );
    assert.deepEqual(upgrades, ['webrtc', 'relay']);
    assert.equal(statuses.includes('reconnecting'), false);
    assert.equal(statuses.includes('disconnected'), false);
    assert.equal(agent.getHostStatus().activeSessions, 1);
  } finally {
    transport.disconnect();
    await agent.stop();
    await relay.stop();
  }
});

test('HostAgent retries cursorShape when transport.sendBinary drops the frame', { timeout: 15_000 }, async () => {
  const agent = new HostAgent({ lanPort: 0, lanHost: '127.0.0.1', discoveryPort: 0, deviceId: 'RD-CUR-0001', pin: 'CURTEST1' });
  agent.native.getSysInfo = async () => ({
    elevated: false,
    videoEncoder: false,
    videoCapabilities: { h264: false, hevc: false, chroma444: false },
  });
  agent.native.listDisplays = async () => [{ id: 0, width: 1280, height: 720, primary: true }];

  const seenCursorShapeIds = [];
  let seqCounter = 0;
  agent.captureBridge = {
    captureFrame: async (req) => {
      seenCursorShapeIds.push(req.cursorShapeId);
      seqCounter += 1;
      await delay(15);
      const shape = req.cursorShapeId === 7
        ? undefined
        : { id: 7, w: 32, h: 32, hx: 16, hy: 16, png: 'AAAA' };
      return {
        meta: {
          width: 1280,
          height: 720,
          seq: seqCounter,
          hash: `cur-h-${seqCounter}`,
          cursorX: 0.4,
          cursorY: 0.6,
          ...(shape ? { cursorShape: shape } : null),
        },
        jpeg: Buffer.from([0xff, 0xd8, seqCounter & 0xff, 0xd9]),
      };
    },
  };

  const clientShapes = [];
  let dropOnce = true;
  let spyInstalled = false;
  const transport = new RemoteTransport({
    onAuthenticated: () => {
      if (!spyInstalled) {
        spyInstalled = true;
        for (const sess of agent.sessions) {
          const origSendBinary = sess.transport.sendBinary;
          sess.transport.sendBinary = (u8) => {
            try {
              const env = decodeBinaryEnvelope(u8);
              if (env.kind === FRAME_KIND.SCREEN && env.meta?.cursorShape?.id === 7 && dropOnce) {
                dropOnce = false;
                return false;
              }
            } catch {}
            return origSendBinary(u8);
          };
        }
      }
      transport.sendJson({ type: MSG.SCREEN_START, codec: 'jpeg', allowDirty: false, separateCursor: true, fps: 30, quality: 80 });
    },
    onScreenFrame: (meta) => {
      if (meta?.cursorShape?.id) {
        clientShapes.push(meta.cursorShape.id);
      }
    },
  });

  async function waitFor(condition, message) {
    const deadline = Date.now() + 10_000;
    while (!condition()) {
      assert.ok(Date.now() < deadline, message);
      await delay(20);
    }
  }

  try {
    await agent.start();
    await transport.connect({
      mode: 'direct',
      serverUrl: `ws://127.0.0.1:${agent.lanPort}/ws`,
      deviceId: agent.deviceId,
      pin: 'CURTEST1',
    });

    await waitFor(
      () => clientShapes.includes(7) && seenCursorShapeIds.includes(7),
      'cursorShape was not retried and acknowledged after initial send drop',
    );
    assert.equal(seenCursorShapeIds[0], 0);
    assert.equal(seenCursorShapeIds[1], 0, 'cursorShapeId must remain 0 after failed sendBinary so capture retries shape');
    assert.ok(seenCursorShapeIds.indexOf(7) >= 2);
  } finally {
    transport.disconnect();
    await agent.stop();
  }
});
