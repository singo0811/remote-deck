import { http } from '@kit.NetworkKit';
import { preferences } from '@kit.ArkData';
import { Want, common } from '@kit.AbilityKit';
import { deviceInfo, pasteboard } from '@kit.BasicServicesKit';
import { ThemeColors, getTheme } from '../theme/Theme';
import { IS_AGC_RELEASE } from '../protocol/AppChannel';
import { DEFAULT_SERVER, formatNetworkError } from '../protocol/Protocol';
import {
  AppGalleryUpdateResult,
  HarmonyUpdateInfo,
  HotConfig,
  checkHarmonyUpdate,
  getCurrentAppVersion,
  loadHotConfig,
  tryAppGalleryUpdate,
} from '../protocol/Updater';

const SERVER_KEY = 'server_url';
const PREFS_NAME = 'remotedeck_account';
const TOKEN_KEY = 'token';
const PHONE_ID_KEY = 'phone_device_id';

interface JsonHeader {
  'Content-Type': string;
  Authorization?: string;
}

interface HttpErrorLike {
  message?: string;
  code?: number;
}

interface AuthBody {
  username: string;
  password: string;
  code?: string;
}

interface EmailBody {
  email: string;
}

interface DeviceBody {
  deviceId: string;
  name: string;
  platform: string;
  kind: string;
}

interface UnbindBody {
  deviceId: string;
}

interface DeleteBody {
  password: string;
  confirm: boolean;
}

interface AccountUser {
  username?: string;
  email?: string;
}

interface AccountDevice {
  deviceId?: string;
  name?: string;
  platform?: string;
  kind?: string;
  online?: boolean;
}

interface ApiResult {
  ok?: boolean;
  status?: number;
  token?: string;
  error?: string;
  user?: AccountUser;
  devices?: AccountDevice[];
}

async function request(
  url: string,
  method: http.RequestMethod,
  body: Object | null,
  token: string = '',
): Promise<ApiResult> {
  const req = http.createHttp();
  try {
    const header: JsonHeader = { 'Content-Type': 'application/json' };
    if (token.length > 0) header.Authorization = `Bearer ${token}`;
    const options: http.HttpRequestOptions = {
      method: method,
      header: header,
      connectTimeout: 12000,
      readTimeout: 12000,
    };
    if (body !== null) options.extraData = JSON.stringify(body);
    const res = await req.request(url, options);
    const text = typeof res.result === 'string' ? res.result : '';
    try {
      const parsed = JSON.parse(text) as ApiResult;
      parsed.status = res.responseCode;
      return parsed;
    } catch {
      const code = res.responseCode || 0;
      const httpErr = code === 0
        ? '无法连接到服务器，请稍后重试'
        : (code >= 500 ? '服务器暂时不可用，请稍后重试' : `请求失败 (HTTP ${code})`);
      return { ok: false, status: code, error: httpErr };
    }
  } catch (err) {
    const e = err as HttpErrorLike;
    const failed: ApiResult = {
      ok: false,
      error: formatNetworkError(e?.message ?? '', '网络连接失败，请检查网络后重试', e?.code ?? 0),
    };
    return failed;
  } finally {
    req.destroy();
  }
}

const postJson = (url: string, body: Object, token: string = '') =>
  request(url, http.RequestMethod.POST, body, token);
const getJson = (url: string, token: string) =>
  request(url, http.RequestMethod.GET, null, token);

@CustomDialog
struct DeleteAccountDialog {
  controller?: CustomDialogController;
  @Prop isDark: boolean = false;
  @State pwdInput: string = '';
  @State errorText: string = '';
  @State busy: boolean = false;
  onConfirm: (pwd: string) => Promise<string> = async () => '';
  private t(): ThemeColors { return getTheme(this.isDark); }

