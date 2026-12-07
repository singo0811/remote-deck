export const QUALITY_TIERS = [
  {
    key: 'auto',
    label: '自动',
    auto: true,
    fps: 30,
    scale: 1.0,
    quality: 84,
    targetKbps: 0,
    defaultMaxWidth: 0,
    bypassChannelCap: false,
    idleRefine: true,
  },
  {
    key: 'eco',
    label: '流畅',
    auto: false,
    fps: 24,
    scale: 1.0,
    quality: 56,
    targetKbps: 2000,
    defaultMaxWidth: 1280,
    bypassChannelCap: false,
    idleRefine: false,
  },
  {
    key: 'hd',
    label: '高清',
    auto: false,
    fps: 30,
    scale: 1.0,
    quality: 74,
    targetKbps: 5000,
    defaultMaxWidth: 1920,
    bypassChannelCap: false,
    idleRefine: true,
  },
  {
    key: 'uhd',
    label: '超清',
    auto: false,
    fps: 30,
    scale: 1.0,
    quality: 85,
    targetKbps: 12000,
    defaultMaxWidth: 2560,
    bypassChannelCap: true,
    idleRefine: true,
  },
  {
    key: 'extreme',
    label: '极清',
    auto: false,
    fps: 60,
    scale: 1.0,
    quality: 91,
    targetKbps: 24000,
    defaultMaxWidth: 3840,
    bypassChannelCap: true,
    idleRefine: true,
  },
  {
    key: 'original',
    label: '原画',
    auto: false,
    fps: 60,
    scale: 1.0,
    quality: 98,
    targetKbps: 45000,
    defaultMaxWidth: 0,
    bypassChannelCap: true,
    idleRefine: true,
  },
];

export const QUALITY_TIER_MAP = Object.fromEntries(QUALITY_TIERS.map((t) => [t.key, t]));

export function normalizeQualityKey(key) {
  if (key === 'balanced') return 'hd';
  if (key && Object.prototype.hasOwnProperty.call(QUALITY_TIER_MAP, key)) return key;
  return 'auto';
}

export const RESOLUTION_OPTIONS = [
  { key: 'native', label: '原始', maxWidth: 0 },
  { key: 'fit_window', label: '适应窗口', maxWidth: -1 },
  { key: '2160p', label: '4K', maxWidth: 3840 },
  { key: '1440p', label: '2K', maxWidth: 2560 },
  { key: '1080p', label: '1080P', maxWidth: 1920 },
  { key: '900p', label: '900P', maxWidth: 1600 },
  { key: '720p', label: '720P', maxWidth: 1280 },
];

export const RESOLUTION_MAP = Object.fromEntries(RESOLUTION_OPTIONS.map((r) => [r.key, r]));

export const FPS_OPTIONS = [24, 30, 45, 60];

export const SHARPEN_OPTIONS = [
  { key: 'off', label: '关' },
  { key: 'low', label: '轻' },
  { key: 'medium', label: '中' },
  { key: 'high', label: '强' },
];

export const BITRATE_LIMITS = {
  minKbps: 2000,
  maxKbps: 60000,
  stepKbps: 1000,
};

export const SCENE_PRESETS = [
  {
    key: 'office',
    label: '办公清晰',
    qualityKey: 'extreme',
    resolutionKey: 'native',
    fps: 30,
    customBitrateKbps: 0,
    idleRefine: true,
    sharpenLevel: 'low',
    prefer444: true,
  },
  {
    key: 'smooth',
    label: '高帧流畅',
    qualityKey: 'uhd',
    resolutionKey: '1080p',
    fps: 60,
    customBitrateKbps: 0,
    idleRefine: false,
    sharpenLevel: 'off',
    prefer444: false,
  },
  {
    key: 'eco',
    label: '省流',
    qualityKey: 'eco',
    resolutionKey: '720p',
    fps: 24,
    customBitrateKbps: 0,
    idleRefine: false,
    sharpenLevel: 'off',
    prefer444: false,
  },
  {
    key: 'original',
    label: '原画直出',
    qualityKey: 'original',
    resolutionKey: 'native',
    fps: 60,
    customBitrateKbps: 0,
    idleRefine: true,
    sharpenLevel: 'off',
    prefer444: true,
  },
];

const PREFS_STORAGE_KEY = 'rd_stream_prefs_v2';

export function loadStreamPrefs() {
  const defaults = {
    qualityKey: 'auto',
    resolutionKey: 'native',
    fps: 30,
    customBitrateKbps: 0,
    idleRefine: true,
    sharpenLevel: 'off',
    chroma444: false,
  };
  try {
    const raw = localStorage.getItem(PREFS_STORAGE_KEY);
    if (!raw) return defaults;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return defaults;
    return {
      qualityKey: normalizeQualityKey(parsed.qualityKey),
      resolutionKey: Object.prototype.hasOwnProperty.call(RESOLUTION_MAP, parsed.resolutionKey)
        ? parsed.resolutionKey
        : 'native',
      fps: FPS_OPTIONS.includes(Number(parsed.fps)) ? Number(parsed.fps) : 30,
      customBitrateKbps:
        Number.isFinite(Number(parsed.customBitrateKbps)) && Number(parsed.customBitrateKbps) > 0
          ? Math.max(BITRATE_LIMITS.minKbps, Math.min(BITRATE_LIMITS.maxKbps, Math.round(Number(parsed.customBitrateKbps))))
          : 0,
      idleRefine: typeof parsed.idleRefine === 'boolean' ? parsed.idleRefine : true,
      sharpenLevel: SHARPEN_OPTIONS.some((o) => o.key === parsed.sharpenLevel) ? parsed.sharpenLevel : 'off',
      chroma444: Boolean(parsed.chroma444),
    };
  } catch {
    return defaults;
  }
}

export function saveStreamPrefs(prefs) {
  try {
    localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify(prefs));
  } catch {}
}
