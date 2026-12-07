import { preferences } from '@kit.ArkData';
import { common } from '@kit.AbilityKit';
import {
  LanEndpoint,
  RecentDeviceItem,
  jsonArr,
  jsonAsObject,
  jsonBool,
  jsonNum,
  jsonStr,
} from '../protocol/Protocol';

const STORE_NAME = 'remotedeck_prefs';
const KEY_RECENT = 'recent_devices';
const KEY_LAST_SERVER = 'last_server_url';
const KEY_LAST_MODE = 'last_mode';
const KEY_TSNET_ENABLED = 'tsnet_enabled';
const KEY_TSNET_AUTH_KEY = 'tsnet_auth_key';
const KEY_THEME_DARK = 'theme_is_dark';
const KEY_PRIVACY_ACCEPTED = 'privacy_accepted';
const KEY_STREAM_PREFS = 'stream_prefs_v2';

export interface SavedStreamPrefs {
  qualityKey: string;
  resolutionKey: string;
  fps: number;
  targetKbps: number;
  idleRefine: boolean;
  codec: string;
}

function parseStoredEndpoints(arr: Object[]): LanEndpoint[] {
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
  return out;
}

function parseTags(arr: Object[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < arr.length; i++) {
    const s = String(arr[i] || '').trim();
    if (s.length > 0 && out.indexOf(s) < 0) out.push(s);
  }
  return out;
}

export class RecentStore {
  private static instance: RecentStore | null = null;
  private pref: preferences.Preferences | null = null;

  static getInstance(): RecentStore {
    if (!RecentStore.instance) {
      RecentStore.instance = new RecentStore();
    }
    return RecentStore.instance;
  }

  async init(context: common.Context): Promise<void> {
    if (this.pref) return;
    try {
      this.pref = await preferences.getPreferences(context, STORE_NAME);
    } catch {
      this.pref = null;
    }
  }

  async loadRecent(): Promise<RecentDeviceItem[]> {
    if (!this.pref) return [];
    try {
      const raw = await this.pref.get(KEY_RECENT, '[]') as string;
      const arr = JSON.parse(raw) as Object[];
      if (!Array.isArray(arr)) return [];
      const out: RecentDeviceItem[] = [];
      for (let i = 0; i < arr.length; i++) {
        const obj = arr[i] as Record<string, Object>;
        const deviceId = jsonStr(obj, 'deviceId');
        const serverUrl = jsonStr(obj, 'serverUrl');
        if (!deviceId && !serverUrl) continue;
        out.push({
          mode: jsonStr(obj, 'mode', 'relay'),
          serverUrl,
          deviceId,
          deviceName: jsonStr(obj, 'deviceName', deviceId),
          pin: jsonStr(obj, 'pin'),
          tunnelUrl: jsonStr(obj, 'tunnelUrl'),
          lanEndpoints: parseStoredEndpoints(jsonArr(obj, 'lanEndpoints')),
          updatedAt: jsonNum(obj, 'updatedAt', 0),
          alias: jsonStr(obj, 'alias'),
          favorite: jsonBool(obj, 'favorite', false),
          tags: parseTags(jsonArr(obj, 'tags')),
          note: jsonStr(obj, 'note'),
          mac: jsonStr(obj, 'mac'),
        });
      }
      return out;
    } catch {
      return [];
    }
  }

  private async persistList(list: RecentDeviceItem[]): Promise<void> {
    if (!this.pref) return;
    try {
      await this.pref.put(KEY_RECENT, JSON.stringify(list.slice(0, 24)));
      await this.pref.flush();
    } catch {
      // Ignore storage error
    }
  }

