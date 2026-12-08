//go:build windows

package main

import (
	"fmt"
	"path/filepath"
	"strings"
	"syscall"
	"unicode/utf16"
	"unsafe"
)

var (
	procSendInput                  = user32.NewProc("SendInput")
	procMapVirtualKeyExW           = user32.NewProc("MapVirtualKeyExW")
	procVkKeyScanExW               = user32.NewProc("VkKeyScanExW")
	procGetForegroundWindow        = user32.NewProc("GetForegroundWindow")
	procGetWindowThreadProcessId   = user32.NewProc("GetWindowThreadProcessId")
	procGetKeyboardLayout          = user32.NewProc("GetKeyboardLayout")
	procGetClassNameW              = user32.NewProc("GetClassNameW")
	procGetAsyncKeyState           = user32.NewProc("GetAsyncKeyState")
	procGetKeyState                = user32.NewProc("GetKeyState")
	procOpenClipboard              = user32.NewProc("OpenClipboard")
	procCloseClipboard             = user32.NewProc("CloseClipboard")
	procEmptyClipboard             = user32.NewProc("EmptyClipboard")
	procGetClipboardData           = user32.NewProc("GetClipboardData")
	procSetClipboardData           = user32.NewProc("SetClipboardData")

	procGlobalAlloc                = kernel32.NewProc("GlobalAlloc")
	procGlobalLock                 = kernel32.NewProc("GlobalLock")
	procGlobalUnlock               = kernel32.NewProc("GlobalUnlock")
	procGlobalFree                 = kernel32.NewProc("GlobalFree")
	procOpenProcess                = kernel32.NewProc("OpenProcess")
	procQueryFullProcessImageNameW = kernel32.NewProc("QueryFullProcessImageNameW")
)

const (
	inputMouse    = 0
	inputKeyboard = 1

	mouseEventfMove        = 0x0001
	mouseEventfLeftDown    = 0x0002
	mouseEventfLeftUp      = 0x0004
	mouseEventfRightDown   = 0x0008
	mouseEventfRightUp     = 0x0010
	mouseEventfMiddleDown  = 0x0020
	mouseEventfMiddleUp    = 0x0040
	mouseEventfWheel       = 0x0800
	mouseEventfVirtualDesk = 0x4000
	mouseEventfAbsolute    = 0x8000

	keyEventfExtendedKey = 0x0001
	keyEventfKeyUp       = 0x0002
	keyEventfUnicode     = 0x0004

	mapvkVkToVsc   = 0
	mapvkVkToVscEx = 4

	processQueryLimitedInfo = 0x1000

	vkTab        = 0x09
	vkReturn     = 0x0D
	vkShift      = 0x10
	vkControl    = 0x11
	vkMenu       = 0x12
	vkCapital    = 0x14
	vkLWin       = 0x5B
	vkRWin       = 0x5C
	vkLShift     = 0xA0
	vkRShift     = 0xA1
	vkLControl   = 0xA2
	vkRControl   = 0xA3
	vkLMenu      = 0xA4
	vkRMenu      = 0xA5
	vkProcessKey = 0xE5
	vkPacket     = 0xE7

	cfUnicodeText = 13
	gmemMoveable  = 0x0002
)

// winInput matches Windows x64 INPUT struct (40 bytes total).
type winInput struct {
	Type uint32
	_    uint32
	Data [32]byte
}

type mouseInput struct {
	Dx          int32
	Dy          int32
	MouseData   uint32
	DwFlags     uint32
	Time        uint32
	DwExtraInfo uintptr
}

type keybdInput struct {
	WVk         uint16
	WScan       uint16
	DwFlags     uint32
	Time        uint32
	DwExtraInfo uintptr
}

func sendInputs(inputs []winInput) error {
	if len(inputs) == 0 {
		return nil
	}
	sent, _, err := procSendInput.Call(
		uintptr(len(inputs)),
		uintptr(unsafe.Pointer(&inputs[0])),
		unsafe.Sizeof(winInput{}),
	)
	if sent == 0 {
		return fmt.Errorf("SendInput failed: %v", err)
	}
	if int(sent) < len(inputs) {
		return fmt.Errorf("SendInput partial: sent %d of %d (%v)", sent, len(inputs), err)
	}
	return nil
}

