const BOOK_KEY = 'remotedeck.addressbook.v2';
const LEGACY_RECENT_KEY = 'remotedeck.recent.v1';
const LEGACY_META_KEY = 'rd_deskhub_meta_v1';
const THUMBS_KEY = 'remotedeck.thumbs.v1';
const MAX_ITEMS = 48;
const MAX_THUMBS = 24;

export function buildDeviceKey(item) {
  const mode = item?.mode === 'relay' ? 'relay' : item?.mode === 'auto' ? 'auto' : 'lan';
  const id = String(item?.deviceId || '').trim().toUpperCase();
  const url = String(item?.directUrl || item?.serverUrl || '').trim().replace(/\/+$/, '');
  return id ? `${mode}::${id}` : `${mode}::${url}`;
}

function normalizeTags(raw) {
  const list = Array.isArray(raw)
    ? raw
    : String(raw || '')
        .split(/[,，\s]+/)
        .filter(Boolean);
  return Array.from(new Set(list.map((t) => String(t).trim().slice(0, 24)).filter(Boolean))).slice(0, 8);
}

function normalizeRecord(raw = {}) {
  const mode = raw.mode === 'relay' ? 'relay' : raw.mode === 'auto' ? 'auto' : raw.mode === 'direct' ? 'direct' : 'lan';
  const deviceId = String(raw.deviceId || '').trim().toUpperCase();
  const directUrl = String(raw.directUrl || (mode === 'direct' ? raw.serverUrl : '') || '').trim();
  const serverUrl = String(raw.serverUrl || '').trim();
  const key = String(raw.key || buildDeviceKey({ mode, deviceId, directUrl, serverUrl }));
  return {
    key,
    mode,
    deviceId,
    directUrl,
    serverUrl,
    name: String(raw.name || raw.deviceName || '').trim(),
    alias: String(raw.alias || '').trim(),
    note: String(raw.note || '').trim(),
    tags: normalizeTags(raw.tags || (raw.group ? [raw.group] : [])),
    favorite: Boolean(raw.favorite),
    savedPin: String(raw.savedPin || '').trim(),
    mac: String(raw.mac || '').trim().toUpperCase(),
    broadcastIp: String(raw.broadcastIp || '').trim(),
    platform: String(raw.platform || 'win32').trim(),
    lastTab: raw.lastTab === 'files' || raw.lastTab === 'terminal' ? raw.lastTab : 'desktop',
    lastAt: Number(raw.lastAt || raw.ts || 0),
  };
}