  async saveRecent(entry: RecentDeviceItem): Promise<RecentDeviceItem[]> {
    const existing = await this.loadRecent();
    let mergedTunnel = entry.tunnelUrl || '';
    let mergedEndpoints: LanEndpoint[] = entry.lanEndpoints || [];
    let mergedAlias = entry.alias || '';
    let mergedFav = Boolean(entry.favorite);
    let mergedTags: string[] = entry.tags || [];
    let mergedNote = entry.note || '';
    let mergedMac = entry.mac || '';
    const rest: RecentDeviceItem[] = [];
    for (let i = 0; i < existing.length; i++) {
      const item = existing[i];
      const sameDevice =
        entry.deviceId.length > 0 && entry.deviceId !== 'DIRECT'
          ? item.deviceId === entry.deviceId
          : item.deviceId === entry.deviceId && item.serverUrl === entry.serverUrl;
      if (sameDevice) {
        if (!mergedTunnel && item.tunnelUrl) mergedTunnel = item.tunnelUrl;
        if (mergedEndpoints.length === 0 && item.lanEndpoints && item.lanEndpoints.length > 0) mergedEndpoints = item.lanEndpoints;
        if (!mergedAlias && item.alias) mergedAlias = item.alias;
        if (item.favorite) mergedFav = true;
        if (mergedTags.length === 0 && item.tags && item.tags.length > 0) mergedTags = item.tags;
        if (!mergedNote && item.note) mergedNote = item.note;
        if (!mergedMac && item.mac) mergedMac = item.mac;
        continue;
      }
      rest.push(item);
    }
    const mergedEntry: RecentDeviceItem = {
      mode: entry.mode,
      serverUrl: entry.serverUrl,
      deviceId: entry.deviceId,
      deviceName: entry.deviceName,
      pin: entry.pin,
      tunnelUrl: mergedTunnel,
      lanEndpoints: mergedEndpoints,
      updatedAt: entry.updatedAt,
      alias: mergedAlias,
      favorite: mergedFav,
      tags: mergedTags,
      note: mergedNote,
      mac: mergedMac,
    };
    const filtered: RecentDeviceItem[] = [mergedEntry];
    for (let i = 0; i < rest.length; i++) {
      filtered.push(rest[i]);
      if (filtered.length >= 24) break;
    }
    await this.persistList(filtered);
    if (this.pref && entry.mode === 'relay') {
      try {
        await this.pref.put(KEY_LAST_SERVER, entry.serverUrl);
        await this.pref.put(KEY_LAST_MODE, entry.mode);
        await this.pref.flush();
      } catch {}
    }
    return filtered;
  }

  async toggleFavorite(deviceId: string, serverUrl: string = ''): Promise<RecentDeviceItem[]> {
    const existing = await this.loadRecent();
    const next: RecentDeviceItem[] = existing.map((item) => {
      if (item.deviceId === deviceId && (!serverUrl || item.serverUrl === serverUrl)) {
        return {
          mode: item.mode,
          serverUrl: item.serverUrl,
          deviceId: item.deviceId,
          deviceName: item.deviceName,
          pin: item.pin,
          tunnelUrl: item.tunnelUrl,
          lanEndpoints: item.lanEndpoints,
          updatedAt: item.updatedAt,
          alias: item.alias,
          favorite: !item.favorite,
          tags: item.tags,
          note: item.note,
          mac: item.mac,
        };
      }
      return item;
    });
    await this.persistList(next);
    return next;
  }

  async updateMeta(
    deviceId: string,
    alias: string,
    note: string,
    tags: string[],
    mac: string,
    serverUrl: string = ''
  ): Promise<RecentDeviceItem[]> {
    const existing = await this.loadRecent();
    const next: RecentDeviceItem[] = existing.map((item) => {
      if (item.deviceId === deviceId && (!serverUrl || item.serverUrl === serverUrl)) {
        return {
          mode: item.mode,
          serverUrl: item.serverUrl,
          deviceId: item.deviceId,
          deviceName: item.deviceName,
          pin: item.pin,
          tunnelUrl: item.tunnelUrl,
          lanEndpoints: item.lanEndpoints,
          updatedAt: item.updatedAt,
          alias: alias.trim(),
          favorite: item.favorite,
          tags,
          note: note.trim(),
          mac: mac.trim().toUpperCase(),
        };
      }
      return item;
    });
    await this.persistList(next);
    return next;
  }