func makeMouseInput(dx, dy int32, data, flags uint32) winInput {
	var in winInput
	in.Type = inputMouse
	mi := (*mouseInput)(unsafe.Pointer(&in.Data[0]))
	mi.Dx = dx
	mi.Dy = dy
	mi.MouseData = data
	mi.DwFlags = flags
	return in
}

func makeKeyInput(vk, scan uint16, flags uint32) winInput {
	var in winInput
	in.Type = inputKeyboard
	ki := (*keybdInput)(unsafe.Pointer(&in.Data[0]))
	ki.WVk = vk
	ki.WScan = scan
	ki.DwFlags = flags
	return in
}

func normalizedToVirtual(disp displayInfo, nx, ny float64) (int32, int32) {
	if nx < 0 {
		nx = 0
	} else if nx > 1 {
		nx = 1
	}
	if ny < 0 {
		ny = 0
	} else if ny > 1 {
		ny = 1
	}
	vx, _, _ := procGetSystemMetrics.Call(smXVirtualScreen)
	vy, _, _ := procGetSystemMetrics.Call(smYVirtualScreen)
	vw, _, _ := procGetSystemMetrics.Call(smCXVirtualScreen)
	vh, _, _ := procGetSystemMetrics.Call(smCYVirtualScreen)
	vLeft := int32(vx)
	vTop := int32(vy)
	vWidth := int32(vw)
	vHeight := int32(vh)
	if vWidth <= 1 {
		vWidth = int32(disp.Width)
	}
	if vHeight <= 1 {
		vHeight = int32(disp.Height)
	}

	absX := int32(disp.Left) + int32(nx*float64(disp.Width))
	absY := int32(disp.Top) + int32(ny*float64(disp.Height))
	dx := int32((float64(absX-vLeft) * 65535.0) / float64(vWidth-1))
	dy := int32((float64(absY-vTop) * 65535.0) / float64(vHeight-1))
	return dx, dy
}

func injectMouse(req mouseReq) error {
	// Follow the lock screen desktop too (SYSTEM + secure-desktop mode).
	if detach := attachInputDesktop(); detach != nil {
		defer detach()
	}
	var inputs []winInput

	if req.Action == "move_rel" {
		inputs = append(inputs, makeMouseInput(int32(req.DX), int32(req.DY), 0, mouseEventfMove))
		return sendInputs(inputs)
	}

	disp, err := resolveDisplay(req.DisplayID)
	if err != nil {
		return err
	}

	if req.Action == "wheel" {
		if req.X >= 0 && req.Y >= 0 {
			dx, dy := normalizedToVirtual(disp, req.X, req.Y)
			inputs = append(inputs, makeMouseInput(dx, dy, 0, mouseEventfMove|mouseEventfAbsolute|mouseEventfVirtualDesk))
		}
		wheelDelta := uint32(int32(req.DeltaY))
		inputs = append(inputs, makeMouseInput(0, 0, wheelDelta, mouseEventfWheel))
		return sendInputs(inputs)
	}

	var dx, dy int32
	hasPos := req.X >= 0 && req.Y >= 0
	if hasPos {
		dx, dy = normalizedToVirtual(disp, req.X, req.Y)
	}

	downFlag := uint32(mouseEventfLeftDown)
	upFlag := uint32(mouseEventfLeftUp)
	switch req.Button {
	case "right":
		downFlag = mouseEventfRightDown
		upFlag = mouseEventfRightUp
	case "middle":
		downFlag = mouseEventfMiddleDown
		upFlag = mouseEventfMiddleUp
	}

	switch req.Action {
	case "move":
		if hasPos {
			inputs = append(inputs, makeMouseInput(dx, dy, 0, mouseEventfMove|mouseEventfAbsolute|mouseEventfVirtualDesk))
		}
	case "down":
		if hasPos {
			inputs = append(inputs, makeMouseInput(dx, dy, 0, mouseEventfMove|mouseEventfAbsolute|mouseEventfVirtualDesk))
		}
		inputs = append(inputs, makeMouseInput(0, 0, 0, downFlag))
	case "up":
		if hasPos {
			inputs = append(inputs, makeMouseInput(dx, dy, 0, mouseEventfMove|mouseEventfAbsolute|mouseEventfVirtualDesk))
		}
		inputs = append(inputs, makeMouseInput(0, 0, 0, upFlag))
	case "click":
		if hasPos {
			inputs = append(inputs, makeMouseInput(dx, dy, 0, mouseEventfMove|mouseEventfAbsolute|mouseEventfVirtualDesk))
		}
		inputs = append(inputs, makeMouseInput(0, 0, 0, downFlag), makeMouseInput(0, 0, 0, upFlag))
	case "dblclick":
		if hasPos {
			inputs = append(inputs, makeMouseInput(dx, dy, 0, mouseEventfMove|mouseEventfAbsolute|mouseEventfVirtualDesk))
		}
		inputs = append(inputs,
			makeMouseInput(0, 0, 0, downFlag), makeMouseInput(0, 0, 0, upFlag),
			makeMouseInput(0, 0, 0, downFlag), makeMouseInput(0, 0, 0, upFlag),
		)
	}
	return sendInputs(inputs)
}

