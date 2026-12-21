import tsnetBridge from 'libremotedeck_ts.so';
import { display } from '@kit.ArkUI';
import { preferences } from '@kit.ArkData';
import { Want, common, wantAgent } from '@kit.AbilityKit';
import { backgroundTaskManager } from '@kit.BackgroundTasksKit';
import { http } from '@kit.NetworkKit';
import { deviceInfo, pasteboard } from '@kit.BasicServicesKit';
import { picker, fileIo } from '@kit.CoreFileKit';
import { image } from '@kit.ImageKit';
import { hilog } from '@kit.PerformanceAnalysisKit';
import { IS_AGC_RELEASE } from '../protocol/AppChannel';
import {
  AuthOkInfo,
  BITRATE_PRESETS,
  BitratePreset,
  ChatMessageItem,
  DEFAULT_SERVER,
  DisplayInfo,
  DisplayModeOption,
  FPS_PRESETS,
  FileItem,
  FileRoot,
  LanEndpoint,
  MsgType,
  OutMsgClipboardSet,
  OutMsgSimple,
  QUALITY_PRESETS,
  QualityPreset,
  RESOLUTION_PRESETS,
  RecentDeviceItem,
  RemoteDeviceInfo,
  ResolutionPreset,
  SCENE_PRESETS,
  ScenePreset,
  StreamConfigOptions,
  StreamStateInfo,
  TelemetryInfo,
  base64ToBytes,
  generateSecurePin,
  parseConnectUrl,
  formatNetworkError,
  toHttpBase,
  toWsUrl,
} from '../protocol/Protocol';
import {
  PRIVACY_POLICY_TEXT,
  PRIVACY_POLICY_TITLE,
  TERMS_OF_SERVICE_TEXT,
  TERMS_OF_SERVICE_TITLE,
} from '../protocol/LegalDocs';
import { RemoteClient, getPresetByKey } from '../protocol/RemoteClient';
import { TsnetClient, TsnetStatus, emptyTsnetStatus } from '../protocol/TsnetClient';
import { HarmonyUpdateInfo, checkHarmonyUpdate, getCachedDefaultServer } from '../protocol/Updater';
import { CursorShapeInfo, PhoneShareStatus, ScreenFrameMeta, emptyPhoneShareStatus, parsePhoneShareStatus } from '../protocol/Protocol';
import { HarmonyAudioPlayer } from '../protocol/AudioPlayer';
import { RecentStore } from '../storage/RecentStore';
import { WindowController } from '../entryability/EntryAbility';
import { ConnectPane } from '../components/ConnectPane';
import { ScreenPane } from '../components/ScreenPane';
import { TerminalPane, stripAnsiChunk } from '../components/TerminalPane';
import { FilePane } from '../components/FilePane';
import { ThemeColors, getTheme } from '../theme/Theme';

interface AccountDeviceHeartbeatBody {
  deviceId: string;
  name: string;
  platform: string;
  kind: string;
}

interface AccountDeviceHeartbeatHeader {
  'Content-Type': string;
  Authorization: string;
}

interface IndexErrorLike {
  message?: string;
  code?: number;
}

@Entry
@Component
struct Index {
  @StorageLink('pendingDeepLinkMode') pendingMode: string = '';
  @StorageLink('pendingDeepLinkServer') pendingServer: string = '';
  @StorageLink('pendingDeepLinkDeviceId') pendingDeviceId: string = '';
  @StorageLink('pendingDeepLinkPin') pendingPin: string = '';
  @StorageLink('pendingDeepLinkTick') @Watch('applyPendingDeepLink') pendingDeepLinkTick: number = 0;

  @State layoutOverride: string = 'auto'; // 'auto' | 'phone' | 'tablet' | 'desktop'
  @State detectedTier: string = 'phone';
  @State isLandscape: boolean = false;
  @State orientationMode: string = 'auto'; // 'auto' | 'landscape' | 'portrait'
  @State hudCollapsed: boolean = false;
  @State connState: string = 'idle'; // 'idle' | 'connecting' | 'connected'
  @State activeTab: string = 'screen'; // 'screen' | 'terminal' | 'files' | 'split'
  @State isDarkTheme: boolean = false;
  @State screenScaleMode: string = 'fit'; // 'fit' | 'original'
  @State desiredInitialTab: string = 'screen';
  @State chatOpen: boolean = false;
  @State chatMessages: ChatMessageItem[] = [];
  @State chatDraft: string = '';
  @State unreadChatCount: number = 0;
  @State privacyChecked: boolean = false;
  @State privacyAccepted: boolean = false;
  @State legalDocType: string = '';
  @State activeLegalModal: string = '';

  private accountHeartbeatTimer: number = -1;
  private connectingBusy: boolean = false;

  private theme(): ThemeColors {
    return getTheme(this.isDarkTheme);
  }

  private toggleTheme(): void {
    this.isDarkTheme = !this.isDarkTheme;
    void RecentStore.getInstance().saveThemeDark(this.isDarkTheme);
  }

  @State mode: string = 'relay';
  @State serverUrl: string = '';
  @State deviceId: string = '';
  @State pin: string = '';

  @State errorMsg: string = '';
  @State toast: string = '';
  @State scanningLan: boolean = false;
  @State onlineDevices: RemoteDeviceInfo[] = [];
  @State recentDevices: RecentDeviceItem[] = [];

  @State sessionInfo: AuthOkInfo | null = null;
  @State displays: DisplayInfo[] = [];
  @State activeDisplayId: number = 0;
  @State qualityKey: string = 'auto';
  @State qualitySheetOpen: boolean = false;
  @State resolutionKey: string = 'native';
  @State targetFps: number = 30;
  @State targetKbps: number = 0;
  @State idleRefine: boolean = true;
  @State streamState: StreamStateInfo | null = null;
  @State displayModeModified: boolean = false;
  @State codecMode: string = 'h264';
  @State audioEnabled: boolean = false;
  @State clipSync: boolean = false;
  @State privacyEnabled: boolean = false;
  @State reconnectBanner: string = '';
  @State telemetry: TelemetryInfo = { rttMs: 0, fps: 0, kbps: 0, channel: '' };
  @State tsnetStatus: TsnetStatus = emptyTsnetStatus();
  @State phoneShareStatus: PhoneShareStatus = emptyPhoneShareStatus();
  private tsnetPollTimer: number = -1;
  private sharePollTimer: number = -1;
  private tsnetWasRunning: boolean = false;
  private lastTsnetLogSummary: string = '';

  @State pixelMap: image.PixelMap | null = null;
  @State videoActive: boolean = false;
  @StorageProp('appForegroundTick') @Watch('onAppForeground') appForegroundTick: number = 0;
  @StorageProp('appBackgroundTick') @Watch('onAppBackground') appBackgroundTick: number = 0;

  private onAppBackground(): void {
    this.client?.onAppBackground();
  }

  private onAppForeground(): void {
    if (this.connState === 'connected' && this.client) {
      tsnetBridge.videoReset();
      this.client.onAppForeground();
    } else {
      this.client?.onAppForeground();
    }
    if (this.phoneShareStatus.running) {
      tsnetBridge.shareKeyFrame();
      this.refreshPhoneShareStatus();
    }
  }

  @State frameMeta: ScreenFrameMeta | null = null;
  @State frameAspect: number = 16 / 9;
  @State cursorX: number = 0.5;
  @State cursorY: number = 0.5;
  @State cursorShape: CursorShapeInfo | null = null;

  @State termId: string = `term-${Date.now()}`;
  @State termStatus: string = 'closed';
  @State termOutput: string = '';
  private ptyInitialized: boolean = false;
  private activeShell: string = 'powershell';

  @State fsRoots: FileRoot[] = [];
  @State fsCurrentPath: string = '';
  @State fsParentPath: string = '';
  @State fsItems: FileItem[] = [];
  @State fsLoading: boolean = false;
  @State fsEditingPath: string = '';
  @State fsEditingContent: string = '';
  @State fsEditingTruncated: boolean = false;
  private fsInitialized: boolean = false;

  private client: RemoteClient | null = null;
  private audioPlayer: HarmonyAudioPlayer = new HarmonyAudioPlayer();
  private hiResActive: boolean = false;
  private toastTimer: number = -1;

  private handleZoomLevel(z: number): void {
    const want = z > 2.5;
    if (want === this.hiResActive) return;
    this.hiResActive = want;
    this.client?.setHiRes(want);
  }

  private effectiveTier(): string {
    if (this.layoutOverride !== 'auto') {
      return this.layoutOverride;
    }
    return this.detectedTier;
  }

  private showToast(msg: string): void {
    this.toast = msg;
    if (this.toastTimer >= 0) {
      clearTimeout(this.toastTimer);
    }
    this.toastTimer = setTimeout(() => {
      this.toast = '';
    }, 2600);
  }

  private appendLog(line: string): void {
    hilog.info(0x0000, 'RemoteDeck', '%{public}s', line);
  }

  @State availableUpdate: HarmonyUpdateInfo | null = null;
  @State updateDismissed: boolean = false;
  private updateCheckTimer: number = -1;

  private openExternalUpdateUrl(url: string): void {
    if (!url.startsWith('https://')) {
      this.copyExternalUpdateUrl(url);
      return;
    }
    try {
      const ctx = this.getUIContext().getHostContext() as common.UIAbilityContext;
      const want: Want = {
        action: 'ohos.want.action.viewData',
        entities: ['entity.system.browsable'],
        uri: url,
      };
      ctx.startAbility(want).catch(() => {
        this.copyExternalUpdateUrl(url);
      });
    } catch {
      this.copyExternalUpdateUrl(url);
    }
  }

  private copyExternalUpdateUrl(url: string): void {
    try {
      const data = pasteboard.createData(pasteboard.MIMETYPE_TEXT_PLAIN, url);
      pasteboard.getSystemPasteboard().setData(data).then(() => {
        this.showToast('已复制链接');
      }).catch(() => {});
    } catch {}
  }

  private async checkAppUpdateSilently(): Promise<void> {
    try {
      const ctx = this.getUIContext().getHostContext() as common.UIAbilityContext;
      const cachedSrv = await getCachedDefaultServer(ctx);
      const res = await checkHarmonyUpdate(cachedSrv, ctx);
      if (res.ok && res.hasUpdate) {
        this.availableUpdate = res;
      } else if (res.ok && res.hotConfig && res.hotConfig.notice.length > 0) {
        this.showToast(res.hotConfig.notice);
      }
    } catch {
      // Best effort background check
    }
  }

  private syncTierFromDisplay(): void {
    try {
      const disp = display.getDefaultDisplaySync();
      const density = disp.densityPixels > 0 ? disp.densityPixels : 1;
      const w = disp.width / density;
      const h = disp.height / density;
      if (w <= 0 || h <= 0) return;
      this.isLandscape = w > h;
      const minDim = Math.min(w, h);
      if (minDim < 520) {
        this.detectedTier = 'phone';
      } else if (w >= 900) {
        this.detectedTier = 'desktop';
      } else {
        this.detectedTier = 'tablet';
      }
    } catch {
      // Ignore if default display is unavailable during early lifecycle
    }
  }

  aboutToAppear(): void {
    this.syncTierFromDisplay();
    this.ensureClient();
    void this.loadInitialState();
  }

  aboutToDisappear(): void {
    this.stopAccountHeartbeat();
    if (this.updateCheckTimer >= 0) {
      clearTimeout(this.updateCheckTimer);
      this.updateCheckTimer = -1;
    }
    if (this.toastTimer >= 0) {
      clearTimeout(this.toastTimer);
      this.toastTimer = -1;
    }
    this.stopTsnetPolling();
    this.stopSharePolling();
    this.stopShareDisplayWatch();
    tsnetBridge.shareStop();
    void this.stopShareBackgroundTask();
    this.client?.disconnect(true);
    TsnetClient.closeAllTunnels();
    TsnetClient.stop();
    void this.audioPlayer.stop().finally(() => {
      void this.audioPlayer.releaseRenderer();
    });
  }

  private stopSharePolling(): void {
    if (this.sharePollTimer >= 0) {
      clearInterval(this.sharePollTimer);
      this.sharePollTimer = -1;
    }
  }

  private shareBgTaskActive: boolean = false;
  private shareDisplayWatching: boolean = false;
  private shareTargetW: number = 0;
  private shareTargetH: number = 0;

  private computeShareTargetSize(): number[] {
    let w = 720;
    let h = 1156;
    try {
      const disp = display.getDefaultDisplaySync();
      if (disp.width > 0 && disp.height > 0) {
        const maxShort = 864;
        const shortSide = Math.min(disp.width, disp.height);
        if (shortSide <= maxShort) {
          w = disp.width & ~1;
          h = disp.height & ~1;
        } else {
          const scale = maxShort / shortSide;
          w = Math.round(disp.width * scale) & ~1;
          h = Math.round(disp.height * scale) & ~1;
        }
      }
    } catch {
      // Fallback to 720x1156
    }
    return [w, h];
  }

  private onDisplayChange = (): void => {
    if (!this.phoneShareStatus.running) return;
    const sz = this.computeShareTargetSize();
    if (sz[0] !== this.shareTargetW || sz[1] !== this.shareTargetH) {
      this.shareTargetW = sz[0];
      this.shareTargetH = sz[1];
      tsnetBridge.shareResize(sz[0], sz[1]);
    }
  };