  async loadLastServer(): Promise<string> {
    if (!this.pref) return '';
    try {
      return await this.pref.get(KEY_LAST_SERVER, '') as string;
    } catch {
      return '';
    }
  }

  async loadLastMode(): Promise<string> {
    if (!this.pref) return 'relay';
    try {
      return await this.pref.get(KEY_LAST_MODE, 'relay') as string;
    } catch {
      return 'relay';
    }
  }

  async loadTsnetEnabled(): Promise<boolean> {
    if (!this.pref) return false;
    try {
      return await this.pref.get(KEY_TSNET_ENABLED, false) as boolean;
    } catch {
      return false;
    }
  }

  async saveTsnetEnabled(enabled: boolean): Promise<void> {
    if (!this.pref) return;
    try {
      await this.pref.put(KEY_TSNET_ENABLED, enabled);
      await this.pref.flush();
    } catch {}
  }

  async loadTsnetAuthKey(): Promise<string> {
    if (!this.pref) return '';
    try {
      return await this.pref.get(KEY_TSNET_AUTH_KEY, '') as string;
    } catch {
      return '';
    }
  }

  async saveTsnetAuthKey(authKey: string): Promise<void> {
    if (!this.pref) return;
    try {
      await this.pref.put(KEY_TSNET_AUTH_KEY, authKey);
      await this.pref.flush();
    } catch {}
  }

  async loadThemeDark(): Promise<boolean> {
    if (!this.pref) return false;
    try {
      return await this.pref.get(KEY_THEME_DARK, false) as boolean;
    } catch {
      return false;
    }
  }

  async saveThemeDark(isDark: boolean): Promise<void> {
    if (!this.pref) return;
    try {
      await this.pref.put(KEY_THEME_DARK, isDark);
      await this.pref.flush();
    } catch {}
  }

  async loadPrivacyAccepted(): Promise<boolean> {
    if (!this.pref) return false;
    try {
      return await this.pref.get(KEY_PRIVACY_ACCEPTED, false) as boolean;
    } catch {
      return false;
    }
  }

  async savePrivacyAccepted(accepted: boolean): Promise<void> {
    if (!this.pref) return;
    try {
      await this.pref.put(KEY_PRIVACY_ACCEPTED, accepted);
      await this.pref.flush();
    } catch {}
  }

  async loadStreamPrefs(): Promise<SavedStreamPrefs> {
    const defaults: SavedStreamPrefs = {
      qualityKey: 'auto',
      resolutionKey: 'native',
      fps: 30,
      targetKbps: 0,
      idleRefine: true,
      codec: 'h264',
    };
    if (!this.pref) return defaults;
    try {
      const raw = await this.pref.get(KEY_STREAM_PREFS, '') as string;
      if (!raw) return defaults;
      const obj = JSON.parse(raw) as Record<string, Object>;
      if (!obj || typeof obj !== 'object') return defaults;
      const qKey = jsonStr(obj, 'qualityKey', 'auto');
      const rKey = jsonStr(obj, 'resolutionKey', 'native');
      const fpsVal = jsonNum(obj, 'fps', 30);
      const kbpsVal = jsonNum(obj, 'targetKbps', 0);
      const idleVal = jsonBool(obj, 'idleRefine', true);
      const codecVal = jsonStr(obj, 'codec', 'h264');
      return {
        qualityKey: qKey === 'balanced' ? 'hd' : qKey,
        resolutionKey: rKey || 'native',
        fps: fpsVal > 0 ? fpsVal : 30,
        targetKbps: kbpsVal >= 0 ? kbpsVal : 0,
        idleRefine: idleVal,
        codec: codecVal === 'hevc' || codecVal === 'jpeg' ? codecVal : 'h264',
      };
    } catch {
      return defaults;
    }
  }

  async saveStreamPrefs(prefs: SavedStreamPrefs): Promise<void> {
    if (!this.pref) return;
    try {
      await this.pref.put(KEY_STREAM_PREFS, JSON.stringify(prefs));
      await this.pref.flush();
    } catch {}
  }
}
