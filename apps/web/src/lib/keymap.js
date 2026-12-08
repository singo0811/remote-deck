/**
 * Browser KeyboardEvent -> Windows Virtual Key (VK) mapper + mobile/tablet quick hotkeys.
 */
const CODE_TO_VK = {
  Backspace: 0x08,
  Tab: 0x09,
  Enter: 0x0d,
  NumpadEnter: 0x0d,
  ShiftLeft: 0x10,
  ShiftRight: 0x10,
  ControlLeft: 0x11,
  ControlRight: 0x11,
  AltLeft: 0x12,
  AltRight: 0x12,
  Pause: 0x13,
  CapsLock: 0x14,
  Escape: 0x1b,
  Space: 0x20,
  PageUp: 0x21,
  PageDown: 0x22,
  End: 0x23,
  Home: 0x24,
  ArrowLeft: 0x25,
  ArrowUp: 0x26,
  ArrowRight: 0x27,
  ArrowDown: 0x28,
  PrintScreen: 0x2c,
  Insert: 0x2d,
  Delete: 0x2e,
  MetaLeft: 0x5b,
  MetaRight: 0x5c,
  ContextMenu: 0x5d,
  NumpadMultiply: 0x6a,
  NumpadAdd: 0x6b,
  NumpadSubtract: 0x6d,
  NumpadDecimal: 0x6e,
  NumpadDivide: 0x6f,
  NumLock: 0x90,
  ScrollLock: 0x91,
  Semicolon: 0xba,
  Equal: 0xbb,
  Comma: 0xbc,
  Minus: 0xbd,
  Period: 0xbe,
  Slash: 0xbf,
  Backquote: 0xc0,
  BracketLeft: 0xdb,
  Backslash: 0xdc,
  BracketRight: 0xdd,
  Quote: 0xde,
  IntlBackslash: 0xe2,
};

for (let i = 0; i < 26; i++) {
  CODE_TO_VK[`Key${String.fromCharCode(65 + i)}`] = 65 + i;
}
for (let i = 0; i <= 9; i++) {
  CODE_TO_VK[`Digit${i}`] = 48 + i;
  CODE_TO_VK[`Numpad${i}`] = 0x60 + i;
}
for (let i = 1; i <= 24; i++) {
  CODE_TO_VK[`F${i}`] = 0x6f + i;
}

export const SPECIAL_KEY_VK = {
  Enter: 0x0d,
  Tab: 0x09,
  Backspace: 0x08,
  Delete: 0x2e,
  Escape: 0x1b,
  ArrowLeft: 0x25,
  ArrowUp: 0x26,
  ArrowRight: 0x27,
  ArrowDown: 0x28,
  Home: 0x24,
  End: 0x23,
  PageUp: 0x21,
  PageDown: 0x22,
  Insert: 0x2d,
  PrintScreen: 0x2c,
  Pause: 0x13,
  CapsLock: 0x14,
  NumLock: 0x90,
  ScrollLock: 0x91,
  ContextMenu: 0x5d,
};

for (let i = 1; i <= 24; i++) {
  SPECIAL_KEY_VK[`F${i}`] = 0x6f + i;
}

export const KEY_TO_VK = {
  Control: 0x11,
  Shift: 0x10,
  Alt: 0x12,
  Meta: 0x5b,
  ...SPECIAL_KEY_VK,
};

const VK_TO_DEFAULT_CODE = {};
for (const [code, vk] of Object.entries(CODE_TO_VK)) {
  if (!(vk in VK_TO_DEFAULT_CODE)) {
    VK_TO_DEFAULT_CODE[vk] = code;
  }
}
Object.assign(VK_TO_DEFAULT_CODE, {
  0x0d: 'Enter',
  0x10: 'ShiftLeft',
  0x11: 'ControlLeft',
  0x12: 'AltLeft',
  0x5b: 'MetaLeft',
  0x5c: 'MetaRight',
  0xa0: 'ShiftLeft',
  0xa1: 'ShiftRight',
  0xa2: 'ControlLeft',
  0xa3: 'ControlRight',
  0xa4: 'AltLeft',
  0xa5: 'AltRight',
});

const IGNORED_SYNTHETIC_VKS = new Set([229, 231]);
const SHIFTED_US_SYMBOLS = new Set('~!@#$%^&*()_+{}|:"<>?');
const UNSHIFTED_US_SYMBOLS = new Set("`1234567890-=[]\\;',./");

