const THEME_STORAGE_KEY = 'remotedeck.theme.v1';

export function getThemeMode() {
  try {
    const raw = localStorage.getItem(THEME_STORAGE_KEY);
    if (raw === 'light' || raw === 'dark' || raw === 'system') return raw;
  } catch {}
  return 'light';
}

export function resolveEffectiveTheme(mode) {
  if (mode === 'dark') return 'dark';
  if (mode === 'light') return 'light';
  try {
    return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  } catch {
    return 'light';
  }
}

export function applyTheme(mode) {
  const normalized = mode === 'dark' || mode === 'system' ? mode : 'light';
  try {
    localStorage.setItem(THEME_STORAGE_KEY, normalized);
  } catch {}
  const effective = resolveEffectiveTheme(normalized);
  try {
    document.documentElement.dataset.theme = effective;
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) {
      meta.setAttribute('content', effective === 'dark' ? '#121316' : '#f4f5f7');
    }
  } catch {}
  return effective;
}

export function subscribeSystemTheme(onChange) {
  try {
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const handler = () => onChange(mq.matches ? 'dark' : 'light');
    if (typeof mq.addEventListener === 'function') {
      mq.addEventListener('change', handler);
      return () => mq.removeEventListener('change', handler);
    }
    if (typeof mq.addListener === 'function') {
      mq.addListener(handler);
      return () => mq.removeListener(handler);
    }
  } catch {}
  return () => {};
}
