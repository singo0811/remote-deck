//go:build windows

package main

import (
	"testing"
	"unicode/utf16"
	"unsafe"
)

func unpackKeybd(t *testing.T, in winInput) keybdInput {
	t.Helper()
	if in.Type != inputKeyboard {
		t.Fatalf("expected inputKeyboard type=%d, got %d", inputKeyboard, in.Type)
	}
	return *(*keybdInput)(unsafe.Pointer(&in.Data[0]))
}

func testMapScan(vk uint16, _ uintptr) uint16 {
	// Intentionally mimic MapVirtualKeyExW omitting 0xE0 on arrow/nav keys.
	switch vk {
	case vkRControl:
		return 0xE01D
	case vkRMenu:
		return 0xE038
	case 0x6F:
		return 0xE035
	default:
		return fallbackScanCode(vk)
	}
}

func testVkKeyScan(r rune, _ uintptr) int16 {
	if r >= 'a' && r <= 'z' {
		return int16(0x41 + (r - 'a'))
	}
	if r >= 'A' && r <= 'Z' {
		return int16((1 << 8) | (0x41 + (r - 'A')))
	}
	if r >= '0' && r <= '9' {
		return int16(0x30 + (r - '0'))
	}
	switch r {
	case ' ':
		return 0x20
	case '!':
		return (1 << 8) | 0x31
	case '@':
		return (1 << 8) | 0x32
	case '€':
		return (6 << 8) | 0x45 // Ctrl+Alt (AltGr)
	default:
		return -1
	}
}

func TestResolveKeySpec(t *testing.T) {
	cases := []struct {
		name     string
		vk       uint16
		code     string
		mapFn    func(uint16, uintptr) uint16
		wantVK   uint16
		wantScan uint16
		wantExt  bool
	}{
		{"KeyA", 0x41, "KeyA", testMapScan, 0x41, 0x1E, false},
		{"ShiftRight", 0x10, "ShiftRight", testMapScan, vkRShift, 0x36, false},
		{"ShiftRight_ext_clamped", 0xA1, "ShiftRight", func(uint16, uintptr) uint16 { return 0xE036 }, vkRShift, 0x36, false},
		{"ControlRight", 0x11, "ControlRight", testMapScan, vkRControl, 0x1D, true},
		{"AltRight", 0x12, "AltRight", testMapScan, vkRMenu, 0x38, true},
		{"ArrowLeft_without_E0", 0x25, "ArrowLeft", func(uint16, uintptr) uint16 { return 0x004B }, 0x25, 0x4B, true},
		{"Numpad0", 0x60, "Numpad0", testMapScan, 0x60, 0x52, false},
		{"Insert", 0x2D, "Insert", testMapScan, 0x2D, 0x52, true},
		{"Enter", 0x0D, "Enter", testMapScan, 0x0D, 0x1C, false},
		{"NumpadEnter", 0x0D, "NumpadEnter", testMapScan, 0x0D, 0x1C, true},
		{"PrintScreen", 0x2C, "PrintScreen", testMapScan, 0x2C, 0x37, true},
	}
	for _, tc := range cases {
		gotVK, gotScan, gotExt := resolveKeySpec(tc.vk, tc.code, 0, tc.mapFn)
		if gotVK != tc.wantVK || gotScan != tc.wantScan || gotExt != tc.wantExt {
			t.Fatalf("%s: got (vk=0x%X, scan=0x%X, ext=%v), want (0x%X, 0x%X, %v)",
				tc.name, gotVK, gotScan, gotExt, tc.wantVK, tc.wantScan, tc.wantExt)
		}
	}
}

