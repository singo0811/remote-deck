import test from 'node:test';
import assert from 'node:assert/strict';
import {
  QUICK_HOTKEYS,
  SPECIAL_KEY_VK,
  VK_CODES,
  eventToVk,
  isAsciiPrintable,
  isImeEvent,
  isUnicodePacketEvent,
  modifierFamily,
  resolveEventCode,
  shouldForwardPrintableAsKey,
} from '../apps/web/src/lib/keymap.js';

function makeKeyEvent(overrides = {}) {
  const mods = overrides.mods || {};
  return {
    code: '',
    key: '',
    keyCode: 0,
    which: 0,
    location: 0,
    shiftKey: false,
    ctrlKey: false,
    altKey: false,
    metaKey: false,
    isComposing: false,
    getModifierState: (name) => Boolean(mods[name]),
    ...overrides,
  };
}

test('keymap exports extended VK codes and filters synthetic 229/231 keyCodes', () => {
  assert.ok(Array.isArray(QUICK_HOTKEYS) && QUICK_HOTKEYS.length > 0);
  assert.equal(VK_CODES.NumLock, 0x90);
  assert.equal(VK_CODES.ScrollLock, 0x91);
  assert.equal(VK_CODES.NumpadMultiply, 0x6a);
  assert.equal(VK_CODES.NumpadAdd, 0x6b);
  assert.equal(VK_CODES.NumpadSubtract, 0x6d);
  assert.equal(VK_CODES.NumpadDecimal, 0x6e);
  assert.equal(VK_CODES.NumpadDivide, 0x6f);
  assert.equal(VK_CODES.IntlBackslash, 0xe2);
  assert.equal(VK_CODES.F13, 0x7c);
  assert.equal(VK_CODES.F24, 0x87);
  assert.equal(SPECIAL_KEY_VK.NumLock, 0x90);
  assert.equal(SPECIAL_KEY_VK.F24, 0x87);

  assert.equal(eventToVk(makeKeyEvent({ keyCode: 229 })), 0);
  assert.equal(eventToVk(makeKeyEvent({ keyCode: 231 })), 0);
  assert.equal(eventToVk(makeKeyEvent({ key: 'Process', keyCode: 229 })), 0);
  assert.equal(eventToVk(makeKeyEvent({ code: 'KeyA', key: 'a', keyCode: 65 })), 65);
  assert.equal(eventToVk(makeKeyEvent({ key: 'Enter' })), 0x0d);
});

test('resolveEventCode and modifierFamily disambiguate NumpadEnter and left/right modifiers', () => {
  assert.equal(resolveEventCode(makeKeyEvent({ code: 'NumpadEnter', key: 'Enter' })), 'NumpadEnter');
  assert.equal(resolveEventCode(makeKeyEvent({ key: 'Enter', location: 3 }), 0x0d), 'NumpadEnter');
  assert.equal(resolveEventCode(makeKeyEvent({ key: 'Enter', location: 0 }), 0x0d), 'Enter');

  assert.equal(resolveEventCode(makeKeyEvent({ key: 'Shift', location: 2 }), 0x10), 'ShiftRight');
  assert.equal(resolveEventCode(makeKeyEvent({ key: 'Shift', location: 1 }), 0x10), 'ShiftLeft');
  assert.equal(resolveEventCode(makeKeyEvent({ key: 'Control', location: 2 }), 0x11), 'ControlRight');
  assert.equal(resolveEventCode(makeKeyEvent({ key: 'Alt', location: 2 }), 0x12), 'AltRight');

  assert.equal(modifierFamily(0x10, 'ShiftLeft'), 'shift');
  assert.equal(modifierFamily(0xa1, ''), 'shift');
  assert.equal(modifierFamily(0xa3, 'ControlRight'), 'ctrl');
  assert.equal(modifierFamily(0xa5, ''), 'alt');
  assert.equal(modifierFamily(0x5c, ''), 'meta');
  assert.equal(modifierFamily(0x41, 'KeyA'), '');
});