type keyEnv struct {
	hkl          uintptr
	nestedRemote bool
	capsLock     bool
	lShiftDown   bool
	rShiftDown   bool
	ctrlDown     bool
	altDown      bool
	winDown      bool
	mapScan      func(vk uint16, hkl uintptr) uint16
	vkKeyScan    func(r rune, hkl uintptr) int16
}

func isAsyncKeyDown(vk uint16) bool {
	r, _, _ := procGetAsyncKeyState.Call(uintptr(vk))
	return (uint16(r) & 0x8000) != 0
}

func isKeyToggled(vk uint16) bool {
	r, _, _ := procGetKeyState.Call(uintptr(vk))
	return (uint16(r) & 0x0001) != 0
}

func foregroundWindowInfo() (hwnd uintptr, hkl uintptr, className string, exeName string) {
	hwnd, _, _ = procGetForegroundWindow.Call()
	var tid uintptr
	var pid uint32
	if hwnd != 0 {
		tid, _, _ = procGetWindowThreadProcessId.Call(hwnd, uintptr(unsafe.Pointer(&pid)))
		var clsBuf [128]uint16
		n, _, _ := procGetClassNameW.Call(hwnd, uintptr(unsafe.Pointer(&clsBuf[0])), uintptr(len(clsBuf)))
		if n > 0 {
			className = syscall.UTF16ToString(clsBuf[:n])
		}
		if pid != 0 {
			hProc, _, _ := procOpenProcess.Call(processQueryLimitedInfo, 0, uintptr(pid))
			if hProc != 0 {
				var exeBuf [320]uint16
				size := uint32(len(exeBuf))
				ok, _, _ := procQueryFullProcessImageNameW.Call(hProc, 0, uintptr(unsafe.Pointer(&exeBuf[0])), uintptr(unsafe.Pointer(&size)))
				procCloseHandle.Call(hProc)
				if ok != 0 && size > 0 {
					exeName = filepath.Base(syscall.UTF16ToString(exeBuf[:size]))
				}
			}
		}
	}
	hkl, _, _ = procGetKeyboardLayout.Call(tid)
	if hkl == 0 && tid != 0 {
		hkl, _, _ = procGetKeyboardLayout.Call(0)
	}
	return hwnd, hkl, className, exeName
}

var nestedRemoteClasses = map[string]struct{}{
	"tscshellcontainerclass":    {},
	"ihwindowclass":             {},
	"opwindowclass":             {},
	"uimainclass":               {},
	"railwindowclass":           {},
	"mksembedded":               {},
	"vmuiframe":                 {},
	"vmplayerframe":             {},
	"vmconnect":                 {},
	"transparent windows client": {},
	"vncviewer":                 {},
}

var nestedRemoteExes = map[string]struct{}{
	"mstsc.exe":           {},
	"msrdc.exe":           {},
	"windowsapp.exe":      {},
	"todesk.exe":          {},
	"todesk_desktop.exe":  {},
	"todesk_client.exe":   {},
	"sunloginclient.exe":  {},
	"aweray.exe":          {},
	"awesun.exe":          {},
	"rustdesk.exe":        {},
	"anydesk.exe":         {},
	"teamviewer.exe":      {},
	"parsecd.exe":         {},
	"parsec.exe":          {},
	"moonlight.exe":       {},
	"raylink.exe":         {},
	"gameviewer.exe":      {},
	"deskgo.exe":          {},
	"splashtop.exe":       {},
	"strwinclt.exe":       {},
	"gotomypc.exe":        {},
	"nomachine.exe":       {},
	"nxplayer.exe":        {},
	"nxclient.exe":        {},
	"radmin.exe":          {},
	"vncviewer.exe":       {},
	"tvnviewer.exe":       {},
	"winvnc.exe":          {},
	"remmina.exe":         {},
	"mremoteng.exe":       {},
	"mobaxterm.exe":       {},
	"royalts.exe":         {},
	"vmware.exe":          {},
	"vmware-vmrc.exe":     {},
	"vmware-remotemks.exe": {},
	"vmplayer.exe":        {},
	"vmconnect.exe":       {},
	"virtualboxvm.exe":    {},
	"vboxheadless.exe":    {},
	"wfica32.exe":         {},
	"cdviewer.exe":        {},
	"scrcpy.exe":          {},
	"qtscrcpy.exe":        {},
}