  build() {
    Column({ space: 12 }) {
      Text('注销账号')
        .fontSize(16)
        .fontWeight(FontWeight.Bold)
        .fontColor(this.t().danger)

      Text('注销后将永久删除当前账号及绑定设备记录，此操作不可恢复。')
        .fontSize(12)
        .fontColor(this.t().textMuted)
        .width('100%')

      TextInput({
        text: this.pwdInput,
        placeholder: '输入登录密码以确认 (无密码账号可留空)',
      })
        .type(InputType.Password)
        .height(42)
        .fontSize(14)
        .fontColor(this.t().text)
        .placeholderColor(this.t().textDim)
        .backgroundColor(this.t().bgInset)
        .borderRadius(8)
        .border({ width: 1, color: this.t().border })
        .onChange((v: string) => { this.pwdInput = v; })

      if (this.errorText.length > 0) {
        Text(this.errorText)
          .fontSize(12)
          .fontColor(this.t().danger)
          .width('100%')
      }

      Row({ space: 10 }) {
        Button('取消')
          .layoutWeight(1)
          .height(38)
          .backgroundColor(this.t().bgSubtle)
          .fontColor(this.t().textMuted)
          .borderRadius(8)
          .onClick(() => { this.controller?.close(); })
        Button(this.busy ? '注销中...' : '确认注销')
          .layoutWeight(1)
          .height(38)
          .backgroundColor(this.t().danger)
          .fontColor('#FFFFFF')
          .borderRadius(8)
          .enabled(!this.busy)
          .onClick(async () => {
            if (this.busy) return;
            this.busy = true;
            this.errorText = '';
            try {
              const err = await this.onConfirm(this.pwdInput);
              if (err.length === 0) {
                this.controller?.close();
              } else {
                this.errorText = err;
              }
            } finally {
              this.busy = false;
            }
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
}

@Component
export struct AccountPane {
  @Prop isDark: boolean = false;
  @Prop @Watch('onPrivacyAcceptedChange') privacyAccepted: boolean = false;
  onConnectDevice: (id: string) => void = () => {};
  onAccountChanged: () => void = () => {};
  onToast: (msg: string) => void = () => {};
  onOpenLegalDoc: (docType: string) => void = () => {};
  private t(): ThemeColors { return getTheme(this.isDark); }

  @State token: string = '';
  @State username: string = '';
  @State email: string = '';
  @State devices: AccountDevice[] = [];
  @State registerMode: boolean = false;
  @State nameInput: string = '';
  @State passwordInput: string = '';
  @State codeInput: string = '';
  @State codeSent: boolean = false;
  @State busy: boolean = false;
  @State errorMsg: string = '';
  @State loaded: boolean = false;
  @State appVersion: string = getCurrentAppVersion();
  @State checkingUpdate: boolean = false;
  @State updateInfo: HarmonyUpdateInfo | null = null;
  @State hotConfig: HotConfig | null = null;
  private deleteDialogController: CustomDialogController | null = null;

  private server: string = DEFAULT_SERVER;
  private phoneId: string = '';
  private listTimer: number = -1;
  private destroyed: boolean = false;

  private openUpdateUrl(url: string): void {
    if (!url.startsWith('https://')) {
      this.copyUpdateUrl(url);
      return;
    }
    try {
      const ctx = this.getContext();
      const want: Want = {
        action: 'ohos.want.action.viewData',
        entities: ['entity.system.browsable'],
        uri: url,
      };
      ctx.startAbility(want).catch(() => {
        this.copyUpdateUrl(url);
      });
    } catch {
      this.copyUpdateUrl(url);
    }
  }

  private copyUpdateUrl(url: string): void {
    try {
      const data = pasteboard.createData(pasteboard.MIMETYPE_TEXT_PLAIN, url);
      pasteboard.getSystemPasteboard().setData(data).then(() => {
        this.onToast('已复制链接');
      }).catch(() => {
        this.onToast('复制链接失败');
      });
    } catch {
      this.onToast('复制链接失败');
    }
  }

  private async runCheckUpdate(): Promise<void> {
    if (this.checkingUpdate) return;
    this.checkingUpdate = true;
    try {
      const ctx = this.getContext();
      const storeRes: AppGalleryUpdateResult = await tryAppGalleryUpdate(ctx);
      if (storeRes === 'updated') {
        return;
      }
      if (storeRes === 'latest') {
        this.onToast(`当前已是最新版本 v${this.appVersion}`);
        return;
      }
      if (IS_AGC_RELEASE) {
        this.onToast('请通过华为应用市场检查更新');
        return;
      }
      const res = await checkHarmonyUpdate(this.server, ctx);
      this.updateInfo = res;
      this.hotConfig = res.hotConfig ?? await loadHotConfig(ctx);
      if (!res.ok && res.error.length > 0) {
        this.onToast(`检查更新失败: ${res.error}`);
      } else if (res.hasUpdate) {
        this.onToast(`发现新版本 v${res.latestVersion}`);
      } else {
        this.onToast(`当前已是最新版本 v${res.currentVersion}`);
      }
    } finally {
      this.checkingUpdate = false;
    }
  }

  aboutToAppear(): void {
    if (this.privacyAccepted) {
      void this.init();
    } else {
      this.loaded = true;
    }
  }

  onPrivacyAcceptedChange(): void {
    if (this.privacyAccepted && !this.destroyed && this.token.length === 0) {
      this.loaded = false;
      void this.init();
    }
  }

  aboutToDisappear(): void {
    this.destroyed = true;
    if (this.listTimer >= 0) {
      clearInterval(this.listTimer);
      this.listTimer = -1;
    }
  }

  private getContext(): common.UIAbilityContext {
    return this.getUIContext().getHostContext() as common.UIAbilityContext;
  }

  private async readPref(key: string): Promise<string> {
    try {
      const store = await preferences.getPreferences(this.getContext(), PREFS_NAME);
      return (await store.get(key, '')) as string;
    } catch {
      return '';
    }
  }

  private async writePref(key: string, value: string): Promise<void> {
    try {
      const store = await preferences.getPreferences(this.getContext(), PREFS_NAME);
      await store.put(key, value);
      await store.flush();
    } catch {
      // Best effort.
    }
  }

  private async ensurePhoneId(): Promise<string> {
    if (this.phoneId.length > 0) return this.phoneId;
    let id = await this.readPref(PHONE_ID_KEY);
    if (id.length === 0) {
      const seed = Math.floor(Math.random() * 9000) + 1000;
      id = `PH-${Date.now().toString(36).slice(-4).toUpperCase()}-${seed}`;
      await this.writePref(PHONE_ID_KEY, id);
    }
    this.phoneId = id;
    return id;
  }

  private async init(): Promise<void> {
    await this.ensurePhoneId();
    const cachedHot = await loadHotConfig(this.getContext());
    this.hotConfig = cachedHot;
    const savedServer = (await this.readPref(SERVER_KEY)).trim().replace(/\/+$/, '');
    this.server = savedServer.length > 0 ? savedServer : (cachedHot.defaultServer || DEFAULT_SERVER);
    const saved = await this.readPref(TOKEN_KEY);
    if (saved.length === 0) {
      this.loaded = true;
      return;
    }
    const res = await getJson(`${this.server}/api/auth/me`, saved);
    if (this.destroyed) return;
    if (res.ok === true) {
      if (savedServer.length === 0) {
        await this.writePref(SERVER_KEY, this.server);
        if (this.destroyed) return;
      }
      this.applyUser(saved, res);
      this.startTimers();
    } else if (res.status === 401) {
      this.token = '';
      await this.writePref(TOKEN_KEY, '');
    }
    this.loaded = true;
  }

  private applyUser(token: string, res: ApiResult): void {
    const user: AccountUser = res.user ?? {};
    this.token = token;
    this.username = user.username ?? '';
    this.email = user.email ?? '';
  }

  private phoneName(): string {
    const market = deviceInfo.marketName;
    return market && market.length > 0 ? market : '手机';
  }

  private startTimers(): void {
    if (this.destroyed) return;
    if (this.listTimer >= 0) clearInterval(this.listTimer);
    void this.reportSelf();
    void this.refreshDevices();
    this.listTimer = setInterval(() => { void this.refreshDevices(); }, 15000);
  }

  private async reportSelf(): Promise<void> {
    if (this.token.length === 0) return;
    const id = await this.ensurePhoneId();
    const body: DeviceBody = {
      deviceId: id,
      name: this.phoneName(),
      platform: 'harmony',
      kind: 'phone',
    };
    await postJson(`${this.server}/api/auth/device`, body, this.token);
  }

  private async refreshDevices(): Promise<void> {
    if (this.token.length === 0) return;
    const res = await getJson(`${this.server}/api/auth/devices`, this.token);
    if (res.ok === true) this.devices = res.devices ?? [];
  }

  private isEmailInput(): boolean {
    const value = this.nameInput.trim();
    return this.registerMode && /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(value);
  }

  private async sendCode(): Promise<void> {
    if (this.busy || !this.isEmailInput()) return;
    this.busy = true;
    this.errorMsg = '';
    try {
      const body: EmailBody = { email: this.nameInput.trim() };
      const res = await postJson(`${this.server}/api/auth/email/code`, body);
      if (res.ok === true) this.codeSent = true;
      else this.errorMsg = formatNetworkError(res.error ?? '', '发送失败');
    } finally {
      this.busy = false;
    }
  }

  private async submit(): Promise<void> {
    if (this.busy) return;
    const trimmedName = this.nameInput.trim();
    if (trimmedName.length === 0) {
      this.errorMsg = '请输入用户名或邮箱';
      return;
    }
    if (this.registerMode && this.passwordInput.length < 6) {
      this.errorMsg = '密码至少需要 6 位';
      return;
    }
    if (!this.registerMode && this.passwordInput.length === 0) {
      this.errorMsg = '请输入密码';
      return;
    }
    const server = (this.server.trim() || DEFAULT_SERVER).replace(/\/+$/, '');
    this.busy = true;
    this.errorMsg = '';
    try {
      this.server = server;
      await this.writePref(SERVER_KEY, server);
      const path = this.registerMode ? '/api/auth/register' : '/api/auth/login';
      const body: AuthBody = {
        username: trimmedName,
        password: this.passwordInput,
        code: this.isEmailInput() ? this.codeInput.trim() : undefined,
      };
      const res = await postJson(`${this.server}${path}`, body);
      const token = res.token ?? '';
      if (res.ok !== true || token.length === 0) {
        this.errorMsg = formatNetworkError(res.error ?? '', '操作失败');
        return;
      }
      await this.writePref(TOKEN_KEY, token);
      this.applyUser(token, res);
      this.passwordInput = '';
      if (!this.destroyed) {
        this.startTimers();
      }
      this.onAccountChanged();
    } finally {
      this.busy = false;
    }
  }

  private async removeDevice(deviceId: string): Promise<void> {
    if (this.token.length === 0 || deviceId.length === 0) return;
    const body: UnbindBody = { deviceId };
    const res = await postJson(`${this.server}/api/auth/unbind`, body, this.token);
    if (res.ok === true) {
      this.devices = this.devices.filter((d) => (d.deviceId ?? '') !== deviceId);
      this.onAccountChanged();
      this.onToast('已移除');
    } else {
      this.onToast(formatNetworkError(res.error ?? '', '移除失败'));
    }
  }

  private async logout(): Promise<void> {
    if (this.listTimer >= 0) clearInterval(this.listTimer);
    this.listTimer = -1;
    await this.writePref(TOKEN_KEY, '');
    this.token = '';
    this.username = '';
    this.email = '';
    this.passwordInput = '';
    this.codeInput = '';
    this.codeSent = false;
    this.devices = [];
    this.onAccountChanged();
  }

  private openDeleteDialog(): void {
    this.deleteDialogController = new CustomDialogController({
      builder: DeleteAccountDialog({
        isDark: this.isDark,
        onConfirm: async (pwd: string): Promise<string> => {
          return await this.confirmDeleteAccount(pwd);
        },
      }),
      autoCancel: true,
      alignment: DialogAlignment.Center,
      customStyle: true,
    });
    this.deleteDialogController.open();
  }

  private async confirmDeleteAccount(pwd: string): Promise<string> {
    if (this.token.length === 0) return '当前未登录';
    const body: DeleteBody = { password: pwd, confirm: true };
    const res = await postJson(`${this.server}/api/auth/delete`, body, this.token);
    if (res.ok === true) {
      await this.logout();
      this.onToast('账号已永久注销');
      return '';
    }
    return formatNetworkError(res.error ?? '', '注销失败，请检查密码或网络');
  }

  @Builder
  private authView() {
    Column({ space: 16 }) {
      Column({ space: 6 }) {
        Text('RemoteDeck')
          .fontSize(22)
          .fontWeight(FontWeight.Bold)
          .fontColor(this.t().text)
          .fontFamily('HarmonyOS Sans')
        Text(this.registerMode ? '创建账号' : '登录')
          .fontSize(13)
          .fontColor(this.t().textMuted)
      }
      .alignItems(HorizontalAlign.Center)
      .width('100%')
      .margin({ top: 6, bottom: 4 })

      Column({ space: 6 }) {
        Text('账号')
          .fontSize(12)
          .fontColor(this.t().textMuted)
        TextInput({ text: this.nameInput, placeholder: '用户名或邮箱' })
          .height(44)
          .fontSize(15)
          .fontColor(this.t().text)
          .placeholderColor(this.t().textDim)
          .backgroundColor(this.t().bgInset)
          .borderRadius(8)
          .border({ width: 1, color: this.t().border })
          .padding({ left: 12, right: 12 })
          .onChange((v: string) => { this.nameInput = v; })
      }
      .alignItems(HorizontalAlign.Start)
      .width('100%')

      Column({ space: 6 }) {
        Text('密码')
          .fontSize(12)
          .fontColor(this.t().textMuted)
        TextInput({ text: this.passwordInput, placeholder: this.registerMode ? '至少 6 位' : '输入密码' })
          .type(InputType.Password)
          .height(44)
          .fontSize(15)
          .fontColor(this.t().text)
          .placeholderColor(this.t().textDim)
          .backgroundColor(this.t().bgInset)
          .borderRadius(8)
          .border({ width: 1, color: this.t().border })
          .padding({ left: 12, right: 12 })
          .onChange((v: string) => { this.passwordInput = v; })
      }
      .alignItems(HorizontalAlign.Start)
      .width('100%')

      if (this.isEmailInput()) {
        Column({ space: 6 }) {
          Text('邮箱验证码')
            .fontSize(12)
            .fontColor(this.t().textMuted)
          Row({ space: 8 }) {
            TextInput({ text: this.codeInput, placeholder: '6 位验证码' })
              .type(InputType.Number)
              .height(44)
              .layoutWeight(1)
              .fontSize(15)
              .fontColor(this.t().text)
              .placeholderColor(this.t().textDim)
              .backgroundColor(this.t().bgInset)
              .borderRadius(8)
              .border({ width: 1, color: this.t().border })
              .padding({ left: 12, right: 12 })
              .onChange((v: string) => { this.codeInput = v; })
            Button(this.codeSent ? '重发' : '获取')
              .height(44)
              .width(80)
              .fontSize(13)
              .fontColor(this.t().text)
              .backgroundColor(this.t().bgSubtle)
              .borderRadius(8)
              .border({ width: 1, color: this.t().border })
              .enabled(!this.busy)
              .onClick(() => { void this.sendCode(); })
          }
          .width('100%')
        }
        .alignItems(HorizontalAlign.Start)
        .width('100%')
      }

      if (this.errorMsg.length > 0) {
        Text(this.errorMsg)
          .fontSize(12)
          .fontColor(this.t().danger)
          .width('100%')
          .padding({ left: 12, right: 12, top: 8, bottom: 8 })
          .backgroundColor(this.t().dangerBg)
          .borderRadius(6)
      }

      Button(this.busy ? '请稍候...' : (this.registerMode ? '注册并登录' : '登录'))
        .width('100%')
        .height(44)
        .fontSize(15)
        .fontWeight(FontWeight.Medium)
        .fontColor('#FFFFFF')
        .backgroundColor(this.t().accent)
        .borderRadius(8)
        .enabled(!this.busy)
        .margin({ top: 4 })
        .onClick(() => { void this.submit(); })

      Text(this.registerMode ? '已有账号，去登录' : '没有账号，去注册')
        .fontSize(12)
        .fontColor(this.t().textMuted)
        .onClick(() => {
          this.registerMode = !this.registerMode;
          this.errorMsg = '';
        })

      Row({ space: 14 }) {
        Text('用户协议')
          .fontSize(12)
          .fontColor(this.t().accent)
          .onClick(() => { this.onOpenLegalDoc('terms'); })
        Text('隐私政策')
          .fontSize(12)
          .fontColor(this.t().accent)
          .onClick(() => { this.onOpenLegalDoc('privacy'); })
      }
      .margin({ top: 4 })
    }
    .width('100%')
    .padding({ left: 20, right: 20, top: 24, bottom: 24 })
    .backgroundColor(this.t().bgSurface)
    .borderRadius(10)
    .border({ width: 1, color: this.t().border })
    .alignItems(HorizontalAlign.Center)
  }

  @Builder
  private deviceRow(dev: AccountDevice) {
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

      if (dev.deviceId === this.phoneId) {
        Text('本机')
          .fontSize(12)
          .fontColor(this.t().textMuted)
          .padding({ left: 10, right: 10, top: 6, bottom: 6 })
          .backgroundColor(this.t().bgSubtle)
          .borderRadius(6)
      } else {
        Row({ space: 6 }) {
          Button('连接')
            .height(32)
            .fontSize(12)
            .fontColor('#FFFFFF')
            .backgroundColor(dev.online === true ? this.t().accent : this.t().bgSubtle)
            .borderRadius(6)
            .enabled(dev.online === true)
            .onClick(() => { this.onConnectDevice(dev.deviceId ?? ''); })

          Button('移除')
            .height(32)
            .fontSize(12)
            .fontColor(this.t().danger)
            .backgroundColor(this.t().bgSubtle)
            .borderRadius(6)
            .border({ width: 1, color: this.t().border })
            .onClick(() => { void this.removeDevice(dev.deviceId ?? ''); })
        }
      }
    }
    .width('100%')
    .padding(12)
    .backgroundColor(this.t().bgInset)
    .borderRadius(8)
    .border({ width: 1, color: this.t().border })
  }

  @Builder
  private profileView() {
    Column({ space: 14 }) {
      Row({ space: 8 }) {
        Column({ space: 3 }) {
          Text(this.email.length > 0 ? this.email : this.username)
            .fontSize(17)
            .fontWeight(FontWeight.Bold)
            .fontColor(this.t().text)
          Text('已登录')
            .fontSize(11)
            .fontColor(this.t().textMuted)
        }
        .layoutWeight(1)
        .alignItems(HorizontalAlign.Start)

        Button('退出')
          .height(32)
          .fontSize(12)
          .backgroundColor(this.t().bgSubtle)
          .fontColor(this.t().textMuted)
          .borderRadius(6)
          .onClick(() => { void this.logout(); })

        Button('注销')
          .height(32)
          .fontSize(12)
          .backgroundColor(this.t().dangerBg)
          .fontColor(this.t().danger)
          .borderRadius(6)
          .onClick(() => {
            this.openDeleteDialog();
          })
      }
      .width('100%')

      Divider().color(this.t().border)

      Row({ space: 6 }) {
        Text('本机代码')
          .fontSize(12)
          .fontColor(this.t().textMuted)
        Text(this.phoneId)
          .fontSize(12)
          .fontColor(this.t().text)
          .fontFamily('HarmonyOS Sans')
      }
      .width('100%')

      Row({ space: 6 }) {
        Text('我的设备')
          .fontSize(12)
          .fontWeight(FontWeight.Medium)
          .fontColor(this.t().textMuted)
        Text('仅显示登录同一账号的设备')
          .fontSize(11)
          .fontColor(this.t().textDim)
      }
      .width('100%')

      if (this.devices.length === 0) {
        Text('登录同一账号的电脑和手机会自动出现在这里')
          .fontSize(12)
          .fontColor(this.t().textDim)
          .width('100%')
      } else {
        ForEach(this.devices, (dev: AccountDevice) => {
          this.deviceRow(dev)
        }, (dev: AccountDevice) => `${dev.deviceId ?? ''}-${dev.online === true}-${dev.name ?? ''}`)
      }

      Divider().color(this.t().border)
      Row({ space: 14 }) {
        Text('用户协议')
          .fontSize(12)
          .fontColor(this.t().accent)
          .onClick(() => { this.onOpenLegalDoc('terms'); })
        Text('隐私政策')
          .fontSize(12)
          .fontColor(this.t().accent)
          .onClick(() => { this.onOpenLegalDoc('privacy'); })
      }
    }
    .width('100%')
    .padding(16)
    .backgroundColor(this.t().bgSurface)
    .borderRadius(10)
    .border({ width: 1, color: this.t().border })
    .alignItems(HorizontalAlign.Start)
  }

  @Builder
  private updateCard() {
    Column({ space: 10 }) {
      Row({ space: 8 }) {
        Column({ space: 3 }) {
          Text(`版本与更新 (v${this.appVersion})`)
            .fontSize(14)
            .fontWeight(FontWeight.Bold)
            .fontColor(this.t().text)
          Text(
            this.checkingUpdate
              ? '正在检查更新...'
              : this.updateInfo === null
                ? (this.hotConfig && this.hotConfig.updatedAt > 0
                  ? `云端配置已同步 (v${this.hotConfig.version})`
                  : '点击右侧按钮检查最新版本')
                : !this.updateInfo.ok
                  ? `检查失败: ${this.updateInfo.error}`
                  : this.updateInfo.hasUpdate
                    ? `发现新版本 v${this.updateInfo.latestVersion}`
                    : `已是最新版本 (v${this.updateInfo.latestVersion || this.appVersion})`
          )
            .fontSize(12)
            .fontColor(this.updateInfo?.hasUpdate ? this.t().accent : this.t().textMuted)
          if (this.hotConfig && this.hotConfig.notice.length > 0) {
            Text(this.hotConfig.notice)
              .fontSize(11)
              .fontColor(this.t().textDim)
          }
        }
        .layoutWeight(1)
        .alignItems(HorizontalAlign.Start)

        Button(this.checkingUpdate ? '检查中...' : '检查更新')
          .height(32)
          .fontSize(12)
          .backgroundColor(this.t().bgSubtle)
          .fontColor(this.t().text)
          .borderRadius(6)
          .border({ width: 1, color: this.t().border })
          .enabled(!this.checkingUpdate)
          .onClick(() => { void this.runCheckUpdate(); })
      }
      .width('100%')

      if (!IS_AGC_RELEASE && this.updateInfo !== null && this.updateInfo.hasUpdate) {
        if (this.updateInfo.notes.length > 0) {
          Text(this.updateInfo.notes.slice(0, 240))
            .fontSize(11)
            .fontColor(this.t().textMuted)
            .width('100%')
            .padding(8)
            .backgroundColor(this.t().bgInset)
            .borderRadius(6)
        }

        Row({ space: 8 }) {
          Button('下载新版 HAP')
            .layoutWeight(1)
            .height(34)
            .fontSize(12)
            .fontWeight(FontWeight.Medium)
            .backgroundColor(this.t().accent)
            .fontColor('#FFFFFF')
            .borderRadius(6)
            .onClick(() => {
              const target = this.updateInfo?.downloadUrl || this.updateInfo?.releaseUrl || '';
              if (target.length > 0) this.openUpdateUrl(target);
            })
          Button('复制链接')
            .height(34)
            .fontSize(12)
            .backgroundColor(this.t().bgSubtle)
            .fontColor(this.t().text)
            .borderRadius(6)
            .border({ width: 1, color: this.t().border })
            .onClick(() => {
              const target = this.updateInfo?.downloadUrl || this.updateInfo?.releaseUrl || '';
              if (target.length > 0) this.copyUpdateUrl(target);
            })
        }
        .width('100%')
      }
    }
    .width('100%')
    .padding(16)
    .backgroundColor(this.t().bgSurface)
    .borderRadius(10)
    .border({ width: 1, color: this.t().border })
    .alignItems(HorizontalAlign.Start)
  }

  build() {
    Column({ space: 14 }) {
      if (!this.loaded) {
        Text('加载中...')
          .fontSize(13)
          .fontColor('#8B909A')
          .margin({ top: 24 })
      } else if (this.token.length > 0) {
        this.profileView()
      } else {
        this.authView()
      }
      this.updateCard()
    }
    .width('100%')
    .alignItems(HorizontalAlign.Start)
  }
}
