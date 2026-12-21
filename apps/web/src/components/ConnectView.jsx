import React, { useEffect, useMemo, useRef, useState } from 'react';
import { toHttpBase, toWsUrl } from '../lib/transport.js';
import { HostAssistCard, HostSettingsPanel, useHostDesk } from './HostDeskCard.jsx';
import { PhoneMirrorPane } from './PhoneMirrorPane.jsx';
import AccountPane from './AccountPane.jsx';
import {
  DEFAULT_RELAY_URL,
  accountApiBase,
  getToken as getAccountToken,
  isCapacitorNative,
  listDevices as listAccountDevices,
  registerDevice as registerAccountDevice,
  setAccountApiBase,
  setToken as setAccountToken,
  unbindDevice as unbindAccountDevice,
} from '../lib/account.js';
import {
  getDeviceThumbnail,
  loadAddressBook,
  removeDeviceRecord,
  toggleDeviceFavorite,
  updateDeviceMeta,
  upsertDeviceRecord,
} from '../lib/addressbook.js';

export function saveRecentDevice(entry) {
  upsertDeviceRecord({
    mode: entry.mode === 'relay' ? 'relay' : 'lan',
    serverUrl: entry.serverUrl || '',
    directUrl: entry.mode === 'direct' ? entry.serverUrl || '' : '',
    deviceId: entry.deviceId || '',
    name: entry.deviceName || entry.name || '',
    savedPin: entry.pin || '',
    mac: entry.mac || '',
    lastAt: Date.now(),
  });
}

function isMobileDevice(item) {
  const p = String(item?.platform || '').toLowerCase();
  const id = String(item?.deviceId || '').toUpperCase();
  const name = String(item?.name || item?.alias || '').toLowerCase();
  return (
    p.includes('harmony') ||
    p.includes('android') ||
    p.includes('ios') ||
    id.startsWith('PH-') ||
    name.includes('pura') ||
    name.includes('matepad') ||
    name.includes('iphone') ||
    name.includes('ipad')
  );
}

function platformLabel(platform) {
  const p = String(platform || '').toLowerCase();
  if (p.includes('darwin') || p.includes('mac')) return 'macOS';
  if (p.includes('win')) return 'Windows';
  if (p.includes('harmony')) return 'HarmonyOS';
  if (p.includes('android')) return 'Android';
  if (p.includes('ios')) return 'iOS';
  if (p.includes('linux')) return 'Linux';
  return '电脑';
}

function OsTileIcon({ platform, mobile = false, online = true, size = 34 }) {
  const p = String(platform || '').toLowerCase();
  const bgClass = online ? 'online' : 'offline';
  return (
    <span
      className={`uu-os-tile ${bgClass} ${mobile ? 'mobile' : 'desktop'}`}
      style={{ width: `${size}px`, height: `${size}px` }}
      aria-hidden="true"
    >
      {mobile ? (
        <svg viewBox="0 0 24 24" fill="currentColor" style={{ width: '58%', height: '58%' }}>
          <path d="M17 2H7a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V4a2 2 0 0 0-2-2zm0 15H7V5h10v12zm-4 3h-2v-1.2h2V20z" />
        </svg>
      ) : p.includes('darwin') || p.includes('mac') ? (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" style={{ width: '56%', height: '56%' }}>
          <rect x="3" y="4" width="18" height="12" rx="2" />
          <path d="M2 19h20" />
        </svg>
      ) : (
        <svg viewBox="0 0 24 24" fill="currentColor" style={{ width: '52%', height: '52%' }}>
          <rect x="3" y="3" width="8.2" height="8.2" rx="1.2" />
          <rect x="12.8" y="3" width="8.2" height="8.2" rx="1.2" />
          <rect x="3" y="12.8" width="8.2" height="8.2" rx="1.2" />
          <rect x="12.8" y="12.8" width="8.2" height="8.2" rx="1.2" />
        </svg>
      )}
    </span>
  );
}

function EmptyBoxArt() {
  return (
    <svg className="uu-empty-art" viewBox="0 0 112 96" fill="none" aria-hidden="true">
      <path d="M18 35L32 18L56 26L44 43L18 35Z" fill="#CFE6FF" />
      <path d="M94 35L80 18L56 26L68 43L94 35Z" fill="#DCEEFF" />
      <rect x="24" y="34" width="64" height="48" rx="6" fill="#C4E2FF" />
      <path d="M24 34H88V44H24V34Z" fill="#AED5FF" />
      <path
        d="M56 46L59.4 52.9L67 54L61.5 59.3L62.8 66.8L56 63.3L49.2 66.8L50.5 59.3L45 54L52.6 52.9L56 46Z"
        fill="#FFFFFF"
      />
    </svg>
  );
}