  private startShareDisplayWatch(): void {
    if (this.shareDisplayWatching) return;
    try {
      display.on('change', this.onDisplayChange);
      this.shareDisplayWatching = true;
    } catch {
      // Ignore
    }
  }

  private stopShareDisplayWatch(): void {
    if (!this.shareDisplayWatching) return;
    this.shareDisplayWatching = false;
    try {
      display.off('change', this.onDisplayChange);
    } catch {
      // Ignore
    }
  }

  private async startShareBackgroundTask(): Promise<void> {
    if (this.shareBgTaskActive) return;
    try {
      const ctx = this.getUIContext().getHostContext() as common.UIAbilityContext;
      const wantInfo: wantAgent.WantAgentInfo = {
        wants: [{ bundleName: ctx.abilityInfo.bundleName, abilityName: ctx.abilityInfo.name }],
        actionType: wantAgent.OperationType.START_ABILITY,
        requestCode: 0,
        wantAgentFlags: [wantAgent.WantAgentFlags.UPDATE_PRESENT_FLAG],
      };
      const agent = await wantAgent.getWantAgent(wantInfo);
      await backgroundTaskManager.startBackgroundRunning(
        ctx,
        backgroundTaskManager.BackgroundMode.DATA_TRANSFER,
        agent
      );
      this.shareBgTaskActive = true;
    } catch {
      // Ignore if continuous task is unavailable
    }
  }

  private async stopShareBackgroundTask(): Promise<void> {
    if (!this.shareBgTaskActive) return;
    this.shareBgTaskActive = false;
    try {
      const ctx = this.getUIContext().getHostContext() as common.UIAbilityContext;
      await backgroundTaskManager.stopBackgroundRunning(ctx);
    } catch {
      // Ignore
    }
  }

  private refreshPhoneShareStatus(): void {
    const st = parsePhoneShareStatus(tsnetBridge.shareStatus());
    this.phoneShareStatus = st;
    if (!st.running && st.state !== 'starting') {
      tsnetBridge.shareStop();
      this.stopSharePolling();
      this.stopShareDisplayWatch();
      void this.stopShareBackgroundTask();
    }
  }

  private randomFallbackPin(): string {
    return generateSecurePin(8);
  }

  private async ensurePhoneSharePin(): Promise<string> {
    try {
      const ctx = this.getUIContext().getHostContext() as common.UIAbilityContext;
      const store = await preferences.getPreferences(ctx, 'remotedeck_account');
      let pin = ((await store.get('phone_pin', '')) as string).trim();
      if (pin.length < 6) {
        pin = this.randomFallbackPin();
        await store.put('phone_pin', pin);
        await store.flush();
      }
      return pin;
    } catch {
      return this.randomFallbackPin();
    }
  }

  private async restartPhoneShareWithSavedPin(): Promise<void> {
    tsnetBridge.shareStop();
    this.stopSharePolling();
    this.stopShareDisplayWatch();
    await this.stopShareBackgroundTask();
    await this.handleTogglePhoneShare(true);
  }

  private async handleTogglePhoneShare(enabled: boolean): Promise<void> {
    if (!enabled) {
      tsnetBridge.shareStop();
      this.stopSharePolling();
      this.stopShareDisplayWatch();
      void this.stopShareBackgroundTask();
      this.refreshPhoneShareStatus();
      this.showToast('已停止手机 H.264 投屏共享');
      return;
    }
    const sz = this.computeShareTargetSize();
    const w = sz[0];
    const h = sz[1];
    this.shareTargetW = w;
    this.shareTargetH = h;
    const sharePin = await this.ensurePhoneSharePin();
    const ok = tsnetBridge.shareStart(9603, w, h, 60, sharePin);
    this.refreshPhoneShareStatus();
    if (!ok) {
      this.showToast(this.phoneShareStatus.lastError || '启动手机屏幕共享失败');
      return;
    }
    this.stopSharePolling();
    this.startShareDisplayWatch();
    void this.startShareBackgroundTask();
    this.sharePollTimer = setInterval(() => {
      this.refreshPhoneShareStatus();
    }, 1000);
    this.showToast('请在系统弹窗中允许屏幕共享，PC 端即可 60fps 观看');
  }

  private getTsnetStateDir(): string {
    const ctx = this.getUIContext().getHostContext() as common.UIAbilityContext;
    return `${ctx.filesDir}/tsnet`;
  }

  private recordTsnetStartError(errText: string): void {
    hilog.error(0x0000, 'RemoteDeckTs', '%{public}s', errText);
    try {
      const ctx = this.getUIContext().getHostContext() as common.UIAbilityContext;
      const dir = `${ctx.filesDir}/tsnet`;
      try {
        fileIo.mkdirSync(dir);
      } catch {
        // Ignore if exists
      }
      const f = fileIo.openSync(`${dir}/last-start-error.txt`, fileIo.OpenMode.CREATE | fileIo.OpenMode.WRITE_ONLY | fileIo.OpenMode.TRUNC);
      fileIo.writeSync(f.fd, `${new Date().toISOString()} ${errText}\n`);
      fileIo.closeSync(f);
    } catch {
      // Ignore diagnostic write error
    }
  }

  private startTsnetPolling(): void {
    this.stopTsnetPolling();
    this.refreshTsnetStatus();
    this.tsnetPollTimer = setInterval(() => {
      this.refreshTsnetStatus();
    }, 2500);
  }

  private stopTsnetPolling(): void {
    if (this.tsnetPollTimer >= 0) {
      clearInterval(this.tsnetPollTimer);
      this.tsnetPollTimer = -1;
    }
  }

  private refreshTsnetStatus(): void {
    const st = TsnetClient.getStatus();
    if (st.state !== this.tsnetStatus.state || st.authUrl !== this.tsnetStatus.authUrl || st.lastError !== this.tsnetStatus.lastError) {
      console.info(`[RemoteDeck-Tsnet] state=${st.state} ip=${st.tailscaleIp} auth=${st.authUrl ? 'yes' : 'no'} err=${st.lastError}`);
    }
    if (st.logs && st.logs.length > 0) {
      const summary = st.logs.slice(-5).join(' | ');
      if (summary !== this.lastTsnetLogSummary) {
        this.lastTsnetLogSummary = summary;
        console.info(`[RemoteDeck-Tsnet-Go] ${summary}`);
      }
    }
    this.tsnetStatus = st;
    const nowRunning = st.enabled && st.tailscaleIp.length > 0;
    if (nowRunning && !this.tsnetWasRunning) {
      this.tsnetWasRunning = true;
      void this.scanLan();
    } else if (!nowRunning) {
      this.tsnetWasRunning = false;
    }
    if (!st.enabled) {
      this.stopTsnetPolling();
    }
  }

  private async handleToggleTsnet(enabled: boolean, authKey: string = ''): Promise<void> {
    const store = RecentStore.getInstance();
    await store.saveTsnetEnabled(enabled);
    if (authKey.trim().length > 0) {
      await store.saveTsnetAuthKey(authKey.trim());
    }
    if (enabled) {
      const effectiveKey = authKey.trim() || await store.loadTsnetAuthKey();
      const ok = TsnetClient.start(this.getTsnetStateDir(), 'remotedeck-phone', effectiveKey);
      if (!ok) {
        const errText = TsnetClient.lastStartError || '内嵌组网启动失败';
        this.recordTsnetStartError(errText);
        this.tsnetStatus = {
          enabled: false,
          state: 'Error',
          tailscaleIp: '',
          hostname: '',
          authUrl: '',
          lastError: errText,
          peers: [],
        };
        this.showToast(`内嵌组网启动失败: ${errText}`);
        return;
      }
      this.startTsnetPolling();
      this.showToast('正在初始化组网...');
    } else {
      TsnetClient.stop();
      this.stopTsnetPolling();
      this.tsnetWasRunning = false;
      this.tsnetStatus = emptyTsnetStatus();
      this.showToast('已关闭组网');
    }
  }

  private async handleLogoutTsnet(): Promise<void> {
    const store = RecentStore.getInstance();
    await store.saveTsnetEnabled(false);
    await store.saveTsnetAuthKey('');
    TsnetClient.logout();
    this.stopTsnetPolling();
    this.tsnetWasRunning = false;
    this.tsnetStatus = emptyTsnetStatus();
    this.showToast('已退出当前 Tailscale 组网账号');
  }

  private startAccountHeartbeat(): void {
    this.stopAccountHeartbeat();
    if (!this.privacyAccepted) return;
    void this.reportAccountDevice();
    this.accountHeartbeatTimer = setInterval(() => {
      void this.reportAccountDevice();
    }, 60000);
  }

  private stopAccountHeartbeat(): void {
    if (this.accountHeartbeatTimer >= 0) {
      clearInterval(this.accountHeartbeatTimer);
      this.accountHeartbeatTimer = -1;
    }
  }

  private async reportAccountDevice(): Promise<void> {
    if (!this.privacyAccepted) return;
    const req = http.createHttp();
    try {
      const ctx = this.getUIContext().getHostContext() as common.UIAbilityContext;
      const store = await preferences.getPreferences(ctx, 'remotedeck_account');
      const token = ((await store.get('token', '')) as string).trim();
      if (token.length === 0) return;

      let phoneId = ((await store.get('phone_device_id', '')) as string).trim();
      if (phoneId.length === 0) {
        const seed = Math.floor(Math.random() * 9000) + 1000;
        phoneId = `PH-${Date.now().toString(36).slice(-4).toUpperCase()}-${seed}`;
        await store.put('phone_device_id', phoneId);
        await store.flush();
      }

      const rawSrv = ((await store.get('server_url', '')) as string).trim().replace(/\/+$/, '');
      const srv = rawSrv.length > 0 ? rawSrv : await getCachedDefaultServer(ctx);
      const market = deviceInfo.marketName;
      const body: AccountDeviceHeartbeatBody = {
        deviceId: phoneId,
        name: market && market.length > 0 ? market : '手机',
        platform: 'harmony',
        kind: 'phone',
      };
      const header: AccountDeviceHeartbeatHeader = {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      };
      await req.request(`${srv}/api/auth/device`, {
        method: http.RequestMethod.POST,
        header: header,
        extraData: JSON.stringify(body),
        connectTimeout: 10000,
        readTimeout: 10000,
      });
    } catch {
      // Best-effort presence heartbeat
    } finally {
      req.destroy();
    }
  }

  private isPrivateOrLanUrl(raw: string): boolean {
    const s = raw.trim().toLowerCase();
    if (s.length === 0) return false;
    if (s.startsWith('https://') || s.startsWith('wss://')) return false;
    const noScheme = s.replace(/^https?:\/\//, '').replace(/^wss?:\/\//, '');
    const host = noScheme.split('/')[0].split(':')[0];
    if (host === 'localhost' || host === '127.0.0.1') return true;
    const m = host.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
    if (!m) return false;
    const a = Number(m[1]);
    const b = Number(m[2]);
    return (
      a === 10 ||
      a === 127 ||
      (a === 192 && b === 168) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 100 && b >= 64 && b <= 127)
    );
  }

  private async startAfterPrivacyConsent(): Promise<void> {
    if (!IS_AGC_RELEASE) {
      const store = RecentStore.getInstance();
      const tsEnabled = await store.loadTsnetEnabled();
      if (tsEnabled) {
        const tsKey = await store.loadTsnetAuthKey();
        if (TsnetClient.start(this.getTsnetStateDir(), 'remotedeck-phone', tsKey)) {
          this.startTsnetPolling();
        } else {
          const errText = TsnetClient.lastStartError || '内嵌组网启动失败';
          this.recordTsnetStartError(errText);
          this.tsnetStatus = {
            enabled: false,
            state: 'Error',
            tailscaleIp: '',
            hostname: '',
            authUrl: '',
            lastError: errText,
            peers: [],
          };
        }
      }
      if (this.updateCheckTimer < 0) {
        this.updateCheckTimer = setTimeout(() => {
          this.updateCheckTimer = -1;
          void this.checkAppUpdateSilently();
        }, 4000);
      }
    }
    this.applyPendingDeepLink();
    void this.scanLan();
    this.startAccountHeartbeat();
  }

  private async acceptPrivacyPolicy(): Promise<void> {
    await RecentStore.getInstance().savePrivacyAccepted(true);
    this.privacyAccepted = true;
    this.legalDocType = '';
    await this.startAfterPrivacyConsent();
  }

  private declinePrivacyPolicy(): void {
    try {
      const ctx = this.getUIContext().getHostContext() as common.UIAbilityContext;
      void ctx.terminateSelf();
    } catch {
      // Ignore
    }
  }

