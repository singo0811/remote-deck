import { connection, http, socket, webSocket } from '@kit.NetworkKit';
import { image } from '@kit.ImageKit';
import { util } from '@kit.ArkTS';
import { BusinessError } from '@kit.BasicServicesKit';
import { fileIo } from '@kit.CoreFileKit';
import {
  AuthOkInfo,
  ChatMessageItem,
  DisplayInfo,
  DisplayModeOption,
  FileItem,
  FileRoot,
  FrameKind,
  LanEndpoint,
  MsgType,
  OutMsgAuthResp,
  OutMsgChatSend,
  OutMsgClipboardWatch,
  OutMsgControllerConnect,
  OutMsgDisplayMode,
  OutMsgFsDownload,
  OutMsgFsRename,
  OutMsgFsReq,
  OutMsgFsWrite,
  OutMsgFsZip,
  OutMsgHiRes,
  OutMsgHotkey,
  OutMsgKey,
  OutMsgMouse,
  OutMsgPing,
  OutMsgPrivacy,
  OutMsgPtyClose,
  OutMsgPtyInput,
  OutMsgPtyOpen,
  OutMsgScreen,
  OutMsgSimple,
  OutMsgText,
  OutMsgWakeLan,
  OutMsgWheel,
  PermissionsInfo,
  QUALITY_PRESETS,
  QualityPreset,
  RESOLUTION_PRESETS,
  RemoteDeviceInfo,
  StreamConfigOptions,
  StreamStateInfo,
  TelemetryInfo,
  computeChallengeProof,
  decodeBinaryEnvelope,
  encodeBinaryEnvelope,
  jsonArr,
  jsonAsObject,
  jsonBool,
  jsonNum,
  jsonStr,
  parseJsonObject,
  toHttpBase,
  toWsUrl,
  utf8Decode,
  CursorShapeInfo,
  ScreenFrameMeta,
  VideoFrameMeta,
  OutMsgAllowDirty,
  OutMsgAudioStart,
  OutMsgCodec,
  OutMsgForceKey,
  OutMsgRoi,
  OutMsgRoiClear,
  base64ToBytes,
  createUtf8StreamDecoder,
} from './Protocol';
import { TsnetClient } from './TsnetClient';
import { decodeImaAdpcmToPcmBytes } from './AudioPlayer';

interface UploadAckWaiter {
  reqId: string;
  resolve: () => void;
  reject: (err: Error) => void;
  timer: number;
}

export interface ClientCallbacks {
  onLog: (line: string) => void;
  onInputError?: (message: string) => void;
  onStatus: (status: string, detail: string) => void;
  onAuthenticated: (auth: AuthOkInfo) => void;
  onTelemetry: (stats: TelemetryInfo) => void;
  onScreenPixelMap: (
    pixelMap: image.PixelMap,
    cursorX: number,
    cursorY: number,
    aspect: number,
    meta: ScreenFrameMeta
  ) => void;
  onPixelMapClear?: () => void;
  onVideoModeChange?: (active: boolean, aspect: number) => void;
  onVideoGeometry?: (cursorX: number, cursorY: number, aspect: number) => void;
  onCursorShape?: (shape: CursorShapeInfo) => void;
  onAudioFrame: (sampleRate: number, channels: number, pcm: Uint8Array) => void;
  onStreamState?: (info: StreamStateInfo) => void;
  onDisplaysUpdate?: (displays: DisplayInfo[]) => void;
  onDisplayModeResult?: (ok: boolean, width: number, height: number, restored: boolean, error: string) => void;
  onPtyOpened: (id: string, mode: string) => void;
  onPtyOutput: (id: string, text: string) => void;
  onPtyExit: (id: string, code: number) => void;
  onClipboardData: (text: string, imageBase64: string, auto: boolean) => void;
  onFsRoots: (roots: FileRoot[]) => void;
  onFsList: (dirPath: string, parentPath: string, items: FileItem[]) => void;
  onFsReadText: (filePath: string, content: string, truncated: boolean) => void;
  onFsActionDone: (op: string, infoPath: string) => void;
  onFsDownloadReady: (fileName: string, bytes: Uint8Array) => void;
  onFsDownloadFileReady?: (fileName: string, tempPath: string, totalBytes: number) => void;
  onFsError: (errorMsg: string) => void;
  onChatMessage?: (msg: ChatMessageItem) => void;
}

interface DownloadBuffer {
  fileName: string;
  chunks: Uint8Array[];
  totalBytes: number;
  tempPath: string;
  file: fileIo.File | null;
}

interface PendingScreenFrame {
  jpegBuf: ArrayBuffer;
  cx: number;
  cy: number;
  aspect: number;
  meta: ScreenFrameMeta;
}

interface WsAuthResult {
  ws: webSocket.WebSocket;
  kind: string;
  info: AuthOkInfo;
}

interface LocalSubnetInfo {
  ip: string;
  prefix24: string;
  selfHost: number;
  broadcastIp: string;
}

function isPrivateIpv4(ip: string): boolean {
  const parts = ip.split('.');
  if (parts.length !== 4) return false;
  const a = Number(parts[0]);
  const b = Number(parts[1]);
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

function buildSubnetInfo(ip: string, prefixLen: number): LocalSubnetInfo | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const a = Number(parts[0]);
  const b = Number(parts[1]);
  const c = Number(parts[2]);
  const d = Number(parts[3]);
  if (Number.isNaN(a) || Number.isNaN(b) || Number.isNaN(c) || Number.isNaN(d)) {
    return null;
  }
  const bits = prefixLen >= 8 && prefixLen <= 30 ? prefixLen : 24;
  const ipNum = (((a << 24) | (b << 16) | (c << 8) | d) >>> 0);
  const mask = bits === 32 ? 0xFFFFFFFF : ((0xFFFFFFFF << (32 - bits)) >>> 0);
  const bcastNum = (ipNum | (~mask >>> 0)) >>> 0;
  const broadcastIp = `${(bcastNum >>> 24) & 255}.${(bcastNum >>> 16) & 255}.${(bcastNum >>> 8) & 255}.${bcastNum & 255}`;
  return {
    ip,
    prefix24: `${a}.${b}.${c}`,
    selfHost: d,
    broadcastIp,
  };
}

function parseDisplays(arr: Object[]): DisplayInfo[] {
  const out: DisplayInfo[] = [];
  for (let i = 0; i < arr.length; i++) {
    const d = jsonAsObject(arr[i]);
    if (!d) continue;
    const rawModes = jsonArr(d, 'modes');
    const modes: DisplayModeOption[] = [];
    for (let mIdx = 0; mIdx < rawModes.length; mIdx++) {
      const m = jsonAsObject(rawModes[mIdx]);
      if (!m) continue;
      const mw = jsonNum(m, 'width', 0);
      const mh = jsonNum(m, 'height', 0);
      if (mw > 0 && mh > 0) {
        modes.push({
          width: mw,
          height: mh,
          freq: jsonNum(m, 'freq', 60),
        });
      }
    }
    out.push({
      id: jsonNum(d, 'id', i),
      name: jsonStr(d, 'name', `Display ${i + 1}`),
      left: jsonNum(d, 'left', 0),
      top: jsonNum(d, 'top', 0),
      width: jsonNum(d, 'width', 1280),
      height: jsonNum(d, 'height', 720),
      primary: jsonBool(d, 'primary', i === 0),
      modes,
    });
  }
  return out;
}

function isVirtualEndpoint(iface: string, ip: string): boolean {
  const lower = iface.toLowerCase();
  if (
    lower.includes('vethernet') ||
    lower.includes('hyper-v') ||
    lower.includes('wsl') ||
    lower.includes('docker') ||
    lower.includes('vmware') ||
    lower.includes('vmnet') ||
    lower.includes('vbox') ||
    lower.includes('virtual') ||
    lower.includes('meta') ||
    lower.includes('clash') ||
    lower.includes('mihomo') ||
    lower.includes('utun') ||
    lower.includes('loopback') ||
    lower.startsWith('tun') ||
    lower.startsWith('tap') ||
    lower.startsWith('wg')
  ) {
    return true;
  }
  return ip.startsWith('198.18.') || ip.startsWith('198.19.');
}

function endpointScore(ep: LanEndpoint): number {
  const kindScore = ep.kind === 'lan' ? 0 : ep.kind === 'tailscale' ? 10 : 20;
  const virtScore = isVirtualEndpoint(ep.iface, ep.ip) ? 5 : 0;
  return kindScore + virtScore;
}

function parseLanEndpoints(arr: Object[]): LanEndpoint[] {
  const out: LanEndpoint[] = [];
  for (let i = 0; i < arr.length; i++) {
    const ep = jsonAsObject(arr[i]);
    if (!ep) continue;
    const wsUrl = jsonStr(ep, 'wsUrl');
    if (!wsUrl) continue;
    out.push({
      iface: jsonStr(ep, 'iface'),
      ip: jsonStr(ep, 'ip'),
      kind: jsonStr(ep, 'kind', 'lan'),
      wsUrl,
      httpUrl: jsonStr(ep, 'httpUrl'),
    });
  }
  out.sort((a, b) => endpointScore(a) - endpointScore(b));
  return out;
}

function parsePermissions(obj: Record<string, Object> | null): PermissionsInfo {
  return {
    view: jsonBool(obj, 'view', true),
    control: jsonBool(obj, 'control', true),
    terminal: jsonBool(obj, 'terminal', true),
    files: jsonBool(obj, 'files', true),
    audio: jsonBool(obj, 'audio', true),
  };
}

export class RemoteClient {
  private callbacks: ClientCallbacks;
  private activeWs: webSocket.WebSocket | null = null;
  private signalingWs: webSocket.WebSocket | null = null;
  private channelKind: string = '';
  private inputAcknowledgements: boolean = false;
  private clickSequence: number = 0;
  private clickTimer: number = 0;
  private closed: boolean = false;
  private wasAuthenticated: boolean = false;
  private reconnectAttempt: number = 0;
  private reconnectTimer: number = -1;
  private lastMode: string = 'direct';
  private lastServerUrl: string = '';
  private lastDeviceId: string = '';
  private lastPin: string = '';
  private lastExtraEndpoints: LanEndpoint[] = [];
  private lastFallbackUrl: string = '';
  private lastRelaySecret: string = '';
  private lastAccountToken: string = '';
  private inBackground: boolean = false;
  private downloadCacheDir: string = '';
  private pingTimer: number = -1;
  private statsTimer: number = -1;
  private lastPingSentMs: number = 0;
  private lastRxMs: number = 0;
  private rttMs: number = 0;
  private bytesInWindow: number = 0;
  private framesInWindow: number = 0;
  private decodingFrame: boolean = false;
  private pendingFrames: PendingScreenFrame[] = [];
  private directFrameListener: ((pm: image.PixelMap, meta: ScreenFrameMeta) => void) | null = null;
  private videoFrameListener: ((data: ArrayBuffer, meta: VideoFrameMeta) => void) | null = null;
  private codecMode: string = 'h264';
  private videoModeActive: boolean = false;
  private hasEmittedFirstFrame: boolean = false;
  private lastEmittedAspect: number = 0;
  private lastCursorShapeId: number = -1;
  private lastCursorX: number = -1;
  private lastCursorY: number = -1;
  private pinnedPixelMap: image.PixelMap | null = null;
  private connectSeq: number = 0;
  private ptyDecoder: util.TextDecoder = createUtf8StreamDecoder();
  private lastOpusHeadStr: string = '';
  private uploadAckWaiters: Map<string, UploadAckWaiter> = new Map();
  private uploadDoneWaiters: Map<string, UploadAckWaiter> = new Map();

