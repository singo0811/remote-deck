export interface ThemeColors {
  isDark: boolean;
  bgApp: string;
  bgSurface: string;
  bgSubtle: string;
  bgInset: string;
  bgHover: string;
  border: string;
  borderStrong: string;
  text: string;
  textMuted: string;
  textDim: string;
  accent: string;
  accentSoft: string;
  ok: string;
  okBg: string;
  warn: string;
  warnBg: string;
  danger: string;
  dangerBg: string;
  hudBg: string;
  sessionBg: string;
}

export const LIGHT_THEME: ThemeColors = {
  isDark: false,
  bgApp: '#F4F5F7',
  bgSurface: '#FFFFFF',
  bgSubtle: '#EEF0F4',
  bgInset: '#F8F9FB',
  bgHover: '#E6E9F0',
  border: '#E2E5EC',
  borderStrong: '#CBD2DF',
  text: '#16181D',
  textMuted: '#5B6374',
  textDim: '#8A92A2',
  accent: '#2563EB',
  accentSoft: '#E2ECFF',
  ok: '#15803D',
  okBg: '#DCFCE7',
  warn: '#B45309',
  warnBg: '#FEF3C7',
  danger: '#DC2626',
  dangerBg: '#FEE2E2',
  hudBg: '#F2FFFFFF',
  sessionBg: '#0E1015',
};

export const DARK_THEME: ThemeColors = {
  isDark: true,
  bgApp: '#121316',
  bgSurface: '#1A1C20',
  bgSubtle: '#22252B',
  bgInset: '#15171B',
  bgHover: '#2A2E36',
  border: '#2A2D35',
  borderStrong: '#3A3F4B',
  text: '#ECEEF2',
  textMuted: '#98A0AF',
  textDim: '#677082',
  accent: '#3B82F6',
  accentSoft: '#1E293B',
  ok: '#22C55E',
  okBg: '#14532D',
  warn: '#F59E0B',
  warnBg: '#451A03',
  danger: '#F87171',
  dangerBg: '#450A0A',
  hudBg: '#EB1A1C20',
  sessionBg: '#0A0B0E',
};

export function getTheme(isDark: boolean): ThemeColors {
  return isDark ? DARK_THEME : LIGHT_THEME;
}