func isNestedRemoteTarget(className, exeName string) bool {
	cls := strings.ToLower(strings.TrimSpace(className))
	if cls != "" {
		if _, ok := nestedRemoteClasses[cls]; ok {
			return true
		}
		if strings.HasPrefix(cls, "msrdc") {
			return true
		}
	}
	rawExe := strings.ToLower(strings.TrimSpace(exeName))
	if rawExe != "" {
		exe := strings.ToLower(filepath.Base(rawExe))
		if _, ok := nestedRemoteExes[exe]; ok {
			return true
		}
		for _, prefix := range []string{"qemu-system-", "oray", "sunlogin", "todesk"} {
			if strings.HasPrefix(exe, prefix) {
				return true
			}
		}
	}
	return false
}

func mapVirtualKeyScan(vk uint16, hkl uintptr) uint16 {
	if r, _, _ := procMapVirtualKeyExW.Call(uintptr(vk), mapvkVkToVscEx, hkl); r != 0 {
		return uint16(r)
	}
	if r, _, _ := procMapVirtualKeyExW.Call(uintptr(vk), mapvkVkToVsc, hkl); r != 0 {
		return uint16(r)
	}
	if hkl != 0 {
		if r, _, _ := procMapVirtualKeyExW.Call(uintptr(vk), mapvkVkToVscEx, 0); r != 0 {
			return uint16(r)
		}
		if r, _, _ := procMapVirtualKeyExW.Call(uintptr(vk), mapvkVkToVsc, 0); r != 0 {
			return uint16(r)
		}
	}
	return fallbackScanCode(vk)
}

func vkKeyScanForChar(r rune, hkl uintptr) int16 {
	if r < 0 || r > 0xFFFF {
		return -1
	}
	if hkl == 0 {
		hkl, _, _ = procGetKeyboardLayout.Call(0)
	}
	ret, _, _ := procVkKeyScanExW.Call(uintptr(uint16(r)), hkl)
	return int16(uint16(ret))
}

func liveKeyEnv() keyEnv {
	_, hkl, className, exeName := foregroundWindowInfo()
	lShift := isAsyncKeyDown(vkLShift)
	rShift := isAsyncKeyDown(vkRShift)
	if !lShift && !rShift && isAsyncKeyDown(vkShift) {
		lShift = true
	}
	return keyEnv{
		hkl:          hkl,
		nestedRemote: isNestedRemoteTarget(className, exeName),
		capsLock:     isKeyToggled(vkCapital),
		lShiftDown:   lShift,
		rShiftDown:   rShift,
		ctrlDown:     isAsyncKeyDown(vkControl) || isAsyncKeyDown(vkLControl) || isAsyncKeyDown(vkRControl),
		altDown:      isAsyncKeyDown(vkMenu) || isAsyncKeyDown(vkLMenu) || isAsyncKeyDown(vkRMenu),
		winDown:      isAsyncKeyDown(vkLWin) || isAsyncKeyDown(vkRWin),
		mapScan:      mapVirtualKeyScan,
		vkKeyScan:    vkKeyScanForChar,
	}
}

func canonicalizeVK(vk uint16, code string) uint16 {
	switch code {
	case "ShiftLeft":
		return vkLShift
	case "ShiftRight":
		return vkRShift
	case "ControlLeft":
		return vkLControl
	case "ControlRight":
		return vkRControl
	case "AltLeft":
		return vkLMenu
	case "AltRight":
		return vkRMenu
	case "MetaLeft":
		return vkLWin
	case "MetaRight":
		return vkRWin
	}
	switch vk {
	case vkShift:
		return vkLShift
	case vkControl:
		return vkLControl
	case vkMenu:
		return vkLMenu
	default:
		return vk
	}
}