test('isImeEvent, isUnicodePacketEvent, and shouldForwardPrintableAsKey handle physical, IME, touch, and nested wScan=0 keys', () => {
  assert.equal(isAsciiPrintable(' '), true);
  assert.equal(isAsciiPrintable('~'), true);
  assert.equal(isAsciiPrintable('你'), false);
  assert.equal(isAsciiPrintable('Enter'), false);

  assert.equal(isImeEvent(makeKeyEvent({ isComposing: true, key: 'a' })), true);
  assert.equal(isImeEvent(makeKeyEvent({ keyCode: 229 })), true);
  assert.equal(isImeEvent(makeKeyEvent({ key: 'Process' })), true);
  assert.equal(isImeEvent(makeKeyEvent({ key: 'Dead' })), true);
  assert.equal(isUnicodePacketEvent(makeKeyEvent({ keyCode: 231, key: 'a' })), true);

  // Physical desktop & tablet Bluetooth keyboards with valid `code` forward on Windows / unknown host
  for (const ev of [
    makeKeyEvent({ code: 'KeyA', key: 'a', keyCode: 65 }),
    makeKeyEvent({ code: 'Space', key: ' ', keyCode: 32 }),
    makeKeyEvent({ code: 'Digit1', key: '!', keyCode: 49, shiftKey: true }),
    makeKeyEvent({ code: 'Slash', key: '/', keyCode: 191 }),
  ]) {
    assert.equal(shouldForwardPrintableAsKey(ev, { isTouch: false, remotePlatform: 'win32' }), true);
    assert.equal(shouldForwardPrintableAsKey(ev, { isTouch: false, remotePlatform: '' }), true);
    assert.equal(shouldForwardPrintableAsKey(ev, { isTouch: true, remotePlatform: 'win32' }), true);
  }

  // macOS & Linux hosts keep INPUT_TEXT path
  assert.equal(
    shouldForwardPrintableAsKey(makeKeyEvent({ code: 'KeyA', key: 'a', keyCode: 65 }), { remotePlatform: 'darwin' }),
    false,
  );
  assert.equal(
    shouldForwardPrintableAsKey(makeKeyEvent({ code: 'KeyA', key: 'a', keyCode: 65 }), { remotePlatform: 'linux' }),
    false,
  );

  // IME / VK_PACKET / non-ASCII / AltGraph / touch soft keyboard fall back to INPUT_TEXT
  assert.equal(
    shouldForwardPrintableAsKey(makeKeyEvent({ code: 'KeyA', key: 'a', keyCode: 229, isComposing: true })),
    false,
  );
  assert.equal(
    shouldForwardPrintableAsKey(makeKeyEvent({ key: 'a', keyCode: 231 })),
    false,
  );
  assert.equal(
    shouldForwardPrintableAsKey(makeKeyEvent({ code: 'Comma', key: '，', keyCode: 188 })),
    false,
  );
  assert.equal(
    shouldForwardPrintableAsKey(makeKeyEvent({ key: '你' })),
    false,
  );
  assert.equal(
    shouldForwardPrintableAsKey(makeKeyEvent({ code: 'KeyE', key: 'e', keyCode: 69, mods: { AltGraph: true } })),
    false,
  );
  assert.equal(
    shouldForwardPrintableAsKey(makeKeyEvent({ key: 'a', keyCode: 65 }), { isTouch: true }),
    false,
  );

  // Outer remote injecting wScan=0 (code: '') on desktop: forward when shift/CapsLock matches, else fallback
  assert.equal(
    shouldForwardPrintableAsKey(makeKeyEvent({ key: 'a', keyCode: 65 }), { isTouch: false, remotePlatform: 'win32' }),
    true,
  );
  assert.equal(
    shouldForwardPrintableAsKey(makeKeyEvent({ key: 'A', keyCode: 65, shiftKey: true }), { isTouch: false }),
    true,
  );
  assert.equal(
    shouldForwardPrintableAsKey(makeKeyEvent({ key: 'A', keyCode: 65, shiftKey: false }), { isTouch: false }),
    false,
  );
  assert.equal(
    shouldForwardPrintableAsKey(
      makeKeyEvent({ key: 'A', keyCode: 65, shiftKey: false, mods: { CapsLock: true } }),
      { isTouch: false },
    ),
    true,
  );
  assert.equal(
    shouldForwardPrintableAsKey(makeKeyEvent({ key: '!', keyCode: 49, shiftKey: false }), { isTouch: false }),
    false,
  );
  assert.equal(
    shouldForwardPrintableAsKey(makeKeyEvent({ key: '!', keyCode: 49, shiftKey: true }), { isTouch: false }),
    true,
  );
});