func TestBuildKeyInputs(t *testing.T) {
	baseEnv := keyEnv{mapScan: testMapScan, vkKeyScan: testVkKeyScan}

	for _, ignored := range []int{0, vkProcessKey, vkPacket} {
		if got := buildKeyInputs(keyReq{Action: "down", VK: ignored}, baseEnv); len(got) != 0 {
			t.Fatalf("expected VK 0x%X to be ignored, got %d inputs", ignored, len(got))
		}
	}

	// Tap Ctrl+C with Ctrl not currently held -> wraps with LControl down/up.
	inputs := buildKeyInputs(keyReq{
		Action: "tap",
		VK:     0x43,
		Code:   "KeyC",
		Mods:   keyMods{Ctrl: true},
	}, baseEnv)
	if len(inputs) != 4 {
		t.Fatalf("expected 4 inputs for Ctrl+C tap, got %d", len(inputs))
	}
	wantSeq := []struct {
		vk   uint16
		scan uint16
		up   bool
	}{
		{vkLControl, 0x1D, false},
		{0x43, 0x2E, false},
		{0x43, 0x2E, true},
		{vkLControl, 0x1D, true},
	}
	for i, w := range wantSeq {
		ki := unpackKeybd(t, inputs[i])
		isUp := (ki.DwFlags & keyEventfKeyUp) != 0
		if ki.WVk != w.vk || ki.WScan != w.scan || isUp != w.up {
			t.Fatalf("step %d: got (vk=0x%X, scan=0x%X, up=%v), want (0x%X, 0x%X, %v)",
				i, ki.WVk, ki.WScan, isUp, w.vk, w.scan, w.up)
		}
	}

	// Tap Ctrl+C when Ctrl is ALREADY held -> must not inject or release Ctrl.
	heldEnv := baseEnv
	heldEnv.ctrlDown = true
	inputsHeld := buildKeyInputs(keyReq{
		Action: "tap",
		VK:     0x43,
		Code:   "KeyC",
		Mods:   keyMods{Ctrl: true},
	}, heldEnv)
	if len(inputsHeld) != 2 {
		t.Fatalf("expected 2 inputs when Ctrl already down, got %d", len(inputsHeld))
	}
	if ki := unpackKeybd(t, inputsHeld[0]); ki.WVk != 0x43 || (ki.DwFlags&keyEventfKeyUp) != 0 {
		t.Fatalf("unexpected held-Ctrl key down: %+v", ki)
	}
	if ki := unpackKeybd(t, inputsHeld[1]); ki.WVk != 0x43 || (ki.DwFlags&keyEventfKeyUp) == 0 {
		t.Fatalf("unexpected held-Ctrl key up: %+v", ki)
	}
}