func isExtendedVK(vk uint16) bool {
	if vk == 0x03 || (vk >= 0x21 && vk <= 0x28) {
		return true
	}
	switch vk {
	case 0x2C, 0x2D, 0x2E, vkLWin, vkRWin, 0x5D, 0x6F, 0x90, vkRControl, vkRMenu:
		return true
	default:
		return false
	}
}

func fallbackScanCode(vk uint16) uint16 {
	switch vk {
	case 0x08:
		return 0x0E
	case 0x09:
		return 0x0F
	case 0x0C:
		return 0x4C
	case 0x0D:
		return 0x1C
	case vkShift, vkLShift:
		return 0x2A
	case vkRShift:
		return 0x36
	case vkControl, vkLControl, vkRControl:
		return 0x1D
	case vkMenu, vkLMenu, vkRMenu:
		return 0x38
	case 0x13:
		return 0x45
	case 0x14:
		return 0x3A
	case 0x1B:
		return 0x01
	case 0x20:
		return 0x39
	case 0x21:
		return 0x49
	case 0x22:
		return 0x51
	case 0x23:
		return 0x4F
	case 0x24:
		return 0x47
	case 0x25:
		return 0x4B
	case 0x26:
		return 0x48
	case 0x27:
		return 0x4D
	case 0x28:
		return 0x50
	case 0x2C:
		return 0x37
	case 0x2D:
		return 0x52
	case 0x2E:
		return 0x53
	case 0x30:
		return 0x0B
	case 0x31:
		return 0x02
	case 0x32:
		return 0x03
	case 0x33:
		return 0x04
	case 0x34:
		return 0x05
	case 0x35:
		return 0x06
	case 0x36:
		return 0x07
	case 0x37:
		return 0x08
	case 0x38:
		return 0x09
	case 0x39:
		return 0x0A
	case 0x41:
		return 0x1E
	case 0x42:
		return 0x30
	case 0x43:
		return 0x2E
	case 0x44:
		return 0x20
	case 0x45:
		return 0x12
	case 0x46:
		return 0x21
	case 0x47:
		return 0x22
	case 0x48:
		return 0x23
	case 0x49:
		return 0x17
	case 0x4A:
		return 0x24
	case 0x4B:
		return 0x25
	case 0x4C:
		return 0x26
	case 0x4D:
		return 0x32
	case 0x4E:
		return 0x31
	case 0x4F:
		return 0x18
	case 0x50:
		return 0x19
	case 0x51:
		return 0x10
	case 0x52:
		return 0x13
	case 0x53:
		return 0x1F
	case 0x54:
		return 0x14
	case 0x55:
		return 0x16
	case 0x56:
		return 0x2F
	case 0x57:
		return 0x11
	case 0x58:
		return 0x2D
	case 0x59:
		return 0x15
	case 0x5A:
		return 0x2C
	case 0x5B:
		return 0x5B
	case 0x5C:
		return 0x5C
	case 0x5D:
		return 0x5D
	case 0x60:
		return 0x52
	case 0x61:
		return 0x4F
	case 0x62:
		return 0x50
	case 0x63:
		return 0x51
	case 0x64:
		return 0x4B
	case 0x65:
		return 0x4C
	case 0x66:
		return 0x4D
	case 0x67:
		return 0x47
	case 0x68:
		return 0x48
	case 0x69:
		return 0x49
	case 0x6A:
		return 0x37
	case 0x6B:
		return 0x4E
	case 0x6D:
		return 0x4A
	case 0x6E:
		return 0x53
	case 0x6F:
		return 0x35
	case 0x70:
		return 0x3B
	case 0x71:
		return 0x3C
	case 0x72:
		return 0x3D
	case 0x73:
		return 0x3E
	case 0x74:
		return 0x3F
	case 0x75:
		return 0x40
	case 0x76:
		return 0x41
	case 0x77:
		return 0x42
	case 0x78:
		return 0x43
	case 0x79:
		return 0x44
	case 0x7A:
		return 0x57
	case 0x7B:
		return 0x58
	case 0x90:
		return 0x45
	case 0x91:
		return 0x46
	case 0xBA:
		return 0x27
	case 0xBB:
		return 0x0D
	case 0xBC:
		return 0x33
	case 0xBD:
		return 0x0C
	case 0xBE:
		return 0x34
	case 0xBF:
		return 0x35
	case 0xC0:
		return 0x29
	case 0xDB:
		return 0x1A
	case 0xDC:
		return 0x2B
	case 0xDD:
		return 0x1B
	case 0xDE:
		return 0x28
	case 0xE2:
		return 0x56
	default:
		return 0
	}
}