  setDownloadCacheDir(dir: string): void {
    this.downloadCacheDir = dir.trim().replace(/\/+$/, '');
  }

  onAppBackground(): void {
    this.inBackground = true;
  }

  onAppForeground(): void {
    this.inBackground = false;
    this.lastRxMs = Date.now();
    if (this.activeWs && !this.closed) {
      this.sendPing();
      this.requestKeyFrame();
    }
  }

  waitForUploadAck(transferId: string, reqId: string, timeoutMs: number = 5000): Promise<void> {
    const prev = this.uploadAckWaiters.get(transferId);
    if (prev) {
      clearTimeout(prev.timer);
      this.uploadAckWaiters.delete(transferId);
      prev.reject(new Error('上传任务已被替换'));
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.uploadAckWaiters.delete(transferId);
        reject(new Error('等待主机接收上传超时'));
      }, timeoutMs);
      this.uploadAckWaiters.set(transferId, { reqId, resolve, reject, timer });
    });
  }

  waitForUploadDone(transferId: string, timeoutMs: number = 20000): Promise<void> {
    const prev = this.uploadDoneWaiters.get(transferId);
    if (prev) {
      clearTimeout(prev.timer);
      this.uploadDoneWaiters.delete(transferId);
      prev.reject(new Error('上传任务已被替换'));
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.uploadDoneWaiters.delete(transferId);
        reject(new Error('等待主机确认上传写入超时'));
      }, timeoutMs);
      this.uploadDoneWaiters.set(transferId, { reqId: transferId, resolve, reject, timer });
    });
  }

  setDirectFrameListener(listener: ((pm: image.PixelMap, meta: ScreenFrameMeta) => void) | null): void {
    this.directFrameListener = listener;
  }

  setVideoFrameListener(listener: ((data: ArrayBuffer, meta: VideoFrameMeta) => void) | null): void {
    this.videoFrameListener = listener;
  }

  setCodec(codec: string, idleRefine?: boolean): void {
    const target = codec === 'jpeg' ? 'jpeg' : codec === 'hevc' ? 'hevc' : 'h264';
    if (target === 'jpeg') {
      this.codecMode = 'jpeg';
      if (this.videoModeActive) {
        this.videoModeActive = false;
        this.callbacks.onVideoModeChange?.(false, 0);
      }
    } else {
      this.codecMode = target;
    }
    const msg: OutMsgCodec = {
      type: MsgType.SCREEN_CONFIG,
      codec: this.codecMode,
      idleRefine: this.codecMode === 'jpeg' ? (idleRefine !== undefined ? idleRefine : undefined) : false,
    };
    this.sendJson(msg);
  }

  setDisplayMode(displayId: number, width: number, height: number, restore: boolean): void {
    const msg: OutMsgDisplayMode = {
      type: MsgType.DISPLAY_MODE,
      displayId,
      width: restore ? 0 : width,
      height: restore ? 0 : height,
      restore,
    };
    this.sendJson(msg);
  }

  getCodec(): string {
    return this.codecMode;
  }

  private resolveMaxWidthFromOpts(preset: QualityPreset, opts?: StreamConfigOptions): number {
    if (opts?.maxWidth !== undefined) {
      return Math.max(0, opts.maxWidth);
    }
    if (opts?.resolutionKey) {
      for (let i = 0; i < RESOLUTION_PRESETS.length; i++) {
        if (RESOLUTION_PRESETS[i].key === opts.resolutionKey) {
          return RESOLUTION_PRESETS[i].maxWidth;
        }
      }
    }
    return this.presetMaxWidth(preset);
  }

  private presetMaxWidth(preset: QualityPreset): number {
    if (preset.defaultMaxWidth >= 0) return preset.defaultMaxWidth;
    if (preset.key === 'eco') return 1280;
    if (preset.key === 'hd') return 1920;
    if (preset.key === 'auto' || preset.key === 'uhd') return 2560;
    return 0;
  }
  private lastResyncAt: number = 0;
  private currentPixelMap: image.PixelMap | null = null;
  private retiredPixelMap: image.PixelMap | null = null;
  private downloads: Map<string, DownloadBuffer> = new Map();

  constructor(callbacks: ClientCallbacks) {
    this.callbacks = callbacks;
  }

  private getLocalSubnets(): LocalSubnetInfo[] {
    const wifiOut: LocalSubnetInfo[] = [];
    const otherOut: LocalSubnetInfo[] = [];
    const seenIps: Set<string> = new Set();
    try {
      const nets = connection.getAllNetsSync();
      for (let i = 0; i < nets.length; i++) {
        try {
          const caps = connection.getNetCapabilitiesSync(nets[i]);
          const bearers = caps.bearerTypes || [];
          let isVpnOrCellular = false;
          let isWifi = false;
          for (let b = 0; b < bearers.length; b++) {
            if (
              bearers[b] === connection.NetBearType.BEARER_VPN ||
              bearers[b] === connection.NetBearType.BEARER_CELLULAR
            ) {
              isVpnOrCellular = true;
            } else if (bearers[b] === connection.NetBearType.BEARER_WIFI) {
              isWifi = true;
            }
          }
          if (isVpnOrCellular) continue;

          const props = connection.getConnectionPropertiesSync(nets[i]);
          const addrs = props.linkAddresses;
          for (let j = 0; j < addrs.length; j++) {
            const addr = addrs[j].address?.address || '';
            if (!addr || !isPrivateIpv4(addr) || seenIps.has(addr)) continue;
            if (addr.startsWith('198.18.') || addr.startsWith('198.19.') || addr.startsWith('169.254.')) continue;
            seenIps.add(addr);
            const info = buildSubnetInfo(addr, addrs[j].prefixLength);
            if (info) {
              if (isWifi) {
                wifiOut.push(info);
              } else {
                otherOut.push(info);
              }
            }
          }
        } catch {
          // Ignore single net failure
        }
      }
    } catch {
      // Fallback to default net
      try {
        const net = connection.getDefaultNetSync();
        const props = connection.getConnectionPropertiesSync(net);
        const addrs = props.linkAddresses;
        for (let j = 0; j < addrs.length; j++) {
          const addr = addrs[j].address?.address || '';
          if (!addr || !isPrivateIpv4(addr) || seenIps.has(addr)) continue;
          if (addr.startsWith('198.18.') || addr.startsWith('198.19.') || addr.startsWith('169.254.')) continue;
          seenIps.add(addr);
          const info = buildSubnetInfo(addr, addrs[j].prefixLength);
          if (info) {
            otherOut.push(info);
          }
        }
      } catch {
        // Ignore network query error
      }
    }
    const merged: LocalSubnetInfo[] = [];
    for (let i = 0; i < wifiOut.length; i++) merged.push(wifiOut[i]);
    for (let i = 0; i < otherOut.length; i++) merged.push(otherOut[i]);
    return merged;
  }

  async probeHostInfo(serverUrl: string, timeoutMs: number = 1200, pin: string = ''): Promise<RemoteDeviceInfo | null> {
    const base = toHttpBase(serverUrl);
    if (!base) return null;
    const effectiveBase = TsnetClient.rewriteUrlThroughTunnel(base);
    const effectiveTimeout = effectiveBase !== base ? Math.max(timeoutMs, 4500) : timeoutMs;
    const req = http.createHttp();
    try {
      const endpoint = pin.trim().length > 0 ? '/api/info' : '/api/health';
      const resp = await req.request(`${effectiveBase}${endpoint}`, {
        method: http.RequestMethod.GET,
        header: pin.trim().length > 0 ? { 'X-RemoteDeck-Pin': pin.trim() } : undefined,
        connectTimeout: effectiveTimeout,
        readTimeout: effectiveTimeout,
      });
      if (resp.responseCode < 200 || resp.responseCode >= 300) {
        return null;
      }
      const bodyStr = typeof resp.result === 'string' ? resp.result : '';
      const parsed = parseJsonObject(bodyStr);
      if (!parsed) return null;
      const deviceId = jsonStr(parsed, 'deviceId');
      if (!deviceId) return null;
      return {
        deviceId,
        deviceName: jsonStr(parsed, 'deviceName', deviceId),
        platform: jsonStr(parsed, 'platform', 'win32'),
        online: true,
        displays: parseDisplays(jsonArr(parsed, 'displays')),
        lanEndpoints: parseLanEndpoints(jsonArr(parsed, 'lanEndpoints')),
        tunnelUrl: jsonStr(parsed, 'tunnelUrl'),
      };
    } catch {
      return null;
    } finally {
      req.destroy();
    }
  }

  async discoverLanHosts(timeoutMs: number = 1400): Promise<RemoteDeviceInfo[]> {
    const found: RemoteDeviceInfo[] = [];
    const seenIds: Set<string> = new Set();
    const subnets = this.getLocalSubnets();

    const addDevice = (dev: RemoteDeviceInfo): void => {
      if (!dev.deviceId || seenIds.has(dev.deviceId)) return;
      seenIds.add(dev.deviceId);
      found.push(dev);
    };

    const udp = socket.constructUDPSocketInstance();
    try {
      await udp.bind({ address: '0.0.0.0', port: 0, family: 1 });
      await udp.setExtraOptions({ broadcast: true });
      udp.on('message', (msgInfo: socket.SocketMessageInfo) => {
        const text = utf8Decode(new Uint8Array(msgInfo.message));
        const obj = parseJsonObject(text);
        if (!obj) return;
        const deviceId = jsonStr(obj, 'deviceId');
        if (!deviceId) return;
        addDevice({
          deviceId,
          deviceName: jsonStr(obj, 'deviceName', deviceId),
          platform: jsonStr(obj, 'platform', 'win32'),
          online: true,
          displays: [],
          lanEndpoints: parseLanEndpoints(jsonArr(obj, 'lanEndpoints')),
          tunnelUrl: jsonStr(obj, 'tunnelUrl'),
        });
      });

      const sendDiscoveryBurst = async (): Promise<void> => {
        try {
          await udp.send({
            data: 'REMOTEDECK_DISCOVER',
            address: { address: '255.255.255.255', port: 9602, family: 1 },
          });
        } catch {
          // Ignore 255.255.255.255 error
        }
        for (let i = 0; i < subnets.length; i++) {
          const bcast = subnets[i].broadcastIp;
          if (!bcast || bcast === '255.255.255.255') continue;
          try {
            await udp.send({
              data: 'REMOTEDECK_DISCOVER',
              address: { address: bcast, port: 9602, family: 1 },
            });
          } catch {
            // Ignore directed broadcast error
          }
        }
      };

      await sendDiscoveryBurst();
      await new Promise<void>((resolve) => {
        setTimeout(() => resolve(), 250);
      });
      if (found.length === 0) {
        await sendDiscoveryBurst();
        await new Promise<void>((resolve) => {
          setTimeout(() => resolve(), Math.max(400, Math.min(700, timeoutMs - 250)));
        });
      }
    } catch {
      // LAN broadcast may fail if Wi-Fi is off
    } finally {
      try {
        await udp.close();
      } catch {
        // Ignore close error
      }
    }

    // Fallback: if router/firewall drops UDP broadcast, probe local /24 HTTP :9601/api/health.
    if (found.length === 0 && subnets.length > 0) {
      const maxSubnets = Math.min(subnets.length, 3);
      for (let s = 0; s < maxSubnets; s++) {
        const sub = subnets[s];
        const hosts: string[] = [];
        for (let h = 1; h <= 254; h++) {
          if (h === sub.selfHost) continue;
          hosts.push(`http://${sub.prefix24}.${h}:9601`);
        }
        const batchSize = 32;
        for (let offset = 0; offset < hosts.length; offset += batchSize) {
          const batch = hosts.slice(offset, offset + batchSize);
          const results = await Promise.all(batch.map((url) => this.probeHostInfo(url, 380)));
          for (let k = 0; k < results.length; k++) {
            const hit = results[k];
            if (hit) {
              addDevice(hit);
            }
          }
          if (found.length > 0) break;
        }
        if (found.length > 0) break;
      }
    }

    return found;
  }

  async discoverTsnetHosts(): Promise<RemoteDeviceInfo[]> {
    const st = TsnetClient.getStatus();
    if (!st.enabled || !st.tailscaleIp || st.peers.length === 0) {
      return [];
    }
    const candidates: string[] = [];
    for (let i = 0; i < st.peers.length; i++) {
      const p = st.peers[i];
      if (!p.ip || p.ip === st.tailscaleIp) continue;
      if (!p.online) continue;
      candidates.push(`http://${p.ip}:9601`);
    }
    if (candidates.length === 0) return [];
    const hits = await Promise.all(candidates.map((u) => this.probeHostInfo(u, 4500)));
    const found: RemoteDeviceInfo[] = [];
    for (let i = 0; i < hits.length; i++) {
      if (hits[i]) {
        found.push(hits[i] as RemoteDeviceInfo);
      }
    }
    return found;
  }

  async fetchDevices(serverUrl: string, pin: string = ''): Promise<RemoteDeviceInfo[]> {
    const base = toHttpBase(serverUrl);
    if (!base) return [];
    const effectiveBase = TsnetClient.rewriteUrlThroughTunnel(base);
    const effectiveTimeout = effectiveBase !== base ? 4500 : 2500;
    const req = http.createHttp();
    try {
      const resp = await req.request(`${effectiveBase}/api/devices`, {
        method: http.RequestMethod.GET,
        header: pin.trim().length > 0 ? { 'X-RemoteDeck-Pin': pin.trim() } : undefined,
        connectTimeout: effectiveTimeout,
        readTimeout: effectiveTimeout,
      });
      if (resp.responseCode >= 200 && resp.responseCode < 300) {
        const bodyStr = typeof resp.result === 'string' ? resp.result : '';
        const parsed = parseJsonObject(bodyStr);
        const rawDevices = jsonArr(parsed, 'devices');
        const out: RemoteDeviceInfo[] = [];
        for (let i = 0; i < rawDevices.length; i++) {
          const d = jsonAsObject(rawDevices[i]);
          if (!d) continue;
          const deviceId = jsonStr(d, 'deviceId');
          if (!deviceId) continue;
          out.push({
            deviceId,
            deviceName: jsonStr(d, 'deviceName', deviceId),
            platform: jsonStr(d, 'platform', 'win32'),
            online: jsonBool(d, 'online', true),
            displays: parseDisplays(jsonArr(d, 'displays')),
            lanEndpoints: parseLanEndpoints(jsonArr(d, 'lanEndpoints')),
            tunnelUrl: jsonStr(d, 'tunnelUrl'),
          });
        }
        if (out.length > 0) {
          return out;
        }
      }
    } catch {
      // Fallback to the authenticated single-host probe below
    } finally {
      req.destroy();
    }
    const single = await this.probeHostInfo(base, 2000, pin);
    return single ? [single] : [];
  }

  private isAuthRejection(msg: string): boolean {
    return (
      msg.includes('配对码') ||
      msg.includes('PIN') ||
      msg.includes('拒绝') ||
      msg.includes('认证') ||
      msg.includes('锁') ||
      msg.includes('次数过多') ||
      msg.includes('auth_locked') ||
      msg.includes('Authentication required') ||
      msg.includes('密码')
    );
  }

  private async connectDirectWithFallback(
    wsUrl: string,
    pin: string,
    extraEndpoints: LanEndpoint[],
    fallbackUrl: string,
    isReconnect: boolean = false
  ): Promise<WsAuthResult> {
    const fallbackWs = fallbackUrl ? toWsUrl(fallbackUrl) : '';
    const candidates: LanEndpoint[] = [];
    const seenWs: Set<string> = new Set();
    for (let i = 0; i < extraEndpoints.length; i++) {
      const ep = extraEndpoints[i];
      if (!ep.wsUrl || seenWs.has(ep.wsUrl)) continue;
      seenWs.add(ep.wsUrl);
      candidates.push(ep);
    }
    if (wsUrl && !seenWs.has(wsUrl)) {
      const kind = wsUrl.startsWith('wss://') ? 'tunnel' : 'lan';
      candidates.unshift({
        iface: 'primary',
        ip: '',
        kind,
        wsUrl,
        httpUrl: toHttpBase(wsUrl),
      });
      seenWs.add(wsUrl);
    }

    const canFallback = fallbackWs.length > 0 && !seenWs.has(fallbackWs);
    const lanTimeout = canFallback ? 2600 : (wsUrl.startsWith('wss://') ? 12000 : 5500);

    if (candidates.length > 1) {
      if (!isReconnect) {
        this.callbacks.onStatus('connecting', '正在并发探测可达地址...');
      }
      const raceErrs: string[] = [];
      const winner = await this.raceLanCandidates(candidates, pin, lanTimeout, raceErrs);
      if (winner) {
        return winner;
      }
      const detail = raceErrs.length > 0 ? raceErrs[0] : `无法连接到 ${wsUrl}`;
      if (!canFallback || this.isAuthRejection(detail)) {
        throw new Error(detail);
      }
    } else if (candidates.length === 1) {
      const only = candidates[0];
      const kind = only.wsUrl.startsWith('wss://') ? 'tunnel' : (only.kind === 'tailscale' ? 'tailscale' : 'lan');
      const singleTimeout = only.wsUrl.startsWith('wss://') ? 12000 : lanTimeout;
      if (!isReconnect) {
        this.callbacks.onLog(`直连主机: ${only.wsUrl}`);
        this.callbacks.onStatus('connecting', kind === 'tunnel' ? '正在通过外网隧道连接...' : '正在建立直连通道并鉴权...');
      }
      try {
        return await this.openAndAuthWs(only.wsUrl, pin, kind, singleTimeout);
      } catch (err) {
        const msg = (err as Error)?.message || `无法连接到 ${only.wsUrl}`;
        if (!canFallback || this.isAuthRejection(msg)) {
          throw new Error(msg);
        }
      }
    }

    if (canFallback) {
      if (!isReconnect) {
        this.callbacks.onLog(`局域网直连未通，自动切换外网隧道: ${fallbackWs}`);
        this.callbacks.onStatus('connecting', '局域网不可达，正在切换外网隧道...');
      }
      return await this.openAndAuthWs(fallbackWs, pin, 'tunnel', 12000);
    }

    throw new Error(`无法连接到 ${wsUrl}`);
  }

  async connect(
    mode: string,
    serverUrl: string,
    deviceId: string,
    pin: string,
    extraEndpoints: LanEndpoint[] = [],
    fallbackUrl: string = '',
    relaySecret: string = '',
    accountToken: string = ''
  ): Promise<void> {
    this.disconnect(false);
    const mySeq = ++this.connectSeq;
    this.closed = false;
    this.wasAuthenticated = false;
    this.reconnectAttempt = 0;
    if (this.reconnectTimer >= 0) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = -1;
    }
    this.lastMode = mode;
    this.lastServerUrl = serverUrl;
    this.lastDeviceId = deviceId;
    this.lastPin = pin;
    this.lastExtraEndpoints = extraEndpoints;
    this.lastFallbackUrl = fallbackUrl;
    this.lastRelaySecret = relaySecret;
    this.lastAccountToken = accountToken;

    const wsUrl = toWsUrl(serverUrl);
    if (!wsUrl) {
      throw new Error('请输入有效的服务器或主机地址');
    }

    if (mode === 'direct') {
      const auth = await this.connectDirectWithFallback(wsUrl, pin, extraEndpoints, fallbackUrl, false);
      if (this.closed || mySeq !== this.connectSeq) {
        try {
          auth.ws.close();
        } catch {
          // Ignore close failure
        }
        return;
      }
      this.activateWs(auth.ws, auth.kind, auth.info);
      return;
    }

    this.callbacks.onLog(`连接服务器: ${wsUrl}`);
    this.callbacks.onStatus('connecting', '正在查找设备并探测最优链路...');
    await this.connectViaRelay(wsUrl, deviceId, pin, mySeq, relaySecret, accountToken);
  }

  private openAndAuthWs(
    wsUrl: string,
    pin: string,
    kind: string,
    timeoutMs: number
  ): Promise<WsAuthResult> {
    const connectWsUrl = TsnetClient.rewriteUrlThroughTunnel(wsUrl);
    const effectiveKind = connectWsUrl !== wsUrl ? 'tailscale' : kind;
    const effectiveTimeout = effectiveKind === 'tailscale' ? Math.max(timeoutMs, 10000) : timeoutMs;
    return new Promise((resolve, reject) => {
      let settled = false;
      const ws = webSocket.createWebSocket();
      let timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          try {
            ws.close();
          } catch {
            // Ignore
          }
          reject(new Error(`连接超时 (${wsUrl})`));
        }
      }, effectiveTimeout);

      const fail = (err: Error) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          try {
            ws.close();
          } catch {
            // Ignore
          }
          reject(err);
        }
      };

      ws.on('message', (_err: BusinessError, value: string | ArrayBuffer) => {
        if (settled || typeof value !== 'string') return;
        const msg = parseJsonObject(value);
        if (!msg) return;
        const msgType = jsonStr(msg, 'type');

        if (msgType === MsgType.AUTH_CHALLENGE) {
          const nonce = jsonStr(msg, 'nonce');
          const devId = jsonStr(msg, 'deviceId');
          const proof = computeChallengeProof(pin, nonce, devId);
          const resp: OutMsgAuthResp = { type: MsgType.AUTH_RESPONSE, proof };
          ws.send(JSON.stringify(resp)).catch(() => {});
          return;
        }

        if (msgType === MsgType.AUTH_PENDING) {
          clearTimeout(timer);
          timer = setTimeout(() => {
            if (!settled) {
              settled = true;
              try {
                ws.close();
              } catch {
                // Ignore
              }
              reject(new Error('等待被控端确认超时'));
            }
          }, 28000);
          this.callbacks.onStatus('connecting', jsonStr(msg, 'message', '等待被控端确认允许连接...'));
          return;
        }

        if (msgType === MsgType.AUTH_OK) {
          settled = true;
          clearTimeout(timer);
          const vc = jsonAsObject(msg['videoCapabilities']);
          const info: AuthOkInfo = {
            deviceId: jsonStr(msg, 'deviceId'),
            deviceName: jsonStr(msg, 'deviceName'),
            platform: jsonStr(msg, 'platform', 'win32'),
            channel: effectiveKind,
            displays: parseDisplays(jsonArr(msg, 'displays')),
            permissions: parsePermissions(jsonAsObject(msg['permissions'])),
            inputAcknowledgements: jsonBool(msg, 'inputAcknowledgements', false),
            hevcSupported: vc !== null ? jsonBool(vc, 'hevc', false) : false,
            lanEndpoints: parseLanEndpoints(jsonArr(msg, 'lanEndpoints')),
            tunnelUrl: jsonStr(msg, 'tunnelUrl'),
            mac: jsonStr(msg, 'mac'),
          };
          const authRes: WsAuthResult = { ws, kind: effectiveKind, info };
          resolve(authRes);
          return;
        }

        if (msgType === MsgType.AUTH_ERROR) {
          fail(new Error(jsonStr(msg, 'error', '配对码认证失败')));
        }
      });

      ws.on('error', (err: BusinessError) => {
        fail(new Error(err?.message || `无法连接到 ${wsUrl}`));
      });

      ws.on('close', () => {
        fail(new Error(`连接已关闭 (${wsUrl})`));
      });

      ws.connect(connectWsUrl, (err: BusinessError, ok: boolean) => {
        if (err || !ok) {
          fail(new Error(err?.message || `WebSocket 握手失败 (${wsUrl})`));
        }
      });
    });
  }

  private async raceLanCandidates(
    candidates: LanEndpoint[],
    pin: string,
    timeoutMs: number = 1300,
    outErrors?: string[]
  ): Promise<WsAuthResult | null> {
    if (candidates.length === 0) return null;
    const ips = candidates.map((c) => c.ip || c.wsUrl).join(', ');
    this.callbacks.onLog(`探测内网直连候选 (${ips})...`);

    return new Promise((resolve) => {
      let remaining = candidates.length;
      let won = false;
      let authErrMsg = '';
      let lastErrMsg = '';

      for (let i = 0; i < candidates.length; i++) {
        const ep = candidates[i];
        const kind = ep.kind === 'tailscale' ? 'tailscale' : 'lan';
        const epTimeout = kind === 'tailscale' ? Math.max(timeoutMs, 9000) : timeoutMs;
        this.openAndAuthWs(ep.wsUrl, pin, kind, epTimeout)
          .then((res) => {
            if (!won) {
              won = true;
              resolve(res);
            } else {
              try {
                res.ws.close();
              } catch {
                // Close slower candidate
              }
            }
          })
          .catch((err: Error) => {
            const msg = err?.message || `无法连接到 ${ep.wsUrl}`;
            if (this.isAuthRejection(msg)) {
              authErrMsg = msg;
            } else {
              lastErrMsg = msg;
            }
            remaining -= 1;
            if (!won && remaining <= 0) {
              if (outErrors) {
                if (authErrMsg) {
                  outErrors.push(authErrMsg);
                } else if (lastErrMsg) {
                  outErrors.push(lastErrMsg);
                }
              }
              resolve(null);
            }
          });
      }
    });
  }

  private connectViaRelay(
    relayWsUrl: string,
    deviceId: string,
    pin: string,
    expectedSeq: number = this.connectSeq,
    relaySecret: string = this.lastRelaySecret,
    accountToken: string = this.lastAccountToken
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      let settled = false;
      let relayAuthStarted = false;
      const ws = webSocket.createWebSocket();
      this.signalingWs = ws;
      let connectTimer: number = -1;

      const clearConnectTimer = () => {
        if (connectTimer >= 0) {
          clearTimeout(connectTimer);
          connectTimer = -1;
        }
      };

      const fail = (err: Error) => {
        if (!settled) {
          settled = true;
          clearConnectTimer();
          if (this.signalingWs === ws) {
            this.signalingWs = null;
          }
          try {
            ws.close();
          } catch {
            // Ignore close failure
          }
          reject(err);
        }
      };

      connectTimer = setTimeout(() => {
        fail(new Error(`连接中继服务器超时 (${relayWsUrl})`));
      }, 15000);

      ws.on('open', () => {
        if (settled || this.closed) return;
        const msg: OutMsgControllerConnect = {
          type: MsgType.CONTROLLER_CONNECT,
          deviceId,
        };
        if (relaySecret.length > 0) {
          msg.relaySecret = relaySecret;
        }
        if (accountToken.length > 0) {
          msg.accountToken = accountToken;
        }
        ws.send(JSON.stringify(msg)).catch(() => {});
      });

      ws.on('error', (err: BusinessError) => {
        fail(new Error(err?.message || `无法连接服务器 ${relayWsUrl}`));
      });

      ws.on('close', () => {
        if (!settled) {
          fail(new Error('连接已关闭'));
        }
      });

      ws.on('message', (_err: BusinessError, value: string | ArrayBuffer) => {
        if (settled || typeof value !== 'string') {
          return;
        }
        const msg = parseJsonObject(value);
        if (!msg) return;
        const msgType = jsonStr(msg, 'type');

        if (msgType === MsgType.ERROR) {
          fail(new Error(jsonStr(msg, 'error', '设备连接失败')));
          return;
        }

        if (msgType === MsgType.PEER_LEFT) {
          fail(new Error('目标设备已离线或离开中继会话'));
          return;
        }

        if (msgType === MsgType.ROUTE_CANDIDATES) {
          const endpoints = parseLanEndpoints(jsonArr(msg, 'lanEndpoints'));
          const tunnelUrl = jsonStr(msg, 'tunnelUrl');
          this.callbacks.onLog(`收到路由候选: LAN=${endpoints.length}, TUNNEL=${tunnelUrl.length > 0 ? 1 : 0}`);
          const tryPromoteDirect = (winner: WsAuthResult | null): boolean => {
            if (!winner) return false;
            if (!this.activeWs && !this.closed && !settled && expectedSeq === this.connectSeq) {
              clearConnectTimer();
              settled = true;
              this.signalingWs = null;
              this.callbacks.onLog(`直连成功 (${winner.kind})`);
              this.activateWs(winner.ws, winner.kind, winner.info);
              try {
                ws.off('message');
                ws.off('close');
                ws.off('error');
              } catch {
                // Ignore listener cleanup errors
              }
              try {
                ws.close();
              } catch {
                // Close relay signaling socket after direct win
              }
              resolve();
              return true;
            }
            try {
              winner.ws.close();
            } catch {
              // Close late direct winner after relay won or session closed
            }
            return false;
          };

          const tryTunnelFallback = (): void => {
            if (tunnelUrl.length === 0 || this.activeWs || this.closed || settled || expectedSeq !== this.connectSeq) {
              return;
            }
            const tWs = toWsUrl(tunnelUrl);
            if (!tWs) return;
            this.openAndAuthWs(tWs, pin, 'tunnel', 6000)
              .then((tw) => {
                tryPromoteDirect(tw);
              })
              .catch(() => {
                // Keep relay session active
              });
          };

          if (endpoints.length > 0) {
            this.raceLanCandidates(endpoints, pin).then((winner) => {
              if (!tryPromoteDirect(winner)) {
                tryTunnelFallback();
              }
            });
          } else if (tunnelUrl.length > 0) {
            tryTunnelFallback();
          }
          return;
        }

        if (msgType === MsgType.RELAY_READY) {
          this.callbacks.onLog('服务器就绪，正在鉴权...');
          return;
        }

        if (msgType === MsgType.AUTH_CHALLENGE && !relayAuthStarted) {
          relayAuthStarted = true;
          const nonce = jsonStr(msg, 'nonce');
          const devId = jsonStr(msg, 'deviceId');
          const proof = computeChallengeProof(pin, nonce, devId);
          const resp: OutMsgAuthResp = { type: MsgType.AUTH_RESPONSE, proof };
          ws.send(JSON.stringify(resp)).catch(() => {});
          return;
        }

        if (msgType === MsgType.AUTH_PENDING && !this.activeWs) {
          clearConnectTimer();
          connectTimer = setTimeout(() => {
            fail(new Error('等待被控端确认超时'));
          }, 28000);
          this.callbacks.onStatus('connecting', jsonStr(msg, 'message', '等待被控端确认允许连接...'));
          return;
        }

        if (msgType === MsgType.AUTH_OK && !this.activeWs) {
          clearConnectTimer();
          settled = true;
          this.signalingWs = null;
          if (this.closed || expectedSeq !== this.connectSeq) {
            try {
              ws.close();
            } catch {
              // Ignore
            }
            resolve();
            return;
          }
          const vc = jsonAsObject(msg['videoCapabilities']);
          const info: AuthOkInfo = {
            deviceId: jsonStr(msg, 'deviceId'),
            deviceName: jsonStr(msg, 'deviceName'),
            platform: jsonStr(msg, 'platform', 'win32'),
            channel: 'relay',
            displays: parseDisplays(jsonArr(msg, 'displays')),
            permissions: parsePermissions(jsonAsObject(msg['permissions'])),
            inputAcknowledgements: jsonBool(msg, 'inputAcknowledgements', false),
            hevcSupported: vc !== null ? jsonBool(vc, 'hevc', false) : false,
            lanEndpoints: parseLanEndpoints(jsonArr(msg, 'lanEndpoints')),
            tunnelUrl: jsonStr(msg, 'tunnelUrl'),
            mac: jsonStr(msg, 'mac'),
          };
          this.activateWs(ws, 'relay', info);
          resolve();
          return;
        }

        if (msgType === MsgType.AUTH_ERROR && !this.activeWs) {
          fail(new Error(jsonStr(msg, 'error', '配对码错误')));
          return;
        }
      });

      ws.connect(relayWsUrl, (err: BusinessError, ok: boolean) => {
        if (err || !ok) {
          fail(new Error(err?.message || `无法连接服务器 ${relayWsUrl}`));
        }
      });
    });
  }

  private activateWs(ws: webSocket.WebSocket, kind: string, info: AuthOkInfo): void {
    this.activeWs = ws;
    this.channelKind = kind;
    this.inputAcknowledgements = info.inputAcknowledgements === true;
    clearTimeout(this.clickTimer);
    this.wasAuthenticated = true;
    this.reconnectAttempt = 0;
    this.lastRxMs = Date.now();
    if (this.reconnectTimer >= 0) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = -1;
    }

    try {
      ws.off('message');
      ws.off('close');
      ws.off('error');
    } catch {
      // Ignore if listener removal is unsupported
    }

    ws.on('message', (_err: BusinessError, value: string | ArrayBuffer) => {
      if (this.activeWs !== ws) return;
      this.lastRxMs = Date.now();
      if (typeof value === 'string') {
        const msg = parseJsonObject(value);
        if (msg) {
          this.handleControlMessage(msg);
        }
      } else {
        this.handleBinary(value);
      }
    });

    ws.on('close', () => {
      if (this.activeWs === ws && !this.closed) {
        this.handleUnexpectedDrop('连接已断开');
      }
    });

    ws.on('error', () => {
      if (this.activeWs === ws && !this.closed) {
        this.handleUnexpectedDrop('连接异常中断');
      }
    });

    this.startTelemetry();
    this.callbacks.onAuthenticated(info);
    this.callbacks.onStatus('connected', kind);
  }

  private handleUnexpectedDrop(reason: string): void {
    if (this.closed || !this.wasAuthenticated || !this.lastServerUrl) {
      this.callbacks.onStatus('disconnected', reason);
      return;
    }
    this.disconnect(false);
    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    if (this.closed || !this.lastServerUrl) return;
    if (this.reconnectAttempt >= 5) {
      this.wasAuthenticated = false;
      this.callbacks.onStatus('disconnected', '多次重连失败，请重新连接');
      return;
    }
    this.reconnectAttempt += 1;
    const delay = Math.min(8000, 1200 * this.reconnectAttempt);
    this.callbacks.onStatus('reconnecting', `连接波动，正在自动重连 (${this.reconnectAttempt}/5)...`);
    if (this.reconnectTimer >= 0) {
      clearTimeout(this.reconnectTimer);
    }
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = -1;
      if (this.closed) return;
      void this.tryReconnectOnce();
    }, delay);
  }

  private async tryReconnectOnce(): Promise<void> {
    if (this.closed) return;
    const mySeq = this.connectSeq;
    try {
      const wsUrl = toWsUrl(this.lastServerUrl);
      if (this.lastMode === 'direct') {
        const auth = await this.connectDirectWithFallback(
          wsUrl,
          this.lastPin,
          this.lastExtraEndpoints,
          this.lastFallbackUrl,
          true
        );
        if (this.closed || mySeq !== this.connectSeq) {
          try {
            auth.ws.close();
          } catch {
            // Ignore close failure
          }
          return;
        }
        this.activateWs(auth.ws, auth.kind, auth.info);
      } else {
        await this.connectViaRelay(wsUrl, this.lastDeviceId, this.lastPin, mySeq, this.lastRelaySecret, this.lastAccountToken);
      }
    } catch (err) {
      const msg = (err as Error)?.message || '';
      if (this.isAuthRejection(msg)) {
        this.wasAuthenticated = false;
        this.callbacks.onStatus('disconnected', msg);
        return;
      }
      if (!this.closed) {
        this.scheduleReconnect();
      }
    }
  }

  private startTelemetry(): void {
    this.stopTelemetry();
    this.lastRxMs = Date.now();
    this.sendPing();
    this.pingTimer = setInterval(() => {
      this.sendPing();
    }, 2000);

    this.statsTimer = setInterval(() => {
      if (this.activeWs && !this.closed && !this.inBackground && this.lastRxMs > 0 && Date.now() - this.lastRxMs > 12000) {
        this.callbacks.onLog('心跳超时 (12s 无数据)，准备重连...');
        this.handleUnexpectedDrop('连接心跳超时');
        return;
      }
      this.callbacks.onTelemetry({
        rttMs: this.rttMs,
        fps: this.framesInWindow,
        kbps: Math.round((this.bytesInWindow * 8) / 1000),
        channel: this.channelKind,
      });
      this.bytesInWindow = 0;
      this.framesInWindow = 0;
    }, 1000);
  }

  private stopTelemetry(): void {
    if (this.pingTimer >= 0) {
      clearInterval(this.pingTimer);
      this.pingTimer = -1;
    }
    if (this.statsTimer >= 0) {
      clearInterval(this.statsTimer);
      this.statsTimer = -1;
    }
    this.lastRxMs = 0;
  }

  private sendPing(): void {
    const now = Date.now();
    this.lastPingSentMs = now;
    const msg: OutMsgPing = {
      type: MsgType.PING,
      ts: now,
      rttMs: this.rttMs > 0 ? this.rttMs : undefined,
    };
    this.sendJson(msg);
  }

  sendJson(payload: Object): boolean {
    const ws = this.activeWs;
    if (!ws) return false;
    try {
      ws.send(JSON.stringify(payload)).catch(() => {});
      return true;
    } catch {
      return false;
    }
  }

  sendBinary(kind: number, meta: Object, payload: Uint8Array): boolean {
    const ws = this.activeWs;
    if (!ws) return false;
    try {
      const buf = encodeBinaryEnvelope(kind, JSON.stringify(meta), payload);
      ws.send(buf).catch(() => {});
      return true;
    } catch {
      return false;
    }
  }

  async sendBinaryAsync(kind: number, meta: Object, payload: Uint8Array): Promise<boolean> {
    const ws = this.activeWs;
    if (!ws) return false;
    try {
      const buf = encodeBinaryEnvelope(kind, JSON.stringify(meta), payload);
      await ws.send(buf);
      return this.activeWs === ws && !this.closed;
    } catch {
      return false;
    }
  }

  startScreen(displayId: number, preset: QualityPreset, opts?: StreamConfigOptions): void {
    this.hasEmittedFirstFrame = false;
    this.lastEmittedAspect = 0;
    this.lastCursorShapeId = -1;
    this.lastCursorX = -1;
    this.lastCursorY = -1;
    this.videoModeActive = false;
    const wantedCodec = opts?.codec;
    if (wantedCodec === 'hevc' || wantedCodec === 'jpeg' || wantedCodec === 'h264') {
      this.codecMode = wantedCodec;
    } else {
      this.codecMode = 'h264';
    }
    const resolvedMaxWidth = this.resolveMaxWidthFromOpts(preset, opts);
    const resolvedFps = opts?.fps && opts.fps > 0 ? opts.fps : preset.fps;
    const resolvedKbps = opts?.targetKbps && opts.targetKbps > 0 ? opts.targetKbps : preset.targetKbps;
    const resolvedBypass = opts?.bypassChannelCap !== undefined
      ? opts.bypassChannelCap
      : (preset.bypassChannelCap || resolvedFps > 30 || (opts?.targetKbps !== undefined && opts.targetKbps > 0) || (!preset.auto && (resolvedMaxWidth === 0 || resolvedMaxWidth >= 1920)));
    const resolvedIdle = this.codecMode === 'jpeg'
      ? (opts?.idleRefine !== undefined ? opts.idleRefine : preset.idleRefine)
      : false;
    const msg: OutMsgScreen = {
      type: MsgType.SCREEN_START,
      displayId,
      fps: resolvedFps,
      scale: preset.scale,
      quality: preset.quality,
      auto: preset.auto,
      allowDirty: true,
      maxWidth: resolvedMaxWidth,
      clientMaxWidth: opts?.clientMaxWidth,
      targetKbps: resolvedKbps,
      bypassChannelCap: resolvedBypass,
      singleFrame: true,
      separateCursor: true,
      codec: this.codecMode,
      idleRefine: resolvedIdle,
    };
    this.sendJson(msg);
  }

  configScreen(displayId: number, preset: QualityPreset, opts?: StreamConfigOptions): void {
    if (opts?.codec === 'hevc' || opts?.codec === 'jpeg' || opts?.codec === 'h264') {
      this.codecMode = opts.codec;
    }
    const resolvedMaxWidth = this.resolveMaxWidthFromOpts(preset, opts);
    const resolvedFps = opts?.fps && opts.fps > 0 ? opts.fps : preset.fps;
    const resolvedKbps = opts?.targetKbps && opts.targetKbps > 0 ? opts.targetKbps : preset.targetKbps;
    const resolvedBypass = opts?.bypassChannelCap !== undefined
      ? opts.bypassChannelCap
      : (preset.bypassChannelCap || resolvedFps > 30 || (opts?.targetKbps !== undefined && opts.targetKbps > 0) || (!preset.auto && (resolvedMaxWidth === 0 || resolvedMaxWidth >= 1920)));
    const resolvedIdle = this.codecMode === 'jpeg'
      ? (opts?.idleRefine !== undefined ? opts.idleRefine : preset.idleRefine)
      : false;
    const msg: OutMsgScreen = {
      type: MsgType.SCREEN_CONFIG,
      displayId,
      fps: resolvedFps,
      scale: preset.scale,
      quality: preset.quality,
      auto: preset.auto,
      allowDirty: true,
      maxWidth: resolvedMaxWidth,
      clientMaxWidth: opts?.clientMaxWidth,
      targetKbps: resolvedKbps,
      bypassChannelCap: resolvedBypass,
      forceKey: opts?.forceKey,
      singleFrame: true,
      separateCursor: true,
      codec: this.codecMode,
      idleRefine: resolvedIdle,
    };
    this.sendJson(msg);
  }

  private opusHeadAb: ArrayBuffer | undefined = undefined;

  startAudio(): void {
    // Advertise Opus only on high-latency links. The Opus path decodes one frame
    // at a time with up to two 15 ms waits inside a serialized call, which cannot
    // keep up with a 20 ms frame stream and shows up as stuttering. On LAN /
    // tailnet the host sends lossless pcm16 instead, which costs no decode at all.
    // A Cloudflare tunnel is still an internet hop, so only the true low-latency
    // channels skip Opus.
    const lowLatency = this.channelKind === 'lan' || this.channelKind === 'tailscale';
    const opusOk = lowLatency ? false : TsnetClient.opusInit(48000, 2);
    const msg: OutMsgAudioStart = {
      type: MsgType.AUDIO_START,
      codec: opusOk ? 'opus' : 'ima_adpcm',
    };
    this.sendJson(msg);
  }

  stopAudio(): void {
    TsnetClient.opusDestroy();
    this.opusHeadAb = undefined;
    this.lastOpusHeadStr = '';
    const msg: OutMsgSimple = { type: MsgType.AUDIO_STOP };
    this.sendJson(msg);
  }

  setPrivacy(enabled: boolean): void {
    const msg: OutMsgPrivacy = { type: MsgType.PRIVACY_SET, enabled };
    this.sendJson(msg);
  }

  sendWakeLan(mac: string, broadcast: string = '255.255.255.255'): boolean {
    const clean = mac.trim().toUpperCase();
    if (clean.length === 0) return false;
    const msg: OutMsgWakeLan = { type: MsgType.WAKE_LAN, mac: clean, broadcast };
    return this.sendJson(msg);
  }

  sendKey(action: string, vk: number): void {
    const msg: OutMsgKey = { type: MsgType.INPUT_KEY, action, vk };
    this.sendJson(msg);
  }

  sendMouse(action: string, x: number, y: number, button: string = 'left', delta: number = 0): void {
    const msg: OutMsgMouse = {
      type: MsgType.INPUT_MOUSE,
      action,
      x,
      y,
      button,
      delta,
    };
    if (action !== 'click') {
      this.sendJson(msg);
      return;
    }
    const ws = this.activeWs;
    if (!ws) return;
    clearTimeout(this.clickTimer);
    if (this.inputAcknowledgements) msg.inputId = ++this.clickSequence;
    ws.send(JSON.stringify(msg)).catch(() => {
      if (this.activeWs !== ws) return;
      if (msg.inputId === undefined || msg.inputId === this.clickSequence) {
        clearTimeout(this.clickTimer);
        this.callbacks.onInputError?.('点击发送失败，请检查连接');
      }
    });
    if (this.inputAcknowledgements) {
      this.clickTimer = setTimeout(() => {
        if (this.activeWs === ws) this.callbacks.onInputError?.('电脑未在 3 秒内确认点击');
      }, 3000);
    }
  }

  sendMouseWheel(delta: number): void {
    const msg: OutMsgWheel = {
      type: MsgType.INPUT_MOUSE,
      action: 'wheel',
      delta,
    };
    this.sendJson(msg);
  }

  sendHotkey(vk: number, ctrl: boolean, alt: boolean, shift: boolean, meta: boolean): void {
    const msg: OutMsgHotkey = {
      type: MsgType.INPUT_HOTKEY,
      vk,
      ctrl,
      alt,
      shift,
      meta,
    };
    this.sendJson(msg);
  }

  sendText(text: string): void {
    if (!text) return;
    const msg: OutMsgText = {
      type: MsgType.INPUT_TEXT,
      text,
    };
    this.sendJson(msg);
  }

  openPty(id: string, shell: string, cols: number, rows: number): void {
    this.ptyDecoder = createUtf8StreamDecoder();
    const msg: OutMsgPtyOpen = {
      type: MsgType.PTY_OPEN,
      id,
      shell,
      cols,
      rows,
    };
    this.sendJson(msg);
  }

  sendPtyInput(id: string, data: string): void {
    const msg: OutMsgPtyInput = {
      type: MsgType.PTY_INPUT,
      id,
      data,
    };
    this.sendJson(msg);
  }

  closePty(id: string): void {
    const msg: OutMsgPtyClose = {
      type: MsgType.PTY_CLOSE,
      id,
    };
    this.sendJson(msg);
  }

  requestFsRoots(): void {
    const msg: OutMsgFsReq = { type: MsgType.FS_ROOTS, reqId: `r-${Date.now()}` };
    this.sendJson(msg);
  }

  requestFsList(dirPath: string): void {
    const msg: OutMsgFsReq = { type: MsgType.FS_LIST, reqId: `l-${Date.now()}`, path: dirPath };
    this.sendJson(msg);
  }

  requestFsMkdir(dirPath: string): void {
    const msg: OutMsgFsReq = { type: MsgType.FS_MKDIR, reqId: `m-${Date.now()}`, path: dirPath };
    this.sendJson(msg);
  }

  requestFsRename(oldPath: string, newPath: string): void {
    const msg: OutMsgFsRename = { type: MsgType.FS_RENAME, reqId: `rn-${Date.now()}`, oldPath, newPath };
    this.sendJson(msg);
  }

  requestFsDelete(targetPath: string): void {
    const msg: OutMsgFsReq = { type: MsgType.FS_DELETE, reqId: `del-${Date.now()}`, path: targetPath };
    this.sendJson(msg);
  }

  requestFsReadText(filePath: string): void {
    const msg: OutMsgFsReq = { type: MsgType.FS_READ_TEXT, reqId: `rd-${Date.now()}`, path: filePath };
    this.sendJson(msg);
  }

  requestFsWriteText(filePath: string, content: string): void {
    const msg: OutMsgFsWrite = { type: MsgType.FS_WRITE_TEXT, reqId: `wr-${Date.now()}`, path: filePath, content };
    this.sendJson(msg);
  }

  requestFsDownload(filePath: string): void {
    const msg: OutMsgFsDownload = {
      type: MsgType.FS_DOWNLOAD,
      reqId: `dl-${Date.now()}`,
      transferId: `dl-${Date.now()}`,
      path: filePath,
    };
    this.sendJson(msg);
  }

  requestFsZipDownload(paths: string[]): void {
    const msg: OutMsgFsZip = {
      type: MsgType.FS_ZIP_DOWNLOAD,
      reqId: `zip-${Date.now()}`,
      transferId: `zip-${Date.now()}`,
      paths: paths,
    };
    this.sendJson(msg);
  }

  /** Ask the host for a fresh full frame (used when the canvas lost its baseline). */
  refreshFullFrame(): void {
    const off: OutMsgAllowDirty = { type: MsgType.SCREEN_CONFIG, allowDirty: false };
    this.sendJson(off);
    setTimeout(() => {
      const on: OutMsgAllowDirty = { type: MsgType.SCREEN_CONFIG, allowDirty: true };
      this.sendJson(on);
    }, 150);
  }

  requestKeyFrame(): void {
    if (this.codecMode === 'h264' || this.codecMode === 'hevc') {
      const msg: OutMsgForceKey = { type: MsgType.SCREEN_CONFIG, forceKey: true };
      this.sendJson(msg);
    } else {
      this.refreshFullFrame();
    }
  }

  setRoi(x: number, y: number, w: number, h: number): void {
    const msg: OutMsgRoi = {
      type: MsgType.SCREEN_CONFIG,
      roi: { x: x, y: y, w: w, h: h },
    };
    this.sendJson(msg);
  }

  clearRoi(): void {
    const msg: OutMsgRoiClear = { type: MsgType.SCREEN_CONFIG, roi: null };
    this.sendJson(msg);
  }

  setHiRes(enabled: boolean): void {
    const msg: OutMsgHiRes = {
      type: MsgType.SCREEN_CONFIG,
      hiRes: enabled,
    };
    this.sendJson(msg);
  }

  setClipboardWatch(enabled: boolean): void {
    const msg: OutMsgClipboardWatch = {
      type: MsgType.CLIPBOARD_WATCH,
      enabled: enabled,
    };
    this.sendJson(msg);
  }

  requestClipboard(): void {
    const msg: OutMsgSimple = { type: MsgType.CLIPBOARD_GET };
    this.sendJson(msg);
  }

  sendChat(text: string, sender: string = '鸿蒙端'): string {
    const clean = text.trim();
    if (!clean) return '';
    const id = `hm-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const msg: OutMsgChatSend = {
      type: MsgType.CHAT_SEND,
      id,
      sender,
      text: clean,
      ts: Date.now(),
    };
    this.sendJson(msg);
    return id;
  }

  private handleControlMessage(msg: Record<string, Object>): void {
    const t = jsonStr(msg, 'type');
    if (t === MsgType.PONG) {
      const ts = jsonNum(msg, 'ts', 0);
      if (ts > 0) {
        this.rttMs = Math.max(1, Date.now() - ts);
      } else if (this.lastPingSentMs > 0) {
        this.rttMs = Math.max(1, Date.now() - this.lastPingSentMs);
      }
      return;
    }

    if (t === 'input_result') {
      if (jsonNum(msg, 'inputId', -1) === this.clickSequence) {
        clearTimeout(this.clickTimer);
        if (!jsonBool(msg, 'ok', false)) {
          const error = jsonStr(msg, 'error');
          this.callbacks.onInputError?.(error === 'control_disabled' ? '电脑已关闭远程键鼠控制' : `电脑点击失败：${error}`);
        }
      }
      return;
    }

    if (t === MsgType.DISPLAYS_INFO) {
      const updated = parseDisplays(jsonArr(msg, 'displays'));
      if (updated.length > 0) {
        this.callbacks.onDisplaysUpdate?.(updated);
      }
      return;
    }

    if (t === MsgType.DISPLAY_MODE) {
      this.callbacks.onDisplayModeResult?.(
        jsonBool(msg, 'ok', false),
        jsonNum(msg, 'width', 0),
        jsonNum(msg, 'height', 0),
        jsonBool(msg, 'restored', false),
        jsonStr(msg, 'error')
      );
      return;
    }

    if (t === MsgType.SCREEN_CONFIG) {
      const codec = jsonStr(msg, 'codec');
      if (codec === 'jpeg') {
        this.codecMode = 'jpeg';
        if (this.videoModeActive) {
          this.videoModeActive = false;
          this.callbacks.onVideoModeChange?.(false, 0);
        }
      } else if (codec === 'hevc') {
        this.codecMode = 'hevc';
      } else if (codec === 'h264') {
        this.codecMode = 'h264';
      }
      const ss = jsonAsObject(msg['streamState'] as Object);
      if (ss) {
        this.callbacks.onStreamState?.({
          encoder: jsonStr(ss, 'encoder'),
          width: jsonNum(ss, 'width', 0),
          height: jsonNum(ss, 'height', 0),
          fps: jsonNum(ss, 'fps', 0),
          kbps: jsonNum(ss, 'kbps', 0),
          codec: jsonStr(ss, 'codec', this.codecMode),
          chroma444: jsonBool(ss, 'chroma444', false),
        });
      }
      return;
    }

    if (t === MsgType.CHAT_MESSAGE) {
      this.callbacks.onChatMessage?.({
        id: jsonStr(msg, 'id', `chat-${Date.now()}`),
        sender: jsonStr(msg, 'sender', '对方'),
        text: jsonStr(msg, 'text'),
        mine: jsonStr(msg, 'from') !== 'host',
        ts: jsonNum(msg, 'ts', Date.now()),
      });
      return;
    }

    if (t === MsgType.CLIPBOARD_DATA) {
      if (jsonBool(msg, 'watch', false)) {
        return; // ack of the watch toggle
      }
      this.callbacks.onClipboardData(
        jsonStr(msg, 'text'),
        jsonStr(msg, 'imageBase64'),
        jsonBool(msg, 'auto', false)
      );
      return;
    }

    if (t === MsgType.PTY_OPENED) {
      this.callbacks.onPtyOpened(jsonStr(msg, 'id'), jsonStr(msg, 'mode', 'pty'));
      return;
    }

    if (t === MsgType.PTY_EXIT) {
      this.callbacks.onPtyExit(jsonStr(msg, 'id'), jsonNum(msg, 'code', 0));
      return;
    }

    if (t === MsgType.FS_ERROR) {
      const errMsg = jsonStr(msg, 'error', '文件操作失败');
      const reqId = jsonStr(msg, 'reqId');
      const transferId = jsonStr(msg, 'transferId');
      if (reqId.length > 0 || transferId.length > 0) {
        this.uploadAckWaiters.forEach((waiter, tid) => {
          if ((reqId.length > 0 && waiter.reqId === reqId) || (transferId.length > 0 && tid === transferId)) {
            clearTimeout(waiter.timer);
            this.uploadAckWaiters.delete(tid);
            waiter.reject(new Error(errMsg));
          }
        });
        this.uploadDoneWaiters.forEach((waiter, tid) => {
          if (transferId.length > 0 && tid === transferId) {
            clearTimeout(waiter.timer);
            this.uploadDoneWaiters.delete(tid);
            waiter.reject(new Error(errMsg));
          }
        });
      }
      this.callbacks.onFsError(errMsg);
      return;
    }

    if (t === MsgType.FS_RESULT) {
      const op = jsonStr(msg, 'op');
      if (op === 'roots') {
        const rawRoots = jsonArr(msg, 'roots');
        const roots: FileRoot[] = [];
        for (let i = 0; i < rawRoots.length; i++) {
          const r = jsonAsObject(rawRoots[i]);
          if (!r) continue;
          roots.push({ name: jsonStr(r, 'name'), path: jsonStr(r, 'path') });
        }
        this.callbacks.onFsRoots(roots);
      } else if (op === 'list') {
        const rawItems = jsonArr(msg, 'items');
        const items: FileItem[] = [];
        for (let i = 0; i < rawItems.length; i++) {
          const it = jsonAsObject(rawItems[i]);
          if (!it) continue;
          items.push({
            name: jsonStr(it, 'name'),
            path: jsonStr(it, 'path'),
            isDir: jsonBool(it, 'isDir', false),
            size: jsonNum(it, 'size', 0),
            mtimeMs: jsonNum(it, 'mtimeMs', 0),
          });
        }
        this.callbacks.onFsList(jsonStr(msg, 'path'), jsonStr(msg, 'parent'), items);
      } else if (op === 'read_text') {
        this.callbacks.onFsReadText(
          jsonStr(msg, 'path'),
          jsonStr(msg, 'content'),
          jsonBool(msg, 'truncated', false)
        );
      } else if (op === 'upload_ack') {
        const tid = jsonStr(msg, 'transferId');
        const waiter = this.uploadAckWaiters.get(tid);
        if (waiter) {
          clearTimeout(waiter.timer);
          this.uploadAckWaiters.delete(tid);
          if (jsonBool(msg, 'ok', true)) {
            waiter.resolve();
          } else {
            waiter.reject(new Error(jsonStr(msg, 'error', '主机拒绝上传')));
          }
        }
        return;
      } else if (op === 'upload_done') {
        const tid = jsonStr(msg, 'transferId');
        const ok = jsonBool(msg, 'ok', true);
        const doneWaiter = tid.length > 0 ? this.uploadDoneWaiters.get(tid) : undefined;
        if (doneWaiter) {
          clearTimeout(doneWaiter.timer);
          this.uploadDoneWaiters.delete(tid);
          if (ok) {
            doneWaiter.resolve();
          } else {
            doneWaiter.reject(new Error(jsonStr(msg, 'error', '上传写入失败')));
          }
        }
        if (!ok) {
          this.callbacks.onFsError(jsonStr(msg, 'error', '上传写入失败'));
        } else {
          this.callbacks.onFsActionDone(op, jsonStr(msg, 'path'));
        }
      } else {
        this.callbacks.onFsActionDone(op, jsonStr(msg, 'path'));
      }
    }
  }

  private handleBinary(raw: ArrayBuffer): void {
    this.bytesInWindow += raw.byteLength;
    const env = decodeBinaryEnvelope(raw);
    if (!env) return;

    if (env.kind === FrameKind.SCREEN) {
      this.framesInWindow += 1;
      const cx = jsonNum(env.meta, 'cursorX', 0.5);
      const cy = jsonNum(env.meta, 'cursorY', 0.5);
      const fw = jsonNum(env.meta, 'width', 0);
      const fh = jsonNum(env.meta, 'height', 0);
      const fullW = jsonNum(env.meta, 'fullWidth', 0);
      const fullH = jsonNum(env.meta, 'fullHeight', 0);
      const aspect = fullW > 0 && fullH > 0
        ? fullW / fullH
        : (fw > 0 && fh > 0 ? fw / fh : 16 / 9);
      const shapeRaw = jsonAsObject(env.meta['cursorShape']);
      if (shapeRaw !== null) {
        const sid = jsonNum(shapeRaw, 'id', 0);
        const png = jsonStr(shapeRaw, 'png', '');
        if (png.length > 0 && sid !== this.lastCursorShapeId) {
          this.lastCursorShapeId = sid;
          const shape: CursorShapeInfo = {
            id: sid,
            w: jsonNum(shapeRaw, 'w', 32),
            h: jsonNum(shapeRaw, 'h', 32),
            hx: jsonNum(shapeRaw, 'hx', 0),
            hy: jsonNum(shapeRaw, 'hy', 0),
            png,
          };
          this.callbacks.onCursorShape?.(shape);
        }
      }
      if (jsonBool(env.meta, 'video', false) || env.payload.byteLength === 0) {
        const aspectChanged = aspect > 0 && Math.abs(aspect - this.lastEmittedAspect) > 0.005;
        const cursorMoved = Math.abs(cx - this.lastCursorX) > 0.0005 || Math.abs(cy - this.lastCursorY) > 0.0005;
        if (aspectChanged || cursorMoved) {
          if (aspectChanged) {
            this.lastEmittedAspect = aspect;
          }
          this.lastCursorX = cx;
          this.lastCursorY = cy;
          this.callbacks.onVideoGeometry?.(cx, cy, aspect);
        }
        return;
      }
      this.lastCursorX = cx;
      this.lastCursorY = cy;
      let dirtyX = 0;
      let dirtyY = 0;
      let dirtyW = 0;
      let dirtyH = 0;
      const dirtyRaw = env.meta['dirty'];
      if (dirtyRaw !== undefined && dirtyRaw !== null) {
        const dm = dirtyRaw as Record<string, number>;
        dirtyX = Number(dm['x']) || 0;
        dirtyY = Number(dm['y']) || 0;
        dirtyW = Number(dm['w']) || 0;
        dirtyH = Number(dm['h']) || 0;
      }
      let rx = 0;
      let ry = 0;
      let rw = 0;
      let rh = 0;
      const roiRaw = env.meta['roi'];
      if (roiRaw !== undefined && roiRaw !== null) {
        const rm = roiRaw as Record<string, number>;
        rx = Number(rm['x']) || 0;
        ry = Number(rm['y']) || 0;
        rw = Number(rm['w']) || 0;
        rh = Number(rm['h']) || 0;
      }
      let echoX = -1;
      let echoY = -1;
      const echoRaw = env.meta['echo'];
      if (echoRaw !== undefined && echoRaw !== null) {
        const em = echoRaw as Record<string, number>;
        echoX = Number(em['x']);
        echoY = Number(em['y']);
      }
      const frameMeta: ScreenFrameMeta = {
        width: fw,
        height: fh,
        dirtyX: dirtyX,
        dirtyY: dirtyY,
        dirtyW: dirtyW,
        dirtyH: dirtyH,
        hasDirty: dirtyW > 0 && dirtyH > 0,
        echoX: echoX,
        echoY: echoY,
        hasRoi: rw > 0.01 && rh > 0.01,
        roiX: rx,
        roiY: ry,
        roiW: rw,
        roiH: rh,
        fullWidth: fullW > 0 ? fullW : undefined,
        fullHeight: fullH > 0 ? fullH : undefined,
      };
      const copy = new Uint8Array(env.payload);
      const jpegBuf: ArrayBuffer = copy.buffer as ArrayBuffer;
      this.queueDecodeFrame(jpegBuf, cx, cy, aspect, frameMeta);
      return;
    }

    if (env.kind === FrameKind.VIDEO) {
      this.framesInWindow += 1;
      const vw = jsonNum(env.meta, 'width', 0);
      const vh = jsonNum(env.meta, 'height', 0);
      const vFullW = jsonNum(env.meta, 'fullWidth', 0);
      const vFullH = jsonNum(env.meta, 'fullHeight', 0);
      const vKey = jsonBool(env.meta, 'key', false);
      const vTs = jsonNum(env.meta, 'ts', 0);
      const aspect = vFullW > 0 && vFullH > 0
        ? vFullW / vFullH
        : (vw > 0 && vh > 0 ? vw / vh : 16 / 9);
      if (!this.videoModeActive || (aspect > 0 && Math.abs(aspect - this.lastEmittedAspect) > 0.005)) {
        this.videoModeActive = true;
        this.lastEmittedAspect = aspect;
        this.callbacks.onVideoModeChange?.(true, aspect);
      }
      if (env.payload.byteLength > 0 && this.videoFrameListener) {
        const copy = new Uint8Array(env.payload);
        const ab: ArrayBuffer = copy.buffer as ArrayBuffer;
        let rx = 0;
        let ry = 0;
        let rw = 0;
        let rh = 0;
        const roiRaw = env.meta['roi'];
        if (roiRaw !== undefined && roiRaw !== null) {
          const rm = roiRaw as Record<string, number>;
          rx = Number(rm['x']) || 0;
          ry = Number(rm['y']) || 0;
          rw = Number(rm['w']) || 0;
          rh = Number(rm['h']) || 0;
        }
        const vCodec = jsonStr(env.meta, 'codec', 'h264');
        const vMeta: VideoFrameMeta = {
          width: vw,
          height: vh,
          key: vKey,
          ts: vTs,
          roiX: rx,
          roiY: ry,
          roiW: rw,
          roiH: rh,
          fullWidth: vFullW > 0 ? vFullW : undefined,
          fullHeight: vFullH > 0 ? vFullH : undefined,
          codec: vCodec,
        };
        this.videoFrameListener(ab, vMeta);
      }
      return;
    }

    if (env.kind === FrameKind.AUDIO) {
      const sr = jsonNum(env.meta, 'sampleRate', 48000);
      const ch = jsonNum(env.meta, 'channels', 2);
      const codec = jsonStr(env.meta, 'codec', 'pcm16');
      let pcm = env.payload;
      if (codec === 'opus') {
        const headStr = jsonStr(env.meta, 'head', '');
        if (headStr.length > 0 && headStr !== this.lastOpusHeadStr) {
          const headBytes = base64ToBytes(headStr);
          if (headBytes.byteLength >= 19) {
            const hab = new ArrayBuffer(headBytes.byteLength);
            new Uint8Array(hab).set(headBytes);
            this.opusHeadAb = hab;
            this.lastOpusHeadStr = headStr;
            TsnetClient.opusInit(sr, ch, hab);
          }
        }
        if (env.payload.byteLength === 0) {
          return;
        }
        const pktAb = new ArrayBuffer(env.payload.byteLength);
        new Uint8Array(pktAb).set(env.payload);
        pcm = TsnetClient.opusDecode(pktAb, sr, ch, this.opusHeadAb);
      } else if (codec === 'ima_adpcm') {
        const defaultFrames = ch === 1
          ? (env.payload.byteLength >= 4 ? 1 + (env.payload.byteLength - 4) * 2 : 0)
          : Math.max(0, env.payload.byteLength - 7);
        const frames = jsonNum(env.meta, 'frames', defaultFrames);
        pcm = decodeImaAdpcmToPcmBytes(env.payload, ch, frames);
      }
      if (pcm.byteLength > 0) {
        this.callbacks.onAudioFrame(sr, ch, pcm);
      }
      return;
    }

    if (env.kind === FrameKind.PTY_OUT) {
      const id = jsonStr(env.meta, 'id');
      const text = this.ptyDecoder.decodeToString(env.payload, { stream: true });
      this.callbacks.onPtyOutput(id, text);
      return;
    }

    if (env.kind === FrameKind.FILE_DOWN) {
      const transferId = jsonStr(env.meta, 'transferId');
      const fileName = jsonStr(env.meta, 'fileName', 'download.bin');
      const done = jsonBool(env.meta, 'done', false);
      let rec = this.downloads.get(transferId);
      if (!rec) {
        let tempPath = '';
        let f: fileIo.File | null = null;
        if (this.downloadCacheDir.length > 0 && this.callbacks.onFsDownloadFileReady) {
          try {
            const safeTid = transferId.replace(/[^a-zA-Z0-9_-]/g, '_');
            tempPath = `${this.downloadCacheDir}/rd_dl_${safeTid}_${Date.now()}.tmp`;
            f = fileIo.openSync(tempPath, fileIo.OpenMode.READ_WRITE | fileIo.OpenMode.CREATE | fileIo.OpenMode.TRUNC);
          } catch {
            tempPath = '';
            f = null;
          }
        }
        rec = { fileName, chunks: [], totalBytes: 0, tempPath, file: f };
        this.downloads.set(transferId, rec);
      }
      if (env.payload.byteLength > 0) {
        if (rec.file !== null) {
          try {
            const chunkBuf = env.payload.buffer.slice(env.payload.byteOffset, env.payload.byteOffset + env.payload.byteLength);
            fileIo.writeSync(rec.file.fd, chunkBuf);
            rec.totalBytes += env.payload.byteLength;
          } catch {
            try {
              fileIo.closeSync(rec.file);
            } catch {
              // Ignore
            }
            rec.file = null;
            if (rec.tempPath.length > 0) {
              try {
                fileIo.unlinkSync(rec.tempPath);
              } catch {
                // Ignore
              }
              rec.tempPath = '';
            }
            this.downloads.delete(transferId);
            this.callbacks.onFsError('写入下载缓存文件失败');
            return;
          }
        } else {
          const copy = env.payload.slice();
          rec.chunks.push(copy);
          rec.totalBytes += copy.byteLength;
        }
      }
      if (done) {
        this.downloads.delete(transferId);
        if (rec.file !== null && rec.tempPath.length > 0 && this.callbacks.onFsDownloadFileReady) {
          try {
            fileIo.closeSync(rec.file);
          } catch {
            // Ignore
          }
          rec.file = null;
          this.callbacks.onFsDownloadFileReady(rec.fileName, rec.tempPath, rec.totalBytes);
          return;
        }
        const merged = new Uint8Array(rec.totalBytes);
        let offset = 0;
        for (let i = 0; i < rec.chunks.length; i++) {
          merged.set(rec.chunks[i], offset);
          offset += rec.chunks[i].byteLength;
        }
        this.callbacks.onFsDownloadReady(rec.fileName, merged);
      }
    }
  }

  private queueDecodeFrame(jpegBuf: ArrayBuffer, cx: number, cy: number, aspect: number, meta: ScreenFrameMeta): void {
    const item: PendingScreenFrame = { jpegBuf, cx, cy, aspect, meta };
    if (!meta.hasDirty) {
      // A full frame supersedes any older queued full/dirty frames.
      this.pendingFrames = [item];
    } else if (this.pendingFrames.length >= 24) {
      // Decoder fell behind a dirty-rect burst: drop backlog and request a clean full frame.
      this.pendingFrames = [];
      const now = Date.now();
      if (now - this.lastResyncAt > 1800) {
        this.lastResyncAt = now;
        this.refreshFullFrame();
      }
    } else {
      this.pendingFrames.push(item);
    }
    if (!this.decodingFrame) {
      void this.flushFrameQueue();
    }
  }

  private async flushFrameQueue(): Promise<void> {
    this.decodingFrame = true;
    try {
      while (this.pendingFrames.length > 0 && !this.closed) {
        const next = this.pendingFrames.shift();
        if (!next) continue;

        try {
          const src = image.createImageSource(next.jpegBuf);
          const pm = await src.createPixelMap();
          await src.release();
          if (this.closed) {
            await pm.release();
            break;
          }
          const needLayoutUpdate =
            !this.hasEmittedFirstFrame ||
            this.directFrameListener === null ||
            (next.aspect > 0 && Math.abs(next.aspect - this.lastEmittedAspect) > 0.005) ||
            next.meta.echoX >= 0;

          if (needLayoutUpdate) {
            const oldPinned = this.pinnedPixelMap;
            this.pinnedPixelMap = pm;
            this.hasEmittedFirstFrame = true;
            if (next.aspect > 0) {
              this.lastEmittedAspect = next.aspect;
            }
            this.callbacks.onScreenPixelMap(pm, next.cx, next.cy, next.aspect, next.meta);
            if (oldPinned) {
              await oldPinned.release();
            }
          } else {
            const toRelease = this.retiredPixelMap;
            this.retiredPixelMap = this.currentPixelMap;
            this.currentPixelMap = pm;
            if (this.directFrameListener) {
              this.directFrameListener(pm, next.meta);
            }
            if (toRelease) {
              await toRelease.release();
            }
          }
        } catch {
          // Drop malformed JPEG frame
        }
      }
    } finally {
      this.decodingFrame = false;
    }
  }

  disconnect(userInitiated: boolean = true): void {
    this.connectSeq += 1;
    clearTimeout(this.clickTimer);
    if (userInitiated) {
      this.closed = true;
      this.wasAuthenticated = false;
      if (this.reconnectTimer >= 0) {
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = -1;
      }
    }
    this.uploadAckWaiters.forEach((waiter) => {
      clearTimeout(waiter.timer);
      waiter.reject(new Error('连接已关闭'));
    });
    this.uploadAckWaiters.clear();
    this.uploadDoneWaiters.forEach((waiter) => {
      clearTimeout(waiter.timer);
      waiter.reject(new Error('连接已关闭'));
    });
    this.uploadDoneWaiters.clear();
    this.ptyDecoder = createUtf8StreamDecoder();
    TsnetClient.opusDestroy();
    this.opusHeadAb = undefined;
    this.lastOpusHeadStr = '';
    this.stopTelemetry();
    if (this.activeWs) {
      try {
        this.activeWs.close();
      } catch {
        // Ignore
      }
      this.activeWs = null;
    }
    if (this.signalingWs) {
      try {
        this.signalingWs.close();
      } catch {
        // Ignore
      }
      this.signalingWs = null;
    }
    const hadVideo = this.videoModeActive;
    this.pendingFrames = [];
    this.hasEmittedFirstFrame = false;
    this.videoModeActive = false;
    if (hadVideo) {
      this.callbacks.onVideoModeChange?.(false, 0);
    }
    this.lastEmittedAspect = 0;
    this.lastCursorShapeId = -1;
    this.lastCursorX = -1;
    this.lastCursorY = -1;
    this.callbacks.onPixelMapClear?.();
    if (this.pinnedPixelMap) {
      this.pinnedPixelMap.release().catch(() => {});
      this.pinnedPixelMap = null;
    }
    if (this.currentPixelMap) {
      this.currentPixelMap.release().catch(() => {});
      this.currentPixelMap = null;
    }
    if (this.retiredPixelMap) {
      this.retiredPixelMap.release().catch(() => {});
      this.retiredPixelMap = null;
    }
    this.downloads.forEach((rec) => {
      if (rec.file !== null) {
        try {
          fileIo.closeSync(rec.file);
        } catch {
          // Ignore
        }
        rec.file = null;
      }
      if (rec.tempPath.length > 0) {
        try {
          fileIo.unlinkSync(rec.tempPath);
        } catch {
          // Ignore
        }
      }
    });
    this.downloads.clear();
    if (userInitiated) {
      this.callbacks.onStatus('idle', '');
    }
  }
}

export function getPresetByKey(key: string): QualityPreset {
  const target = key === 'balanced' ? 'hd' : key;
  for (let i = 0; i < QUALITY_PRESETS.length; i++) {
    if (QUALITY_PRESETS[i].key === target) {
      return QUALITY_PRESETS[i];
    }
  }
  return QUALITY_PRESETS[0];
}