export function eventToVk(e) {
  if (!e) return 0;
  if (e.code && CODE_TO_VK[e.code]) {
    return CODE_TO_VK[e.code];
  }
  if (e.key && KEY_TO_VK[e.key]) {
    return KEY_TO_VK[e.key];
  }
  if (typeof e.keyCode === 'number' && e.keyCode > 0 && !IGNORED_SYNTHETIC_VKS.has(e.keyCode)) {
    return e.keyCode;
  }
  return 0;
}

export function resolveEventCode(e, vk = 0) {
  if (e?.code) return e.code;
  const targetVk = vk || eventToVk(e);
  if (e?.location === 2) {
    if (targetVk === 0x10 || targetVk === 0xa1 || e?.key === 'Shift') return 'ShiftRight';
    if (targetVk === 0x11 || targetVk === 0xa3 || e?.key === 'Control') return 'ControlRight';
    if (targetVk === 0x12 || targetVk === 0xa5 || e?.key === 'Alt') return 'AltRight';
    if (targetVk === 0x5c || targetVk === 0x5b || e?.key === 'Meta') return 'MetaRight';
  }
  if (e?.location === 3 && (targetVk === 0x0d || e?.key === 'Enter')) {
    return 'NumpadEnter';
  }
  return VK_TO_DEFAULT_CODE[targetVk] || '';
}

export function isImeEvent(e) {
  return Boolean(
    e && (e.isComposing || e.keyCode === 229 || e.which === 229 || e.key === 'Process' || e.key === 'Dead'),
  );
}

export function isUnicodePacketEvent(e) {
  return Boolean(e && (e.keyCode === 231 || e.which === 231));
}

export function isAsciiPrintable(key) {
  return typeof key === 'string' && key.length === 1 && key.charCodeAt(0) >= 0x20 && key.charCodeAt(0) <= 0x7e;
}

export function modifierFamily(vk, code = '') {
  if (code === 'ShiftLeft' || code === 'ShiftRight' || vk === 0x10 || vk === 0xa0 || vk === 0xa1) return 'shift';
  if (code === 'ControlLeft' || code === 'ControlRight' || vk === 0x11 || vk === 0xa2 || vk === 0xa3) return 'ctrl';
  if (code === 'AltLeft' || code === 'AltRight' || vk === 0x12 || vk === 0xa4 || vk === 0xa5) return 'alt';
  if (code === 'MetaLeft' || code === 'MetaRight' || vk === 0x5b || vk === 0x5c) return 'meta';
  return '';
}

export function shouldForwardPrintableAsKey(e, { isTouch = false, remotePlatform = '' } = {}) {
  if (remotePlatform === 'darwin' || remotePlatform === 'linux') return false;
  if (!e || isImeEvent(e) || isUnicodePacketEvent(e) || !isAsciiPrintable(e.key)) return false;
  if (e.getModifierState?.('AltGraph')) return false;
  if (e.code && CODE_TO_VK[e.code]) return true;
  if (isTouch) return false;
  if (!eventToVk(e)) return false;

  const ch = e.key;
  const caps = Boolean(e.getModifierState?.('CapsLock'));
  if (SHIFTED_US_SYMBOLS.has(ch)) return Boolean(e.shiftKey);
  if (UNSHIFTED_US_SYMBOLS.has(ch)) return !e.shiftKey;
  if (ch >= 'A' && ch <= 'Z') return Boolean(e.shiftKey) !== caps;
  if (ch >= 'a' && ch <= 'z') return Boolean(e.shiftKey) === caps;
  return true;
}

export const QUICK_HOTKEYS = [
  { id: 'esc', label: 'Esc', vk: 0x1b, mods: {} },
  { id: 'tab', label: 'Tab', vk: 0x09, mods: {} },
  { id: 'enter', label: 'Enter', vk: 0x0d, mods: {} },
  { id: 'backspace', label: '退格', vk: 0x08, mods: {} },
  { id: 'copy', label: 'Ctrl+C', vk: 67, mods: { ctrl: true } },
  { id: 'paste', label: 'Ctrl+V', vk: 86, mods: { ctrl: true } },
  { id: 'undo', label: 'Ctrl+Z', vk: 90, mods: { ctrl: true } },
  { id: 'selectall', label: 'Ctrl+A', vk: 65, mods: { ctrl: true } },
  { id: 'alttab', label: 'Alt+Tab', vk: 0x09, mods: { alt: true } },
  { id: 'win', label: 'Win', vk: 0x5b, mods: {} },
  { id: 'desktop', label: 'Win+D', vk: 68, mods: { meta: true } },
  { id: 'taskmgr', label: '任务管理', vk: 0x1b, mods: { ctrl: true, shift: true } },
];

export const VK_CODES = CODE_TO_VK;