func resolveKeySpec(vk uint16, code string, hkl uintptr, mapScan func(uint16, uintptr) uint16) (uint16, uint16, bool) {
	resolvedVK := canonicalizeVK(vk, code)
	if resolvedVK == 0x2C {
		return resolvedVK, 0x37, true
	}
	if mapScan == nil {
		mapScan = mapVirtualKeyScan
	}
	raw := mapScan(resolvedVK, hkl)
	if raw == 0 {
		raw = fallbackScanCode(resolvedVK)
	}
	extended := (raw&0xFF00) == 0xE000 || (raw&0xFF00) == 0xE100 || code == "NumpadEnter" || isExtendedVK(resolvedVK)
	if resolvedVK == vkRShift {
		extended = false
	}
	return resolvedVK, raw & 0xFF, extended
}

func makeHardwareKeyInput(vk uint16, code string, up bool, env keyEnv) winInput {
	resolvedVK, scan, extended := resolveKeySpec(vk, code, env.hkl, env.mapScan)
	var flags uint32
	if extended {
		flags |= keyEventfExtendedKey
	}
	if up {
		flags |= keyEventfKeyUp
	}
	return makeKeyInput(resolvedVK, scan, flags)
}

func buildKeyInputs(req keyReq, env keyEnv) []winInput {
	vk := uint16(req.VK)
	if vk == 0 || vk == vkProcessKey || vk == vkPacket {
		return nil
	}
	if req.Action == "down" {
		return []winInput{makeHardwareKeyInput(vk, req.Code, false, env)}
	}
	if req.Action == "up" {
		return []winInput{makeHardwareKeyInput(vk, req.Code, true, env)}
	}

	var synthMods []uint16
	if req.Mods.Ctrl && !env.ctrlDown {
		synthMods = append(synthMods, vkLControl)
	}
	if req.Mods.Alt && !env.altDown {
		synthMods = append(synthMods, vkLMenu)
	}
	if req.Mods.Shift && !env.lShiftDown && !env.rShiftDown {
		synthMods = append(synthMods, vkLShift)
	}
	if req.Mods.Meta && !env.winDown {
		synthMods = append(synthMods, vkLWin)
	}

	inputs := make([]winInput, 0, len(synthMods)*2+2)
	for _, m := range synthMods {
		inputs = append(inputs, makeHardwareKeyInput(m, "", false, env))
	}
	inputs = append(inputs,
		makeHardwareKeyInput(vk, req.Code, false, env),
		makeHardwareKeyInput(vk, req.Code, true, env),
	)
	for i := len(synthMods) - 1; i >= 0; i-- {
		inputs = append(inputs, makeHardwareKeyInput(synthMods[i], "", true, env))
	}
	return inputs
}

func injectKey(req keyReq) error {
	if detach := attachInputDesktop(); detach != nil {
		defer detach()
	}
	return sendInputs(buildKeyInputs(req, liveKeyEnv()))
}

