import React, { useEffect, useMemo, useRef, useState } from 'react';
import { toHttpBase, toWsUrl } from '../lib/transport.js';
import { HostHeroPanel, HostSettingsPanel, useHostDesk } from './HostDeskCard.jsx';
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
  unbindDevice as unbindAccountDevice,
} from '../lib/account.js';
import {
  getAllTags,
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

function platformArtClass(platform) {
  const p = String(platform || '').toLowerCase();
  if (p.includes('darwin') || p.includes('mac')) return 'os-art-mac';
  if (p.includes('harmony')) return 'os-art-harmony';
  if (p.includes('linux')) return 'os-art-linux';
  return 'os-art-win';
}

function platformLabel(platform) {
  const p = String(platform || '').toLowerCase();
  if (p.includes('darwin') || p.includes('mac')) return 'macOS';
  if (p.includes('win')) return 'Windows';
  if (p.includes('harmony')) return 'HarmonyOS';
  if (p.includes('linux')) return 'Linux';
  return '主机';
}

function RailIcon({ name }) {
  switch (name) {
    case 'home':
      return (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.85" strokeLinecap="round" strokeLinejoin="round">
          <rect x="2" y="4" width="20" height="14" rx="2.5" />
          <path d="M8 21h8M12 18v3" />
        </svg>
      );
    case 'settings':
      return (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.85" strokeLinecap="round" strokeLinejoin="round">
          <path d="M12 3l7.5 4.3v9.4L12 21l-7.5-4.3V7.3L12 3z" />
          <circle cx="12" cy="12" r="3" />
        </svg>
      );
    case 'phones':
      return (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.85" strokeLinecap="round" strokeLinejoin="round">
          <rect x="7" y="2" width="10" height="20" rx="2" />
          <path d="M11 18h2" />
        </svg>
      );
    case 'account':
      return (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.85" strokeLinecap="round" strokeLinejoin="round">
          <circle cx="12" cy="8" r="3.6" />
          <path d="M4.5 20c1.6-3.4 4.3-5 7.5-5s5.9 1.6 7.5 5" />
        </svg>
      );
    default:
      return null;
  }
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
}) {
  const initialQuery = typeof window !== 'undefined' ? new URLSearchParams(window.location.search) : null;
  const [railTab, setRailTab] = useState('home'); // 'home' | 'settings' | 'phones' | 'account'
  const [settingsSection, setSettingsSection] = useState('general');

  const [deviceId, setDeviceId] = useState(initialQuery?.get('id') || '');
  const [pin, setPin] = useState(initialQuery?.get('pin') || '');
  const [showPinInput, setShowPinInput] = useState(false);
  const [defaultLaunchTab, setDefaultLaunchTab] = useState('screen');

  const desktopHost = Boolean(desktopApi);
  const nativeMobile = isCapacitorNative();
  const isLoopbackOrigin = typeof window !== 'undefined' && /^(127\.0\.0\.1|localhost|\[::1\])$/i.test(window.location.hostname);
  const [isHostOrigin, setIsHostOrigin] = useState(Boolean(desktopApi));
  const [deviceSubTab, setDeviceSubTab] = useState('recent'); // 'account' | 'recent' | 'book' | 'lan'
  const [favoriteOnly, setFavoriteOnly] = useState(false);
  const [book, setBook] = useState(() => loadAddressBook());
  const [lanDevices, setLanDevices] = useState([]);
  const [accountDevices, setAccountDevices] = useState([]);
  const [accountLoggedIn, setAccountLoggedIn] = useState(() => Boolean(getAccountToken()));
  const [loadingDevices, setLoadingDevices] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedTag, setSelectedTag] = useState('');
  const [statusNotice, setStatusNotice] = useState('');

  const [promptTarget, setPromptTarget] = useState(null);
  const [promptPin, setPromptPin] = useState('');
  const [promptRemember, setPromptRemember] = useState(true);

  const [editModal, setEditModal] = useState(null); // null or record object
  const [formError, setFormError] = useState('');

  const connectInputRef = useRef(null);
  const pastedHintsRef = useRef(null);
  const hostState = useHostDesk(desktopApi);

  useEffect(() => {
    if (focusSignal > 0) {
      setRailTab('home');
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
      const endpoint = desktopApi ? `${base}/api/lan-devices` : `${base}/api/devices`;
      const res = await fetch(endpoint, { signal: AbortSignal.timeout(3000) });
      if (res.ok) {
        const data = await res.json();
        const hostOrigin = Boolean(desktopApi || data?.service === 'remote-deck-host');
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
    if (railTab === 'home' || deviceSubTab === 'account') {
      void fetchAccountDevices();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [railTab, deviceSubTab, hostState.hostStatus?.relayUrl]);

  useEffect(() => {
    const token = getAccountToken();
    setAccountLoggedIn(Boolean(token));
    if (!token || !hostState.hostStatus?.deviceId) return undefined;
    let alive = true;
    const syncSelf = async () => {
      const curToken = getAccountToken();
      if (!alive || !curToken || !hostState.hostStatus?.deviceId) return;
      try {
        await registerAccountDevice(hostState.hostStatus, curToken);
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
    if (!normId) { setFormError('请输入对方识别码'); return; }
    if (!rawPin) { setFormError('请输入访问密码'); return; }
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

  const connectWithItem = (item, launchTab = 'screen') => {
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
    });
  };

  const handleWol = async (item) => {
    if (!item.mac) {
      flashNotice('请先在设备编辑中填写 MAC 地址');
      return;
    }
    try {
      let res;
      if (desktopApi?.sendWol) {
        res = await desktopApi.sendWol({ mac: item.mac, broadcast: item.broadcastIp || '255.255.255.255' });
      } else {
        const base = typeof window !== 'undefined' ? window.location.origin : '';
        const r = await fetch(`${base}/api/host/wol`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ mac: item.mac, broadcast: item.broadcastIp || '255.255.255.255' }),
        });
        res = await r.json();
      }
      flashNotice(res?.ok ? `已发送网络唤醒包到 ${item.mac}` : `唤醒失败: ${res?.error || '未知错误'}`);
    } catch {
      flashNotice('发送唤醒指令失败');
    }
  };

  const allTags = useMemo(() => getAllTags(book), [book]);
  const otherAccountDevices = useMemo(
    () => accountDevices.filter((d) => d.deviceId !== hostState.hostStatus?.deviceId),
    [accountDevices, hostState.hostStatus?.deviceId],
  );
  const recentCount = useMemo(() => book.filter((x) => x.lastAt > 0).length, [book]);
  const favoriteCount = useMemo(() => book.filter((x) => x.favorite).length, [book]);

  const unifiedCards = useMemo(() => {
    const onlineSet = new Map(lanDevices.map((d) => [d.deviceId, d]));
    const q = searchQuery.trim().toLowerCase();

    let source = [];
    if (deviceSubTab === 'lan') {
      source = lanDevices.map((d) => {
        const saved = book.find((b) => b.deviceId === d.deviceId) || {};
        return {
          key: saved.key || `lan::${d.deviceId}`,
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
        };
      });
    } else if (deviceSubTab === 'account') {
      source = otherAccountDevices.map((d) => {
        const saved = book.find((b) => b.deviceId === d.deviceId) || {};
        const lanMatch = onlineSet.get(d.deviceId);
        return {
          key: saved.key || `relay::${d.deviceId}`,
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
          serverUrl: resolveRelayUrl(),
          isAccountDevice: true,
        };
      });
    } else {
      source = book.map((b) => {
        const lanMatch = onlineSet.get(b.deviceId);
        const accOnline = accountDevices.some((a) => a.deviceId === b.deviceId && a.online);
        return {
          ...b,
          online: Boolean(lanMatch || accOnline),
          lanEndpoints: lanMatch?.lanEndpoints || [],
          tunnelUrl: lanMatch?.tunnelUrl || '',
          mac: b.mac || lanMatch?.mac || '',
        };
      });
      if (deviceSubTab === 'recent') {
        source = source.filter((item) => item.lastAt > 0).sort((a, b) => (b.lastAt || 0) - (a.lastAt || 0));
      } else if (deviceSubTab === 'book' && favoriteOnly) {
        source = source.filter((item) => item.favorite);
      }
    }

    if (selectedTag && deviceSubTab !== 'lan' && deviceSubTab !== 'account') {
      source = source.filter((item) => (item.tags || []).includes(selectedTag));
    }

    if (q) {
      source = source.filter((item) =>
        `${item.alias} ${item.name} ${item.deviceId} ${item.note} ${(item.tags || []).join(' ')}`
          .toLowerCase()
          .includes(q),
      );
    }

    return source;
  }, [deviceSubTab, favoriteOnly, book, lanDevices, otherAccountDevices, accountDevices, searchQuery, selectedTag]);

  const hasHostColumn = Boolean(desktopApi && hostState.hostStatus);
  const canShowPhonesRail = Boolean(desktopApi || (isHostOrigin && isLoopbackOrigin));
  const canShowLanTab = Boolean(desktopApi || isHostOrigin);

  return (
    <div className={`home-shell tier-${tier}`}>
      <nav className="rd-rail" aria-label="侧边导航">
        {[
          ['home', '远程'],
          ['settings', '设置'],
          ...(canShowPhonesRail ? [['phones', '手机']] : []),
          ['account', '账号'],
        ].map(([id, label]) => (
          <button
            key={id}
            type="button"
            className={`rail-btn ${railTab === id ? 'active' : ''}`}
            onClick={() => setRailTab(id)}
          >
            <RailIcon name={id} />
            <span>{label}</span>
          </button>
        ))}

        <div className="rail-spacer" />

        <button
          type="button"
          className="rail-btn"
          title="切换浅色/深色主题"
          onClick={() => onChangeTheme?.(effectiveTheme === 'dark' ? 'light' : 'dark')}
        >
          {effectiveTheme === 'dark' ? (
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.85">
              <circle cx="12" cy="12" r="4" />
              <path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" />
            </svg>
          ) : (
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.85">
              <path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z" />
            </svg>
          )}
          <span>{effectiveTheme === 'dark' ? '浅色' : '深色'}</span>
        </button>
      </nav>

      <main className="home-scroll">
        {railTab === 'home' && (
          <div className="home-split" style={hasHostColumn ? undefined : { gridTemplateColumns: '1fr' }}>
            {hasHostColumn && (
              <HostHeroPanel
                desktopApi={desktopApi}
                state={hostState}
                onOpenSettings={(sec) => {
                  setSettingsSection(sec || 'general');
                  setRailTab('settings');
                }}
              />
            )}

            <div className="home-main">
              <form className="connect-panel" onSubmit={(e) => handleSubmitConnect(e, defaultLaunchTab)}>
                <div className="connect-panel-head">
                  <div>
                    <h1 className="connect-panel-title">远程连接</h1>
                    <p className="connect-panel-sub">输入识别码、局域网或组网地址，也可直接粘贴分享链接</p>
                  </div>
                  {desktopApi?.probeNat && (
                    <button
                      type="button"
                      className={`nat-probe-pill ${hostState.natState?.status === 'ok' ? (hostState.natState.symmetric ? 'warn' : 'ok') : ''}`}
                      onClick={() => void hostState.runNatProbe()}
                      disabled={hostState.natState?.status === 'probing'}
                    >
                      <span className={`status-dot ${hostState.natState?.status === 'ok' ? (hostState.natState.symmetric ? 'warn' : 'ok') : ''}`} />
                      <span>
                        {hostState.natState?.status === 'probing'
                          ? '正在探测网络...'
                          : hostState.natState?.status === 'ok'
                            ? `${hostState.natState.symmetric ? '对称 NAT / 走中继' : '直连良好'}${hostState.natState.latencyMs != null ? ` ${hostState.natState.latencyMs} ms` : ''}`
                            : '探测网络质量'}
                      </span>
                    </button>
                  )}
                </div>
                <div className="connect-row">
                  <input
                    ref={connectInputRef}
                    type="text"
                    className="input-control connect-hero-input tabular-nums"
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
                          flashNotice(p ? '已自动识别链接中的识别码和密码' : '已自动识别链接中的识别码');
                          return;
                        } catch {}
                      }
                      pastedHintsRef.current = null;
                      setDeviceId(looksLikeAddress(v) ? v.trim() : v.toUpperCase());
                    }}
                    placeholder="识别码（如 RD-1234-5678）或 IP 地址"
                  />

                  <div className="pin-input-wrap">
                    <input
                      type={showPinInput ? 'text' : 'password'}
                      className="input-control connect-hero-input tabular-nums"
                      style={{ paddingRight: '38px' }}
                      value={pin}
                      onChange={(e) => setPin(e.target.value)}
                      placeholder="临时或固定密码"
                    />
                    <button
                      type="button"
                      className="pin-eye-btn"
                      aria-label="切换密码显示"
                      onClick={() => setShowPinInput((v) => !v)}
                    >
                      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                        <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7z" />
                        <circle cx="12" cy="12" r="3" />
                      </svg>
                    </button>
                  </div>

                  <button type="submit" className="btn-primary connect-hero-btn">
                    连接
                  </button>
                </div>

                <div className="connect-subrow">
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
                </div>

                {formError && <div className="alert-error">{formError}</div>}
                {statusNotice && <div className="alert-info">{statusNotice}</div>}
              </form>

              <div className="devices-toolbar">
                <div className="tab-pills" role="tablist">
                  {[
                    ['account', `我的设备 (${otherAccountDevices.length})`],
                    ['recent', `最近连接 (${recentCount})`],
                    ['book', `常用设备 (${book.length})`],
                    ...(canShowLanTab ? [['lan', `附近设备 (${lanDevices.length})`]] : []),
                  ].map(([k, label]) => (
                    <button
                      key={k}
                      type="button"
                      className={`tab-pill ${deviceSubTab === k ? 'active' : ''}`}
                      onClick={() => {
                        setDeviceSubTab(k);
                        if (k !== 'book') setFavoriteOnly(false);
                      }}
                    >
                      {label}
                    </button>
                  ))}
                </div>

                <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                  <input
                    type="search"
                    className="input-control"
                    style={{ width: '170px', height: '30px', fontSize: '12px' }}
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder="搜索备注 / ID / 标签..."
                  />
                  <button
                    type="button"
                    className="btn-secondary btn-sm"
                    onClick={() =>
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
                        favorite: false,
                      })
                    }
                  >
                    + 添加设备
                  </button>
                  <button
                    type="button"
                    className="btn-secondary btn-sm"
                    onClick={() => {
                      void fetchLanDevices();
                      void fetchAccountDevices();
                    }}
                  >
                    {loadingDevices ? '刷新中...' : '刷新'}
                  </button>
                </div>
              </div>

              {((deviceSubTab === 'book' && favoriteCount > 0) || (allTags.length > 0 && deviceSubTab !== 'lan' && deviceSubTab !== 'account')) && (
                <div className="tag-filter-row">
                  {deviceSubTab === 'book' && favoriteCount > 0 && (
                    <button
                      type="button"
                      className={`tag-chip ${favoriteOnly ? 'active' : ''}`}
                      onClick={() => setFavoriteOnly((v) => !v)}
                    >
                      仅看星标 ({favoriteCount})
                    </button>
                  )}
                  {allTags.length > 0 && (
                    <>
                      <button
                        type="button"
                        className={`tag-chip ${selectedTag === '' ? 'active' : ''}`}
                        onClick={() => setSelectedTag('')}
                      >
                        全部标签
                      </button>
                      {allTags.map((tag) => (
                        <button
                          key={tag}
                          type="button"
                          className={`tag-chip ${selectedTag === tag ? 'active' : ''}`}
                          onClick={() => setSelectedTag((cur) => (cur === tag ? '' : tag))}
                        >
                          {tag}
                        </button>
                      ))}
                    </>
                  )}
                </div>
              )}

              {unifiedCards.length === 0 ? (
                <div className="card-box rd-empty-panel">
                  {deviceSubTab === 'account' ? (
                    accountLoggedIn ? (
                      <>
                        <p>当前账号暂未登录其他设备</p>
                        <small className="muted">在其他电脑或手机登录同一账号后，设备会自动出现在这里</small>
                      </>
                    ) : (
                      <>
                        <p>登录后可查看同账号下的其他设备</p>
                        <button
                          type="button"
                          className="btn-primary btn-sm"
                          style={{ marginTop: '8px' }}
                          onClick={() => setRailTab('account')}
                        >
                          去登录
                        </button>
                      </>
                    )
                  ) : deviceSubTab === 'recent' ? (
                    <>
                      <p>暂无最近连接记录</p>
                      <small className="muted">输入对方识别码连接后，连接过的设备会自动记录在这里</small>
                    </>
                  ) : deviceSubTab === 'book' ? (
                    <>
                      <p>{favoriteOnly ? '暂无星标常用设备' : '暂无常用设备'}</p>
                      <small className="muted">点击「+ 添加设备」或为设备标星，方便随时快速连接</small>
                    </>
                  ) : (
                    <>
                      <p>附近暂无可用设备</p>
                      <small className="muted">请确认目标设备在同一局域网内并点击「刷新」</small>
                    </>
                  )}
                </div>
              ) : (
                <div className="device-grid">
                  {unifiedCards.map((item) => {
                    const thumb = getDeviceThumbnail(item.deviceId);
                    const title = item.alias || item.name || item.deviceId || item.directUrl || '未命名主机';
                    return (
                      <article key={item.key} className="device-card">
                        <div className="device-thumb" onClick={() => connectWithItem(item, 'screen')} style={{ cursor: 'pointer' }}>
                          {thumb ? (
                            <img src={thumb} alt={title} />
                          ) : (
                            <div className={`device-thumb-placeholder device-thumb-art ${platformArtClass(item.platform)}`}>
                              <div className="os-art-window">
                                <div className="os-art-bar">
                                  <span className="os-art-dot" />
                                  <span className="os-art-dot" />
                                  <span className="os-art-dot" />
                                </div>
                                <div className="os-art-lines">
                                  <span />
                                  <span />
                                </div>
                              </div>
                            </div>
                          )}
                          <div className="device-thumb-top">
                            <span className="device-os-tag">
                              <span className={`status-dot ${item.online ? 'ok' : ''}`} />
                              <span>{platformLabel(item.platform)}</span>
                            </span>
                            <button
                              type="button"
                              className={`star-btn ${item.favorite ? 'fav' : ''}`}
                              title={item.favorite ? '取消星标' : '设为常用设备'}
                              onClick={(e) => {
                                e.stopPropagation();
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
                                  flashNotice('已加入常用设备');
                                }
                              }}
                            >
                              {item.favorite ? '★' : '☆'}
                            </button>
                          </div>
                        </div>

                        <div className="device-card-body">
                          <div className="device-title-row">
                            <span className="device-title" title={title}>{title}</span>
                            {item.savedPin ? <span className="badge-pill">已存密码</span> : null}
                          </div>

                          <div className="device-id-sub mono">{item.deviceId || item.directUrl}</div>

                          {item.note ? <div className="muted" style={{ fontSize: '11.5px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{item.note}</div> : null}

                          {item.tags?.length > 0 && (
                            <div className="device-tags-row">
                              {item.tags.map((t) => (
                                <span key={t} className="device-mini-tag">{t}</span>
                              ))}
                            </div>
                          )}

                          <div className="device-actions">
                            <button type="button" className="device-act-btn primary" onClick={() => connectWithItem(item, 'screen')}>
                              桌面
                            </button>
                            <button type="button" className="device-act-btn" onClick={() => connectWithItem(item, 'files')}>
                              文件
                            </button>
                            <button type="button" className="device-act-btn" onClick={() => connectWithItem(item, 'terminal')}>
                              终端
                            </button>
                            {item.mac && (
                              <button type="button" className="device-act-btn" title={`唤醒 ${item.mac}`} onClick={() => handleWol(item)}>
                                唤醒
                              </button>
                            )}
                            <button
                              type="button"
                              className="device-act-btn"
                              onClick={() =>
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
                                })
                              }
                            >
                              编辑
                            </button>
                            {deviceSubTab === 'account' && item.deviceId && (
                              <button
                                type="button"
                                className="device-act-btn"
                                onClick={async () => {
                                  const token = getAccountToken();
                                  if (!token) return;
                                  const res = await unbindAccountDevice(item.deviceId, token).catch(() => null);
                                  if (res?.ok !== false) {
                                    setAccountDevices((cur) => cur.filter((d) => d.deviceId !== item.deviceId));
                                    flashNotice('已从我的设备移除');
                                  }
                                }}
                              >
                                移除
                              </button>
                            )}
                          </div>
                        </div>
                      </article>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        )}

        {railTab === 'settings' && (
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

        {canShowPhonesRail && railTab === 'phones' && <PhoneMirrorPane />}

        {railTab === 'account' && (
          <AccountPane
            selfDevice={hostState.hostStatus}
            onAccountChanged={() => {
              void fetchAccountDevices();
            }}
            onConnectDevice={(targetId) => {
              setDeviceId(normalizeDeviceIdInput(targetId));
              setRailTab('home');
              setTimeout(() => connectInputRef.current?.focus(), 40);
            }}
          />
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
              <label>输入临时或固定访问密码 ({promptTarget.deviceId || promptTarget.serverUrl})</label>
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
              <span style={{ fontSize: '12.5px' }}>记住访问密码到此设备卡片</span>
            </div>
            <div className="modal-foot">
              <button type="button" className="btn-secondary" onClick={() => setPromptTarget(null)}>取消</button>
              <button type="submit" className="btn-primary">立即连接</button>
            </div>
          </form>
        </div>
      )}

      {editModal && (
        <div className="modal-backdrop" onClick={() => setEditModal(null)}>
          <form
            className="modal-card"
            onClick={(e) => e.stopPropagation()}
            onSubmit={(e) => {
              e.preventDefault();
              const nextBook = upsertDeviceRecord({
                key: editModal.isNew ? undefined : editModal.key,
                replaceEditable: true,
                mode: editModal.directUrl.trim() ? 'direct' : 'auto',
                deviceId: normalizeDeviceIdInput(editModal.deviceId),
                directUrl: editModal.directUrl.trim(),
                serverUrl: editModal.directUrl.trim() || resolveRelayUrl(),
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
              <span>{editModal.isNew ? '添加到常用设备' : '编辑设备信息'}</span>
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
                  placeholder="例如: 办公室主力机 / 测试服务器"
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
                  <label>自定义直连地址 (可选，一般留空)</label>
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
                  <label>标签分组 (逗号分隔)</label>
                  <input
                    type="text"
                    className="input-control"
                    value={editModal.tagsText}
                    onChange={(e) => setEditModal((m) => ({ ...m, tagsText: e.target.value }))}
                    placeholder="办公, 服务器"
                  />
                </div>
              </div>
              <div className="form-two-col">
                <div className="form-field">
                  <label>MAC 地址 (Wake-on-LAN)</label>
                  <input
                    type="text"
                    className="input-control mono"
                    value={editModal.mac}
                    onChange={(e) => setEditModal((m) => ({ ...m, mac: e.target.value.toUpperCase() }))}
                    placeholder="AA:BB:CC:DD:EE:FF"
                  />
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