function readJsonSafe(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export function loadAddressBook() {
  const v2 = readJsonSafe(BOOK_KEY, null);
  if (Array.isArray(v2) && v2.length > 0) {
    return v2.map(normalizeRecord).filter((x) => x.deviceId || x.directUrl || x.serverUrl);
  }

  // Migrate from v1 recent list and legacy deskhub meta once.
  const legacyRecent = readJsonSafe(LEGACY_RECENT_KEY, []);
  const legacyMeta = readJsonSafe(LEGACY_META_KEY, {});
  const merged = new Map();

  for (const item of Array.isArray(legacyRecent) ? legacyRecent : []) {
    const rec = normalizeRecord({
      mode: item.mode,
      deviceId: item.deviceId,
      directUrl: item.mode === 'lan' ? item.serverUrl : '',
      serverUrl: item.mode === 'relay' ? item.serverUrl : '',
      name: item.name,
      lastAt: item.ts || Date.now(),
    });
    const meta = (rec.deviceId && legacyMeta?.[rec.deviceId]) || {};
    rec.alias = String(meta.alias || rec.alias || '').trim();
    rec.note = String(meta.note || rec.note || '').trim();
    rec.favorite = Boolean(meta.fav || rec.favorite);
    rec.savedPin = String(meta.pin || item.pin || rec.savedPin || '').trim();
    rec.tags = normalizeTags(meta.group ? [meta.group] : rec.tags);
    if (rec.key) merged.set(rec.key, rec);
  }

  if (legacyMeta && typeof legacyMeta === 'object') {
    for (const [id, meta] of Object.entries(legacyMeta)) {
      if (!meta || typeof meta !== 'object') continue;
      const key = buildDeviceKey({ mode: 'lan', deviceId: id });
      if (!merged.has(key) && (meta.alias || meta.fav || meta.group || meta.pin || meta.note)) {
        merged.set(key, normalizeRecord({
          key,
          mode: 'lan',
          deviceId: id,
          alias: meta.alias || '',
          note: meta.note || '',
          favorite: Boolean(meta.fav),
          savedPin: meta.pin || '',
          tags: meta.group ? [meta.group] : [],
          lastAt: 0,
        }));
      }
    }
  }

  const list = Array.from(merged.values());
  if (list.length > 0) saveAddressBook(list);
  return list;
}

export function saveAddressBook(items) {
  const clean = (Array.isArray(items) ? items : [])
    .map(normalizeRecord)
    .filter((x) => x.deviceId || x.directUrl || x.serverUrl)
    .sort((a, b) => Number(b.favorite) - Number(a.favorite) || (b.lastAt || 0) - (a.lastAt || 0));

  const favs = clean.filter((x) => x.favorite);
  const nonFavs = clean.filter((x) => !x.favorite).slice(0, MAX_ITEMS);
  const finalList = [...favs, ...nonFavs];

  try {
    localStorage.setItem(BOOK_KEY, JSON.stringify(finalList));
  } catch {}
  return finalList;
}

export function upsertDeviceRecord(entry) {
  const current = loadAddressBook();
  const incoming = normalizeRecord(entry);
  const replaceEditable = Boolean(entry?.replaceEditable);
  const idx = current.findIndex((item) => {
    if (item.key === incoming.key) return true;
    if (incoming.deviceId && item.deviceId === incoming.deviceId) return true;
    return false;
  });

  if (idx >= 0) {
    const prev = current[idx];
    const merged = normalizeRecord({
      ...prev,
      ...incoming,
      alias: replaceEditable ? incoming.alias : (incoming.alias || prev.alias),
      note: replaceEditable ? incoming.note : (incoming.note || prev.note),
      tags: replaceEditable ? incoming.tags : (incoming.tags.length > 0 ? incoming.tags : prev.tags),
      favorite: entry.favorite !== undefined ? Boolean(entry.favorite) : prev.favorite,
      savedPin: replaceEditable
        ? incoming.savedPin
        : (entry.savedPin !== undefined ? incoming.savedPin : (incoming.savedPin || prev.savedPin)),
      mac: replaceEditable ? incoming.mac : (incoming.mac || prev.mac),
      broadcastIp: replaceEditable ? incoming.broadcastIp : (incoming.broadcastIp || prev.broadcastIp),
      name: incoming.name || prev.name,
      lastAt: entry.lastAt !== undefined ? entry.lastAt : (incoming.lastAt || prev.lastAt),
    });
    current.splice(idx, 1);
    current.unshift(merged);
  } else {
    current.unshift(incoming);
  }
  return saveAddressBook(current);
}

export function updateDeviceMeta(key, patch) {
  const current = loadAddressBook();
  const next = current.map((item) => {
    if (item.key !== key && item.deviceId !== key) return item;
    return normalizeRecord({
      ...item,
      ...patch,
      tags: patch.tags !== undefined ? patch.tags : item.tags,
    });
  });
  return saveAddressBook(next);
}

export function toggleDeviceFavorite(key) {
  const current = loadAddressBook();
  const next = current.map((item) => {
    if (item.key !== key && item.deviceId !== key) return item;
    return { ...item, favorite: !item.favorite };
  });
  return saveAddressBook(next);
}

export function removeDeviceRecord(key) {
  const current = loadAddressBook();
  return saveAddressBook(current.filter((item) => item.key !== key && item.deviceId !== key));
}

export function getAllTags(items) {
  const set = new Set();
  for (const item of Array.isArray(items) ? items : []) {
    for (const tag of item.tags || []) {
      if (tag) set.add(tag);
    }
  }
  return Array.from(set).sort();
}

export function loadThumbnails() {
  const raw = readJsonSafe(THUMBS_KEY, {});
  return raw && typeof raw === 'object' ? raw : {};
}

export function getDeviceThumbnail(deviceId) {
  const id = String(deviceId || '').trim().toUpperCase();
  if (!id) return '';
  const map = loadThumbnails();
  return map[id]?.url || '';
}

export function saveDeviceThumbnail(deviceId, dataUrl) {
  const id = String(deviceId || '').trim().toUpperCase();
  if (!id || !dataUrl) return;
  const map = loadThumbnails();
  map[id] = { url: dataUrl, ts: Date.now() };
  const entries = Object.entries(map)
    .sort((a, b) => (b[1]?.ts || 0) - (a[1]?.ts || 0))
    .slice(0, MAX_THUMBS);
  try {
    localStorage.setItem(THUMBS_KEY, JSON.stringify(Object.fromEntries(entries)));
  } catch {
    try {
      const reduced = entries.slice(0, 8);
      localStorage.setItem(THUMBS_KEY, JSON.stringify(Object.fromEntries(reduced)));
    } catch {}
  }
}

export function captureCanvasThumbnail(sourceEl) {
  if (!sourceEl) return '';
  try {
    const srcW = sourceEl.videoWidth || sourceEl.width || 0;
    const srcH = sourceEl.videoHeight || sourceEl.height || 0;
    if (!srcW || !srcH) return '';
    const thumb = document.createElement('canvas');
    thumb.width = 320;
    thumb.height = 180;
    const ctx = thumb.getContext('2d');
    if (!ctx) return '';
    ctx.fillStyle = '#0f1218';
    ctx.fillRect(0, 0, thumb.width, thumb.height);
    const scale = Math.min(thumb.width / srcW, thumb.height / srcH);
    const dw = Math.round(srcW * scale);
    const dh = Math.round(srcH * scale);
    const dx = Math.round((thumb.width - dw) / 2);
    const dy = Math.round((thumb.height - dh) / 2);
    ctx.drawImage(sourceEl, dx, dy, dw, dh);
    return thumb.toDataURL('image/jpeg', 0.62);
  } catch {
    return '';
  }
}