func buildTextInputs(text string, env keyEnv) []winInput {
	if text == "" {
		return nil
	}
	runes := []rune(text)
	inputs := make([]winInput, 0, len(runes)*2)
	for i := 0; i < len(runes); i++ {
		r := runes[i]
		if r == '\r' {
			inputs = append(inputs,
				makeHardwareKeyInput(vkReturn, "Enter", false, env),
				makeHardwareKeyInput(vkReturn, "Enter", true, env),
			)
			if i+1 < len(runes) && runes[i+1] == '\n' {
				i++
			}
			continue
		}
		if r == '\n' {
			inputs = append(inputs,
				makeHardwareKeyInput(vkReturn, "Enter", false, env),
				makeHardwareKeyInput(vkReturn, "Enter", true, env),
			)
			continue
		}
		if r == '\t' {
			inputs = append(inputs,
				makeHardwareKeyInput(vkTab, "Tab", false, env),
				makeHardwareKeyInput(vkTab, "Tab", true, env),
			)
			continue
		}
		if env.nestedRemote && r >= 0x20 && r <= 0x7E {
			scanFn := env.vkKeyScan
			if scanFn == nil {
				scanFn = vkKeyScanForChar
			}
			res := scanFn(r, env.hkl)
			shiftState := (uint16(res) >> 8) & 0xFF
			if res != -1 && (shiftState&^1) == 0 {
				vk := uint16(res) & 0xFF
				wantShift := (shiftState & 1) != 0
				if vk >= 0x41 && vk <= 0x5A && env.capsLock {
					wantShift = !wantShift
				}
				shiftHeld := env.lShiftDown || env.rShiftDown
				if wantShift && !shiftHeld {
					inputs = append(inputs,
						makeHardwareKeyInput(vkLShift, "ShiftLeft", false, env),
						makeHardwareKeyInput(vk, "", false, env),
						makeHardwareKeyInput(vk, "", true, env),
						makeHardwareKeyInput(vkLShift, "ShiftLeft", true, env),
					)
				} else if !wantShift && shiftHeld {
					var released []uint16
					if env.lShiftDown {
						inputs = append(inputs, makeHardwareKeyInput(vkLShift, "ShiftLeft", true, env))
						released = append(released, vkLShift)
					}
					if env.rShiftDown {
						inputs = append(inputs, makeHardwareKeyInput(vkRShift, "ShiftRight", true, env))
						released = append(released, vkRShift)
					}
					inputs = append(inputs,
						makeHardwareKeyInput(vk, "", false, env),
						makeHardwareKeyInput(vk, "", true, env),
					)
					for j := len(released) - 1; j >= 0; j-- {
						inputs = append(inputs, makeHardwareKeyInput(released[j], "", false, env))
					}
				} else {
					inputs = append(inputs,
						makeHardwareKeyInput(vk, "", false, env),
						makeHardwareKeyInput(vk, "", true, env),
					)
				}
				continue
			}
		}
		units := utf16.Encode([]rune{r})
		for _, u := range units {
			inputs = append(inputs,
				makeKeyInput(0, u, keyEventfUnicode),
				makeKeyInput(0, u, keyEventfUnicode|keyEventfKeyUp),
			)
		}
	}
	return inputs
}

func injectText(text string) error {
	if text == "" {
		return nil
	}
	if detach := attachInputDesktop(); detach != nil {
		defer detach()
	}
	return sendInputs(buildTextInputs(text, liveKeyEnv()))
}

func getClipboardText() (string, error) {
	ok, _, err := procOpenClipboard.Call(0)
	if ok == 0 {
		return "", fmt.Errorf("OpenClipboard failed: %v", err)
	}
	defer procCloseClipboard.Call()

	hData, _, _ := procGetClipboardData.Call(cfUnicodeText)
	if hData == 0 {
		return "", nil
	}
	ptr, _, err := procGlobalLock.Call(hData)
	if ptr == 0 {
		return "", fmt.Errorf("GlobalLock failed: %v", err)
	}
	defer procGlobalUnlock.Call(hData)

	// Read null-terminated UTF-16 string safely
	var units []uint16
	const maxChars = 1024 * 512
	for i := 0; i < maxChars; i++ {
		ch := *(*uint16)(unsafe.Pointer(ptr + uintptr(i)*2))
		if ch == 0 {
			break
		}
		units = append(units, ch)
	}
	return string(utf16.Decode(units)), nil
}

func setClipboardText(text string) error {
	units := utf16.Encode([]rune(text))
	units = append(units, 0)
	byteLen := len(units) * 2

	hMem, _, err := procGlobalAlloc.Call(gmemMoveable, uintptr(byteLen))
	if hMem == 0 {
		return fmt.Errorf("GlobalAlloc failed: %v", err)
	}
	ptr, _, err := procGlobalLock.Call(hMem)
	if ptr == 0 {
		procGlobalFree.Call(hMem)
		return fmt.Errorf("GlobalLock failed: %v", err)
	}
	dst := unsafe.Slice((*uint16)(unsafe.Pointer(ptr)), len(units))
	copy(dst, units)
	procGlobalUnlock.Call(hMem)

	ok, _, err := procOpenClipboard.Call(0)
	if ok == 0 {
		procGlobalFree.Call(hMem)
		return fmt.Errorf("OpenClipboard failed: %v", err)
	}
	defer procCloseClipboard.Call()

	procEmptyClipboard.Call()
	r, _, err := procSetClipboardData.Call(cfUnicodeText, hMem)
	if r == 0 {
		procGlobalFree.Call(hMem)
		return fmt.Errorf("SetClipboardData failed: %v", err)
	}
	clipWatchMu.Lock()
	lastKnownClipSeq = getClipboardSequence()
	clipWatchMu.Unlock()
	return nil
}

var _ = syscall.Handle(0)