  private async loadInitialState(): Promise<void> {
    const store = RecentStore.getInstance();
    this.isDarkTheme = await store.loadThemeDark();
    const streamPrefs = await store.loadStreamPrefs();
    this.qualityKey = streamPrefs.qualityKey;
    this.resolutionKey = streamPrefs.resolutionKey;
    this.targetFps = streamPrefs.fps;
    this.targetKbps = streamPrefs.targetKbps;
    this.idleRefine = streamPrefs.idleRefine;
    this.codecMode = streamPrefs.codec;
    this.privacyAccepted = await store.loadPrivacyAccepted();
    this.privacyChecked = true;
    this.recentDevices = await store.loadRecent();
    const lastServer = await store.loadLastServer();
    const lastMode = await store.loadLastMode();
    if (lastServer && !this.serverUrl && !this.isPrivateOrLanUrl(lastServer)) {
      this.serverUrl = lastServer;
      if (lastMode) {
        this.mode = lastMode;
      }
    } else {
      this.mode = 'relay';
    }
    if (!this.privacyAccepted) {
      return;
    }
    await this.startAfterPrivacyConsent();
  }

  private applyPendingDeepLink(): void {
    if (this.pendingServer.length > 0) {
      this.mode = this.pendingMode || 'direct';
      this.serverUrl = this.pendingServer;
      if (this.pendingDeviceId.length > 0) {
        this.deviceId = this.pendingDeviceId;
      }
      const deepPin = this.pendingPin;
      if (deepPin.length > 0) {
        this.pin = deepPin;
      }
      this.pendingMode = '';
      this.pendingServer = '';
      this.pendingDeviceId = '';
      this.pendingPin = '';
      if (deepPin.length > 0) {
        void this.handleConnect();
      }
    }
  }

  private ensureClient(): RemoteClient {
    if (this.client) return this.client;
    const c = new RemoteClient({
      onLog: (line: string) => {
        this.appendLog(line);
      },
      onStatus: (status: string, detail: string) => {
        if (status === 'reconnecting') {
          this.reconnectBanner = detail || '连接波动，正在自动重连...';
        } else if (status === 'connected') {
          this.reconnectBanner = '';
        } else if (status === 'disconnected') {
          this.reconnectBanner = '';
          this.connState = 'idle';
          this.errorMsg = formatNetworkError(detail, '连接已断开');
          this.sessionInfo = null;
          this.displays = [];
          this.activeDisplayId = 0;
          this.activeTab = 'screen';
          this.pixelMap = null;
          this.videoActive = false;
          this.qualitySheetOpen = false;
          this.streamState = null;
          this.displayModeModified = false;
          this.frameMeta = null;
          this.cursorShape = null;
          this.audioEnabled = false;
          this.clipSync = false;
          this.hiResActive = false;
          this.privacyEnabled = false;
          this.ptyInitialized = false;
          this.termStatus = 'closed';
          this.termOutput = '';
          this.fsInitialized = false;
          this.fsRoots = [];
          this.fsCurrentPath = '';
          this.fsParentPath = '';
          this.fsItems = [];
          this.fsLoading = false;
          this.fsEditingPath = '';
          this.fsEditingContent = '';
          this.chatOpen = false;
          this.chatMessages = [];
          this.chatDraft = '';
          this.unreadChatCount = 0;
          void this.audioPlayer.stop();
          this.hudCollapsed = false;
          this.orientationMode = 'auto';
          WindowController.setOrientationMode('auto');
        }
      },
      onAuthenticated: (auth: AuthOkInfo) => {
        const wasConnected = this.connState === 'connected';
        this.reconnectBanner = '';
        this.connState = 'connected';
        this.sessionInfo = auth;
        this.displays = auth.displays;
        if (!wasConnected || !auth.displays.some((d) => d.id === this.activeDisplayId)) {
          this.activeDisplayId = auth.displays.length > 0 ? auth.displays[0].id : 0;
        }
        const activeDisp = auth.displays.find((d) => d.id === this.activeDisplayId)
          ?? (auth.displays.length > 0 ? auth.displays[0] : null);
        if (activeDisp && activeDisp.width > 0 && activeDisp.height > 0) {
          this.frameAspect = activeDisp.width / activeDisp.height;
        }
        this.errorMsg = '';
        if (!wasConnected) {
          this.ptyInitialized = false;
          this.fsInitialized = false;
          this.termOutput = '';
          this.fsEditingPath = '';
          this.hudCollapsed = false;
          this.chatOpen = false;
          this.chatMessages = [];
          this.unreadChatCount = 0;

          if (this.effectiveTier() === 'phone' && auth.permissions.view) {
            this.orientationMode = 'landscape';
            WindowController.setOrientationMode('landscape');
          }
          if (this.desiredInitialTab !== 'screen') {
            const target = this.desiredInitialTab;
            this.desiredInitialTab = 'screen';
            this.openTab(target);
          }
        } else {
          if (this.privacyEnabled) {
            this.client?.setPrivacy(true);
          }
          if (this.hiResActive) {
            this.client?.setHiRes(true);
          }
          if (this.ptyInitialized && auth.permissions.terminal !== false) {
            this.termId = `term-${Date.now()}`;
            this.termStatus = 'opening';
            this.client?.openPty(this.termId, this.activeShell, this.effectiveTier() === 'phone' ? 56 : 110, 26);
          }
        }

        const preset = getPresetByKey(this.qualityKey);
        if (this.codecMode === 'hevc' && auth.hevcSupported !== true) {
          this.codecMode = 'h264';
        }
        if (auth.permissions.view) {
          this.client?.startScreen(this.activeDisplayId, preset, this.currentStreamOptions(false));
        }
        this.codecMode = this.client?.getCodec() || this.codecMode;
        if (this.audioEnabled && auth.permissions.audio !== false) {
          this.client?.startAudio();
        }
        if (this.clipSync && auth.permissions.control !== false) {
          this.client?.setClipboardWatch(true);
        }
      },
      onTelemetry: (stats: TelemetryInfo) => {
        this.telemetry = stats;
      },
      onScreenPixelMap: (
        pm: image.PixelMap,
        cx: number,
        cy: number,
        aspect: number,
        meta: ScreenFrameMeta
      ) => {
        this.frameMeta = meta;
        this.pixelMap = pm;
        this.cursorX = cx;
        this.cursorY = cy;
        if (aspect > 0) {
          this.frameAspect = aspect;
        }
      },
      onPixelMapClear: () => {
        this.pixelMap = null;
        this.frameMeta = null;
      },
      onVideoModeChange: (active: boolean, aspect: number) => {
        this.videoActive = active;
        if (!active) {
          this.codecMode = this.client?.getCodec() || 'jpeg';
        } else {
          this.codecMode = this.client?.getCodec() || this.codecMode;
        }
        if (aspect > 0) {
          this.frameAspect = aspect;
        }
      },
      onVideoGeometry: (cx: number, cy: number, aspect: number) => {
        this.cursorX = cx;
        this.cursorY = cy;
        if (aspect > 0) {
          this.frameAspect = aspect;
        }
      },
      onCursorShape: (shape: CursorShapeInfo) => {
        this.cursorShape = shape;
      },
      onAudioFrame: (sampleRate: number, channels: number, pcm: Uint8Array) => {
        this.audioPlayer.pushPcm(sampleRate, channels, pcm);
      },
      onStreamState: (info: StreamStateInfo) => {
        this.streamState = info;
      },
      onDisplaysUpdate: (displays: DisplayInfo[]) => {
        this.displays = displays;
      },
      onDisplayModeResult: (ok: boolean, width: number, height: number, restored: boolean, err: string) => {
        if (ok) {
          this.displayModeModified = !restored;
          this.showToast(restored ? '已恢复远端显示器原始分辨率' : `远端已切换为 ${width}x${height}`);
        } else if (err.length > 0) {
          this.showToast(`分辨率切换失败: ${err}`);
        }
      },
      onPtyOpened: (id: string, mode: string) => {
        if (id.length > 0 && id !== this.termId) return;
        this.termStatus = `running (${mode})`;
      },
      onPtyOutput: (id: string, text: string) => {
        if (id.length > 0 && id !== this.termId) return;
        this.termOutput = stripAnsiChunk(this.termOutput, text);
      },
      onPtyExit: (id: string, code: number) => {
        if (id.length > 0 && id !== this.termId) return;
        this.termStatus = `exited (${code})`;
      },
      onClipboardData: (text: string, imageBase64: string, auto: boolean) => {
        if (!text && !imageBase64) {
          if (!auto) this.showToast('远端剪贴板为空');
          return;
        }
        if (imageBase64.length > 0) {
          void this.writeImageToPasteboard(imageBase64, auto);
          return;
        }
        try {
          const pb = pasteboard.getSystemPasteboard();
          const data = pasteboard.createData(pasteboard.MIMETYPE_TEXT_PLAIN, text);
          pb.setData(data).then(() => {
            if (!auto) this.showToast('已同步远端剪贴板到本机');
          }).catch(() => {
            if (!auto) this.showToast('写入本机剪贴板失败');
          });
        } catch {
          if (!auto) this.showToast('读取系统剪贴板失败');
        }
      },
      onFsRoots: (roots: FileRoot[]) => {
        this.fsRoots = roots;
        if (roots.length > 0 && !this.fsCurrentPath) {
          this.fsLoading = true;
          this.client?.requestFsList(roots[0].path);
        }
      },
      onFsList: (dirPath: string, parentPath: string, items: FileItem[]) => {
        this.fsLoading = false;
        this.fsCurrentPath = dirPath;
        this.fsParentPath = parentPath;
        this.fsItems = items;
      },
      onFsReadText: (filePath: string, content: string, truncated: boolean) => {
        this.fsEditingPath = filePath;
        this.fsEditingContent = content;
        this.fsEditingTruncated = truncated;
      },
      onFsActionDone: (op: string, infoPath: string) => {
        if (op === 'write_text') {
          this.showToast('文件已保存');
          this.fsEditingPath = '';
        } else if (op === 'upload_done') {
          this.showToast(`上传完成: ${infoPath}`);
        }
        if (this.fsCurrentPath) {
          this.client?.requestFsList(this.fsCurrentPath);
        }
      },
      onFsDownloadReady: (fileName: string, bytes: Uint8Array) => {
        void this.saveDownloadedFile(fileName, bytes);
      },
      onFsDownloadFileReady: (fileName: string, tempPath: string, _totalBytes: number) => {
        void this.saveDownloadedTempFile(fileName, tempPath);
      },
      onInputError: (message: string) => this.showToast(message),
      onFsError: (errMsg: string) => {
        this.fsLoading = false;
        this.showToast(`文件操作失败: ${errMsg}`);
      },
      onChatMessage: (msg: ChatMessageItem) => {
        if (this.chatMessages.some((m) => m.id === msg.id)) {
          return;
        }
        const nextList = this.chatMessages.slice(-199);
        nextList.push(msg);
        this.chatMessages = nextList;
        if (!this.chatOpen && !msg.mine) {
          this.unreadChatCount = this.unreadChatCount + 1;
          this.showToast(`新消息: ${msg.text}`);
        }
      },
    });
    try {
      const ctx = this.getUIContext().getHostContext() as common.UIAbilityContext;
      if (ctx && ctx.cacheDir) {
        c.setDownloadCacheDir(ctx.cacheDir);
      }
    } catch {
      // Fallback to in-memory download buffer if context is unavailable
    }
    this.client = c;
    return c;
  }

  private async writeImageToPasteboard(imageBase64: string, auto: boolean): Promise<void> {
    let src: image.ImageSource | null = null;
    let pm: image.PixelMap | null = null;
    try {
      const bytes = base64ToBytes(imageBase64);
      if (bytes.byteLength === 0) {
        if (!auto) this.showToast('远端剪贴板图片为空');
        return;
      }
      const ab = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
      src = image.createImageSource(ab);
      pm = await src.createPixelMap();
      const pb = pasteboard.getSystemPasteboard();
      const data = pasteboard.createData(pasteboard.MIMETYPE_PIXELMAP, pm);
      await pb.setData(data);
      this.showToast(auto ? '已同步远端图片到本机剪贴板' : '已把远端图片复制到本机剪贴板');
    } catch {
      this.showToast(auto ? '远端复制了一张图片' : '远端剪贴板是一张图片（写入失败）');
    } finally {
      if (pm !== null) {
        pm.release().catch(() => {});
      }
      if (src !== null) {
        src.release().catch(() => {});
      }
    }
  }

  private async saveDownloadedTempFile(fileName: string, tempPath: string): Promise<void> {
    let srcFile: fileIo.File | null = null;
    let dstFile: fileIo.File | null = null;
    try {
      const ctx = this.getUIContext().getHostContext() as common.UIAbilityContext;
      const docPicker = new picker.DocumentViewPicker(ctx);
      const uris = await docPicker.save({ newFileNames: [fileName] });
      if (!uris || uris.length === 0) {
        this.showToast('已取消保存');
        return;
      }
      srcFile = fileIo.openSync(tempPath, fileIo.OpenMode.READ_ONLY);
      dstFile = fileIo.openSync(uris[0], fileIo.OpenMode.READ_WRITE | fileIo.OpenMode.CREATE | fileIo.OpenMode.TRUNC);
      const chunkBuf = new ArrayBuffer(64 * 1024);
      let offset = 0;
      while (true) {
        const readLen = fileIo.readSync(srcFile.fd, chunkBuf, { offset, length: chunkBuf.byteLength });
        if (readLen <= 0) break;
        const writeBuf = readLen === chunkBuf.byteLength ? chunkBuf : chunkBuf.slice(0, readLen);
        fileIo.writeSync(dstFile.fd, writeBuf);
        offset += readLen;
      }
      this.showToast(`已保存 ${fileName}`);
    } catch {
      this.showToast(`保存 ${fileName} 失败`);
    } finally {
      if (dstFile !== null) {
        try {
          fileIo.closeSync(dstFile);
        } catch {
          // Ignore close error
        }
      }
      if (srcFile !== null) {
        try {
          fileIo.closeSync(srcFile);
        } catch {
          // Ignore close error
        }
      }
      try {
        fileIo.unlinkSync(tempPath);
      } catch {
        // Ignore cleanup error
      }
    }
  }

