const BUILT_IN_RELAY_URL = 'https://miaosizhineng.online';

function normalizeRelayUrl(value) {
  const raw = String(value ?? '').trim().replace(/\/+$/, '');
  return /^https?:\/\/[^\s/]+(?::\d+)?(?:\/[^\s]*)?$/i.test(raw) ? raw : '';
}

// Node deployments can set REMOTEDECK_RELAY_URL. Browser builds may inject
// globalThis.__REMOTEDECK_RELAY_URL__ before loading the bundle.
const injectedRelayUrl = typeof globalThis !== 'undefined' ? globalThis.__REMOTEDECK_RELAY_URL__ : '';
const environmentRelayUrl = typeof process !== 'undefined' ? process.env?.REMOTEDECK_RELAY_URL : '';
export const DEFAULT_RELAY_URL =
  normalizeRelayUrl(injectedRelayUrl) || normalizeRelayUrl(environmentRelayUrl) || BUILT_IN_RELAY_URL;

export function resolveRelayUrl(value = '') {
  return normalizeRelayUrl(value) || DEFAULT_RELAY_URL;
}
