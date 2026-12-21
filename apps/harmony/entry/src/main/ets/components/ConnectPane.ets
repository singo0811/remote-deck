import { Want, common } from '@kit.AbilityKit';
import { pasteboard } from '@kit.BasicServicesKit';
import { preferences } from '@kit.ArkData';
import { scanBarcode } from '@kit.ScanKit';
import {
  DEFAULT_SERVER,
  PhoneShareStatus,
  RecentDeviceItem,
  RemoteDeviceInfo,
  emptyPhoneShareStatus,
  generateSecurePin,
  parseConnectUrl,
} from '../protocol/Protocol';
import { TsnetPeer, TsnetStatus, emptyTsnetStatus } from '../protocol/TsnetClient';
import { IS_AGC_RELEASE } from '../protocol/AppChannel';
import { AccountPane } from './AccountPane';
import { RecentStore } from '../storage/RecentStore';
import { ThemeColors, getTheme } from '../theme/Theme';
import { http } from '@kit.NetworkKit';

interface AcctDevice {
  deviceId?: string;
  name?: string;
  online?: boolean;
}

interface JsonHeader {
  'Content-Type': string;
  Authorization?: string;
}

interface AcctListResult {
  ok?: boolean;
  devices?: AcctDevice[];
}

@Component
export struct ConnectPane {
  @Prop tier: string = 'phone';
  @Prop connecting: boolean = false;
  @Prop errorMsg: string = '';
  @Prop onlineDevices: RemoteDeviceInfo[] = [];
  @Prop recentDevices: RecentDeviceItem[] = [];
  @Prop scanningLan: boolean = false;
  @State myCode: string = '';
  @State myPin: string = '';
  @State pinDraft: string = '';
  @State editingPin: boolean = false;
  @State acctDevices: AcctDevice[] = [];
  @Prop tsnetStatus: TsnetStatus = emptyTsnetStatus();
  @Prop phoneShareStatus: PhoneShareStatus = emptyPhoneShareStatus();
  @Prop isDark: boolean = false;
  @Prop @Watch('onPrivacyAcceptedChange') privacyAccepted: boolean = false;

  @Link mode: string;
  @Link serverUrl: string;
  @Link deviceId: string;
  @Link pin: string;

  onSubmitConnect: () => void = () => {};
  onQuickConnect: (tab: string) => void = () => {};
  onRecentUpdated: (list: RecentDeviceItem[]) => void = () => {};
  onRefreshRelay: () => void = () => {};
  onScanLan: () => void = () => {};
  onToggleTsnet: (enabled: boolean, authKey: string) => void = () => {};
  onLogoutTsnet: () => void = () => {};
  onTogglePhoneShare: (enabled: boolean) => void = () => {};
  onRestartPhoneShare: () => void = () => {};
  onAccountChanged: () => void = () => {};
  onToast: (msg: string) => void = () => {};
  onOpenLegalDoc: (docType: string) => void = () => {};

  @State promptDevice: RemoteDeviceInfo | null = null;
  @State promptPin: string = '';
  @State promptTargetTab: string = 'screen';
  @State showAdvancedServer: boolean = false;
  @State tsnetAuthKeyInput: string = '';
  @State showTsnetCard: boolean = false;
  @State activeSection: string = 'connect'; // 'connect' | 'devices' | 'account'
  @State lastHomeSection: string = 'connect'; // 'connect' | 'devices'
  @State listFilterTab: string = 'recent'; // 'recent' | 'fav'
  @State editTarget: RecentDeviceItem | null = null;
  @State editAlias: string = '';
  @State editNote: string = '';
  @State editTags: string = '';
  @State editMac: string = '';
  private mainScroller: Scroller = new Scroller();

  private t(): ThemeColors {
    return getTheme(this.isDark);
  }

  private isWideLayout(): boolean {
    return this.tier === 'desktop' || this.tier === 'tablet';
  }

  private filteredRecent(): RecentDeviceItem[] {
    if (this.listFilterTab === 'fav') {
      return this.recentDevices.filter((x) => x.favorite === true);
    }
    return this.recentDevices;
  }

  private nearbyDevices(): RemoteDeviceInfo[] {
    return this.onlineDevices.filter((d) => !this.acctDevices.some((a) => a.deviceId === d.deviceId));
  }

  private async toggleFav(deviceId: string, serverUrl: string = ''): Promise<void> {
    const next = await RecentStore.getInstance().toggleFavorite(deviceId, serverUrl);
    this.onRecentUpdated(next);
  }

  private async saveEditedMeta(): Promise<void> {
    if (!this.editTarget) return;
    const tagArr = this.editTags
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    const next = await RecentStore.getInstance().updateMeta(
      this.editTarget.deviceId,
      this.editAlias,
      this.editNote,
      tagArr,
      this.editMac,
      this.editTarget.serverUrl,
    );
    this.onRecentUpdated(next);
    this.editTarget = null;
  }

  private formatDeviceChannelHints(dev: RemoteDeviceInfo): string {
    const tags: string[] = [];
    const hasLan = dev.lanEndpoints.some((ep) => ep.kind === 'lan');
    const hasMesh = dev.lanEndpoints.some((ep) => ep.kind === 'tailscale');
    if (hasLan) tags.push('局域网');
    if (hasMesh) tags.push('组网');
    if (dev.tunnelUrl && dev.tunnelUrl.length > 0) tags.push('外网可用');
    return tags.length > 0 ? tags.join(' ') : '在线';
  }

  private async loadIdentity(): Promise<void> {
    try {
      const ctx = this.getUIContext().getHostContext() as common.UIAbilityContext;
      const store = await preferences.getPreferences(ctx, 'remotedeck_account');
      const code = (await store.get('phone_device_id', '')) as string;
      let pin = (await store.get('phone_pin', '')) as string;
      if (pin.length === 0) {
        pin = generateSecurePin(8);
        await store.put('phone_pin', pin);
        await store.flush();
      }
      this.myCode = code.length > 0 ? code : '未登录';
      this.myPin = pin;
      this.pinDraft = pin;
    } catch {
      this.myCode = this.myCode.length > 0 ? this.myCode : '未登录';
    }
  }