export function ConnectView({
  tier,
  themeMode,
  effectiveTheme,
  onChangeTheme,
  onOpenSession,
  layoutOverride,
  onChangeLayoutOverride,
  desktopApi,
  updateState = null,
  thumbTick = 0,
  focusSignal = 0,
  navCommand = null,
  onHostSummary = null,
}) {
  const initialQuery = typeof window !== 'undefined' ? new URLSearchParams(window.location.search) : null;
  // 'all' | 'device' | 'assist' | 'favorites' | 'settings' | 'phones' | 'account'
  const [navView, setNavView] = useState(() => (initialQuery?.get('id') ? 'assist' : 'all'));
  const [selectedDeviceKey, setSelectedDeviceKey] = useState('');
  const [settingsSection, setSettingsSection] = useState('general');

  // Collapsible sidebar & list groups
  const [myDevicesOpen, setMyDevicesOpen] = useState(true);
  const [assistGroupOpen, setAssistGroupOpen] = useState(true);
  const [pcGroupOpen, setPcGroupOpen] = useState(true);
  const [mobileGroupOpen, setMobileGroupOpen] = useState(true);
  const [bannerDismissed, setBannerDismissed] = useState(() => {
    try {
      return localStorage.getItem('remotedeck.banner.dismissed') === '1';
    } catch {
      return false;
    }
  });

  // Scheme 2 device filter tabs ('all' | 'account' | 'recent' | 'book' | 'lan')
  const [deviceSubTab, setDeviceSubTab] = useState('all');

  const [deviceId, setDeviceId] = useState(initialQuery?.get('id') || '');
  const [pin, setPin] = useState(initialQuery?.get('pin') || '');
  const [showPinInput, setShowPinInput] = useState(false);
  const [defaultLaunchTab, setDefaultLaunchTab] = useState('screen');

  const desktopHost = Boolean(desktopApi);
  const nativeMobile = isCapacitorNative();
  const isLoopbackOrigin = typeof window !== 'undefined' && /^(127\.0\.0\.1|localhost|\[::1\])$/i.test(window.location.hostname);
  const [isHostOrigin, setIsHostOrigin] = useState(Boolean(desktopApi));
  const [book, setBook] = useState(() => loadAddressBook());
  const [lanDevices, setLanDevices] = useState([]);
  const [accountDevices, setAccountDevices] = useState([]);
  const [accountLoggedIn, setAccountLoggedIn] = useState(() => Boolean(getAccountToken()));
  const [loadingDevices, setLoadingDevices] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [statusNotice, setStatusNotice] = useState('');

  const [promptTarget, setPromptTarget] = useState(null);
  const [promptPin, setPromptPin] = useState('');
  const [promptRemember, setPromptRemember] = useState(true);

  const [editModal, setEditModal] = useState(null);
  const [infoModal, setInfoModal] = useState(null);
  const [howToOpen, setHowToOpen] = useState(false);
  const [heroMenuOpen, setHeroMenuOpen] = useState(false);
  const [formError, setFormError] = useState('');

  const connectInputRef = useRef(null);
  const pastedHintsRef = useRef(null);
  const heroMenuRef = useRef(null);
  const hostState = useHostDesk(desktopApi);

  useEffect(() => {
    if (!heroMenuOpen) return undefined;
    const onDown = (e) => {
      if (heroMenuRef.current && !heroMenuRef.current.contains(e.target)) {
        setHeroMenuOpen(false);
      }
    };
    const onKey = (e) => {
      if (e.key === 'Escape') setHeroMenuOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [heroMenuOpen]);

  useEffect(() => {
    onHostSummary?.(hostState.hostStatus || null);
  }, [hostState.hostStatus, onHostSummary]);

  useEffect(() => {
    if (!navCommand) return;
    if (navCommand.refreshAccount) {
      void fetchAccountDevices();
    }
    if (navCommand.section === 'howto') {
      setHowToOpen(true);
      return;
    }
    if (navCommand.view === 'settings') {
      if (navCommand.section) setSettingsSection(navCommand.section);
      setNavView('settings');
    } else if (navCommand.view) {
      setNavView(navCommand.view);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [navCommand?.nonce]);

  useEffect(() => {
    if (focusSignal > 0) {
      setNavView('assist');
      setTimeout(() => connectInputRef.current?.focus(), 40);
    }
  }, [focusSignal]);

  useEffect(() => {
    setBook(loadAddressBook());
  }, [thumbTick]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const isLoopback = /^(127\.0\.0\.1|localhost|\[::1\])$/i.test(window.location.hostname);
    if (!isLoopback) return;
    const relay = hostState.hostStatus?.relayUrl;
    if (!relay) return;
    setAccountApiBase(toHttpBase(relay));
  }, [hostState.hostStatus?.relayUrl]);

  const flashNotice = (msg) => {
    setStatusNotice(msg);
    setTimeout(() => setStatusNotice((cur) => (cur === msg ? '' : cur)), 2800);
  };

  const fetchAccountDevices = async () => {
    const token = getAccountToken();
    setAccountLoggedIn(Boolean(token));
    if (!token) {
      setAccountDevices([]);
      return;
    }
    try {
      const data = await listAccountDevices(token);
      if (data?.ok) {
        setAccountDevices(Array.isArray(data.devices) ? data.devices : []);
      } else if (data?.status === 401) {
        setAccountToken('');
        setAccountLoggedIn(false);
        setAccountDevices([]);
      }
    } catch {}
  };

  const fetchLanDevices = async () => {
    if (nativeMobile) {
      setIsHostOrigin(false);
      setLanDevices([]);
      setLoadingDevices(false);
      return;
    }
    setLoadingDevices(true);
    try {
      let selfId = '';
      if (desktopApi?.getHostStatus) {
        try {
          const st = await desktopApi.getHostStatus();
          selfId = st?.deviceId || '';
        } catch {}
      }
      const base = typeof window !== 'undefined' ? window.location.origin : '';
      let hostOrigin = Boolean(desktopApi);
      if (!desktopApi) {
        const health = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(3000) }).catch(() => null);
        const healthData = health?.ok ? await health.json().catch(() => null) : null;
        hostOrigin = healthData?.service === 'remote-deck-host';
        if (hostOrigin) {
          // Host details require the pairing PIN. Discovery before pairing is
          // intentionally limited to the public health result.
          setIsHostOrigin(true);
          setLanDevices([]);
          return;
        }
      }
      const endpoint = desktopApi ? `${base}/api/lan-devices` : `${base}/api/devices`;
      const res = await fetch(endpoint, { signal: AbortSignal.timeout(3000) });
      if (res.ok) {
        const data = await res.json();
        hostOrigin = Boolean(desktopApi || data?.service === 'remote-deck-host');
        setIsHostOrigin(hostOrigin);
        if (!hostOrigin) {
          setLanDevices([]);
          return;
        }
        const rawList = data.devices || [];
        const list = selfId ? rawList.filter((d) => d.deviceId !== selfId) : rawList;
        setLanDevices(list);
      } else if (res.status === 429) {
        setIsHostOrigin(Boolean(desktopApi));
      } else {
        setIsHostOrigin(Boolean(desktopApi));
        setLanDevices([]);
      }
    } catch {
      setIsHostOrigin(Boolean(desktopApi));
      setLanDevices([]);
    } finally {
      setLoadingDevices(false);
    }
  };

  useEffect(() => {
    void fetchLanDevices();
    void fetchAccountDevices();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (navView === 'all' || navView === 'device' || deviceSubTab === 'account') {
      void fetchAccountDevices();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [navView, deviceSubTab, hostState.hostStatus?.relayUrl]);

  useEffect(() => {
    const token = getAccountToken();
    setAccountLoggedIn(Boolean(token));
    if (!token || !hostState.hostStatus?.deviceId) return undefined;
    let alive = true;
    const syncSelf = async () => {
      const curToken = getAccountToken();
      if (!alive || !curToken || !hostState.hostStatus?.deviceId) return;
      try {
        const regRes = await registerAccountDevice(hostState.hostStatus, curToken);
        if (regRes?.status === 401) {
          setAccountToken('');
          if (alive) {
            setAccountLoggedIn(false);
            setAccountDevices([]);
          }
          return;
        }
        if (alive) await fetchAccountDevices();
      } catch {}
    };
    void syncSelf();
    const timer = setInterval(() => { void syncSelf(); }, 60000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [accountLoggedIn, hostState.hostStatus?.deviceId, hostState.hostStatus?.deviceName, hostState.hostStatus?.relayUrl]);

  const looksLikeAddress = (val) => {
    const s = String(val || '').trim().toLowerCase();
    return s.startsWith('http://') || s.startsWith('https://') || s.startsWith('ws://') || s.startsWith('wss://') || s.includes('.') || s.includes(':');
  };

  const normalizeDeviceIdInput = (raw) => {
    const trimmed = String(raw || '').trim();
    if (!trimmed) return '';
    if (looksLikeAddress(trimmed)) return trimmed;
    const digitsMatch = trimmed.match(/^(\d{4})-?(\d{4})$/);
    if (digitsMatch) return `RD-${digitsMatch[1]}-${digitsMatch[2]}`;
    return trimmed.toUpperCase();
  };

  const resolveRelayUrl = () => {
    const hostRelay = hostState.hostStatus?.relayUrl;
    if (hostRelay) return toHttpBase(hostRelay);
    const acctBase = typeof accountApiBase === 'function' ? accountApiBase() : '';
    const origin = typeof window !== 'undefined' ? window.location.origin : '';
    const isLoopback = (u) => /^(https?:\/\/)?(127\.0\.0\.1|localhost|\[::1\])(:|\/|$)/i.test(String(u || ''));
    if (acctBase && (!desktopApi || !isLoopback(acctBase))) return toHttpBase(acctBase);
    if (!desktopApi && origin && !isLoopback(origin)) return toHttpBase(origin);
    return DEFAULT_RELAY_URL;
  };

  const buildAutoRoute = (targetDeviceId, bookItem = null, lanItem = null) => {
    const seen = new Set();
    const lanCandidates = [];
    const pushCandidate = (c) => {
      const rawUrl = typeof c === 'string' ? c.trim() : (c?.httpUrl || c?.wsUrl || '').trim();
      if (!rawUrl || seen.has(rawUrl)) return;
      seen.add(rawUrl);
      if (typeof c === 'string') {
        lanCandidates.push({ httpUrl: rawUrl, wsUrl: toWsUrl(rawUrl), kind: 'lan' });
      } else {
        lanCandidates.push({ ...c, wsUrl: c.wsUrl || toWsUrl(rawUrl) });
      }
    };

    const eps = lanItem?.lanEndpoints || [];
    for (const e of eps) {
      if (!e?.virtual) pushCandidate(e);
    }
    for (const e of eps) {
      if (e?.virtual) pushCandidate(e);
    }
    if (bookItem?.directUrl) pushCandidate(bookItem.directUrl);
    if (pastedHintsRef.current?.deviceId === targetDeviceId && pastedHintsRef.current?.origin) {
      pushCandidate(pastedHintsRef.current.origin);
    }

    const tunnelUrl = lanItem?.tunnelUrl || bookItem?.tunnelUrl || '';
    const relayUrl = resolveRelayUrl();
    return {
      mode: 'auto',
      deviceId: targetDeviceId,
      lanCandidates,
      tunnelUrl,
      relayUrl,
      serverUrl: relayUrl || lanCandidates[0]?.httpUrl || (typeof window !== 'undefined' ? window.location.origin : ''),
    };
  };

  const launchConnect = (req) => {
    setFormError('');
    const nextList = upsertDeviceRecord({
      mode: req.mode === 'direct' ? 'direct' : 'auto',
      deviceId: req.deviceId,
      directUrl: req.lanCandidates?.[0]?.httpUrl || (req.mode === 'direct' ? req.serverUrl : ''),
      serverUrl: req.serverUrl,
      name: req.deviceName,
      alias: req.alias,
      mac: req.mac,
      platform: req.platform,
      savedPin: req.rememberPin ? req.pin : undefined,
      lastAt: Date.now(),
    });
    setBook(nextList);
    onOpenSession?.(req);
  };

  const handleSubmitConnect = (e, launchTab = defaultLaunchTab) => {
    e?.preventDefault?.();
    const normId = normalizeDeviceIdInput(deviceId);
    const rawPin = pin.trim();
    if (!normId) { setFormError('请输入伙伴设备ID'); return; }
    if (!rawPin) { setFormError('请输入设备验证码或固定密码'); return; }
    if (normId !== deviceId) setDeviceId(normId);

    if (looksLikeAddress(normId)) {
      launchConnect({
        mode: 'direct',
        serverUrl: normId,
        deviceId: '',
        pin: rawPin,
        initialTab: launchTab,
      });
      return;
    }

    const matchedLan = lanDevices.find((d) => d.deviceId === normId);
    const matchedBook = book.find((b) => b.deviceId === normId);
    const route = buildAutoRoute(normId, matchedBook, matchedLan);

    launchConnect({
      ...route,
      pin: rawPin,
      alias: matchedBook?.alias || '',
      deviceName: matchedLan?.deviceName || matchedBook?.name || normId,
      mac: matchedLan?.mac || matchedBook?.mac || '',
      platform: matchedLan?.platform || matchedBook?.platform || 'win32',
      initialTab: launchTab,
    });
  };

  const connectWithItem = (item, launchTab = 'screen', opts = {}) => {
    const viewOnly = Boolean(opts?.viewOnly);
    if (isMobileDevice(item) && !item.directUrl) {
      if (canShowPhonesRail) setNavView('phones');
      else flashNotice('无线投屏仅支持在桌面端使用');
      return;
    }
    const targetId = item.deviceId || '';
    const matchedLan = lanDevices.find((d) => d.deviceId && d.deviceId === targetId);
    const route = targetId
      ? buildAutoRoute(targetId, item, matchedLan)
      : {
          mode: 'direct',
          serverUrl: item.directUrl || item.serverUrl || (typeof window !== 'undefined' ? window.location.origin : ''),
          deviceId: '',
          lanCandidates: [],
          tunnelUrl: '',
          relayUrl: '',
        };

    const usePin = item.savedPin || (normalizeDeviceIdInput(deviceId) === targetId && pin.trim()) || '';
    if (usePin) {
      launchConnect({
        ...route,
        pin: usePin,
        deviceName: item.name || item.alias || targetId,
        alias: item.alias || '',
        mac: item.mac || matchedLan?.mac || '',
        platform: item.platform || matchedLan?.platform || 'win32',
        initialTab: launchTab,
        viewOnly,
      });
      return;
    }

    setPromptPin(pin);
    setPromptRemember(true);
    setPromptTarget({
      ...route,
      key: item.key,
      deviceName: item.alias || item.name || targetId || route.serverUrl,
      mac: item.mac || matchedLan?.mac || '',
      platform: item.platform || matchedLan?.platform || 'win32',
      initialTab: launchTab,
      viewOnly,
    });
  };

  const handleWol = async (item) => {
    if (!item.mac) {
      flashNotice('请先在设备编辑中填写 MAC 地址');
      return;
    }
    if (!desktopApi?.sendWol) {
      flashNotice('浏览器模式暂不支持本地局域网唤醒，请在桌面端使用');
      return;
    }
    try {
      const res = await desktopApi.sendWol({ mac: item.mac, broadcast: item.broadcastIp || '255.255.255.255' });
      flashNotice(res?.ok ? `已发送网络唤醒包到 ${item.mac}` : `唤醒失败: ${res?.error || '未知错误'}`);
    } catch {
      flashNotice('发送唤醒指令失败');
    }
  };

  const selfId = hostState.hostStatus?.deviceId || '';
  const otherAccountDevices = useMemo(
    () => accountDevices.filter((d) => d.deviceId !== selfId),
    [accountDevices, selfId],
  );
  const recentCount = useMemo(() => book.filter((x) => x.lastAt > 0).length, [book]);

  // Unified merged remote device pool for sidebar & "全部设备"
  const mergedRemoteDevices = useMemo(() => {
    const map = new Map();
    const onlineLan = new Map(lanDevices.map((d) => [d.deviceId, d]));
    const acctMap = new Map(otherAccountDevices.map((d) => [d.deviceId, d]));

    for (const d of otherAccountDevices) {
      const saved = book.find((b) => b.deviceId === d.deviceId) || {};
      const lanMatch = onlineLan.get(d.deviceId);
      const key = saved.key || `acct::${d.deviceId}`;
      map.set(d.deviceId || key, {
        key,
        mode: lanMatch ? 'lan' : 'relay',
        deviceId: d.deviceId,
        name: d.name || lanMatch?.deviceName || d.deviceId,
        alias: saved.alias || '',
        note: saved.note || '',
        tags: saved.tags || [],
        favorite: Boolean(saved.favorite),
        savedPin: saved.savedPin || '',
        mac: saved.mac || lanMatch?.mac || '',
        platform: d.platform || lanMatch?.platform || 'win32',
        online: Boolean(d.online || lanMatch),
        lanEndpoints: lanMatch?.lanEndpoints || [],
        tunnelUrl: lanMatch?.tunnelUrl || '',
        lastAt: saved.lastAt || 0,
        isAccountDevice: true,
      });
    }

    for (const d of lanDevices) {
      if (map.has(d.deviceId)) continue;
      const saved = book.find((b) => b.deviceId === d.deviceId) || {};
      const key = saved.key || `lan::${d.deviceId}`;
      map.set(d.deviceId || key, {
        key,
        mode: 'lan',
        deviceId: d.deviceId,
        name: d.deviceName || d.deviceId,
        alias: saved.alias || '',
        note: saved.note || '',
        tags: saved.tags || [],
        favorite: Boolean(saved.favorite),
        savedPin: saved.savedPin || '',
        mac: saved.mac || d.mac || '',
        platform: d.platform || 'win32',
        online: d.online !== false,
        lanEndpoints: d.lanEndpoints || [],
        tunnelUrl: d.tunnelUrl || '',
        lastAt: saved.lastAt || 0,
      });
    }

    for (const b of book) {
      if (b.deviceId && map.has(b.deviceId)) continue;
      const lanMatch = onlineLan.get(b.deviceId);
      const accMatch = acctMap.get(b.deviceId);
      map.set(b.deviceId || b.key, {
        ...b,
        online: Boolean(lanMatch || accMatch?.online),
        lanEndpoints: lanMatch?.lanEndpoints || [],
        tunnelUrl: lanMatch?.tunnelUrl || '',
        mac: b.mac || lanMatch?.mac || '',
      });
    }

    return Array.from(map.values()).sort((a, b) => {
      if (a.online !== b.online) return a.online ? -1 : 1;
      return (b.lastAt || 0) - (a.lastAt || 0);
    });
  }, [otherAccountDevices, lanDevices, book]);

  // Devices pinned directly in the left sidebar under "我的设备" (computers first)
  const sidebarDevices = useMemo(() => {
    return mergedRemoteDevices.filter((d) => !isMobileDevice(d)).slice(0, 6);
  }, [mergedRemoteDevices]);

  // Filtered list according to active Scheme 2 pill & search
  const filteredDevices = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    let list = mergedRemoteDevices;
    if (deviceSubTab === 'account') {
      list = mergedRemoteDevices.filter((d) => d.isAccountDevice);
    } else if (deviceSubTab === 'recent') {
      list = mergedRemoteDevices.filter((d) => d.lastAt > 0).sort((a, b) => (b.lastAt || 0) - (a.lastAt || 0));
    } else if (deviceSubTab === 'book') {
      list = mergedRemoteDevices.filter((d) => book.some((b) => b.key === d.key || (d.deviceId && b.deviceId === d.deviceId)));
    } else if (deviceSubTab === 'lan') {
      const lanIds = new Set(lanDevices.map((d) => d.deviceId));
      list = mergedRemoteDevices.filter((d) => d.deviceId && lanIds.has(d.deviceId));
    }
    if (q) {
      list = list.filter((item) =>
        `${item.alias} ${item.name} ${item.deviceId} ${item.note} ${(item.tags || []).join(' ')}`.toLowerCase().includes(q),
      );
    }
    return list;
  }, [mergedRemoteDevices, deviceSubTab, searchQuery, book, lanDevices]);

  const computerDevices = useMemo(() => filteredDevices.filter((d) => !isMobileDevice(d)), [filteredDevices]);
  const mobileDevices = useMemo(() => filteredDevices.filter((d) => isMobileDevice(d)), [filteredDevices]);
  const favoriteDevices = useMemo(() => mergedRemoteDevices.filter((d) => d.favorite), [mergedRemoteDevices]);

  const selectedDevice = useMemo(() => {
    if (!selectedDeviceKey) return sidebarDevices[0] || null;
    return mergedRemoteDevices.find((d) => d.key === selectedDeviceKey || d.deviceId === selectedDeviceKey) || sidebarDevices[0] || null;
  }, [selectedDeviceKey, mergedRemoteDevices, sidebarDevices]);

  const canShowPhonesRail = Boolean(desktopApi || (isHostOrigin && isLoopbackOrigin));
  const canShowLanTab = Boolean(desktopApi || isHostOrigin);
  const showLocalHostRow = Boolean(desktopApi && hostState.hostStatus && (deviceSubTab === 'all' || deviceSubTab === 'account'));
  const totalComputerCount = computerDevices.length + (showLocalHostRow ? 1 : 0);

  useEffect(() => {
    if (navView === 'phones' && !canShowPhonesRail) {
      setNavView('all');
    }
  }, [navView, canShowPhonesRail]);

  const openAddDeviceModal = (favoriteDefault = false) => {
    setEditModal({
      isNew: true,
      mode: 'lan',
      deviceId: '',
      directUrl: '',
      alias: '',
      note: '',
      tagsText: '',
      savedPin: '',
      mac: '',
      broadcastIp: '255.255.255.255',
      favorite: favoriteDefault,
    });
  };

  const openEditDeviceModal = (item) => {
    setEditModal({
      isNew: false,
      key: item.key,
      mode: item.mode || 'lan',
      deviceId: item.deviceId || '',
      directUrl: item.directUrl || '',
      alias: item.alias || '',
      note: item.note || '',
      tagsText: (item.tags || []).join(', '),
      savedPin: item.savedPin || '',
      mac: item.mac || '',
      broadcastIp: item.broadcastIp || '255.255.255.255',
      favorite: Boolean(item.favorite),
    });
  };

  const toggleFav = (item) => {
    const existing = book.find((b) => b.key === item.key || (item.deviceId && b.deviceId === item.deviceId));
    if (existing) {
      setBook(toggleDeviceFavorite(existing.key));
    } else {
      setBook(upsertDeviceRecord({
        mode: item.mode === 'relay' ? 'relay' : 'lan',
        deviceId: item.deviceId || '',
        directUrl: item.directUrl || '',
        serverUrl: item.serverUrl || '',
        name: item.name || '',
        mac: item.mac || '',
        platform: item.platform || 'win32',
        favorite: true,
        lastAt: 0,
      }));
      flashNotice('已加入收藏设备');
    }
  };

  return (
    <div className={`home-shell uu-shell tier-${tier}`}>
      {/* Left Clean Studio Sidebar (220px desktop / bottom tab bar on phone) */}
      <aside className="uu-sidebar rd-rail" aria-label="侧边导航">
        <div className="uu-sidebar-scroll">
          <div className="uu-nav-group">
            <button
              type="button"
              className="uu-nav-group-head"
              onClick={() => setMyDevicesOpen((v) => !v)}
              aria-expanded={myDevicesOpen}
            >
              <span className="uu-nav-group-left">
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
                  <rect x="2" y="4" width="14" height="10" rx="2" />
                  <path d="M6 18h6M9 14v4" />
                  <rect x="16" y="10" width="6" height="10" rx="1.4" />
                </svg>
                <span>我的设备</span>
              </span>
              <svg className={`uu-chevron ${myDevicesOpen ? 'open' : ''}`} width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
                <path d="M6 15l6-6 6 6" />
              </svg>
            </button>

            {myDevicesOpen && (
              <div className="uu-nav-items">
                {sidebarDevices.map((dev) => {
                  const title = dev.alias || dev.name || dev.deviceId || '未命名设备';
                  const active = navView === 'device' && selectedDevice?.key === dev.key;
                  return (
                    <button
                      key={dev.key}
                      type="button"
                      className={`uu-nav-item ${active ? 'active' : ''}`}
                      onClick={() => {
                        setSelectedDeviceKey(dev.key);
                        setNavView('device');
                        setHeroMenuOpen(false);
                      }}
                    >
                      <OsTileIcon platform={dev.platform} online={dev.online} size={20} />
                      <span className="uu-nav-item-label">{title}</span>
                    </button>
                  );
                })}

                <button
                  type="button"
                  className={`uu-nav-item ${navView === 'all' ? 'active' : ''}`}
                  onClick={() => setNavView('all')}
                >
                  <span className="uu-nav-glyph blue" aria-hidden="true">
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor">
                      <circle cx="7" cy="7" r="3.4" />
                      <circle cx="17" cy="7" r="3.4" opacity="0.72" />
                      <circle cx="7" cy="17" r="3.4" opacity="0.72" />
                      <circle cx="17" cy="17" r="3.4" />
                    </svg>
                  </span>
                  <span className="uu-nav-item-label">全部设备</span>
                </button>
              </div>
            )}
          </div>

          <div className="uu-nav-group">
            <button
              type="button"
              className="uu-nav-group-head"
              onClick={() => setAssistGroupOpen((v) => !v)}
              aria-expanded={assistGroupOpen}
            >
              <span className="uu-nav-group-left">
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
                  <rect x="3" y="4" width="8" height="7" rx="1.5" />
                  <rect x="13" y="13" width="8" height="7" rx="1.5" />
                  <path d="M14 7h4v3M10 17H6v-3" />
                </svg>
                <span>远程协助</span>
              </span>
              <svg className={`uu-chevron ${assistGroupOpen ? 'open' : ''}`} width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
                <path d="M6 15l6-6 6 6" />
              </svg>
            </button>

            {assistGroupOpen && (
              <div className="uu-nav-items">
                <button
                  type="button"
                  className={`uu-nav-item ${navView === 'assist' ? 'active' : ''}`}
                  onClick={() => setNavView('assist')}
                >
                  <span className="uu-nav-glyph blue" aria-hidden="true">
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                      <rect x="2.5" y="4.5" width="9.5" height="7.5" rx="1.8" fill="currentColor" opacity="0.2" />
                      <rect x="2.5" y="4.5" width="9.5" height="7.5" rx="1.8" />
                      <rect x="12" y="12" width="9.5" height="7.5" rx="1.8" fill="currentColor" opacity="0.2" />
                      <rect x="12" y="12" width="9.5" height="7.5" rx="1.8" />
                    </svg>
                  </span>
                  <span className="uu-nav-item-label">开始协助</span>
                </button>

                <button
                  type="button"
                  className={`uu-nav-item ${navView === 'favorites' ? 'active' : ''}`}
                  onClick={() => setNavView('favorites')}
                >
                  <span className="uu-nav-glyph blue" aria-hidden="true">
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor">
                      <path d="M6 3h12a1 1 0 0 1 1 1v17l-7-3.8L5 21V4a1 1 0 0 1 1-1zm6 4.2l-1.3 2.6-2.9.4 2.1 2-.5 2.9 2.6-1.4 2.6 1.4-.5-2.9 2.1-2-2.9-.4L12 7.2z" />
                    </svg>
                  </span>
                  <span className="uu-nav-item-label">收藏设备</span>
                </button>
              </div>
            )}
          </div>
        </div>

        <div className="uu-sidebar-foot">
          <button
            type="button"
            className={`uu-nav-item uu-foot-btn ${navView === 'settings' ? 'active' : ''}`}
            onClick={() => setNavView('settings')}
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
              <circle cx="12" cy="12" r="3" />
              <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.01A1.65 1.65 0 0 0 10 3.09V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.01a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
            </svg>
            <span className="uu-nav-item-label">设置</span>
          </button>
        </div>

        {/* Compact Phone Bottom Navigation (only shown on .tier-phone via CSS) */}
        <div className="uu-phone-bottom-nav">
          {[
            ['all', '设备'],
            ['assist', '协助'],
            ['favorites', '收藏'],
            ['settings', '设置'],
          ].map(([id, label]) => (
            <button
              key={id}
              type="button"
              className={`rail-btn ${navView === id ? 'active' : ''}`}
              onClick={() => setNavView(id)}
            >
              <span>{label}</span>
            </button>
          ))}
        </div>
      </aside>

      {/* Main White Studio Canvas */}
      <main className="home-scroll uu-canvas">
        {statusNotice && <div className="uu-floating-toast">{statusNotice}</div>}

        {/* 1. DEVICE HERO DETAIL VIEW */}
        {navView === 'device' && selectedDevice && (
          <div className="uu-page uu-device-hero-page">
            <div className="uu-hero-head">
              <div className="uu-hero-title-wrap">
                <span className={`uu-status-chip ${selectedDevice.online ? 'online' : 'offline'}`}>
                  {selectedDevice.online ? '在线' : '离线'}
                </span>
                <h1 className="uu-page-title">
                  {selectedDevice.alias || selectedDevice.name || selectedDevice.deviceId}
                </h1>
                <div className="uu-hero-menu-anchor" ref={heroMenuRef}>
                  <button
                    type="button"
                    className="uu-icon-action-btn"
                    aria-label="设备更多操作"
                    onClick={() => setHeroMenuOpen((v) => !v)}
                  >
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor">
                      <circle cx="12" cy="5" r="1.8" />
                      <circle cx="12" cy="12" r="1.8" />
                      <circle cx="12" cy="19" r="1.8" />
                    </svg>
                  </button>
                  {heroMenuOpen && (
                    <div className="rd-top-popover rd-menu-popover" style={{ left: 0, right: 'auto' }}>
                      <button type="button" className="rd-menu-item" onClick={() => { setHeroMenuOpen(false); openEditDeviceModal(selectedDevice); }}>
                        编辑设备备注与密码
                      </button>
                      <button type="button" className="rd-menu-item" onClick={() => { setHeroMenuOpen(false); toggleFav(selectedDevice); }}>
                        {selectedDevice.favorite ? '取消收藏' : '加入收藏设备'}
                      </button>
                      <button type="button" className="rd-menu-item" onClick={() => { setHeroMenuOpen(false); setInfoModal(selectedDevice); }}>
                        查看设备信息
                      </button>
                      {selectedDevice.mac && (
                        <button type="button" className="rd-menu-item" onClick={() => { setHeroMenuOpen(false); void handleWol(selectedDevice); }}>
                          发送网络唤醒 (WoL)
                        </button>
                      )}
                    </div>
                  )}
                </div>
              </div>
              <span className="muted mono">{selectedDevice.deviceId || selectedDevice.directUrl}</span>
            </div>

            <div className="uu-hero-card">
              <div
                className="uu-hero-preview"
                onClick={() => connectWithItem(selectedDevice, 'screen')}
                role="button"
                tabIndex={0}
                onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') connectWithItem(selectedDevice, 'screen'); }}
              >
                {getDeviceThumbnail(selectedDevice.deviceId) ? (
                  <img src={getDeviceThumbnail(selectedDevice.deviceId)} alt={selectedDevice.name || '桌面预览'} />
                ) : (
                  <div className="uu-hero-wallpaper">
                    <div className="uu-hero-wallpaper-glow" />
                    <div className="uu-hero-wallpaper-card">
                      <div className="uu-hw-dots"><span /><span /><span /></div>
                      <div className="uu-hw-body">
                        <div className="uu-hw-title">{selectedDevice.alias || selectedDevice.name || selectedDevice.deviceId}</div>
                        <div className="uu-hw-sub">{platformLabel(selectedDevice.platform)} 桌面就绪</div>
                      </div>
                    </div>
                  </div>
                )}
                <div className="uu-hero-overlay">
                  <span className="uu-hero-connect-pill">
                    <svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor">
                      <polygon points="6 4 20 12 6 20 6 4" />
                    </svg>
                    <span>进入桌面控制</span>
                  </span>
                </div>
              </div>

              <div className="uu-hero-actionbar">
                <button type="button" className="uu-hero-action" onClick={() => connectWithItem(selectedDevice, 'files')}>
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7">
                    <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z" />
                  </svg>
                  <span>文件传输</span>
                </button>
                <button type="button" className="uu-hero-action" onClick={() => connectWithItem(selectedDevice, 'screen', { viewOnly: true })}>
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7">
                    <rect x="2" y="4" width="20" height="14" rx="2" />
                    <polygon points="10 8.5 15 11 10 13.5 10 8.5" fill="currentColor" />
                  </svg>
                  <span>观看模式</span>
                </button>
                <button type="button" className="uu-hero-action" onClick={() => connectWithItem(selectedDevice, 'terminal')}>
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7">
                    <rect x="3" y="4" width="18" height="16" rx="2" />
                    <path d="M7 9l3 3-3 3M13 15h4" />
                  </svg>
                  <span>终端</span>
                </button>
                <button
                  type="button"
                  className="uu-hero-action"
                  onClick={() => (selectedDevice.mac ? handleWol(selectedDevice) : openEditDeviceModal(selectedDevice))}
                >
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7">
                    <path d="M12 2v10M18.4 6.6a9 9 0 1 1-12.8 0" />
                  </svg>
                  <span>{selectedDevice.mac ? '远程唤醒' : '配置唤醒'}</span>
                </button>
                <button
                  type="button"
                  className="uu-hero-action icon-only"
                  title="设备信息与编辑"
                  aria-label="设备信息与编辑"
                  onClick={() => openEditDeviceModal(selectedDevice)}
                >
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7">
                    <rect x="3" y="3" width="7" height="7" rx="1.5" />
                    <rect x="14" y="3" width="7" height="7" rx="1.5" />
                    <rect x="3" y="14" width="7" height="7" rx="1.5" />
                    <rect x="14" y="14" width="7" height="7" rx="1.5" />
                  </svg>
                </button>
              </div>
            </div>

            <div className="uu-quick-launch-sec">
              <div className="uu-section-caption">快速启动</div>
              <button type="button" className="uu-quick-add-box" onClick={() => openAddDeviceModal(false)}>
                <span className="uu-quick-plus">+</span>
                <span>添加常用设备</span>
              </button>
            </div>
          </div>
        )}

        {/* 2. ALL DEVICES VIEW ("全部设备") */}
        {(navView === 'all' || (navView === 'device' && !selectedDevice)) && (
          <div className="uu-page uu-all-devices-page">
            <div className="uu-page-header">
              <h1 className="uu-page-title">全部设备</h1>
              <div className="uu-header-tools">
                <input
                  type="search"
                  className="uu-search-input"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="搜索设备名称 / ID..."
                />
                <button type="button" className="uu-outline-btn btn-sm" onClick={() => openAddDeviceModal(false)}>
                  + 添加设备
                </button>
                <button
                  type="button"
                  className="uu-outline-btn btn-sm"
                  onClick={() => {
                    void fetchLanDevices();
                    void fetchAccountDevices();
                  }}
                >
                  {loadingDevices ? '刷新中...' : '刷新'}
                </button>
              </div>
            </div>

            {!bannerDismissed && (
              <div className="uu-info-banner">
                <span className="uu-info-dot" aria-hidden="true">i</span>
                <div className="uu-info-banner-body">
                  <div className="uu-info-banner-title">添加你的其他设备</div>
                  <div className="uu-info-banner-desc">
                    在其他电脑、手机或平板登录 RemoteDeck 后，即可毫秒级局域网 / P2P 远程办公、文件传输与终端管理。
                  </div>
                  <div style={{ marginTop: '10px', display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                    <button type="button" className="uu-outline-btn btn-sm" onClick={() => setHowToOpen(true)}>
                      如何添加设备
                    </button>
                    {!accountLoggedIn && (
                      <button type="button" className="btn-primary btn-sm" onClick={() => setNavView('account')}>
                        登录账号同步设备
                      </button>
                    )}
                  </div>
                </div>
                <button
                  type="button"
                  className="uu-banner-close"
                  aria-label="关闭提示"
                  onClick={() => {
                    setBannerDismissed(true);
                    try { localStorage.setItem('remotedeck.banner.dismissed', '1'); } catch {}
                  }}
                >
                  ×
                </button>
              </div>
            )}

            {/* Clean Scheme 2 filter pills (preserves 我的设备 / 最近连接 / 常用设备 / 附近设备) */}
            <div className="uu-filter-bar">
              <div className="tab-pills" role="tablist" aria-label="设备筛选">
                {[
                  ['all', `全部 (${mergedRemoteDevices.length + (desktopApi && hostState.hostStatus ? 1 : 0)})`],
                  ['account', `我的设备 (${otherAccountDevices.length})`],
                  ['recent', `最近连接 (${recentCount})`],
                  ['book', `常用设备 (${book.length})`],
                  ...(canShowLanTab ? [['lan', `附近设备 (${lanDevices.length})`]] : []),
                ].map(([k, label]) => (
                  <button
                    key={k}
                    type="button"
                    className={`tab-pill ${deviceSubTab === k ? 'active' : ''}`}
                    onClick={() => setDeviceSubTab(k)}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>

            {/* Group 1: 电脑 */}
            <section className="uu-device-group">
              <button type="button" className="uu-group-toggle" onClick={() => setPcGroupOpen((v) => !v)}>
                <svg className={`uu-chevron ${pcGroupOpen ? '' : 'collapsed'}`} width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                  <path d="M6 9l6 6 6-6" />
                </svg>
                <span>电脑</span>
                <span className="uu-group-count">{totalComputerCount}</span>
              </button>

              {pcGroupOpen && (
                <div className="uu-device-list">
                  {showLocalHostRow && (
                    <div className="uu-device-row local">
                      <div className="uu-device-row-main">
                        <OsTileIcon platform="win32" online={true} size={36} />
                        <div className="uu-device-row-info">
                          <div className="uu-device-row-name-line">
                            <span className="uu-device-row-name">{hostState.hostStatus.deviceName || '本机'}</span>
                            <span className="uu-self-tag">本机</span>
                            <span className="uu-engine-tag">{hostState.hostStatus.engine === 'rust' ? 'Rust DXGI' : '在线'}</span>
                          </div>
                          <div className="uu-device-row-sub mono">{hostState.hostStatus.deviceId}</div>
                        </div>
                      </div>
                      <div className="uu-device-row-end">
                        <button
                          type="button"
                          className="uu-icon-action-btn"
                          title="查看本机识别码与协助"
                          aria-label="查看本机信息"
                          onClick={() => setNavView('assist')}
                        >
                          <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75">
                            <circle cx="12" cy="12" r="9" />
                            <path d="M12 16v-4M12 8h.01" />
                          </svg>
                        </button>
                      </div>
                    </div>
                  )}

                  {computerDevices.map((item) => {
                    const title = item.alias || item.name || item.deviceId || item.directUrl || '未命名电脑';
                    return (
                      <div
                        key={item.key}
                        className="uu-device-row clickable"
                        onClick={() => {
                          setSelectedDeviceKey(item.key);
                          setNavView('device');
                        }}
                      >
                        <div className="uu-device-row-main">
                          <OsTileIcon platform={item.platform} online={item.online} size={36} />
                          <div className="uu-device-row-info">
                            <div className="uu-device-row-name-line">
                              <span className="uu-device-row-name">{title}</span>
                              {item.online ? <span className="uu-online-dot" title="在线" /> : null}
                              {item.savedPin ? <span className="uu-soft-tag">免密直连</span> : null}
                            </div>
                            <div className="uu-device-row-sub mono">
                              {item.deviceId || item.directUrl}
                              {item.note ? ` | ${item.note}` : ''}
                            </div>
                          </div>
                        </div>

                        <div className="uu-device-row-end" onClick={(e) => e.stopPropagation()}>
                          <div className="device-actions uu-row-actions">
                            <button type="button" className="btn-primary btn-sm" onClick={() => connectWithItem(item, 'screen')}>
                              连接
                            </button>
                            <button type="button" className="uu-outline-btn btn-sm" onClick={() => connectWithItem(item, 'files')}>
                              文件
                            </button>
                            <button type="button" className="uu-outline-btn btn-sm" onClick={() => connectWithItem(item, 'terminal')}>
                              终端
                            </button>
                          </div>
                          <button
                            type="button"
                            className="uu-icon-action-btn"
                            title="设备详情"
                            aria-label="设备详情"
                            onClick={() => setInfoModal(item)}
                          >
                            <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75">
                              <circle cx="12" cy="12" r="9" />
                              <path d="M12 16v-4M12 8h.01" />
                            </svg>
                          </button>
                          <button
                            type="button"
                            className="uu-icon-action-btn"
                            title="进入设备详情页"
                            aria-label="进入设备详情页"
                            onClick={() => {
                              setSelectedDeviceKey(item.key);
                              setNavView('device');
                            }}
                          >
                            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
                              <path d="M9 6l6 6-6 6" />
                            </svg>
                          </button>
                        </div>
                      </div>
                    );
                  })}

                  {totalComputerCount === 0 && (
                    <div className="uu-empty-inline">
                      <span>当前分类暂无电脑设备，</span>
                      <button type="button" className="rd-link-btn" onClick={() => setNavView('assist')}>
                        前往远程协助连接
                      </button>
                    </div>
                  )}
                </div>
              )}
            </section>

            {/* Group 2: 手机/平板 */}
            {(mobileDevices.length > 0 || canShowPhonesRail) && (
              <section className="uu-device-group">
                <button type="button" className="uu-group-toggle" onClick={() => setMobileGroupOpen((v) => !v)}>
                  <svg className={`uu-chevron ${mobileGroupOpen ? '' : 'collapsed'}`} width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                    <path d="M6 9l6 6 6-6" />
                  </svg>
                  <span>手机/平板</span>
                  <span className="uu-group-count">{mobileDevices.length}</span>
                </button>

                {mobileGroupOpen && (
                  <div className="uu-device-list">
                    {mobileDevices.map((item) => {
                      const title = item.alias || item.name || item.deviceId || '移动设备';
                      return (
                        <div
                          key={item.key}
                          className="uu-device-row clickable"
                          onClick={() => setNavView('phones')}
                        >
                          <div className="uu-device-row-main">
                            <OsTileIcon platform={item.platform} mobile={true} online={item.online} size={36} />
                            <div className="uu-device-row-info">
                              <div className="uu-device-row-name-line">
                                <span className="uu-device-row-name">{title}</span>
                                <span className="uu-soft-tag">{platformLabel(item.platform)}</span>
                              </div>
                              <div className="uu-device-row-sub mono">{item.deviceId}</div>
                            </div>
                          </div>
                          <div className="uu-device-row-end" onClick={(e) => e.stopPropagation()}>
                            <button type="button" className="uu-outline-btn btn-sm" onClick={() => setNavView('phones')}>
                              无线投屏
                            </button>
                            <button
                              type="button"
                              className="uu-icon-action-btn"
                              title="设备信息"
                              onClick={() => setInfoModal(item)}
                            >
                              <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75">
                                <circle cx="12" cy="12" r="9" />
                                <path d="M12 16v-4M12 8h.01" />
                              </svg>
                            </button>
                          </div>
                        </div>
                      );
                    })}

                    {mobileDevices.length === 0 && canShowPhonesRail && (
                      <div className="uu-device-row clickable" onClick={() => setNavView('phones')}>
                        <div className="uu-device-row-main">
                          <OsTileIcon platform="harmony" mobile={true} online={true} size={36} />
                          <div className="uu-device-row-info">
                            <div className="uu-device-row-name-line">
                              <span className="uu-device-row-name">连接手机 / 平板投屏</span>
                              <span className="uu-soft-tag">HarmonyOS / Android</span>
                            </div>
                            <div className="uu-device-row-sub">支持 USB 与局域网 60fps 硬件解码投屏控制</div>
                          </div>
                        </div>
                        <div className="uu-device-row-end">
                          <span className="rd-link-btn">打开投屏 &gt;</span>
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </section>
            )}
          </div>
        )}

        {/* 3. REMOTE ASSIST VIEW ("开始协助" / "远程协助") */}
        {navView === 'assist' && (
          <div className="uu-page uu-assist-page">
            <div className="uu-page-header">
              <h1 className="uu-page-title">远程协助</h1>
            </div>

            {desktopHost && hostState.hostStatus && (
              <HostAssistCard desktopApi={desktopApi} state={hostState} />
            )}

            <form className="uu-card uu-assist-partner-card" onSubmit={(e) => handleSubmitConnect(e, defaultLaunchTab)}>
              <div className="uu-card-head-block">
                <h3>远控伙伴设备</h3>
                <p className="muted">通过其他设备的【设备ID】及【设备验证码】启动远程控制</p>
              </div>

              <div className="uu-assist-form-body">
                <div className="form-two-col uu-assist-inputs">
                  <div className="form-field">
                    <label>伙伴的设备ID</label>
                    <input
                      ref={connectInputRef}
                      type="text"
                      className="input-control uu-input tabular-nums"
                      value={deviceId}
                      onChange={(e) => {
                        const v = e.target.value;
                        if (v.includes('://') && v.includes('?')) {
                          try {
                            const u = new URL(v.trim());
                            const id = u.searchParams.get('id');
                            const p = u.searchParams.get('pin');
                            const norm = id ? normalizeDeviceIdInput(id) : u.origin;
                            pastedHintsRef.current = {
                              deviceId: norm,
                              origin: u.origin,
                              mode: u.searchParams.get('mode') || 'auto',
                            };
                            setDeviceId(norm);
                            if (p) setPin(p.toUpperCase());
                            flashNotice(p ? '已自动识别链接中的设备ID和验证码' : '已自动识别链接中的设备ID');
                            return;
                          } catch {}
                        }
                        pastedHintsRef.current = null;
                        setDeviceId(looksLikeAddress(v) ? v.trim() : v.toUpperCase());
                      }}
                      placeholder="请输入设备ID（如 RD-1234-5678）或 IP"
                    />
                  </div>

                  <div className="form-field">
                    <label>设备验证码 / 固定密码</label>
                    <div className="pin-input-wrap">
                      <input
                        type={showPinInput ? 'text' : 'password'}
                        className="input-control uu-input tabular-nums"
                        style={{ paddingRight: '38px' }}
                        value={pin}
                        onChange={(e) => setPin(e.target.value)}
                        placeholder="请输入验证码或访问密码"
                      />
                      <button
                        type="button"
                        className="pin-eye-btn"
                        aria-label="切换密码显示"
                        onClick={() => setShowPinInput((v) => !v)}
                      >
                        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
                          <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7z" />
                          <circle cx="12" cy="12" r="3" />
                        </svg>
                      </button>
                    </div>
                  </div>
                </div>

                <div className="uu-assist-submit-row">
                  <div className="seg-switch" role="tablist" aria-label="默认打开方式">
                    {[
                      ['screen', '桌面控制'],
                      ['files', '文件传输'],
                      ['terminal', '远程终端'],
                    ].map(([k, lbl]) => (
                      <button
                        key={k}
                        type="button"
                        className={`seg-btn ${defaultLaunchTab === k ? 'active' : ''}`}
                        onClick={() => setDefaultLaunchTab(k)}
                      >
                        {lbl}
                      </button>
                    ))}
                  </div>

                  <button
                    type="submit"
                    className="btn-primary uu-connect-submit-btn"
                    disabled={!deviceId.trim() || !pin.trim()}
                  >
                    连接
                  </button>
                </div>

                {formError && <div className="alert-error">{formError}</div>}
              </div>
            </form>
          </div>
        )}

        {/* 4. FAVORITE DEVICES VIEW ("收藏设备") */}
        {navView === 'favorites' && (
          <div className="uu-page uu-favorites-page">
            <div className="uu-page-header">
              <h1 className="uu-page-title">收藏设备</h1>
              <button type="button" className="uu-outline-btn" onClick={() => openAddDeviceModal(true)}>
                添加收藏设备
              </button>
            </div>

            {favoriteDevices.length === 0 ? (
              <div className="uu-empty-center">
                <EmptyBoxArt />
                <div className="uu-empty-label">暂无收藏</div>
              </div>
            ) : (
              <div className="uu-device-list">
                {favoriteDevices.map((item) => {
                  const title = item.alias || item.name || item.deviceId || item.directUrl || '未命名设备';
                  return (
                    <div
                      key={item.key}
                      className="uu-device-row clickable"
                      onClick={() => {
                        setSelectedDeviceKey(item.key);
                        setNavView('device');
                      }}
                    >
                      <div className="uu-device-row-main">
                        <OsTileIcon platform={item.platform} mobile={isMobileDevice(item)} online={item.online} size={36} />
                        <div className="uu-device-row-info">
                          <div className="uu-device-row-name-line">
                            <span className="uu-device-row-name">{title}</span>
                            {item.online ? <span className="uu-online-dot" /> : null}
                          </div>
                          <div className="uu-device-row-sub mono">{item.deviceId || item.directUrl}</div>
                        </div>
                      </div>
                      <div className="uu-device-row-end" onClick={(e) => e.stopPropagation()}>
                        <div className="device-actions uu-row-actions">
                          <button type="button" className="btn-primary btn-sm" onClick={() => connectWithItem(item, 'screen')}>
                            连接
                          </button>
                          <button type="button" className="uu-outline-btn btn-sm" onClick={() => toggleFav(item)}>
                            取消收藏
                          </button>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {/* 5. SETTINGS VIEW ("设置") */}
        {navView === 'settings' && (
          <HostSettingsPanel
            desktopApi={desktopApi}
            state={hostState}
            themeMode={themeMode}
            onChangeTheme={onChangeTheme}
            layoutOverride={layoutOverride}
            onChangeLayoutOverride={onChangeLayoutOverride}
            initialSection={settingsSection}
            updateState={updateState}
          />
        )}

        {/* 6. PHONE MIRROR VIEW ("无线投屏") */}
        {navView === 'phones' && canShowPhonesRail && (
          <div className="uu-page">
            <div className="uu-page-header">
              <h1 className="uu-page-title">无线投屏与手机控制</h1>
              <button type="button" className="uu-outline-btn btn-sm" onClick={() => setNavView('all')}>
                返回全部设备
              </button>
            </div>
            <PhoneMirrorPane />
          </div>
        )}

        {/* 7. ACCOUNT VIEW ("账号") */}
        {navView === 'account' && (
          <div className="uu-page">
            <div className="uu-page-header">
              <h1 className="uu-page-title">账号与云同步</h1>
              <button type="button" className="uu-outline-btn btn-sm" onClick={() => setNavView('all')}>
                返回全部设备
              </button>
            </div>
            <AccountPane
              selfDevice={hostState.hostStatus}
              onAccountChanged={() => {
                void fetchAccountDevices();
              }}
              onConnectDevice={(targetId) => {
                setDeviceId(normalizeDeviceIdInput(targetId));
                setNavView('assist');
                setTimeout(() => connectInputRef.current?.focus(), 40);
              }}
            />
          </div>
        )}

        {!desktopHost && !nativeMobile && (
          <footer className="icp-footer" aria-label="网站备案信息">
            <a href="https://beian.miit.gov.cn/" target="_blank" rel="noopener noreferrer">
              湘ICP备2026033802号-1
            </a>
            <a href="/privacy" target="_blank" rel="noopener noreferrer">隐私政策</a>
            <a href="/terms" target="_blank" rel="noopener noreferrer">用户协议</a>
          </footer>
        )}
      </main>

      {/* How To Add Device Guide Modal */}
      {howToOpen && (
        <div className="modal-backdrop" onClick={() => setHowToOpen(false)}>
          <div className="modal-card" style={{ width: 'min(440px, calc(100vw - 32px))' }} onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <span>如何添加设备</span>
              <button type="button" className="btn-ghost" onClick={() => setHowToOpen(false)}>关闭</button>
            </div>
            <div className="uu-guide-steps">
              <div className="uu-guide-step">
                <span className="uu-step-num">1</span>
                <div>
                  <strong>在目标电脑安装并打开 RemoteDeck</strong>
                  <p className="muted">同账号登录后设备会自动出现在左侧「我的设备」与「全部设备」中。</p>
                </div>
              </div>
              <div className="uu-guide-step">
                <span className="uu-step-num">2</span>
                <div>
                  <strong>无需登录也可通过设备 ID 直连</strong>
                  <p className="muted">切换到左侧「开始协助」，输入对方设备 ID 和验证码即可毫秒级连接。</p>
                </div>
              </div>
              <div className="uu-guide-step">
                <span className="uu-step-num">3</span>
                <div>
                  <strong>同局域网自动发现与无线投屏</strong>
                  <p className="muted">同一 Wi-Fi / 局域网下的设备会自动出现在「附近设备」，手机可在顶部点击无线投屏图标连接。</p>
                </div>
              </div>
            </div>
            <div className="modal-foot">
              <button type="button" className="btn-secondary btn-sm" onClick={() => { setHowToOpen(false); setNavView('assist'); }}>
                去开始协助
              </button>
              <button type="button" className="btn-primary btn-sm" onClick={() => setHowToOpen(false)}>
                知道了
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Device Info (i) Modal */}
      {infoModal && (
        <div className="modal-backdrop" onClick={() => setInfoModal(null)}>
          <div className="modal-card" style={{ width: 'min(400px, calc(100vw - 32px))' }} onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <span>设备详情</span>
              <button type="button" className="btn-ghost" onClick={() => setInfoModal(null)}>关闭</button>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
              <OsTileIcon platform={infoModal.platform} mobile={isMobileDevice(infoModal)} online={infoModal.online} size={42} />
              <div>
                <div style={{ fontSize: '15px', fontWeight: 600 }}>{infoModal.alias || infoModal.name || infoModal.deviceId}</div>
                <div className="muted">{platformLabel(infoModal.platform)} | {infoModal.online ? '在线' : '离线'}</div>
              </div>
            </div>
            <div className="uu-info-kv">
              <div><span>设备 ID</span><strong className="mono">{infoModal.deviceId || '直连地址'}</strong></div>
              {infoModal.directUrl ? <div><span>直连地址</span><strong className="mono">{infoModal.directUrl}</strong></div> : null}
              {infoModal.mac ? <div><span>MAC 地址</span><strong className="mono">{infoModal.mac}</strong></div> : null}
              {infoModal.note ? <div><span>备注</span><strong>{infoModal.note}</strong></div> : null}
            </div>
            <div className="modal-foot">
              {infoModal.isAccountDevice && infoModal.deviceId && (
                <button
                  type="button"
                  className="btn-danger-ghost"
                  onClick={async () => {
                    const token = getAccountToken();
                    if (!token) return;
                    const res = await unbindAccountDevice(infoModal.deviceId, token).catch(() => null);
                    if (res?.ok !== false) {
                      setAccountDevices((cur) => cur.filter((d) => d.deviceId !== infoModal.deviceId));
                      setInfoModal(null);
                      flashNotice('已从我的设备移除');
                    }
                  }}
                >
                  移除设备
                </button>
              )}
              <button
                type="button"
                className="btn-secondary btn-sm"
                onClick={() => {
                  const target = infoModal;
                  setInfoModal(null);
                  openEditDeviceModal(target);
                }}
              >
                编辑
              </button>
              <button
                type="button"
                className="btn-primary btn-sm"
                onClick={() => {
                  const target = infoModal;
                  setInfoModal(null);
                  connectWithItem(target, 'screen');
                }}
              >
                立即连接
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Password Prompt Modal */}
      {promptTarget && (
        <div className="modal-backdrop" onClick={() => setPromptTarget(null)}>
          <form
            className="modal-card"
            onClick={(e) => e.stopPropagation()}
            onSubmit={(e) => {
              e.preventDefault();
              const cleanPin = promptPin.trim();
              if (!cleanPin) return;
              if (promptRemember && promptTarget.key) {
                setBook(updateDeviceMeta(promptTarget.key, { savedPin: cleanPin }));
              }
              const target = promptTarget;
              setPromptTarget(null);
              launchConnect({ ...target, pin: cleanPin, rememberPin: promptRemember });
            }}
          >
            <div className="modal-header">
              <span>连接 {promptTarget.deviceName}</span>
              <button type="button" className="btn-ghost" onClick={() => setPromptTarget(null)}>关闭</button>
            </div>
            <div className="form-field">
              <label>输入临时验证码或固定访问密码 ({promptTarget.deviceId || promptTarget.serverUrl})</label>
              <input
                type="password"
                className="input-control mono"
                value={promptPin}
                onChange={(e) => setPromptPin(e.target.value)}
                placeholder="访问密码"
                autoFocus
                required
              />
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer' }} onClick={() => setPromptRemember((v) => !v)}>
              <span className={`rd-check ${promptRemember ? 'checked' : ''}`}>
                {promptRemember ? (
                  <svg viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="2">
                    <path d="M2 6.2L4.8 9L10 3" />
                  </svg>
                ) : null}
              </span>
              <span style={{ fontSize: '12.5px' }}>记住访问密码到此设备</span>
            </div>
            <div className="modal-foot">
              <button type="button" className="btn-secondary" onClick={() => setPromptTarget(null)}>取消</button>
              <button type="submit" className="btn-primary">立即连接</button>
            </div>
          </form>
        </div>
      )}

      {/* Edit / Add Device Modal */}
      {editModal && (
        <div className="modal-backdrop" onClick={() => setEditModal(null)}>
          <form
            className="modal-card"
            onClick={(e) => e.stopPropagation()}
            onSubmit={(e) => {
              e.preventDefault();
              const cleanDeviceId = normalizeDeviceIdInput(editModal.deviceId);
              const cleanDirectUrl = editModal.directUrl.trim();
              if (!cleanDeviceId && !cleanDirectUrl) {
                flashNotice('请至少填写设备识别码 (ID) 或自定义直连地址');
                return;
              }
              const nextBook = upsertDeviceRecord({
                key: editModal.isNew ? undefined : editModal.key,
                replaceEditable: true,
                mode: cleanDirectUrl ? 'direct' : 'auto',
                deviceId: cleanDeviceId,
                directUrl: cleanDirectUrl,
                serverUrl: cleanDirectUrl || resolveRelayUrl(),
                alias: editModal.alias.trim(),
                note: editModal.note.trim(),
                tags: editModal.tagsText,
                savedPin: editModal.savedPin.trim(),
                mac: editModal.mac.trim().toUpperCase(),
                broadcastIp: editModal.broadcastIp.trim(),
                favorite: editModal.favorite,
                lastAt: editModal.isNew ? Date.now() : undefined,
              });
              setBook(nextBook);
              setEditModal(null);
            }}
          >
            <div className="modal-header">
              <span>{editModal.isNew ? (editModal.favorite ? '添加收藏设备' : '添加设备') : '编辑设备信息'}</span>
              <button type="button" className="btn-ghost" onClick={() => setEditModal(null)}>关闭</button>
            </div>
            <div className="form-grid">
              <div className="form-field">
                <label>设备备注名</label>
                <input
                  type="text"
                  className="input-control"
                  value={editModal.alias}
                  onChange={(e) => setEditModal((m) => ({ ...m, alias: e.target.value }))}
                  placeholder="例如: 办公室主机 / 家里电脑"
                />
              </div>
              <div className="form-two-col">
                <div className="form-field">
                  <label>设备识别码 (ID)</label>
                  <input
                    type="text"
                    className="input-control mono"
                    value={editModal.deviceId}
                    onChange={(e) => setEditModal((m) => ({ ...m, deviceId: e.target.value.toUpperCase() }))}
                    placeholder="RD-0000-0000"
                  />
                </div>
                <div className="form-field">
                  <label>自定义直连地址 (可选)</label>
                  <input
                    type="text"
                    className="input-control mono"
                    value={editModal.directUrl}
                    onChange={(e) => setEditModal((m) => ({ ...m, directUrl: e.target.value }))}
                    placeholder="192.168.1.20:9601"
                  />
                </div>
              </div>
              <div className="form-two-col">
                <div className="form-field">
                  <label>无人值守密码 (可选)</label>
                  <input
                    type="password"
                    className="input-control"
                    value={editModal.savedPin}
                    onChange={(e) => setEditModal((m) => ({ ...m, savedPin: e.target.value }))}
                    placeholder="留空则连接时输入"
                  />
                </div>
                <div className="form-field">
                  <label>MAC 地址 (远程唤醒)</label>
                  <input
                    type="text"
                    className="input-control mono"
                    value={editModal.mac}
                    onChange={(e) => setEditModal((m) => ({ ...m, mac: e.target.value.toUpperCase() }))}
                    placeholder="AA:BB:CC:DD:EE:FF"
                  />
                </div>
              </div>
              <div className="form-field">
                <label>备注说明</label>
                <input
                  type="text"
                  className="input-control"
                  value={editModal.note}
                  onChange={(e) => setEditModal((m) => ({ ...m, note: e.target.value }))}
                  placeholder="位置 / 用途说明"
                />
              </div>
            </div>
            <div className="modal-foot">
              {!editModal.isNew && (
                <button
                  type="button"
                  className="btn-danger-ghost"
                  onClick={() => {
                    setBook(removeDeviceRecord(editModal.key));
                    setEditModal(null);
                  }}
                >
                  移除记录
                </button>
              )}
              <button type="button" className="btn-secondary" onClick={() => setEditModal(null)}>取消</button>
              <button type="submit" className="btn-primary">保存</button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