  private async saveDownloadedFile(fileName: string, bytes: Uint8Array): Promise<void> {
    let f: fileIo.File | null = null;
    try {
      const ctx = this.getUIContext().getHostContext() as common.UIAbilityContext;
      const docPicker = new picker.DocumentViewPicker(ctx);
      const uris = await docPicker.save({ newFileNames: [fileName] });
      if (!uris || uris.length === 0) {
        this.showToast('已取消保存');
        return;
      }
      f = fileIo.openSync(uris[0], fileIo.OpenMode.READ_WRITE | fileIo.OpenMode.CREATE | fileIo.OpenMode.TRUNC);
      const outBuf = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
      fileIo.writeSync(f.fd, outBuf);
      this.showToast(`已保存 ${fileName}`);
    } catch {
      this.showToast(`保存 ${fileName} 失败`);
    } finally {
      if (f !== null) {
        try {
          fileIo.closeSync(f);
        } catch {
          // Ignore close error
        }
      }
    }
  }

  private mergeDeviceRecord(map: Map<string, RemoteDeviceInfo>, dev: RemoteDeviceInfo): void {
    if (!dev.deviceId) return;
    const prev = map.get(dev.deviceId);
    if (!prev) {
      map.set(dev.deviceId, dev);
      return;
    }
    const mergedEndpoints = dev.lanEndpoints.length >= prev.lanEndpoints.length ? dev.lanEndpoints : prev.lanEndpoints;
    map.set(dev.deviceId, {
      deviceId: dev.deviceId,
      deviceName: dev.deviceName || prev.deviceName,
      platform: dev.platform || prev.platform,
      online: dev.online || prev.online,
      displays: dev.displays.length > 0 ? dev.displays : prev.displays,
      lanEndpoints: mergedEndpoints,
      tunnelUrl: dev.tunnelUrl || prev.tunnelUrl,
    });
  }

  private async scanLan(): Promise<void> {
    this.scanningLan = true;
    try {
      const c = this.ensureClient();
      const urlsToProbe: string[] = [];
      const seenUrls: Set<string> = new Set();
      const addProbeUrl = (raw: string): void => {
        const u = raw.trim();
        if (u.length > 0 && !seenUrls.has(u)) {
          seenUrls.add(u);
          urlsToProbe.push(u);
        }
      };
      addProbeUrl(this.serverUrl);
      for (let i = 0; i < this.recentDevices.length; i++) {
        const rec = this.recentDevices[i];
        addProbeUrl(rec.serverUrl);
        if (rec.tunnelUrl) {
          addProbeUrl(rec.tunnelUrl);
        }
        if (rec.lanEndpoints) {
          for (let j = 0; j < rec.lanEndpoints.length; j++) {
            addProbeUrl(rec.lanEndpoints[j].httpUrl || rec.lanEndpoints[j].wsUrl);
          }
        }
      }

      const lanTask = c.discoverLanHosts(1200);
      const tsTask = c.discoverTsnetHosts();
      const httpTasks = urlsToProbe.map((u) => c.fetchDevices(u, this.pin));
      const lanFound = await lanTask;
      const tsFound = await tsTask;
      const httpResults = await Promise.all(httpTasks);

      const mergedMap: Map<string, RemoteDeviceInfo> = new Map();
      const lanIds: Set<string> = new Set();
      for (let i = 0; i < lanFound.length; i++) {
        lanIds.add(lanFound[i].deviceId);
        this.mergeDeviceRecord(mergedMap, lanFound[i]);
      }
      for (let i = 0; i < tsFound.length; i++) {
        const dev = tsFound[i];
        if (!lanIds.has(dev.deviceId)) {
          // Keep Tailscale endpoints (and don't promote unreachable LAN IPs when outside LAN)
          const tsOnlyEps = dev.lanEndpoints.filter((ep) => ep.kind === 'tailscale');
          this.mergeDeviceRecord(mergedMap, {
            deviceId: dev.deviceId,
            deviceName: dev.deviceName,
            platform: dev.platform,
            online: dev.online,
            displays: dev.displays,
            lanEndpoints: tsOnlyEps,
            tunnelUrl: dev.tunnelUrl,
          });
        } else {
          this.mergeDeviceRecord(mergedMap, dev);
        }
      }
      for (let i = 0; i < httpResults.length; i++) {
        const arr = httpResults[i];
        const probeUrl = urlsToProbe[i];
        const isWanProbe = probeUrl.startsWith('https://') || probeUrl.startsWith('wss://');
        for (let j = 0; j < arr.length; j++) {
          if (arr[j].online) {
            const dev = arr[j];
            if (isWanProbe && !lanIds.has(dev.deviceId)) {
              // Discovered via WAN tunnel while LAN scan found nothing: keep tunnelUrl
              // primary and don't present unreachable private LAN IPs as active LAN hits.
              this.mergeDeviceRecord(mergedMap, {
                deviceId: dev.deviceId,
                deviceName: dev.deviceName,
                platform: dev.platform,
                online: dev.online,
                displays: dev.displays,
                lanEndpoints: [],
                tunnelUrl: dev.tunnelUrl || toHttpBase(probeUrl),
              });
            } else {
              this.mergeDeviceRecord(mergedMap, dev);
            }
          }
        }
      }

      const nextList: RemoteDeviceInfo[] = [];
      mergedMap.forEach((v) => nextList.push(v));
      this.onlineDevices = nextList;
    } finally {
      this.scanningLan = false;
    }
  }

  private async refreshRelayDevices(): Promise<void> {
    if (!this.serverUrl.trim()) {
      this.showToast('请先填写服务器或主机地址');
      return;
    }
    const list = await this.ensureClient().fetchDevices(this.serverUrl, this.pin);
    this.onlineDevices = list;

  }

  private looksLikeAddress(input: string): boolean {
    const s = input.trim().toLowerCase();
    if (!s) return false;
    if (s.startsWith('http://') || s.startsWith('https://') || s.startsWith('ws://') || s.startsWith('wss://')) {
      return true;
    }
    if (s.includes('.') || s.includes(':')) {
      return true;
    }
    return false;
  }