  private async savePin(): Promise<void> {
    const next = this.pinDraft.trim().toUpperCase();
    if (next.length < 6) {
      this.onToast('验证码至少 6 位');
      return;
    }
    try {
      const ctx = this.getUIContext().getHostContext() as common.UIAbilityContext;
      const store = await preferences.getPreferences(ctx, 'remotedeck_account');
      await store.put('phone_pin', next);
      await store.flush();
      this.myPin = next;
      this.editingPin = false;
      if (this.phoneShareStatus.running) {
        this.onRestartPhoneShare();
        this.onToast('验证码已更新，已同步重启手机投屏');
      } else {
        this.onToast('验证码已更新');
      }
    } catch {
      this.onToast('保存失败');
    }
  }

  aboutToAppear(): void {
    void this.loadIdentity();
    if (this.privacyAccepted) {
      void this.loadAccountDevices();
    }
  }

  onPrivacyAcceptedChange(): void {
    if (this.privacyAccepted) {
      void this.loadIdentity();
      void this.loadAccountDevices();
    }
  }

  private async loadAccountDevices(): Promise<void> {
    if (!this.privacyAccepted) return;
    try {
      const ctx = this.getUIContext().getHostContext() as common.UIAbilityContext;
      const store = await preferences.getPreferences(ctx, 'remotedeck_account');
      const token = (await store.get('token', '')) as string;
      if (token.length === 0) {
        this.acctDevices = [];
        return;
      }
      const req = http.createHttp();
      try {
        const rawServer = ((await store.get('server_url', '')) as string).trim().replace(/\/+$/, '');
        const server = rawServer.length > 0 ? rawServer : DEFAULT_SERVER;
        const header: JsonHeader = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` };
        const res = await req.request(`${server}/api/auth/devices`, {
          method: http.RequestMethod.GET,
          header: header,
          connectTimeout: 10000,
          readTimeout: 10000,
        });
        const text = typeof res.result === 'string' ? res.result : '';
        const parsed = JSON.parse(text) as AcctListResult;
        if (parsed.ok === true) this.acctDevices = parsed.devices ?? [];
      } finally {
        req.destroy();
      }
    } catch {
      // Keep whatever list we had.
    }
  }

  @Builder
  private buildSelfCard() {
    Column({ space: 14 }) {
      Row({ space: 8 }) {
        Text('本机')
          .fontSize(15)
          .fontWeight(FontWeight.Bold)
          .fontColor(this.t().text)
          .fontFamily('HarmonyOS Sans')
          .layoutWeight(1)
        Text('复制代码')
          .fontSize(12)
          .fontColor(this.t().accent)
          .onClick(() => {
            const data = pasteboard.createData(pasteboard.MIMETYPE_TEXT_PLAIN, this.myCode);
            pasteboard.getSystemPasteboard().setData(data).then(() => this.onToast('已复制'));
          })
      }
      .width('100%')

      Column({ space: 6 }) {
        Text('设备代码')
          .fontSize(12)
          .fontColor(this.t().textMuted)
        Text(this.myCode)
          .fontSize(22)
          .fontWeight(FontWeight.Bold)
          .fontColor(this.t().text)
          .fontFamily('HarmonyOS Sans')
      }
      .alignItems(HorizontalAlign.Start)
      .width('100%')

      Column({ space: 6 }) {
        Row({ space: 6 }) {
          Text('访问密码')
            .fontSize(12)
            .fontColor(this.t().textMuted)
            .layoutWeight(1)
          if (!this.editingPin) {
            Text('自定义')
              .fontSize(12)
              .fontColor(this.t().accent)
              .onClick(() => {
                this.pinDraft = this.myPin;
                this.editingPin = true;
              })
          }
        }
        .width('100%')

        if (this.editingPin) {
          Row({ space: 8 }) {
            TextInput({ text: this.pinDraft, placeholder: '6-12 位' })
              .height(42)
              .layoutWeight(1)
              .fontSize(16)
              .fontColor(this.t().text)
              .placeholderColor(this.t().textDim)
              .backgroundColor(this.t().bgInset)
              .borderRadius(8)
              .border({ width: 1, color: this.t().border })
              .padding({ left: 14, right: 14 })
              .onChange((v: string) => { this.pinDraft = v.toUpperCase(); })
            Button('保存')
              .height(42)
              .width(72)
              .fontSize(13)
              .fontColor('#FFFFFF')
              .backgroundColor(this.t().accent)
              .borderRadius(8)
              .onClick(() => { void this.savePin(); })
          }
          .width('100%')
        } else {
          Text(this.myPin)
            .fontSize(22)
            .fontWeight(FontWeight.Bold)
            .fontColor(this.t().text)
            .fontFamily('HarmonyOS Sans')
        }
      }
      .alignItems(HorizontalAlign.Start)
      .width('100%')
    }
    .width('100%')
    .padding(16)
    .backgroundColor(this.t().bgSurface)
    .borderRadius(10)
    .border({ width: 1, color: this.t().border })
    .alignItems(HorizontalAlign.Start)
  }


  private openExternalUrl(url: string): void {
    if (!url.startsWith('https://')) {
      this.copyUrlToClipboard(url, '链接');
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
        this.onToast('无法拉起系统浏览器，请点击复制链接后在浏览器打开');
      });
    } catch {
      this.onToast('无法拉起系统浏览器，请点击复制链接');
    }
  }

  private copyUrlToClipboard(url: string, label: string): void {
    try {
      const data = pasteboard.createData(pasteboard.MIMETYPE_TEXT_PLAIN, url);
      pasteboard.getSystemPasteboard().setData(data).then(() => {
        this.onToast(`已复制${label}`);
      }).catch(() => {
        this.onToast('复制失败');
      });
    } catch {
      this.onToast('复制失败');
    }
  }

  private findSavedPin(targetDeviceId: string): string {
    if (this.deviceId.trim() === targetDeviceId && this.pin.trim().length > 0) {
      return this.pin.trim();
    }
    for (let i = 0; i < this.recentDevices.length; i++) {
      const r = this.recentDevices[i];
      if (r.deviceId === targetDeviceId && r.pin && r.pin.length > 0) {
        return r.pin;
      }
    }
    return '';
  }

  private isDeviceOnline(targetDeviceId: string): boolean {
    for (let i = 0; i < this.onlineDevices.length; i++) {
      if (this.onlineDevices[i].deviceId === targetDeviceId && this.onlineDevices[i].online) {
        return true;
      }
    }
    return false;
  }

  private connectAccountDevice(id: string): void {
    const match = this.onlineDevices.find((d) => d.deviceId === id);
    if (match) {
      this.quickRemoteDevice(match);
      return;
    }
    this.mode = 'relay';
    this.serverUrl = '';
    this.deviceId = id;
    this.promptTargetTab = 'screen';
    this.promptDevice = {
      deviceId: id,
      deviceName: id,
      platform: '',
      online: true,
      displays: [],
      lanEndpoints: [],
      tunnelUrl: '',
    };
    this.promptPin = this.findSavedPin(id);
  }

  private quickRemoteDevice(dev: RemoteDeviceInfo, targetTab: string = 'screen'): void {
    this.deviceId = dev.deviceId;
    if (dev.lanEndpoints.length > 0) {
      this.mode = 'direct';
      this.serverUrl = dev.lanEndpoints[0].httpUrl || dev.lanEndpoints[0].wsUrl;
    } else if (dev.tunnelUrl && dev.tunnelUrl.length > 0) {
      this.mode = 'direct';
      this.serverUrl = dev.tunnelUrl;
    }
    const savedPin = this.findSavedPin(dev.deviceId);
    if (savedPin.length > 0) {
      this.pin = savedPin;
      this.onToast(`正在连接 ${dev.deviceName || dev.deviceId}...`);
      this.onQuickConnect(targetTab);
      return;
    }
    this.promptTargetTab = targetTab;
    this.promptDevice = dev;
    this.promptPin = '';
  }

  private quickRemoteRecent(item: RecentDeviceItem, targetTab: string = 'screen'): void {
    this.mode = item.mode;
    this.serverUrl = item.serverUrl || item.tunnelUrl || '';
    this.deviceId = item.deviceId;
    for (let i = 0; i < this.onlineDevices.length; i++) {
      const d = this.onlineDevices[i];
      if (d.deviceId === item.deviceId) {
        if (d.lanEndpoints.length > 0) {
          this.mode = 'direct';
          this.serverUrl = d.lanEndpoints[0].httpUrl || d.lanEndpoints[0].wsUrl;
        } else if (d.tunnelUrl && d.tunnelUrl.length > 0) {
          this.mode = 'direct';
          this.serverUrl = d.tunnelUrl;
        }
        break;
      }
    }
    if (item.pin && item.pin.length > 0) {
      this.pin = item.pin;
      this.onToast(`正在连接 ${item.alias || item.deviceName || item.deviceId}...`);
      this.onQuickConnect(targetTab);
      return;
    }
    this.promptTargetTab = targetTab;
    this.promptDevice = {
      deviceId: item.deviceId,
      deviceName: item.alias || item.deviceName || item.deviceId,
      platform: 'win32',
      online: this.isDeviceOnline(item.deviceId),
      displays: [],
      lanEndpoints: item.lanEndpoints || [],
      tunnelUrl: item.tunnelUrl || '',
    };
    this.promptPin = '';
  }

  private async handleScanQr(): Promise<void> {
    if (!canIUse('SystemCapability.Multimedia.Scan.ScanBarcode')) {
      this.onToast('当前设备不支持相机扫码');
      return;
    }
    try {
      const ctx = this.getUIContext().getHostContext() as common.UIAbilityContext;
      const result = await scanBarcode.startScanForResult(ctx);
      const raw = result?.originalValue || '';
      if (!raw) return;
      const parsed = parseConnectUrl(raw);
      if (!parsed) {
        this.onToast('未能识别该二维码中的连接地址');
        return;
      }
      this.mode = parsed.mode;
      this.serverUrl = parsed.serverUrl;
      if (parsed.deviceId) {
        this.deviceId = parsed.deviceId;
      }
      if (parsed.pin) {
        this.pin = parsed.pin;
        this.onToast('已识别二维码，正在自动连接...');
        this.onSubmitConnect();
        return;
      }
      this.onToast('已识别设备，请输入密码');
    } catch {
      this.onToast('已取消扫码或当前设备不支持相机扫码');
    }
  }

  @Builder
  private buildTsnetCard() {
    if (!IS_AGC_RELEASE) {
      Column({ space: 12 }) {
      Row({ space: 10 }) {
        Column({ space: 3 }) {
          Row({ space: 6 }) {
            Row()
              .width(8)
              .height(8)
              .borderRadius(4)
              .backgroundColor(
                this.tsnetStatus.tailscaleIp.length > 0
                  ? '#22C55E'
                  : this.tsnetStatus.enabled
                    ? '#EAB308'
                    : '#525763'
              )
            Text('组网')
              .fontSize(15)
              .fontWeight(FontWeight.Bold)
              .fontColor('#ECEEF2')
          }
          Text(
            this.tsnetStatus.tailscaleIp.length > 0
              ? `已组网 在线节点 ${this.tsnetStatus.peers.filter((p) => p.online).length}`
              : this.tsnetStatus.authUrl.length > 0
                ? '等待在浏览器登录授权同账号'
                : this.tsnetStatus.enabled
                  ? `状态: ${this.tsnetStatus.state || '启动中...'}`
                  : '无需额外软件'
          )
            .fontSize(12)
            .fontColor('#8B909A')
        }
        .layoutWeight(1)
        .alignItems(HorizontalAlign.Start)

        Button(this.tsnetStatus.enabled ? '关闭' : '开启组网')
          .height(34)
          .fontSize(12)
          .fontWeight(FontWeight.Medium)
          .backgroundColor(this.tsnetStatus.enabled ? '#2D1A1C' : '#3B82F6')
          .fontColor(this.tsnetStatus.enabled ? '#FCA5A5' : '#FFFFFF')
          .borderRadius(8)
          .onClick(() => {
            this.showTsnetCard = true;
            this.onToggleTsnet(!this.tsnetStatus.enabled, this.tsnetAuthKeyInput);
          })
      }
      .width('100%')

      if (this.tsnetStatus.enabled || this.showTsnetCard) {
        if (this.tsnetStatus.lastError.length > 0) {
          Text(this.tsnetStatus.lastError)
            .width('100%')
            .fontSize(11)
            .fontColor('#FCA5A5')
            .backgroundColor('#2D1A1C')
            .borderRadius(6)
            .border({ width: 1, color: '#5F252B' })
            .padding(10)
        }

        if (this.tsnetStatus.authUrl.length > 0) {
          Column({ space: 8 }) {
            Text('请用浏览器打开下方链接，登录与电脑端相同的 Tailscale 账号完成一次绑定：')
              .fontSize(12)
              .fontColor('#ECEEF2')
              .width('100%')
            Row({ space: 8 }) {
              Button('打开授权登录')
                .layoutWeight(1)
                .height(36)
                .fontSize(12)
                .fontWeight(FontWeight.Bold)
                .backgroundColor('#3B82F6')
                .fontColor('#FFFFFF')
                .borderRadius(8)
                .onClick(() => {
                  this.openExternalUrl(this.tsnetStatus.authUrl);
                })
              Button('复制链接')
                .height(36)
                .fontSize(12)
                .backgroundColor('#222429')
                .fontColor('#ECEEF2')
                .borderRadius(8)
                .border({ width: 1, color: '#2A2D34' })
                .onClick(() => {
                  this.copyUrlToClipboard(this.tsnetStatus.authUrl, 'Tailscale 登录链接');
                })
            }
            .width('100%')
          }
          .width('100%')
          .padding(12)
          .backgroundColor('#111214')
          .borderRadius(8)
          .border({ width: 1, color: '#2A2D34' })
        }

        if (this.tsnetStatus.tailscaleIp.length === 0) {
          Row({ space: 8 }) {
            TextInput({
              text: this.tsnetAuthKeyInput,
              placeholder: '可选：填入 Auth Key (tskey-auth-...)',
            })
              .layoutWeight(1)
              .height(38)
              .fontSize(12)
              .fontColor('#ECEEF2')
              .placeholderColor('#5B616E')
              .backgroundColor('#111214')
              .borderRadius(8)
              .border({ width: 1, color: '#2A2D34' })
              .onChange((val: string) => {
                this.tsnetAuthKeyInput = val.trim();
              })
            Button('应用')
              .height(38)
              .fontSize(12)
              .backgroundColor('#222429')
              .fontColor('#ECEEF2')
              .borderRadius(8)
              .border({ width: 1, color: '#2A2D34' })
              .onClick(() => {
                this.onToggleTsnet(true, this.tsnetAuthKeyInput);
              })
          }
          .width('100%')
        } else {
          Column({ space: 6 }) {
            ForEach(this.tsnetStatus.peers.slice(0, 5), (peer: TsnetPeer) => {
              Row({ space: 8 }) {
                Row()
                  .width(7)
                  .height(7)
                  .borderRadius(4)
                  .backgroundColor(peer.online ? '#22C55E' : '#525763')
                Text(peer.name)
                  .fontSize(12)
                  .fontColor('#ECEEF2')
                  .layoutWeight(1)
                Text(peer.online ? '在线' : '离线')
                  .fontSize(11)
                  .fontColor(peer.online ? '#22C55E' : '#8B909A')
              }
              .width('100%')
              .padding({ top: 6, bottom: 6, left: 8, right: 8 })
              .backgroundColor('#111214')
              .borderRadius(6)
            }, (peer: TsnetPeer) => `${peer.id}-${peer.ip}-${peer.online}`)

            Row({ space: 8 }) {
              Button('刷新组网节点')
                .layoutWeight(1)
                .height(32)
                .fontSize(12)
                .backgroundColor('#222429')
                .fontColor('#ECEEF2')
                .borderRadius(6)
                .border({ width: 1, color: '#2A2D34' })
                .onClick(() => {
                  this.onScanLan();
                })
              Button('退出账号')
                .height(32)
                .fontSize(12)
                .backgroundColor('#222429')
                .fontColor('#FCA5A5')
                .borderRadius(6)
                .border({ width: 1, color: '#2A2D34' })
                .onClick(() => {
                  this.onLogoutTsnet();
                })
            }
            .width('100%')
          }
          .width('100%')
        }
      }
    }
    .width('100%')
    .padding(16)
    .backgroundColor('#18191C')
    .borderRadius(10)
    .border({ width: 1, color: this.tsnetStatus.tailscaleIp.length > 0 ? '#22C55E' : '#2A2D34' })
    }
  }

  @Builder
  private buildPhoneShareCard() {
    Column({ space: 10 }) {
      Row({ space: 10 }) {
        Column({ space: 2 }) {
          Row({ space: 6 }) {
            Text('手机投屏')
              .fontSize(15)
              .fontWeight(FontWeight.Bold)
              .fontColor(this.t().text)
            if (this.phoneShareStatus.running) {
              Text(this.phoneShareStatus.capturing ? '传输中' : '等待授权')
                .fontSize(10)
                .fontColor(this.phoneShareStatus.capturing ? this.t().ok : this.t().warn)
                .backgroundColor(this.t().bgSubtle)
                .padding({ left: 6, right: 6, top: 2, bottom: 2 })
                .borderRadius(4)
            }
          }
        }
        .layoutWeight(1)
        .alignItems(HorizontalAlign.Start)

        Button(this.phoneShareStatus.running ? '停止共享' : '开始共享')
          .height(34)
          .fontSize(12)
          .fontWeight(FontWeight.Bold)
          .backgroundColor(this.phoneShareStatus.running ? this.t().dangerBg : this.t().accent)
          .fontColor(this.phoneShareStatus.running ? this.t().danger : '#FFFFFF')
          .borderRadius(8)
          .onClick(() => {
            this.onTogglePhoneShare(!this.phoneShareStatus.running);
          })
      }
      .width('100%')

      if (this.phoneShareStatus.running) {
        Text(
          `端口 ${this.phoneShareStatus.port}` +
          `${(this.phoneShareStatus.pin || this.myPin).length > 0 ? `  无线密码 ${this.phoneShareStatus.pin || this.myPin}` : ''}` +
          `  ${this.phoneShareStatus.width}x${this.phoneShareStatus.height}` +
          `  已编码 ${this.phoneShareStatus.frames} 帧  连接 ${this.phoneShareStatus.clients} 台`
        )
          .fontSize(11)
          .fontColor(this.t().textMuted)
          .width('100%')
      }

      if (this.phoneShareStatus.lastError.length > 0) {
        Text(this.phoneShareStatus.lastError)
          .fontSize(11)
          .fontColor(this.t().danger)
          .width('100%')
      }
    }
    .width('100%')
    .padding(16)
    .backgroundColor(this.t().bgSurface)
    .borderRadius(10)
    .border({ width: 1, color: this.phoneShareStatus.capturing ? this.t().accent : this.t().border })
  }

  @Builder
  private buildFormCard() {
    Column({ space: 14 }) {
      Row({ space: 8 }) {
        Text('连接')
          .fontSize(16)
          .fontWeight(FontWeight.Bold)
          .fontColor(this.t().text)
          .fontFamily('HarmonyOS Sans')
          .layoutWeight(1)

        Button('扫码')
          .height(32)
          .padding({ left: 12, right: 12 })
          .fontSize(12)
          .fontWeight(FontWeight.Medium)
          .backgroundColor(this.t().bgSubtle)
          .fontColor(this.t().text)
          .borderRadius(6)
          .border({ width: 1, color: this.t().border })
          .onClick(() => {
            void this.handleScanQr();
          })
      }
      .width('100%')

      Column({ space: 6 }) {
        Text('对方设备识别码')
          .fontSize(12)
          .fontColor(this.t().textMuted)
        TextInput({
          text: this.deviceId,
          placeholder: 'RD-0000-0000',
        })
          .height(42)
          .fontSize(15)
          .fontColor(this.t().text)
          .placeholderColor(this.t().textDim)
          .backgroundColor(this.t().bgInset)
          .borderRadius(8)
          .border({ width: 1, color: this.t().border })
          .onChange((val: string) => {
            const trimmed = val.trim();
            if (trimmed.startsWith('http://') || trimmed.startsWith('https://') || trimmed.startsWith('ws://') || trimmed.startsWith('wss://')) {
              const parsed = parseConnectUrl(trimmed);
              if (parsed && (parsed.deviceId.length > 0 || parsed.pin.length > 0)) {
                this.mode = parsed.mode;
                this.serverUrl = parsed.serverUrl;
                this.deviceId = parsed.deviceId || parsed.serverUrl;
                if (parsed.pin.length > 0) {
                  this.pin = parsed.pin;
                }
                this.onToast('已识别口令');
                return;
              }
              this.deviceId = trimmed;
            } else {
              this.deviceId = val.toUpperCase();
            }
          })
      }
      .width('100%')
      .alignItems(HorizontalAlign.Start)

      Column({ space: 6 }) {
        Text('访问密码 (支持临时密码或固定密码)')
          .fontSize(12)
          .fontColor(this.t().textMuted)
        TextInput({
          text: this.pin,
          placeholder: '输入访问密码',
        })
          .type(InputType.Password)
          .showPasswordIcon(false)
          .height(42)
          .fontSize(15)
          .fontColor(this.t().text)
          .placeholderColor(this.t().textDim)
          .backgroundColor(this.t().bgInset)
          .borderRadius(8)
          .border({ width: 1, color: this.t().border })
          .onChange((val: string) => {
            this.pin = val;
          })
      }
      .width('100%')
      .alignItems(HorizontalAlign.Start)

      if (this.errorMsg.length > 0) {
        Text(this.errorMsg)
          .width('100%')
          .fontSize(12)
          .fontColor(this.t().danger)
          .backgroundColor(this.t().dangerBg)
          .borderRadius(6)
          .padding(10)
      }

      Button(this.connecting ? '连接中...' : '立即连接')
        .width('100%')
        .height(44)
        .fontSize(15)
        .fontWeight(FontWeight.Bold)
        .backgroundColor(this.t().accent)
        .fontColor('#FFFFFF')
        .borderRadius(8)
        .enabled(!this.connecting)
        .onClick(() => {
          this.onQuickConnect('screen');
        })
    }
    .width('100%')
    .padding(16)
    .backgroundColor(this.t().bgSurface)
    .borderRadius(10)
    .border({ width: 1, color: this.t().border })
  }

  @Builder
  private buildRecentCard() {
    if (this.recentDevices.length > 0) {
      Column({ space: 10 }) {
        Row({ space: 8 }) {
          Text('最近与常用')
            .fontSize(14)
            .fontWeight(FontWeight.Bold)
            .fontColor(this.t().text)
            .layoutWeight(1)

          Button('最近连接')
            .height(26)
            .fontSize(11)
            .backgroundColor(this.listFilterTab === 'recent' ? this.t().accentSoft : this.t().bgSubtle)
            .fontColor(this.listFilterTab === 'recent' ? this.t().accent : this.t().textMuted)
            .borderRadius(6)
            .onClick(() => { this.listFilterTab = 'recent'; })

          Button('常用设备')
            .height(26)
            .fontSize(11)
            .backgroundColor(this.listFilterTab === 'fav' ? this.t().accentSoft : this.t().bgSubtle)
            .fontColor(this.listFilterTab === 'fav' ? this.t().accent : this.t().textMuted)
            .borderRadius(6)
            .onClick(() => { this.listFilterTab = 'fav'; })
        }
        .width('100%')

        if (this.filteredRecent().length === 0) {
          Text('点击设备右侧星标可固定为常用设备')
            .fontSize(12)
            .fontColor(this.t().textDim)
            .width('100%')
            .padding({ top: 6, bottom: 6 })
        } else {
          Column({ space: 8 }) {
            ForEach(this.filteredRecent(), (item: RecentDeviceItem) => {
              Column({ space: 8 }) {
                Row({ space: 10 }) {
                  Row()
                    .width(8)
                    .height(8)
                    .borderRadius(4)
                    .backgroundColor(this.isDeviceOnline(item.deviceId) ? this.t().ok : this.t().textDim)
                  Column({ space: 2 }) {
                    Text(item.alias || item.deviceName || item.deviceId)
                      .fontSize(14)
                      .fontWeight(FontWeight.Medium)
                      .fontColor(this.t().text)
                    Text(item.deviceId + (item.note ? `  ${item.note}` : ''))
                      .fontSize(11)
                      .fontColor(this.t().textMuted)
                  }
                  .layoutWeight(1)
                  .alignItems(HorizontalAlign.Start)

                  Text(item.favorite ? '★' : '☆')
                    .fontSize(16)
                    .fontColor(item.favorite ? '#F59E0B' : this.t().textDim)
                    .padding({ left: 6, right: 6 })
                    .onClick(() => { void this.toggleFav(item.deviceId, item.serverUrl); })

                  Button('编辑')
                    .height(28)
                    .fontSize(11)
                    .backgroundColor(this.t().bgSubtle)
                    .fontColor(this.t().textMuted)
                    .borderRadius(6)
                    .onClick(() => {
                      this.editTarget = item;
                      this.editAlias = item.alias || '';
                      this.editNote = item.note || '';
                      this.editTags = (item.tags || []).join(', ');
                      this.editMac = item.mac || '';
                    })
                }
                .width('100%')

                Row({ space: 6 }) {
                  Button('桌面')
                    .layoutWeight(1)
                    .height(28)
                    .fontSize(11)
                    .backgroundColor(this.t().accent)
                    .fontColor('#FFFFFF')
                    .borderRadius(6)
                    .onClick(() => { this.quickRemoteRecent(item, 'screen'); })

                  Button('文件')
                    .height(28)
                    .fontSize(11)
                    .backgroundColor(this.t().bgSubtle)
                    .fontColor(this.t().text)
                    .borderRadius(6)
                    .border({ width: 1, color: this.t().border })
                    .onClick(() => { this.quickRemoteRecent(item, 'files'); })

                  Button('终端')
                    .height(28)
                    .fontSize(11)
                    .backgroundColor(this.t().bgSubtle)
                    .fontColor(this.t().text)
                    .borderRadius(6)
                    .border({ width: 1, color: this.t().border })
                    .onClick(() => { this.quickRemoteRecent(item, 'terminal'); })
                }
                .width('100%')
              }
              .width('100%')
              .padding(11)
              .backgroundColor(this.t().bgInset)
              .borderRadius(8)
              .border({ width: 1, color: this.t().border })
            }, (item: RecentDeviceItem) => `${item.mode}-${item.deviceId}-${item.serverUrl}-${item.favorite === true}-${item.alias ?? ''}-${item.note ?? ''}-${this.isDeviceOnline(item.deviceId)}`)
          }
          .width('100%')
        }
      }
      .width('100%')
      .padding(16)
      .backgroundColor(this.t().bgSurface)
      .borderRadius(10)
      .border({ width: 1, color: this.t().border })
    }
  }

  @Builder
  private buildDevicesCard() {
    Column({ space: 12 }) {
      Row({ space: 8 }) {
        Column({ space: 2 }) {
          Text('在线设备')
            .fontSize(16)
            .fontWeight(FontWeight.Bold)
            .fontColor(this.t().text)
            .fontFamily('HarmonyOS Sans')
        }
        .layoutWeight(1)
        .alignItems(HorizontalAlign.Start)

        Button(this.scanningLan ? '刷新中...' : '刷新')
          .height(32)
          .fontSize(12)
          .backgroundColor(this.t().bgSubtle)
          .fontColor(this.t().text)
          .borderRadius(6)
          .border({ width: 1, color: this.t().border })
          .enabled(!this.scanningLan)
          .onClick(() => {
            this.onScanLan();
            void this.loadAccountDevices();
          })
      }
      .width('100%')

      if (this.acctDevices.length > 0) {
        Column({ space: 8 }) {
          Row({ space: 6 }) {
            Text('我的设备')
              .fontSize(12)
              .fontWeight(FontWeight.Medium)
              .fontColor(this.t().textMuted)
            Text('同账号登录')
              .fontSize(11)
              .fontColor(this.t().textDim)
          }
          .width('100%')

          ForEach(this.acctDevices, (dev: AcctDevice) => {
            Row({ space: 10 }) {
              Row()
                .width(8)
                .height(8)
                .borderRadius(4)
                .backgroundColor(dev.online === true ? this.t().ok : this.t().textDim)
              Column({ space: 3 }) {
                Text(dev.name ?? dev.deviceId ?? '')
                  .fontSize(14)
                  .fontColor(this.t().text)
                Text(`${dev.deviceId ?? ''} ${dev.online === true ? '在线' : '离线'}`)
                  .fontSize(11)
                  .fontColor(this.t().textMuted)
              }
              .layoutWeight(1)
              .alignItems(HorizontalAlign.Start)

              if (dev.deviceId === this.myCode) {
                Text('本机')
                  .fontSize(12)
                  .fontColor(this.t().textMuted)
                  .padding({ left: 10, right: 10, top: 6, bottom: 6 })
                  .backgroundColor(this.t().bgSubtle)
                  .borderRadius(6)
              } else {
                Button('连接')
                  .height(32)
                  .fontSize(12)
                  .fontColor('#FFFFFF')
                  .backgroundColor(dev.online === true ? this.t().accent : this.t().bgSubtle)
                  .borderRadius(6)
                  .enabled(dev.online === true)
                  .onClick(() => { this.connectAccountDevice(dev.deviceId ?? ''); })
              }
            }
            .width('100%')
            .padding(12)
            .backgroundColor(this.t().bgInset)
            .borderRadius(8)
            .border({ width: 1, color: this.t().border })
          }, (dev: AcctDevice) => `${dev.deviceId ?? ''}-${dev.online === true}-${dev.name ?? ''}`)
        }
        .width('100%')
      }

      if (this.acctDevices.length === 0 && this.nearbyDevices().length === 0) {
        Column({ space: 6 }) {
          Text(this.scanningLan ? '扫描中...' : '暂无可用设备')
            .fontSize(13)
            .fontColor(this.t().textMuted)
        }
        .width('100%')
        .padding(18)
        .backgroundColor(this.t().bgInset)
        .borderRadius(8)
        .border({ width: 1, color: this.t().border })
      } else {
        Column({ space: 8 }) {
          Text('附近设备')
            .fontSize(12)
            .fontWeight(FontWeight.Medium)
            .fontColor(this.t().textMuted)
            .width('100%')

          if (this.nearbyDevices().length === 0) {
            Text(this.scanningLan ? '正在扫描附近设备...' : '附近暂无其他设备')
              .fontSize(12)
              .fontColor(this.t().textDim)
              .width('100%')
          } else {
            ForEach(this.nearbyDevices(), (dev: RemoteDeviceInfo) => {
              Row({ space: 10 }) {
                Column({ space: 4 }) {
                  Row({ space: 6 }) {
                    Row()
                      .width(8)
                      .height(8)
                      .borderRadius(4)
                      .backgroundColor(dev.online ? this.t().ok : this.t().textDim)
                    Text(dev.deviceName || dev.deviceId)
                      .fontSize(15)
                      .fontWeight(FontWeight.Medium)
                      .fontColor(this.t().text)
                  }
                  Text(dev.deviceId)
                    .fontSize(12)
                    .fontColor(this.t().textMuted)
                }
                .layoutWeight(1)
                .alignItems(HorizontalAlign.Start)

                Button('文件')
                  .height(32)
                  .fontSize(11)
                  .backgroundColor(this.t().bgSubtle)
                  .fontColor(this.t().text)
                  .borderRadius(6)
                  .border({ width: 1, color: this.t().border })
                  .onClick(() => { this.quickRemoteDevice(dev, 'files'); })

                Button('终端')
                  .height(32)
                  .fontSize(11)
                  .backgroundColor(this.t().bgSubtle)
                  .fontColor(this.t().text)
                  .borderRadius(6)
                  .border({ width: 1, color: this.t().border })
                  .onClick(() => { this.quickRemoteDevice(dev, 'terminal'); })

                Button('连接')
                  .height(32)
                  .fontSize(12)
                  .fontWeight(FontWeight.Medium)
                  .backgroundColor(this.t().accent)
                  .fontColor('#FFFFFF')
                  .borderRadius(6)
                  .onClick(() => {
                    this.quickRemoteDevice(dev, 'screen');
                  })
              }
              .width('100%')
              .padding(13)
              .backgroundColor(this.t().bgInset)
              .borderRadius(8)
              .border({
                width: 1,
                color: this.deviceId === dev.deviceId ? this.t().accent : this.t().border,
              })
            }, (dev: RemoteDeviceInfo) => `${dev.deviceId}-${dev.online}-${dev.deviceName}`)
          }
        }
        .width('100%')
      }
    }
    .width('100%')
    .padding(16)
    .backgroundColor(this.t().bgSurface)
    .borderRadius(10)
    .border({ width: 1, color: this.t().border })
  }

  build() {
    Stack() {
      Column() {
        if (this.isWideLayout()) {
          Row({ space: 8 }) {
            Button('远程连接')
              .height(34)
              .fontSize(13)
              .fontWeight(this.activeSection !== 'account' ? FontWeight.Bold : FontWeight.Normal)
              .backgroundColor(this.activeSection !== 'account' ? this.t().accentSoft : this.t().bgInset)
              .fontColor(this.activeSection !== 'account' ? this.t().accent : this.t().textMuted)
              .borderRadius(8)
              .border({ width: 1, color: this.activeSection !== 'account' ? this.t().accent : this.t().border })
              .onClick(() => {
                this.activeSection = this.lastHomeSection;
                void this.loadIdentity();
                void this.loadAccountDevices();
              })

            Button('我的账号')
              .height(34)
              .fontSize(13)
              .fontWeight(this.activeSection === 'account' ? FontWeight.Bold : FontWeight.Normal)
              .backgroundColor(this.activeSection === 'account' ? this.t().accentSoft : this.t().bgInset)
              .fontColor(this.activeSection === 'account' ? this.t().accent : this.t().textMuted)
              .borderRadius(8)
              .border({ width: 1, color: this.activeSection === 'account' ? this.t().accent : this.t().border })
              .onClick(() => {
                this.activeSection = 'account';
              })
          }
          .width('100%')
          .padding({ left: 14, right: 14, top: 8, bottom: 8 })
          .backgroundColor(this.t().bgSurface)
          .border({ width: { bottom: 1 }, color: this.t().border })
        }

        Scroll(this.mainScroller) {
          Column({ space: 14 }) {
            if (this.activeSection === 'account') {
              AccountPane({
                isDark: this.isDark,
                privacyAccepted: this.privacyAccepted,
                onConnectDevice: (id: string) => {
                  this.activeSection = this.lastHomeSection;
                  this.connectAccountDevice(id);
                },
                onAccountChanged: () => {
                  void this.loadIdentity();
                  void this.loadAccountDevices();
                  this.onAccountChanged();
                },
                onToast: (msg: string) => { this.onToast(msg); },
                onOpenLegalDoc: (docType: string) => { this.onOpenLegalDoc(docType); },
              })
              .width('100%')
              .constraintSize({ maxWidth: this.isWideLayout() ? 620 : 9999 })
            } else if (this.isWideLayout()) {
              Row({ space: 16 }) {
                Column({ space: 14 }) {
                  this.buildSelfCard()
                  this.buildFormCard()
                  this.buildPhoneShareCard()
                }
                .layoutWeight(1)

                Column({ space: 14 }) {
                  this.buildDevicesCard()
                  this.buildRecentCard()
                }
                .layoutWeight(1)
              }
              .width('100%')
              .alignItems(VerticalAlign.Top)
            } else if (this.activeSection === 'connect') {
              this.buildSelfCard()
              this.buildFormCard()
              this.buildRecentCard()
            } else {
              this.buildDevicesCard()
              this.buildPhoneShareCard()
              this.buildRecentCard()
            }
          }
          .width('100%')
          .padding({ left: 14, right: 14, top: 10, bottom: 20 })
          .alignItems(this.activeSection === 'account' && this.isWideLayout() ? HorizontalAlign.Center : HorizontalAlign.Start)
        }
        .width('100%')
        .layoutWeight(1)
        .align(Alignment.Top)
        .scrollBar(BarState.Off)

        if (!this.isWideLayout()) {
          Row({ space: 6 }) {
            Button('连接')
              .layoutWeight(1)
              .height(40)
              .fontSize(13)
              .fontWeight(this.activeSection === 'connect' ? FontWeight.Bold : FontWeight.Normal)
              .backgroundColor(this.activeSection === 'connect' ? this.t().accentSoft : 'transparent')
              .fontColor(this.activeSection === 'connect' ? this.t().accent : this.t().textMuted)
              .borderRadius(8)
              .onClick(() => {
                this.activeSection = 'connect';
                this.lastHomeSection = 'connect';
                void this.loadIdentity();
                void this.loadAccountDevices();
              })

            Button('设备')
              .layoutWeight(1)
              .height(40)
              .fontSize(13)
              .fontWeight(this.activeSection === 'devices' ? FontWeight.Bold : FontWeight.Normal)
              .backgroundColor(this.activeSection === 'devices' ? this.t().accentSoft : 'transparent')
              .fontColor(this.activeSection === 'devices' ? this.t().accent : this.t().textMuted)
              .borderRadius(8)
              .onClick(() => {
                this.activeSection = 'devices';
                this.lastHomeSection = 'devices';
                void this.loadAccountDevices();
              })

            Button('我的')
              .layoutWeight(1)
              .height(40)
              .fontSize(13)
              .fontWeight(this.activeSection === 'account' ? FontWeight.Bold : FontWeight.Normal)
              .backgroundColor(this.activeSection === 'account' ? this.t().accentSoft : 'transparent')
              .fontColor(this.activeSection === 'account' ? this.t().accent : this.t().textMuted)
              .borderRadius(8)
              .onClick(() => {
                this.activeSection = 'account';
              })
          }
          .width('100%')
          .padding({ left: 10, right: 10, top: 6, bottom: 10 })
          .backgroundColor(this.t().bgSurface)
          .border({ width: { top: 1 }, color: this.t().border })
        }
      }
      .width('100%')
      .height('100%')

      if (this.editTarget !== null) {
        Column() {
          Column({ space: 10 }) {
            Text(`编辑设备 (${this.editTarget.deviceId})`)
              .fontSize(16)
              .fontWeight(FontWeight.Bold)
              .fontColor(this.t().text)

            TextInput({ text: this.editAlias, placeholder: '设备备注名' })
              .height(40)
              .fontSize(14)
              .fontColor(this.t().text)
              .placeholderColor(this.t().textDim)
              .backgroundColor(this.t().bgInset)
              .borderRadius(8)
              .border({ width: 1, color: this.t().border })
              .onChange((v: string) => { this.editAlias = v; })

            TextInput({ text: this.editTags, placeholder: '分组标签 (逗号分隔)' })
              .height(40)
              .fontSize(14)
              .fontColor(this.t().text)
              .placeholderColor(this.t().textDim)
              .backgroundColor(this.t().bgInset)
              .borderRadius(8)
              .border({ width: 1, color: this.t().border })
              .onChange((v: string) => { this.editTags = v; })

            TextInput({ text: this.editMac, placeholder: 'MAC 地址 (可选)' })
              .height(40)
              .fontSize(14)
              .fontColor(this.t().text)
              .placeholderColor(this.t().textDim)
              .backgroundColor(this.t().bgInset)
              .borderRadius(8)
              .border({ width: 1, color: this.t().border })
              .onChange((v: string) => { this.editMac = v; })

            TextInput({ text: this.editNote, placeholder: '备注说明' })
              .height(40)
              .fontSize(14)
              .fontColor(this.t().text)
              .placeholderColor(this.t().textDim)
              .backgroundColor(this.t().bgInset)
              .borderRadius(8)
              .border({ width: 1, color: this.t().border })
              .onChange((v: string) => { this.editNote = v; })

            Row({ space: 10 }) {
              Button('取消')
                .layoutWeight(1)
                .height(38)
                .backgroundColor(this.t().bgSubtle)
                .fontColor(this.t().textMuted)
                .borderRadius(8)
                .onClick(() => { this.editTarget = null; })
              Button('保存')
                .layoutWeight(1)
                .height(38)
                .backgroundColor(this.t().accent)
                .fontColor('#FFFFFF')
                .borderRadius(8)
                .onClick(() => { void this.saveEditedMeta(); })
            }
            .width('100%')
          }
          .width('88%')
          .constraintSize({ maxWidth: 380 })
          .padding(18)
          .backgroundColor(this.t().bgSurface)
          .borderRadius(10)
          .border({ width: 1, color: this.t().borderStrong })
        }
        .width('100%')
        .height('100%')
        .backgroundColor('#AA000000')
        .justifyContent(FlexAlign.Center)
      }

      if (this.promptDevice !== null) {
        Column() {
          Column({ space: 12 }) {
            Text(`连接 ${this.promptDevice.deviceName || this.promptDevice.deviceId}`)
              .fontSize(16)
              .fontWeight(FontWeight.Bold)
              .fontColor(this.t().text)
            Text(`设备代码: ${this.promptDevice.deviceId}`)
              .fontSize(12)
              .fontColor(this.t().textMuted)

            TextInput({
              text: this.promptPin,
              placeholder: '输入临时或固定密码',
            })
              .height(44)
              .fontSize(15)
              .fontColor(this.t().text)
              .placeholderColor(this.t().textDim)
              .backgroundColor(this.t().bgInset)
              .borderRadius(8)
              .border({ width: 1, color: this.t().border })
              .onChange((val: string) => {
                this.promptPin = val;
              })
              .onSubmit(() => {
                const p = this.promptPin.trim();
                if (!p) return;
                this.pin = p;
                const targetTab = this.promptTargetTab || 'screen';
                this.promptDevice = null;
                this.onQuickConnect(targetTab);
              })

            Row({ space: 10 }) {
              Button('取消')
                .layoutWeight(1)
                .height(40)
                .backgroundColor(this.t().bgSubtle)
                .fontColor(this.t().textMuted)
                .borderRadius(8)
                .onClick(() => {
                  this.promptDevice = null;
                })
              Button('连接')
                .layoutWeight(1)
                .height(40)
                .backgroundColor(this.t().accent)
                .fontColor('#FFFFFF')
                .fontWeight(FontWeight.Bold)
                .borderRadius(8)
                .onClick(() => {
                  const p = this.promptPin.trim();
                  if (!p) {
                    this.onToast('请输入密码');
                    return;
                  }
                  this.pin = p;
                  const targetTab = this.promptTargetTab || 'screen';
                  this.promptDevice = null;
                  this.onQuickConnect(targetTab);
                })
            }
            .width('100%')
          }
          .width('88%')
          .constraintSize({ maxWidth: 380 })
          .padding(18)
          .backgroundColor(this.t().bgSurface)
          .borderRadius(10)
          .border({ width: 1, color: this.t().borderStrong })
        }
        .width('100%')
        .height('100%')
        .backgroundColor('#AA000000')
        .justifyContent(FlexAlign.Center)
      }
    }
    .width('100%')
    .layoutWeight(1)
  }
}