func TestBuildTextInputs(t *testing.T) {
	normalEnv := keyEnv{nestedRemote: false, mapScan: testMapScan, vkKeyScan: testVkKeyScan}
	nestedEnv := keyEnv{nestedRemote: true, mapScan: testMapScan, vkKeyScan: testVkKeyScan}

	// \r\n collapses to a single Enter tap (0x0D / 0x1C), and \t maps to Tab (0x09 / 0x0F).
	ctrlSeq := buildTextInputs("\r\n\t", normalEnv)
	if len(ctrlSeq) != 4 {
		t.Fatalf("expected 4 inputs for CRLF+Tab, got %d", len(ctrlSeq))
	}
	for idx, want := range []struct {
		vk   uint16
		scan uint16
		up   bool
	}{
		{vkReturn, 0x1C, false},
		{vkReturn, 0x1C, true},
		{vkTab, 0x0F, false},
		{vkTab, 0x0F, true},
	} {
		ki := unpackKeybd(t, ctrlSeq[idx])
		isUp := (ki.DwFlags & keyEventfKeyUp) != 0
		if ki.WVk != want.vk || ki.WScan != want.scan || isUp != want.up || (ki.DwFlags&keyEventfUnicode) != 0 {
			t.Fatalf("ctrlSeq[%d]: got %+v, want vk=0x%X scan=0x%X up=%v", idx, ki, want.vk, want.scan, want.up)
		}
	}

	// Non-nested target keeps ASCII 'a' and CJK '你' as KEYEVENTF_UNICODE.
	nonNested := buildTextInputs("a你", normalEnv)
	if len(nonNested) != 4 {
		t.Fatalf("expected 4 inputs for non-nested 'a你', got %d", len(nonNested))
	}
	if ki := unpackKeybd(t, nonNested[0]); ki.WVk != 0 || ki.WScan != 'a' || (ki.DwFlags&keyEventfUnicode) == 0 {
		t.Fatalf("expected KEYEVENTF_UNICODE for non-nested 'a', got %+v", ki)
	}
	if ki := unpackKeybd(t, nonNested[2]); ki.WVk != 0 || ki.WScan != uint16('你') || (ki.DwFlags&keyEventfUnicode) == 0 {
		t.Fatalf("expected KEYEVENTF_UNICODE for non-nested '你', got %+v", ki)
	}

	// Nested remote translates ASCII 'a', 'A', '!' to hardware VK+ScanCode with Shift handling.
	nestedA := buildTextInputs("a", nestedEnv)
	if len(nestedA) != 2 {
		t.Fatalf("expected 2 inputs for nested 'a', got %d", len(nestedA))
	}
	if ki := unpackKeybd(t, nestedA[0]); ki.WVk != 0x41 || ki.WScan != 0x1E || (ki.DwFlags&keyEventfUnicode) != 0 {
		t.Fatalf("expected hardware KeyA for nested 'a', got %+v", ki)
	}

	nestedShiftA := buildTextInputs("A", nestedEnv)
	if len(nestedShiftA) != 4 {
		t.Fatalf("expected 4 inputs for nested 'A', got %d", len(nestedShiftA))
	}
	if ki := unpackKeybd(t, nestedShiftA[0]); ki.WVk != vkLShift || ki.WScan != 0x2A || (ki.DwFlags&keyEventfKeyUp) != 0 {
		t.Fatalf("expected LShift down for nested 'A', got %+v", ki)
	}
	if ki := unpackKeybd(t, nestedShiftA[1]); ki.WVk != 0x41 || ki.WScan != 0x1E {
		t.Fatalf("expected KeyA down for nested 'A', got %+v", ki)
	}

	nestedBang := buildTextInputs("!", nestedEnv)
	if len(nestedBang) != 4 {
		t.Fatalf("expected 4 inputs for nested '!', got %d", len(nestedBang))
	}
	if ki := unpackKeybd(t, nestedBang[1]); ki.WVk != 0x31 || ki.WScan != 0x02 {
		t.Fatalf("expected Digit1 with Shift for nested '!', got %+v", ki)
	}

	// CapsLock flips Shift only for letters A-Z/a-z, NOT for '!'/'1'.
	capsEnv := nestedEnv
	capsEnv.capsLock = true
	capsA := buildTextInputs("a", capsEnv)
	if len(capsA) != 4 {
		t.Fatalf("expected Shift wrapper for lowercase 'a' under CapsLock, got %d inputs", len(capsA))
	}
	capsUpperA := buildTextInputs("A", capsEnv)
	if len(capsUpperA) != 2 {
		t.Fatalf("expected no Shift wrapper for uppercase 'A' under CapsLock, got %d inputs", len(capsUpperA))
	}
	capsOne := buildTextInputs("1", capsEnv)
	if len(capsOne) != 2 {
		t.Fatalf("expected Digit1 not flipped by CapsLock, got %d inputs", len(capsOne))
	}
	capsBang := buildTextInputs("!", capsEnv)
	if len(capsBang) != 4 {
		t.Fatalf("expected '!' still uses Shift under CapsLock, got %d inputs", len(capsBang))
	}

	// Held LShift while typing lowercase 'a' must temporarily release and restore LShift.
	shiftHeldEnv := nestedEnv
	shiftHeldEnv.lShiftDown = true
	lowerWithShiftHeld := buildTextInputs("a", shiftHeldEnv)
	if len(lowerWithShiftHeld) != 4 {
		t.Fatalf("expected 4 inputs (LShift up, A down/up, LShift down), got %d", len(lowerWithShiftHeld))
	}
	if ki := unpackKeybd(t, lowerWithShiftHeld[0]); ki.WVk != vkLShift || (ki.DwFlags&keyEventfKeyUp) == 0 {
		t.Fatalf("expected LShift release first, got %+v", ki)
	}
	if ki := unpackKeybd(t, lowerWithShiftHeld[3]); ki.WVk != vkLShift || (ki.DwFlags&keyEventfKeyUp) != 0 {
		t.Fatalf("expected LShift restore last, got %+v", ki)
	}

	// AltGr (shiftState=6), CJK '你好', and emoji surrogate pair '😀' fall back to KEYEVENTF_UNICODE.
	altGrEnv := nestedEnv
	altGrEnv.vkKeyScan = func(r rune, _ uintptr) int16 {
		if r == '~' {
			return (6 << 8) | 0x31
		}
		return testVkKeyScan(r, 0)
	}
	altGr := buildTextInputs("~", altGrEnv)
	if len(altGr) != 2 {
		t.Fatalf("expected 2 unicode inputs for AltGr char, got %d", len(altGr))
	}
	if ki := unpackKeybd(t, altGr[0]); ki.WVk != 0 || ki.WScan != '~' || (ki.DwFlags&keyEventfUnicode) == 0 {
		t.Fatalf("expected KEYEVENTF_UNICODE for AltGr fallback, got %+v", ki)
	}

	cjk := buildTextInputs("你好", nestedEnv)
	if len(cjk) != 4 {
		t.Fatalf("expected 4 unicode inputs for '你好', got %d", len(cjk))
	}
	if ki := unpackKeybd(t, cjk[0]); ki.WVk != 0 || ki.WScan != uint16('你') || (ki.DwFlags&keyEventfUnicode) == 0 {
		t.Fatalf("expected KEYEVENTF_UNICODE for '你', got %+v", ki)
	}

	emojiUnits := utf16.Encode([]rune("😀"))
	emoji := buildTextInputs("😀", nestedEnv)
	if len(emoji) != len(emojiUnits)*2 {
		t.Fatalf("expected %d inputs for surrogate emoji, got %d", len(emojiUnits)*2, len(emoji))
	}
	for i, u := range emojiUnits {
		ki := unpackKeybd(t, emoji[i*2])
		if ki.WVk != 0 || ki.WScan != u || (ki.DwFlags&keyEventfUnicode) == 0 {
			t.Fatalf("emoji unit %d mismatch: %+v vs 0x%X", i, ki, u)
		}
	}
}

func TestIsNestedRemoteTarget(t *testing.T) {
	positives := []struct {
		cls string
		exe string
	}{
		{"", "mstsc.exe"},
		{"", `C:\Windows\System32\MSTSC.EXE`},
		{"TscShellContainerClass", ""},
		{"", "ToDesk.exe"},
		{"", "SunloginClient.exe"},
		{"", "vmware.exe"},
		{"", "qemu-system-x86_64.exe"},
	}
	for _, p := range positives {
		if !isNestedRemoteTarget(p.cls, p.exe) {
			t.Fatalf("expected isNestedRemoteTarget(%q, %q) = true", p.cls, p.exe)
		}
	}

	negatives := []struct {
		cls string
		exe string
	}{
		{"Chrome_WidgetWin_1", "RemoteDeck.exe"},
		{"Chrome_WidgetWin_1", "chrome.exe"},
		{"Notepad", "notepad.exe"},
	}
	for _, n := range negatives {
		if isNestedRemoteTarget(n.cls, n.exe) {
			t.Fatalf("expected isNestedRemoteTarget(%q, %q) = false", n.cls, n.exe)
		}
	}
}