  private isAuthErrorMsg(msg: string): boolean {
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

  private async resolveDefaultRelayUrl(): Promise<string> {
    try {
      const ctx = this.getUIContext().getHostContext() as common.UIAbilityContext;
      const acctStore: preferences.Preferences = await preferences.getPreferences(ctx, 'remotedeck_account');
      const acctServer = ((await acctStore.get('server_url', '')) as string).trim().replace(/\/+$/, '');
      return acctServer.length > 0 ? acctServer : await getCachedDefaultServer(ctx);
    } catch {
      return DEFAULT_SERVER;
    }
  }

  private async readAccountToken(): Promise<string> {
    try {
      const ctx = this.getUIContext().getHostContext() as common.UIAbilityContext;
      const acctStore: preferences.Preferences = await preferences.getPreferences(ctx, 'remotedeck_account');
      return ((await acctStore.get('token', '')) as string).trim();
    } catch {
      return '';
    }
  }

  private async resolveEndpointConnect(
    c: RemoteClient,
    effMode: string,
    effServer: string,
    effDeviceId: string,
    effPin: string,
    extraEndpoints: LanEndpoint[],
    fallbackTunnelUrl: string,
  ): Promise<string[]> {
    const accountToken = await this.readAccountToken();
    try {
      await c.connect(effMode, effServer, effDeviceId, effPin, extraEndpoints, fallbackTunnelUrl, '', accountToken);
      return [effMode, effServer];
    } catch (directErr) {
      const errMsg = (directErr as Error)?.message || '';
      if (effMode === 'direct' && effDeviceId.startsWith('RD-') && !this.isAuthErrorMsg(errMsg)) {
        const relaySrv = await this.resolveDefaultRelayUrl();
        this.serverUrl = relaySrv;
        await c.connect('relay', relaySrv, effDeviceId, effPin, extraEndpoints, fallbackTunnelUrl, '', accountToken);
        return ['relay', relaySrv];
      }
      throw (directErr instanceof Error ? directErr : new Error(errMsg || '连接失败'));
    }
  }

  private async handleConnect(): Promise<void> {
    if (!this.privacyAccepted) {
      this.showToast('请先同意隐私政策与用户协议');
      return;
    }
    if (this.connectingBusy) return;
    this.connectingBusy = true;
    try {
      const rawInput = this.deviceId.trim();
      const digitsMatch = rawInput.match(/^(\d{4})-?(\d{4})$/);
      const rawId = !this.looksLikeAddress(rawInput) && digitsMatch
        ? `RD-${digitsMatch[1]}-${digitsMatch[2]}`
        : rawInput;
      let effPin = this.pin.trim();
      let effMode = this.mode;
      let effServer = this.serverUrl.trim();
      if (!this.looksLikeAddress(rawId) && this.isPrivateOrLanUrl(effServer)) {
        effServer = '';
      }
      let effDeviceId = rawId;
      let extraEndpoints: LanEndpoint[] = [];
      let fallbackTunnelUrl: string = '';

      if (this.looksLikeAddress(rawId)) {
        const parsed = parseConnectUrl(rawId);
        if (parsed) {
          effMode = parsed.mode;
          effServer = parsed.serverUrl;
          effDeviceId = parsed.deviceId;
          if (!effPin && parsed.pin) {
            effPin = parsed.pin;
            this.pin = effPin;
          }
        } else {
          effMode = 'direct';
          effServer = rawId;
          effDeviceId = '';
        }
      }

      if (!effPin) {
        this.errorMsg = '请输入密码';
        return;
      }

      this.connState = 'connecting';
      this.errorMsg = '';
      this.qualityKey = 'auto';

      if (!this.looksLikeAddress(rawId) && effDeviceId.length > 0) {
        this.deviceId = effDeviceId;
        let matchedDirect = false;
        // Match against discovered online devices first (LAN or Tunnel)
        for (let i = 0; i < this.onlineDevices.length; i++) {
          const dev = this.onlineDevices[i];
          if (dev.deviceId === effDeviceId) {
            if (dev.tunnelUrl && dev.tunnelUrl.length > 0) {
              fallbackTunnelUrl = dev.tunnelUrl;
            }
            if (dev.lanEndpoints.length > 0) {
              effMode = 'direct';
              effServer = dev.lanEndpoints[0].httpUrl || dev.lanEndpoints[0].wsUrl;
              extraEndpoints = dev.lanEndpoints;
              matchedDirect = true;
            } else if (dev.tunnelUrl && dev.tunnelUrl.length > 0) {
              effMode = 'direct';
              effServer = dev.tunnelUrl;
              matchedDirect = true;
            }
            break;
          }
        }
        // If still no server/endpoint, try matching recent devices or quick LAN scan
        if (!matchedDirect) {
          const found = await this.ensureClient().discoverLanHosts(900);
          for (let i = 0; i < found.length; i++) {
            if (found[i].deviceId === effDeviceId) {
              if (found[i].tunnelUrl && found[i].tunnelUrl.length > 0) {
                fallbackTunnelUrl = found[i].tunnelUrl;
              }
              if (found[i].lanEndpoints.length > 0) {
                effMode = 'direct';
                effServer = found[i].lanEndpoints[0].httpUrl || found[i].lanEndpoints[0].wsUrl;
                extraEndpoints = found[i].lanEndpoints;
                matchedDirect = true;
                break;
              }
            }
          }
        }
        if (!matchedDirect) {
          for (let i = 0; i < this.recentDevices.length; i++) {
            const r = this.recentDevices[i];
            if (r.deviceId === effDeviceId) {
              if (!fallbackTunnelUrl && r.tunnelUrl && r.tunnelUrl.trim().length > 0) {
                fallbackTunnelUrl = r.tunnelUrl.trim();
              }
              if (extraEndpoints.length === 0 && r.lanEndpoints && r.lanEndpoints.length > 0) {
                extraEndpoints = r.lanEndpoints;
              }
              if (r.serverUrl.trim().length > 0) {
                effMode = r.mode || 'relay';
                effServer = r.serverUrl.trim();
                matchedDirect = true;
              }
              break;
            }
          }
        }
        if (!matchedDirect && (!effServer || this.isPrivateOrLanUrl(effServer))) {
          effServer = await this.resolveDefaultRelayUrl();
          this.serverUrl = effServer;
        }
        if (!matchedDirect && effServer.length > 0) {
          effMode = 'relay';
        } else if (!matchedDirect && fallbackTunnelUrl.length > 0) {
          effMode = 'direct';
          effServer = fallbackTunnelUrl;
        }
      }

      if (!effServer) {
        this.connState = 'idle';
        this.errorMsg = '未找到该设备，请确认对方在线或登录账号/扫码连接';
        return;
      }
      if (effMode === 'relay' && !effDeviceId) {
        this.connState = 'idle';
        this.errorMsg = '请输入远程设备 ID';
        return;
      }

      try {
        const c = this.ensureClient();
        const targetWs = toWsUrl(effServer);
        if (extraEndpoints.length === 0) {
          for (let i = 0; i < this.onlineDevices.length; i++) {
            const dev = this.onlineDevices[i];
            const matchId = effDeviceId.length > 0 && dev.deviceId === effDeviceId;
            const matchUrl = dev.lanEndpoints.some((ep) => ep.wsUrl === targetWs);
            if (matchId || matchUrl) {
              extraEndpoints = dev.lanEndpoints;
              if (!fallbackTunnelUrl && dev.tunnelUrl) {
                fallbackTunnelUrl = dev.tunnelUrl;
              }
              break;
            }
          }
        }
        const resolvedConn = await this.resolveEndpointConnect(
          c,
          effMode,
          effServer,
          effDeviceId,
          effPin,
          extraEndpoints,
          fallbackTunnelUrl,
        );
        effMode = resolvedConn[0];
        effServer = resolvedConn[1];
        const finalLanEps = (this.sessionInfo?.lanEndpoints && this.sessionInfo.lanEndpoints.length > 0)
          ? this.sessionInfo.lanEndpoints
          : extraEndpoints;
        const finalTunnelUrl = this.sessionInfo?.tunnelUrl
          || fallbackTunnelUrl
          || (effServer.startsWith('https://') || effServer.startsWith('wss://') ? toHttpBase(effServer) : '');
        const primaryLanUrl = finalLanEps.length > 0
          ? (finalLanEps[0].httpUrl || finalLanEps[0].wsUrl)
          : '';
        const savedServerUrl = effMode === 'relay'
          ? effServer
          : (primaryLanUrl || effServer);
        this.recentDevices = await RecentStore.getInstance().saveRecent({
          mode: effMode,
          serverUrl: savedServerUrl,
          deviceId: this.sessionInfo?.deviceId || effDeviceId || 'DIRECT',
          deviceName: this.sessionInfo?.deviceName || effDeviceId || effServer,
          pin: effPin,
          tunnelUrl: finalTunnelUrl,
          lanEndpoints: finalLanEps,
          mac: this.sessionInfo?.mac || '',
          updatedAt: Date.now(),
        });
      } catch (err) {
        const e = err as IndexErrorLike;
        this.connState = 'idle';
        this.errorMsg = formatNetworkError(e?.message ?? '', '连接失败', e?.code ?? 0);
      }
    } finally {
      this.connectingBusy = false;
    }
  }

  private handleDisconnect(): void {
    this.pixelMap = null;
    this.videoActive = false;
    this.qualitySheetOpen = false;
    this.streamState = null;
    this.displayModeModified = false;
    this.frameMeta = null;
    this.cursorShape = null;
    this.reconnectBanner = '';
    this.audioEnabled = false;
    this.clipSync = false;
    this.hiResActive = false;
    this.privacyEnabled = false;
    this.ptyInitialized = false;
    this.termStatus = 'closed';
    this.termOutput = '';
    this.fsInitialized = false;
    this.fsRoots = [];
    this.fsCurrentPath = '';
    this.fsParentPath = '';
    this.fsItems = [];
    this.fsLoading = false;
    this.fsEditingPath = '';
    this.fsEditingContent = '';
    this.chatOpen = false;
    this.chatMessages = [];
    this.chatDraft = '';
    this.unreadChatCount = 0;
    void this.audioPlayer.stop();
    this.connState = 'idle';
    this.sessionInfo = null;
    this.displays = [];
    this.activeDisplayId = 0;
    this.activeTab = 'screen';
    this.hudCollapsed = false;
    this.orientationMode = 'auto';
    WindowController.setOrientationMode('auto');
    this.client?.disconnect(true);
  }

  private async toggleAudio(): Promise<void> {
    if (!this.audioEnabled) {
      const ok = await this.audioPlayer.start(48000, 2);
      if (!ok) {
        this.showToast('当前设备音频初始化失败');
        return;
      }
      this.audioEnabled = true;
      this.client?.startAudio();
      this.showToast('已开启远端系统声音');
    } else {
      this.audioEnabled = false;
      this.client?.stopAudio();
      await this.audioPlayer.stop();
      this.showToast('已静音远端声音');
    }
  }

  private toggleClipSync(): void {
    const next = !this.clipSync;
    this.clipSync = next;
    this.client?.setClipboardWatch(next);
    this.showToast(next ? '已开启剪贴板自动同步' : '已关闭剪贴板自动同步');
  }

  private togglePrivacy(): void {    const next = !this.privacyEnabled;
    this.privacyEnabled = next;
    this.client?.setPrivacy(next);
    this.showToast(next ? '已开启被控端防窥黑屏' : '已关闭被控端防窥黑屏');
  }

  private toggleOrientation(): void {
    const next = this.isLandscape ? 'portrait' : 'landscape';
    this.orientationMode = next;
    WindowController.setOrientationMode(next);
    this.showToast(next === 'landscape' ? '已切换横屏沉浸模式' : '已切换竖屏模式');
  }

  private openTab(tab: string): void {
    this.activeTab = tab;
    if ((tab === 'terminal' || tab === 'split') && !this.ptyInitialized) {
      this.ptyInitialized = true;
      this.termStatus = 'opening';
      this.client?.openPty(this.termId, this.activeShell, this.effectiveTier() === 'phone' ? 56 : 110, 26);
    }
    if (tab === 'files' && !this.fsInitialized) {
      this.fsInitialized = true;
      this.fsLoading = true;
      this.fsCurrentPath = '';
      this.client?.requestFsRoots();
    }
  }

  private restartShell(shell: string): void {
    this.activeShell = shell;
    this.termOutput = '';
    this.termStatus = 'opening';
    this.client?.closePty(this.termId);
    this.termId = `term-${Date.now()}`;
    this.client?.openPty(this.termId, shell, this.effectiveTier() === 'phone' ? 56 : 110, 26);
  }

  private async pushClipboardFromPasteButton(result: PasteButtonOnClickResult): Promise<void> {
    if (result !== PasteButtonOnClickResult.SUCCESS) {
      this.showToast('系统未授予读取剪贴板权限');
      return;
    }
    try {
      const pb = pasteboard.getSystemPasteboard();
      const data = await pb.getData();
      const localText = data?.getPrimaryText() || '';
      if (localText.length === 0) {
        this.showToast('本机剪贴板为空');
        return;
      }
      const msg: OutMsgClipboardSet = { type: MsgType.CLIPBOARD_SET, text: localText };
      this.client?.sendJson(msg);
      this.showToast('已推送本机剪贴板到远端');
    } catch {
      this.showToast('读取本机剪贴板失败');
    }
  }

  private pullRemoteClipboard(): void {
    const getMsg: OutMsgSimple = { type: MsgType.CLIPBOARD_GET };
    this.client?.sendJson(getMsg);
    this.showToast('正在拉取远端剪贴板...');
  }

  private getDisplayMaxPixelWidth(): number {
    try {
      const disp = display.getDefaultDisplaySync();
      const w = Math.max(disp.width || 0, disp.height || 0);
      return w > 0 ? w : 0;
    } catch {
      return 0;
    }
  }

  private currentStreamOptions(forceKey: boolean = false): StreamConfigOptions {
    return {
      resolutionKey: this.resolutionKey,
      fps: this.targetFps,
      targetKbps: this.targetKbps,
      clientMaxWidth: this.getDisplayMaxPixelWidth(),
      idleRefine: this.codecMode === 'jpeg' ? this.idleRefine : false,
      codec: this.codecMode,
      forceKey,
    };
  }

  private persistStreamSettings(): void {
    void RecentStore.getInstance().saveStreamPrefs({
      qualityKey: this.qualityKey,
      resolutionKey: this.resolutionKey,
      fps: this.targetFps,
      targetKbps: this.targetKbps,
      idleRefine: this.idleRefine,
      codec: this.codecMode,
    });
  }

  private applyStreamSettings(toastText: string = '', forceKey: boolean = true): void {
    this.persistStreamSettings();
    const preset: QualityPreset = getPresetByKey(this.qualityKey);
    if (this.codecMode !== 'jpeg') {
      tsnetBridge.videoReset();
    } else {
      this.streamState = null;
    }
    this.client?.configScreen(this.activeDisplayId, preset, this.currentStreamOptions(forceKey));
    if (toastText.length > 0) {
      this.showToast(toastText);
    }
  }

  private isSceneActive(sc: ScenePreset): boolean {
    return this.qualityKey === sc.qualityKey &&
      this.resolutionKey === sc.resolutionKey &&
      this.targetFps === sc.fps &&
      this.targetKbps === sc.targetKbps &&
      this.idleRefine === sc.idleRefine;
  }

  private applyScenePreset(scene: ScenePreset): void {
    this.qualityKey = scene.qualityKey;
    this.resolutionKey = scene.resolutionKey;
    this.targetFps = scene.fps;
    this.targetKbps = scene.targetKbps;
    this.idleRefine = scene.idleRefine;
    let nextCodec = scene.codec;
    if (nextCodec === 'hevc' && this.sessionInfo?.hevcSupported !== true) {
      nextCodec = 'h264';
    }
    this.codecMode = nextCodec;
    this.applyStreamSettings(`已应用方案: ${scene.label}`, true);
  }

  private activeDisplayObj(): DisplayInfo | null {
    for (let i = 0; i < this.displays.length; i++) {
      if (this.displays[i].id === this.activeDisplayId) {
        return this.displays[i];
      }
    }
    return this.displays.length > 0 ? this.displays[0] : null;
  }

  private activeDisplayModes(): DisplayModeOption[] {
    const d = this.activeDisplayObj();
    if (!d || !d.modes) return [];
    return d.modes.slice(0, 8);
  }

  private cycleQuality(): void {
    let idx = 0;
    for (let i = 0; i < QUALITY_PRESETS.length; i++) {
      if (QUALITY_PRESETS[i].key === this.qualityKey) {
        idx = i;
        break;
      }
    }
    const next: QualityPreset = QUALITY_PRESETS[(idx + 1) % QUALITY_PRESETS.length];
    this.qualityKey = next.key;
    this.targetFps = next.fps;
    this.targetKbps = 0;
    this.idleRefine = next.idleRefine;
    this.applyStreamSettings(`画质已切换: ${next.label}`, true);
  }

  private cycleCodec(): void {
    const order: string[] = this.sessionInfo?.hevcSupported === true
      ? ['h264', 'hevc', 'jpeg']
      : ['h264', 'jpeg'];
    const idx: number = order.indexOf(this.codecMode);
    const next: string = order[(idx + 1) % order.length];
    this.codecMode = next;
    if (next !== 'jpeg') {
      tsnetBridge.videoReset();
    } else {
      this.streamState = null;
    }
    this.persistStreamSettings();
    this.client?.setCodec(next, this.idleRefine);
    const label: string = next === 'hevc' ? 'HEVC (更锐利)' : next === 'jpeg' ? 'JPEG 无损补强' : 'H.264 硬件';
    this.showToast(`编码已切换: ${label}`);
  }

  private cycleDisplay(): void {
    if (this.displays.length <= 1) return;
    let idx = 0;
    for (let i = 0; i < this.displays.length; i++) {
      if (this.displays[i].id === this.activeDisplayId) {
        idx = i;
        break;
      }
    }
    const nextIdx = (idx + 1) % this.displays.length;
    const next = this.displays[nextIdx];
    this.activeDisplayId = next.id;
    this.client?.configScreen(next.id, getPresetByKey(this.qualityKey), this.currentStreamOptions(true));
    this.showToast(`已切换屏幕 ${nextIdx + 1}`);
  }

  private cycleLayoutOverride(): void {
    const order = ['auto', 'phone', 'tablet', 'desktop'];
    const idx = order.indexOf(this.layoutOverride);
    this.layoutOverride = order[(idx + 1) % order.length];
    this.showToast(`视图模式: ${this.layoutOverride.toUpperCase()}`);
  }

  private activeDisplayLabel(): string {
    const idx = this.displays.findIndex((d) => d.id === this.activeDisplayId);
    return `屏幕${(idx >= 0 ? idx : 0) + 1}`;
  }

  @Builder
  private buildConnectHeader() {
    Row({ space: 10 }) {
      Text('RemoteDeck')
        .fontSize(20)
        .fontWeight(FontWeight.Bold)
        .fontColor(this.theme().text)
        .fontFamily('HarmonyOS Sans')
        .layoutWeight(1)

      if (!IS_AGC_RELEASE && this.tsnetStatus.tailscaleIp.length > 0) {
        Text('组网')
          .fontSize(11)
          .fontColor(this.theme().ok)
          .padding({ left: 2, right: 2 })
      }

      Button(this.isDarkTheme ? '浅色' : '深色')
        .height(28)
        .fontSize(11)
        .backgroundColor(this.theme().bgSubtle)
        .fontColor(this.theme().text)
        .borderRadius(6)
        .border({ width: 1, color: this.theme().border })
        .onClick(() => {
          this.toggleTheme();
        })
    }
    .width('100%')
    .padding({ left: 16, right: 16, top: 14, bottom: 10 })
    .backgroundColor(this.theme().bgSurface)
    .border({ width: { bottom: 1 }, color: this.theme().border })
  }

  @Builder
  private buildHudActionButtons(compact: boolean) {
    Button('桌面')
      .height(compact ? 26 : 30)
      .fontSize(compact ? 11 : 12)
      .backgroundColor(this.activeTab === 'screen' ? '#253147' : '#222429')
      .fontColor(this.activeTab === 'screen' ? '#ECEEF2' : '#8B909A')
      .borderRadius(6)
      .onClick(() => { this.openTab('screen'); })

    if (this.sessionInfo?.permissions.terminal !== false) {
      Button('终端')
        .height(compact ? 26 : 30)
        .fontSize(compact ? 11 : 12)
        .backgroundColor(this.activeTab === 'terminal' ? '#253147' : '#222429')
        .fontColor(this.activeTab === 'terminal' ? '#ECEEF2' : '#8B909A')
        .borderRadius(6)
        .onClick(() => { this.openTab('terminal'); })
    }

    if (this.sessionInfo?.permissions.files !== false) {
      Button('文件')
        .height(compact ? 26 : 30)
        .fontSize(compact ? 11 : 12)
        .backgroundColor(this.activeTab === 'files' ? '#253147' : '#222429')
        .fontColor(this.activeTab === 'files' ? '#ECEEF2' : '#8B909A')
        .borderRadius(6)
        .onClick(() => { this.openTab('files'); })
    }

    if (this.effectiveTier() === 'desktop' && this.sessionInfo?.permissions.terminal !== false) {
      Button('分屏')
        .height(compact ? 26 : 30)
        .fontSize(compact ? 11 : 12)
        .backgroundColor(this.activeTab === 'split' ? '#253147' : '#222429')
        .fontColor(this.activeTab === 'split' ? '#ECEEF2' : '#8B909A')
        .borderRadius(6)
        .onClick(() => { this.openTab('split'); })
    }

    Button(this.screenScaleMode === 'fit' ? '适应' : '1:1')
      .height(compact ? 26 : 30)
      .fontSize(compact ? 11 : 12)
      .backgroundColor(this.screenScaleMode === 'original' ? '#253147' : '#222429')
      .fontColor(this.screenScaleMode === 'original' ? '#3B82F6' : '#ECEEF2')
      .borderRadius(6)
      .onClick(() => {
        this.screenScaleMode = this.screenScaleMode === 'fit' ? 'original' : 'fit';
      })

    Button(this.unreadChatCount > 0 ? `聊天(${this.unreadChatCount})` : '聊天')
      .height(compact ? 26 : 30)
      .fontSize(compact ? 11 : 12)
      .backgroundColor(this.chatOpen ? '#253147' : '#222429')
      .fontColor(this.unreadChatCount > 0 || this.chatOpen ? '#3B82F6' : '#ECEEF2')
      .borderRadius(6)
      .onClick(() => {
        this.chatOpen = !this.chatOpen;
        if (this.chatOpen) this.unreadChatCount = 0;
      })

    Button(`画质:${getPresetByKey(this.qualityKey).label}${this.targetFps >= 45 ? ' ' + this.targetFps : ''}`)
      .height(compact ? 26 : 30)
      .fontSize(compact ? 11 : 12)
      .backgroundColor(this.qualitySheetOpen ? '#253147' : '#222429')
      .fontColor(this.qualitySheetOpen ? '#3B82F6' : '#ECEEF2')
      .borderRadius(6)
      .onClick(() => { this.qualitySheetOpen = !this.qualitySheetOpen; })

    Button(this.codecMode === 'hevc' ? 'HEVC' : this.codecMode === 'jpeg' ? 'JPEG' : 'H.264')
      .height(compact ? 26 : 30)
      .fontSize(compact ? 11 : 12)
      .backgroundColor(this.codecMode === 'hevc' ? '#253147' : '#222429')
      .fontColor(this.codecMode === 'hevc' ? '#3B82F6' : '#ECEEF2')
      .borderRadius(6)
      .onClick(() => { this.cycleCodec(); })

    if (this.displays.length > 1) {
      Button(this.activeDisplayLabel())
        .height(compact ? 26 : 30)
        .fontSize(compact ? 11 : 12)
        .backgroundColor('#222429')
        .fontColor('#ECEEF2')
        .borderRadius(6)
        .onClick(() => { this.cycleDisplay(); })
    }

    if (this.sessionInfo?.permissions.control !== false) {
      PasteButton({
        icon: PasteIconStyle.LINES,
        text: PasteDescription.PASTE,
        buttonType: ButtonType.Normal,
      })
        .height(compact ? 26 : 30)
        .fontSize(compact ? 11 : 12)
        .iconSize(compact ? 12 : 14)
        .textIconSpace(4)
        .padding({ left: 10, right: 10, top: 4, bottom: 4 })
        .backgroundColor('#222429')
        .fontColor('#ECEEF2')
        .iconColor('#ECEEF2')
        .borderRadius(6)
        .onClick((_event: ClickEvent, result: PasteButtonOnClickResult) => {
          void this.pushClipboardFromPasteButton(result);
        })
    }

    Button('取剪贴板')
      .height(compact ? 26 : 30)
      .fontSize(compact ? 11 : 12)
      .backgroundColor('#222429')
      .fontColor('#ECEEF2')
      .borderRadius(6)
      .onClick(() => { this.pullRemoteClipboard(); })

    if (this.sessionInfo?.permissions.control !== false) {
      Button(this.clipSync ? '剪贴同步中' : '剪贴同步')
        .height(compact ? 26 : 30)
        .fontSize(compact ? 11 : 12)
        .backgroundColor(this.clipSync ? '#253147' : '#222429')
        .fontColor(this.clipSync ? '#3B82F6' : '#ECEEF2')
        .borderRadius(6)
        .onClick(() => { this.toggleClipSync(); })
    }

    if (this.sessionInfo?.permissions.audio !== false) {
      Button(this.audioEnabled ? '声音开' : '声音')
        .height(compact ? 26 : 30)
        .fontSize(compact ? 11 : 12)
        .backgroundColor(this.audioEnabled ? '#253147' : '#222429')
        .fontColor(this.audioEnabled ? '#3B82F6' : '#ECEEF2')
        .borderRadius(6)
        .onClick(() => { void this.toggleAudio(); })
    }

    if (this.sessionInfo?.permissions.control !== false) {
      Button(this.privacyEnabled ? '防窥中' : '防窥')
        .height(compact ? 26 : 30)
        .fontSize(compact ? 11 : 12)
        .backgroundColor(this.privacyEnabled ? '#253147' : '#222429')
        .fontColor(this.privacyEnabled ? '#3B82F6' : '#ECEEF2')
        .borderRadius(6)
        .onClick(() => { this.togglePrivacy(); })
    }

    Button(this.isLandscape ? '竖屏' : '横屏')
      .height(compact ? 26 : 30)
      .fontSize(compact ? 11 : 12)
      .backgroundColor('#222429')
      .fontColor('#ECEEF2')
      .borderRadius(6)
      .onClick(() => { this.toggleOrientation(); })

    if (this.activeTab === 'screen') {
      Button('沉浸')
        .height(compact ? 26 : 30)
        .fontSize(compact ? 11 : 12)
        .backgroundColor('#222429')
        .fontColor('#ECEEF2')
        .borderRadius(6)
        .onClick(() => { this.hudCollapsed = true; })
    }
  }

  @Builder
  private buildQualitySheet() {
    Column() {
      Column({ space: 12 }) {
        Row() {
          Text('画质与分辨率设置')
            .fontSize(15)
            .fontWeight(FontWeight.Bold)
            .fontColor('#ECEEF2')
            .layoutWeight(1)
          Button('关闭')
            .height(28)
            .fontSize(11)
            .backgroundColor('#2A2E37')
            .fontColor('#C6CBD4')
            .borderRadius(6)
            .onClick(() => { this.qualitySheetOpen = false; })
        }
        .width('100%')

        Row({ space: 8 }) {
          Text(
            `${this.streamState && this.streamState.encoder.length > 0 ? this.streamState.encoder : this.codecMode}` +
            `${this.streamState && this.streamState.width > 0 ? ' | ' + this.streamState.width + 'x' + this.streamState.height : (this.activeDisplayObj() ? ' | ' + this.activeDisplayObj()!.width + 'x' + this.activeDisplayObj()!.height : '')}` +
            ` | ${this.telemetry.fps > 0 ? this.telemetry.fps : this.targetFps}fps` +
            `${this.telemetry.kbps > 0 ? ' | ' + (this.telemetry.kbps / 1000).toFixed(1) + 'Mbps' : ''}`
          )
            .fontSize(11)
            .fontColor('#9CA3AF')
            .width('100%')
        }
        .padding({ left: 10, right: 10, top: 7, bottom: 7 })
        .backgroundColor('#121418')
        .borderRadius(8)
        .border({ width: 1, color: '#2B303A' })
        .width('100%')

        Scroll() {
          Column({ space: 12 }) {
            Column({ space: 6 }) {
              Text('快捷方案')
                .fontSize(11)
                .fontWeight(FontWeight.Medium)
                .fontColor('#9CA3AF')
                .width('100%')
              Flex({ wrap: FlexWrap.Wrap, alignItems: ItemAlign.Center }) {
                ForEach(SCENE_PRESETS, (sc: ScenePreset) => {
                  Button(sc.label)
                    .height(28)
                    .fontSize(12)
                    .backgroundColor(this.isSceneActive(sc) ? '#253147' : '#242730')
                    .fontColor(this.isSceneActive(sc) ? '#3B82F6' : '#ECEEF2')
                    .borderRadius(6)
                    .margin({ right: 6, bottom: 6 })
                    .onClick(() => { this.applyScenePreset(sc); })
                }, (sc: ScenePreset) => sc.key)
              }
              .width('100%')
            }
            .width('100%')

            Column({ space: 6 }) {
              Text('画质档位')
                .fontSize(11)
                .fontWeight(FontWeight.Medium)
                .fontColor('#9CA3AF')
                .width('100%')
              Flex({ wrap: FlexWrap.Wrap, alignItems: ItemAlign.Center }) {
                ForEach(QUALITY_PRESETS, (q: QualityPreset) => {
                  Button(q.label)
                    .height(28)
                    .fontSize(12)
                    .backgroundColor(this.qualityKey === q.key ? '#253147' : '#242730')
                    .fontColor(this.qualityKey === q.key ? '#3B82F6' : '#ECEEF2')
                    .borderRadius(6)
                    .margin({ right: 6, bottom: 6 })
                    .onClick(() => {
                      this.qualityKey = q.key;
                      this.targetFps = q.fps;
                      this.targetKbps = 0;
                      this.idleRefine = q.idleRefine;
                      this.applyStreamSettings(`画质: ${q.label}`, true);
                    })
                }, (q: QualityPreset) => q.key)
              }
              .width('100%')
            }
            .width('100%')

            Column({ space: 6 }) {
              Row() {
                Text('传输分辨率')
                  .fontSize(11)
                  .fontWeight(FontWeight.Medium)
                  .fontColor('#9CA3AF')
                  .layoutWeight(1)
                Text('仅缩放传输，不闪电脑屏')
                  .fontSize(10)
                  .fontColor('#6B7280')
              }
              .width('100%')
              Flex({ wrap: FlexWrap.Wrap, alignItems: ItemAlign.Center }) {
                ForEach(RESOLUTION_PRESETS, (r: ResolutionPreset) => {
                  Button(r.label)
                    .height(28)
                    .fontSize(12)
                    .backgroundColor(this.resolutionKey === r.key ? '#253147' : '#242730')
                    .fontColor(this.resolutionKey === r.key ? '#3B82F6' : '#ECEEF2')
                    .borderRadius(6)
                    .margin({ right: 6, bottom: 6 })
                    .onClick(() => {
                      this.resolutionKey = r.key;
                      this.applyStreamSettings(`传输分辨率: ${r.label}`, true);
                    })
                }, (r: ResolutionPreset) => r.key)
              }
              .width('100%')
            }
            .width('100%')

            Column({ space: 6 }) {
              Text('帧率上限')
                .fontSize(11)
                .fontWeight(FontWeight.Medium)
                .fontColor('#9CA3AF')
                .width('100%')
              Flex({ wrap: FlexWrap.Wrap, alignItems: ItemAlign.Center }) {
                ForEach(FPS_PRESETS, (fps: number) => {
                  Button(`${fps} FPS`)
                    .height(28)
                    .fontSize(12)
                    .backgroundColor(this.targetFps === fps ? '#253147' : '#242730')
                    .fontColor(this.targetFps === fps ? '#3B82F6' : '#ECEEF2')
                    .borderRadius(6)
                    .margin({ right: 6, bottom: 6 })
                    .onClick(() => {
                      this.targetFps = fps;
                      this.applyStreamSettings(`帧率上限: ${fps} FPS`, true);
                    })
                }, (fps: number) => String(fps))
              }
              .width('100%')
            }
            .width('100%')

            Column({ space: 6 }) {
              Text('码率上限')
                .fontSize(11)
                .fontWeight(FontWeight.Medium)
                .fontColor('#9CA3AF')
                .width('100%')
              Flex({ wrap: FlexWrap.Wrap, alignItems: ItemAlign.Center }) {
                ForEach(BITRATE_PRESETS, (b: BitratePreset) => {
                  Button(b.label)
                    .height(28)
                    .fontSize(12)
                    .backgroundColor(this.targetKbps === b.kbps ? '#253147' : '#242730')
                    .fontColor(this.targetKbps === b.kbps ? '#3B82F6' : '#ECEEF2')
                    .borderRadius(6)
                    .margin({ right: 6, bottom: 6 })
                    .onClick(() => {
                      this.targetKbps = b.kbps;
                      this.applyStreamSettings(`码率上限: ${b.label}`, true);
                    })
                }, (b: BitratePreset) => String(b.kbps))
              }
              .width('100%')
            }
            .width('100%')

            Column({ space: 6 }) {
              Text('视频编码与清晰增强')
                .fontSize(11)
                .fontWeight(FontWeight.Medium)
                .fontColor('#9CA3AF')
                .width('100%')
              Flex({ wrap: FlexWrap.Wrap, alignItems: ItemAlign.Center }) {
                Button('H.264')
                  .height(28)
                  .fontSize(12)
                  .backgroundColor(this.codecMode === 'h264' ? '#253147' : '#242730')
                  .fontColor(this.codecMode === 'h264' ? '#3B82F6' : '#ECEEF2')
                  .borderRadius(6)
                  .margin({ right: 6, bottom: 6 })
                  .onClick(() => {
                    this.codecMode = 'h264';
                    tsnetBridge.videoReset();
                    this.persistStreamSettings();
                    this.client?.setCodec('h264', this.idleRefine);
                  })

                Button('HEVC')
                  .height(28)
                  .fontSize(12)
                  .enabled(this.sessionInfo?.hevcSupported === true)
                  .backgroundColor(this.codecMode === 'hevc' ? '#253147' : '#242730')
                  .fontColor(this.codecMode === 'hevc' ? '#3B82F6' : (this.sessionInfo?.hevcSupported === true ? '#ECEEF2' : '#565D6A'))
                  .borderRadius(6)
                  .margin({ right: 6, bottom: 6 })
                  .onClick(() => {
                    this.codecMode = 'hevc';
                    tsnetBridge.videoReset();
                    this.persistStreamSettings();
                    this.client?.setCodec('hevc', this.idleRefine);
                  })

                Button('JPEG')
                  .height(28)
                  .fontSize(12)
                  .backgroundColor(this.codecMode === 'jpeg' ? '#253147' : '#242730')
                  .fontColor(this.codecMode === 'jpeg' ? '#3B82F6' : '#ECEEF2')
                  .borderRadius(6)
                  .margin({ right: 6, bottom: 6 })
                  .onClick(() => {
                    this.codecMode = 'jpeg';
                    this.streamState = null;
                    this.persistStreamSettings();
                    this.client?.setCodec('jpeg', this.idleRefine);
                  })

                Button(this.idleRefine ? '静止无损补强:开' : '静止无损补强:关')
                  .height(28)
                  .fontSize(12)
                  .backgroundColor(this.idleRefine ? '#253147' : '#242730')
                  .fontColor(this.idleRefine ? '#3B82F6' : '#ECEEF2')
                  .borderRadius(6)
                  .margin({ right: 6, bottom: 6 })
                  .onClick(() => {
                    this.idleRefine = !this.idleRefine;
                    this.applyStreamSettings(this.idleRefine ? '已开启静止无损补强' : '已关闭静止无损补强', false);
                  })
              }
              .width('100%')
            }
            .width('100%')

            if (this.sessionInfo?.platform === 'win32' && this.sessionInfo?.permissions.control !== false && this.activeDisplayModes().length > 0) {
              Column({ space: 6 }) {
                Row() {
                  Text('远端物理屏分辨率')
                    .fontSize(11)
                    .fontWeight(FontWeight.Medium)
                    .fontColor('#9CA3AF')
                    .layoutWeight(1)
                  Text('切换物理屏会短暂黑屏')
                    .fontSize(10)
                    .fontColor('#6B7280')
                }
                .width('100%')
                Flex({ wrap: FlexWrap.Wrap, alignItems: ItemAlign.Center }) {
                  if (this.displayModeModified) {
                    Button('恢复原分辨率')
                      .height(28)
                      .fontSize(12)
                      .backgroundColor('#3A2910')
                      .fontColor('#FDE68A')
                      .borderRadius(6)
                      .margin({ right: 6, bottom: 6 })
                      .onClick(() => {
                        this.client?.setDisplayMode(this.activeDisplayId, 0, 0, true);
                      })
                  }
                  ForEach(this.activeDisplayModes(), (m: DisplayModeOption) => {
                    Button(`${m.width}x${m.height}`)
                      .height(28)
                      .fontSize(12)
                      .backgroundColor(
                        this.activeDisplayObj() && this.activeDisplayObj()!.width === m.width && this.activeDisplayObj()!.height === m.height
                          ? '#253147'
                          : '#242730'
                      )
                      .fontColor(
                        this.activeDisplayObj() && this.activeDisplayObj()!.width === m.width && this.activeDisplayObj()!.height === m.height
                          ? '#3B82F6'
                          : '#ECEEF2'
                      )
                      .borderRadius(6)
                      .margin({ right: 6, bottom: 6 })
                      .onClick(() => {
                        this.client?.setDisplayMode(this.activeDisplayId, m.width, m.height, false);
                      })
                  }, (m: DisplayModeOption) => `${m.width}x${m.height}`)
                }
                .width('100%')
              }
              .width('100%')
            }
          }
          .width('100%')
        }
        .constraintSize({ maxHeight: 360 })
        .width('100%')
      }
      .width('92%')
      .constraintSize({ maxWidth: 440 })
      .padding(14)
      .backgroundColor('#181B21')
      .borderRadius(12)
      .border({ width: 1, color: '#2E3440' })
      .onClick(() => {})
    }
    .width('100%')
    .height('100%')
    .justifyContent(FlexAlign.Center)
    .backgroundColor('rgba(0,0,0,0.58)')
    .onClick(() => { this.qualitySheetOpen = false; })
  }

  private formatChannelLabel(ch: string): string {
    if (ch === 'tailscale') return '组网';
    if (ch === 'tunnel') return '隧道';
    if (ch === 'relay') return '公网';
    return '局域网';
  }

  @Builder
  private buildWorkspaceHud() {
    if (this.effectiveTier() === 'phone' && this.isLandscape) {
      Row({ space: 6 }) {
        Row()
          .width(7)
          .height(7)
          .borderRadius(4)
          .backgroundColor('#22C55E')
        Text(`${this.telemetry.rttMs > 0 ? `${this.telemetry.rttMs}ms` : '--'} ${this.telemetry.fps}fps`)
          .fontSize(10)
          .fontColor('#8B909A')
          .backgroundColor('#222429')
          .padding({ left: 6, right: 6, top: 2, bottom: 2 })
          .borderRadius(4)

        Scroll() {
          Row({ space: 5 }) {
            this.buildHudActionButtons(true)
          }
        }
        .scrollable(ScrollDirection.Horizontal)
        .scrollBar(BarState.Off)
        .layoutWeight(1)

        Button('断开')
          .height(26)
          .fontSize(11)
          .backgroundColor('#2D1A1C')
          .fontColor('#FCA5A5')
          .borderRadius(6)
          .onClick(() => {
            this.handleDisconnect();
          })
      }
      .width('100%')
      .padding({ left: 12, right: 12, top: 4, bottom: 4 })
      .backgroundColor('#18191C')
      .border({ width: { bottom: 1 }, color: '#2A2D34' })
    } else {
      Column({ space: 6 }) {
        Row({ space: 8 }) {
          Row()
            .width(8)
            .height(8)
            .borderRadius(4)
            .backgroundColor('#22C55E')
          Text(this.sessionInfo?.deviceName || this.sessionInfo?.deviceId || '已连接')
            .fontSize(14)
            .fontWeight(FontWeight.Bold)
            .fontColor('#ECEEF2')
            .maxLines(1)
            .textOverflow({ overflow: TextOverflow.Ellipsis })
            .layoutWeight(1)

          Text(
            `${this.formatChannelLabel(this.telemetry.channel || 'lan')} ${this.telemetry.rttMs > 0 ? `${this.telemetry.rttMs}ms` : '--'} ${this.telemetry.fps}fps`
          )
            .fontSize(11)
            .fontColor('#8B909A')
            .backgroundColor('#222429')
            .padding({ left: 8, right: 8, top: 3, bottom: 3 })
            .borderRadius(4)

          Button('断开')
            .height(28)
            .fontSize(11)
            .backgroundColor('#2D1A1C')
            .fontColor('#FCA5A5')
            .borderRadius(6)
            .onClick(() => {
              this.handleDisconnect();
            })
        }
        .width('100%')

        Scroll() {
          Row({ space: 6 }) {
            this.buildHudActionButtons(false)
          }
        }
        .scrollable(ScrollDirection.Horizontal)
        .scrollBar(BarState.Off)
        .width('100%')
      }
      .width('100%')
      .padding({ left: 12, right: 12, top: 8, bottom: 8 })
      .backgroundColor('#18191C')
      .border({ width: { bottom: 1 }, color: '#2A2D34' })
    }
  }

  build() {
    Stack({ alignContent: Alignment.Top }) {
      Column() {
        if (this.connState !== 'connected') {
          this.buildConnectHeader()
          if (!IS_AGC_RELEASE && this.availableUpdate !== null && !this.updateDismissed) {
            Row({ space: 8 }) {
              Text(`发现新版本 v${this.availableUpdate.latestVersion}`)
                .fontSize(12)
                .fontWeight(FontWeight.Medium)
                .fontColor(this.theme().accent)
                .layoutWeight(1)
              Button('去下载')
                .height(26)
                .fontSize(11)
                .fontWeight(FontWeight.Medium)
                .backgroundColor(this.theme().accent)
                .fontColor('#FFFFFF')
                .borderRadius(6)
                .onClick(() => {
                  const target = this.availableUpdate?.downloadUrl || this.availableUpdate?.releaseUrl || '';
                  if (target.length > 0) this.openExternalUpdateUrl(target);
                })
              Text('关闭')
                .fontSize(11)
                .fontColor(this.theme().textMuted)
                .padding({ left: 4, right: 4 })
                .onClick(() => {
                  this.updateDismissed = true;
                })
            }
            .width('100%')
            .padding({ left: 14, right: 14, top: 6, bottom: 6 })
            .backgroundColor(this.theme().accentSoft)
            .border({ width: { bottom: 1 }, color: this.theme().border })
          }
          Column() {
            ConnectPane({
              tier: this.effectiveTier(),
              connecting: this.connState === 'connecting',
              errorMsg: this.errorMsg,
              onlineDevices: this.onlineDevices,
              recentDevices: this.recentDevices,
              scanningLan: this.scanningLan,
              tsnetStatus: this.tsnetStatus,
              phoneShareStatus: this.phoneShareStatus,
              isDark: this.isDarkTheme,
              privacyAccepted: this.privacyAccepted,
              mode: $mode,
              serverUrl: $serverUrl,
              deviceId: $deviceId,
              pin: $pin,
              onSubmitConnect: () => { void this.handleConnect(); },
              onQuickConnect: (tab: string) => {
                this.desiredInitialTab = tab;
                void this.handleConnect();
              },
              onRecentUpdated: (list: RecentDeviceItem[]) => {
                this.recentDevices = list;
              },
              onRefreshRelay: () => { void this.refreshRelayDevices(); },
              onScanLan: () => { void this.scanLan(); },
              onToggleTsnet: (enabled: boolean, authKey: string) => { void this.handleToggleTsnet(enabled, authKey); },
              onLogoutTsnet: () => { void this.handleLogoutTsnet(); },
              onTogglePhoneShare: (enabled: boolean) => { void this.handleTogglePhoneShare(enabled); },
              onRestartPhoneShare: () => { void this.restartPhoneShareWithSavedPin(); },
              onAccountChanged: () => { this.startAccountHeartbeat(); },
              onToast: (msg: string) => { this.showToast(msg); },
              onOpenLegalDoc: (docType: string) => { this.activeLegalModal = docType; },
            })
          }
          .layoutWeight(1)
          .width('100%')
        } else {
          if (!this.hudCollapsed || this.activeTab !== 'screen') {
            this.buildWorkspaceHud()
          }
          Column() {
            if (this.activeTab === 'split' && this.effectiveTier() === 'desktop') {
              Row() {
                Column() {
                  ScreenPane({
                    tier: this.effectiveTier(),
                    isLandscape: this.isLandscape,
                    compactChrome: false,
                    frameAspect: this.frameAspect,
                    videoActive: this.videoActive,
                    pixelMap: $pixelMap,
                    frameMeta: $frameMeta,
                    cursorX: this.cursorX,
                    cursorY: this.cursorY,
                    cursorShape: this.cursorShape,
                    canControl: this.sessionInfo?.permissions.control !== false,
                    audioEnabled: this.audioEnabled,
                    isDark: this.isDarkTheme,
                    scaleMode: this.screenScaleMode,
                    client: this.client,
                    onExitImmersive: () => { this.hudCollapsed = false; },
                    onToggleAudio: () => { void this.toggleAudio(); },
                    onDisconnect: () => { this.handleDisconnect(); },
                    onZoomLevel: (z: number) => { this.handleZoomLevel(z); },
                  })
                }
                .layoutWeight(3)
                .height('100%')

                Column() {
                  TerminalPane({
                    tier: this.effectiveTier(),
                    termId: this.termId,
                    termStatus: this.termStatus,
                    output: this.termOutput,
                    activeShell: this.activeShell,
                    isDark: this.isDarkTheme,
                    client: this.client,
                    onRestartShell: (sh: string) => { this.restartShell(sh); },
                    onClearOutput: () => { this.termOutput = ''; },
                  })
                }
                .layoutWeight(2)
                .height('100%')
                .border({ width: { left: 1 }, color: this.theme().border })
              }
              .width('100%')
              .height('100%')
            } else if (this.activeTab === 'terminal') {
              TerminalPane({
                tier: this.effectiveTier(),
                termId: this.termId,
                termStatus: this.termStatus,
                output: this.termOutput,
                activeShell: this.activeShell,
                isDark: this.isDarkTheme,
                client: this.client,
                onRestartShell: (sh: string) => { this.restartShell(sh); },
                onClearOutput: () => { this.termOutput = ''; },
              })
            } else if (this.activeTab === 'files') {
              FilePane({
                roots: this.fsRoots,
                currentPath: this.fsCurrentPath,
                parentPath: this.fsParentPath,
                items: this.fsItems,
                loading: this.fsLoading,
                editingPath: this.fsEditingPath,
                editingContent: this.fsEditingContent,
                editingTruncated: this.fsEditingTruncated,
                isDark: this.isDarkTheme,
                client: this.client,
                onCloseEditor: () => { this.fsEditingPath = ''; },
                onToast: (msg: string) => { this.showToast(msg); },
              })
            } else {
              ScreenPane({
                tier: this.effectiveTier(),
                isLandscape: this.isLandscape,
                compactChrome: this.hudCollapsed,
                frameAspect: this.frameAspect,
                videoActive: this.videoActive,
                pixelMap: $pixelMap,
                frameMeta: $frameMeta,
                cursorX: this.cursorX,
                cursorY: this.cursorY,
                cursorShape: this.cursorShape,
                canControl: this.sessionInfo?.permissions.control !== false,
                audioEnabled: this.audioEnabled,
                isDark: this.isDarkTheme,
                scaleMode: this.screenScaleMode,
                client: this.client,
                onExitImmersive: () => { this.hudCollapsed = false; },
                onToggleAudio: () => { void this.toggleAudio(); },
                onDisconnect: () => { this.handleDisconnect(); },
                    onZoomLevel: (z: number) => { this.handleZoomLevel(z); },
              })
            }
          }
          .width('100%')
          .layoutWeight(1)
        }
      }
      .width('100%')
      .height('100%')
      .backgroundColor(this.connState === 'connected' ? '#0B0C0E' : this.theme().bgApp)

      if (this.connState === 'connected' && this.chatOpen) {
        Column({ space: 10 }) {
          Row() {
            Text('会话聊天')
              .fontSize(15)
              .fontWeight(FontWeight.Bold)
              .fontColor(this.theme().text)
              .layoutWeight(1)
            Button('收起')
              .height(28)
              .fontSize(11)
              .backgroundColor(this.theme().bgSubtle)
              .fontColor(this.theme().textMuted)
              .borderRadius(6)
              .onClick(() => { this.chatOpen = false; })
          }
          .width('100%')

          List({ space: 8 }) {
            ForEach(this.chatMessages, (m: ChatMessageItem) => {
              ListItem() {
                Row() {
                  if (m.mine) {
                    Blank().layoutWeight(1)
                  }
                  Column({ space: 3 }) {
                    Text(m.text)
                      .fontSize(13)
                      .fontColor(m.mine ? '#FFFFFF' : this.theme().text)
                  }
                  .padding({ left: 10, right: 10, top: 7, bottom: 7 })
                  .backgroundColor(m.mine ? this.theme().accent : this.theme().bgSubtle)
                  .borderRadius(8)
                  .constraintSize({ maxWidth: '82%' })
                  if (!m.mine) {
                    Blank().layoutWeight(1)
                  }
                }
                .width('100%')
              }
            }, (m: ChatMessageItem) => m.id)
          }
          .layoutWeight(1)
          .width('100%')

          Row({ space: 8 }) {
            TextInput({ text: this.chatDraft, placeholder: '输入沟通内容...' })
              .layoutWeight(1)
              .height(38)
              .fontSize(13)
              .fontColor(this.theme().text)
              .placeholderColor(this.theme().textDim)
              .backgroundColor(this.theme().bgInset)
              .borderRadius(8)
              .border({ width: 1, color: this.theme().borderStrong })
              .onChange((v: string) => { this.chatDraft = v; })
              .onSubmit(() => {
                const txt = this.chatDraft.trim();
                if (!txt) return;
                const sentId = this.client?.sendChat(txt) || `local-${Date.now()}`;
                const list = this.chatMessages.slice(-199);
                list.push({ id: sentId, sender: '本机', text: txt, mine: true, ts: Date.now() });
                this.chatMessages = list;
                this.chatDraft = '';
              })
            Button('发送')
              .height(38)
              .fontSize(12)
              .backgroundColor(this.theme().accent)
              .fontColor('#FFFFFF')
              .borderRadius(8)
              .onClick(() => {
                const txt = this.chatDraft.trim();
                if (!txt) return;
                const sentId = this.client?.sendChat(txt) || `local-${Date.now()}`;
                const list = this.chatMessages.slice(-199);
                list.push({ id: sentId, sender: '本机', text: txt, mine: true, ts: Date.now() });
                this.chatMessages = list;
                this.chatDraft = '';
              })
          }
          .width('100%')
        }
        .width('84%')
        .constraintSize({ maxWidth: 340 })
        .height('72%')
        .padding(14)
        .backgroundColor(this.theme().bgSurface)
        .borderRadius(10)
        .border({ width: 1, color: this.theme().borderStrong })
        .margin({ top: 64, right: 12 })
        .alignSelf(ItemAlign.End)
      }

      if (this.qualitySheetOpen && this.connState === 'connected') {
        this.buildQualitySheet()
      }

      if (this.reconnectBanner.length > 0) {
        Text(this.reconnectBanner)
          .fontSize(12)
          .fontColor('#FDE68A')
          .backgroundColor('#3A2910')
          .padding({ left: 14, right: 14, top: 8, bottom: 8 })
          .borderRadius(8)
          .border({ width: 1, color: '#EAB308' })
          .margin({ top: 14 })
      } else if (this.toast.length > 0) {
        Text(this.toast)
          .fontSize(12)
          .fontColor('#ECEEF2')
          .backgroundColor('#18191C')
          .padding({ left: 14, right: 14, top: 8, bottom: 8 })
          .borderRadius(8)
          .border({ width: 1, color: '#3A3E47' })
          .margin({ top: 14 })
      }

      if (this.privacyChecked && !this.privacyAccepted) {
        Column() {
          Column({ space: 12 }) {
            Text('用户协议与隐私政策')
              .fontSize(17)
              .fontWeight(FontWeight.Bold)
              .fontColor(this.theme().text)
              .width('100%')

            if (this.legalDocType.length > 0) {
              Scroll() {
                Text(
                  this.legalDocType === 'privacy'
                    ? PRIVACY_POLICY_TEXT
                    : TERMS_OF_SERVICE_TEXT
                )
                  .fontSize(12)
                  .fontColor(this.theme().textMuted)
                  .lineHeight(20)
                  .width('100%')
              }
              .constraintSize({ maxHeight: 260 })
              .width('100%')

              Row({ space: 12 }) {
                Text('在浏览器中查看完整正文')
                  .fontSize(12)
                  .fontColor(this.theme().accent)
                  .onClick(() => {
                    this.openExternalUpdateUrl(
                      this.legalDocType === 'privacy'
                        ? `${DEFAULT_SERVER}/privacy`
                        : `${DEFAULT_SERVER}/terms`,
                    );
                  })
                Blank()
                Text('返回')
                  .fontSize(12)
                  .fontColor(this.theme().textMuted)
                  .onClick(() => { this.legalDocType = ''; })
              }
              .width('100%')
            } else {
              Text('感谢使用 RemoteDeck！为保护您的个人信息与设备安全，在您开始使用前请阅读并确认以下条款：')
                .fontSize(13)
                .fontColor(this.theme().textMuted)
                .lineHeight(20)
                .width('100%')

              Text('在您点击“同意并继续”之前，本应用不会发起任何联网请求、不会扫描局域网设备，也不会上报本机状态。同意后，我们仅在提供远程连接、设备在线状态及您主动开启投屏/文件传输时使用必要网络能力。')
                .fontSize(12)
                .fontColor(this.theme().textDim)
                .lineHeight(19)
                .width('100%')

              Row({ space: 14 }) {
                Text('《用户协议》')
                  .fontSize(13)
                  .fontColor(this.theme().accent)
                  .onClick(() => { this.legalDocType = 'terms'; })
                Text('《隐私政策》')
                  .fontSize(13)
                  .fontColor(this.theme().accent)
                  .onClick(() => { this.legalDocType = 'privacy'; })
              }
              .width('100%')
            }

            Row({ space: 10 }) {
              Button('不同意并退出')
                .layoutWeight(1)
                .height(40)
                .fontSize(13)
                .backgroundColor(this.theme().bgSubtle)
                .fontColor(this.theme().textMuted)
                .borderRadius(8)
                .onClick(() => { this.declinePrivacyPolicy(); })

              Button('同意并继续')
                .layoutWeight(1)
                .height(40)
                .fontSize(13)
                .fontWeight(FontWeight.Bold)
                .backgroundColor(this.theme().accent)
                .fontColor('#FFFFFF')
                .borderRadius(8)
                .onClick(() => { void this.acceptPrivacyPolicy(); })
            }
            .width('100%')
            .margin({ top: 4 })
          }
          .width('88%')
          .constraintSize({ maxWidth: 400 })
          .padding(20)
          .backgroundColor(this.theme().bgSurface)
          .borderRadius(12)
          .border({ width: 1, color: this.theme().borderStrong })
        }
        .width('100%')
        .height('100%')
        .backgroundColor('#CC000000')
        .justifyContent(FlexAlign.Center)
      }

      if (this.privacyAccepted && this.activeLegalModal.length > 0) {
        Column() {
          Column({ space: 12 }) {
            Text(this.activeLegalModal === 'privacy' ? PRIVACY_POLICY_TITLE : TERMS_OF_SERVICE_TITLE)
              .fontSize(17)
              .fontWeight(FontWeight.Bold)
              .fontColor(this.theme().text)
              .width('100%')

            Scroll() {
              Text(this.activeLegalModal === 'privacy' ? PRIVACY_POLICY_TEXT : TERMS_OF_SERVICE_TEXT)
                .fontSize(12.5)
                .fontColor(this.theme().textMuted)
                .lineHeight(20)
                .width('100%')
            }
            .constraintSize({ maxHeight: '58%' })
            .width('100%')

            Row({ space: 14 }) {
              Text('在浏览器中打开')
                .fontSize(12)
                .fontColor(this.theme().accent)
                .onClick(() => {
                  this.openExternalUpdateUrl(
                    this.activeLegalModal === 'privacy'
                      ? `${DEFAULT_SERVER}/privacy`
                      : `${DEFAULT_SERVER}/terms`,
                  );
                })
              Text('复制链接')
                .fontSize(12)
                .fontColor(this.theme().textMuted)
                .onClick(() => {
                  this.copyExternalUpdateUrl(
                    this.activeLegalModal === 'privacy'
                      ? `${DEFAULT_SERVER}/privacy`
                      : `${DEFAULT_SERVER}/terms`,
                  );
                })
              Blank()
            }
            .width('100%')

            Button('关闭')
              .width('100%')
              .height(40)
              .fontSize(13)
              .fontWeight(FontWeight.Medium)
              .backgroundColor(this.theme().accent)
              .fontColor('#FFFFFF')
              .borderRadius(8)
              .onClick(() => { this.activeLegalModal = ''; })
          }
          .width('88%')
          .constraintSize({ maxWidth: 460 })
          .padding(20)
          .backgroundColor(this.theme().bgSurface)
          .borderRadius(12)
          .border({ width: 1, color: this.theme().borderStrong })
        }
        .width('100%')
        .height('100%')
        .backgroundColor('#CC000000')
        .justifyContent(FlexAlign.Center)
      }
    }
    .width('100%')
    .height('100%')
    .onAreaChange((_oldArea: Area, newArea: Area) => {
      const w = Number(newArea.width);
      const h = Number(newArea.height);
      if (w <= 0 || h <= 0) return;
      this.isLandscape = w > h;
      const minDim = Math.min(w, h);
      if (minDim < 520) {
        this.detectedTier = 'phone';
      } else if (w >= 900) {
        this.detectedTier = 'desktop';
      } else {
        this.detectedTier = 'tablet';
      }
    })
  }
}
