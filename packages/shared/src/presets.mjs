export const QUALITY_TIERS = Object.freeze([
  Object.freeze({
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
  }),
  Object.freeze({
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
  }),
  Object.freeze({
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
  }),
  Object.freeze({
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
  }),
  Object.freeze({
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
  }),
  Object.freeze({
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
  }),
]);

export const QUALITY_TIER_MAP = Object.freeze(
  Object.fromEntries(QUALITY_TIERS.map((tier) => [tier.key, tier])),
);

export function normalizeQualityKey(key) {
  if (key === 'balanced') return 'hd';
  if (key && Object.prototype.hasOwnProperty.call(QUALITY_TIER_MAP, key)) return key;
  return 'auto';
}

export const RESOLUTION_OPTIONS = Object.freeze([
  Object.freeze({ key: 'native', label: '原始', maxWidth: 0 }),
  Object.freeze({ key: 'fit_window', label: '适应窗口', maxWidth: -1 }),
  Object.freeze({ key: '2160p', label: '4K', maxWidth: 3840 }),
  Object.freeze({ key: '1440p', label: '2K', maxWidth: 2560 }),
  Object.freeze({ key: '1080p', label: '1080P', maxWidth: 1920 }),
  Object.freeze({ key: '900p', label: '900P', maxWidth: 1600 }),
  Object.freeze({ key: '720p', label: '720P', maxWidth: 1280 }),
]);

export const FPS_OPTIONS = Object.freeze([24, 30, 45, 60]);

export const SHARPEN_OPTIONS = Object.freeze([
  Object.freeze({ key: 'off', label: '关' }),
  Object.freeze({ key: 'low', label: '轻' }),
  Object.freeze({ key: 'medium', label: '中' }),
  Object.freeze({ key: 'high', label: '强' }),
]);

export const BITRATE_LIMITS = Object.freeze({
  minKbps: 2000,
  maxKbps: 60000,
  stepKbps: 1000,
});

export const SCENE_PRESETS = Object.freeze([
  Object.freeze({
    key: 'office',
    label: '办公清晰',
    qualityKey: 'extreme',
    resolutionKey: 'native',
    fps: 30,
    customBitrateKbps: 0,
    idleRefine: true,
    sharpenLevel: 'low',
    prefer444: true,
  }),
  Object.freeze({
    key: 'smooth',
    label: '高帧流畅',
    qualityKey: 'uhd',
    resolutionKey: '1080p',
    fps: 60,
    customBitrateKbps: 0,
    idleRefine: false,
    sharpenLevel: 'off',
    prefer444: false,
  }),
  Object.freeze({
    key: 'eco',
    label: '省流',
    qualityKey: 'eco',
    resolutionKey: '720p',
    fps: 24,
    customBitrateKbps: 0,
    idleRefine: false,
    sharpenLevel: 'off',
    prefer444: false,
  }),
  Object.freeze({
    key: 'original',
    label: '原画直出',
    qualityKey: 'original',
    resolutionKey: 'native',
    fps: 60,
    customBitrateKbps: 0,
    idleRefine: true,
    sharpenLevel: 'off',
    prefer444: true,
  }),
]);
