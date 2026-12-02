//go:build windows

package main

import (
	"io"
	"os"
	"path/filepath"
	"syscall"
	"testing"
	"unicode/utf16"
	"unsafe"
)

var (
	versionDLL               = syscall.NewLazyDLL("version.dll")
	procGetFileVersionInfoSz = versionDLL.NewProc("GetFileVersionInfoSizeW")
	procGetFileVersionInfo   = versionDLL.NewProc("GetFileVersionInfoW")
	procVerQueryValue        = versionDLL.NewProc("VerQueryValueW")
)

func queryVersionString(exePath, key string) (string, bool) {
	pExe, _ := syscall.UTF16PtrFromString(exePath)
	var handle uint32
	sz, _, _ := procGetFileVersionInfoSz.Call(uintptr(unsafe.Pointer(pExe)), uintptr(unsafe.Pointer(&handle)))
	if sz == 0 {
		return "", false
	}
	buf := make([]byte, sz)
	ok, _, _ := procGetFileVersionInfo.Call(uintptr(unsafe.Pointer(pExe)), 0, sz, uintptr(unsafe.Pointer(&buf[0])))
	if ok == 0 {
		return "", false
	}
	subBlock, _ := syscall.UTF16PtrFromString(`\StringFileInfo\040904B0\` + key)
	var ptr uintptr
	var length uint32
	qok, _, _ := procVerQueryValue.Call(uintptr(unsafe.Pointer(&buf[0])), uintptr(unsafe.Pointer(subBlock)), uintptr(unsafe.Pointer(&ptr)), uintptr(unsafe.Pointer(&length)))
	if qok == 0 || ptr == 0 || length == 0 {
		return "", false
	}
	u16 := unsafe.Slice((*uint16)(unsafe.Pointer(ptr)), length)
	for len(u16) > 0 && u16[len(u16)-1] == 0 {
		u16 = u16[:len(u16)-1]
	}
	return string(utf16.Decode(u16)), true
}

func TestParseIcoAndVersionInfo(t *testing.T) {
	icoPath := filepath.Join("..", "..", "assets", "remotedeck.ico")
	raw, err := os.ReadFile(icoPath)
	if err != nil {
		t.Fatalf("read remotedeck.ico: %v", err)
	}
	grp, entries, err := parseIco(raw)
	if err != nil {
		t.Fatalf("parseIco: %v", err)
	}
	if len(entries) != 7 {
		t.Fatalf("expected 7 icon entries, got %d", len(entries))
	}
	if len(grp) != 6+7*14 {
		t.Fatalf("unexpected grpDir length: %d", len(grp))
	}

	ver := buildVersionInfo(versionMeta{
		CompanyName:      "RemoteDeck",
		FileDescription:  "RemoteDeck",
		ProductName:      "RemoteDeck",
		OriginalFilename: "RemoteDeck.exe",
		InternalName:     "RemoteDeck",
		Version:          "1.2.8",
	})
	if len(ver) == 0 {
		t.Fatal("empty version info")
	}
}

func TestPatchElectronCopyEmbedsIconAndVersion(t *testing.T) {
	srcExe := filepath.Join("..", "..", "..", "..", "node_modules", "electron", "dist", "electron.exe")
	if _, err := os.Stat(srcExe); err != nil {
		t.Skipf("electron.exe not present: %v", err)
	}
	icoPath := filepath.Join("..", "..", "assets", "remotedeck.ico")

	tmpExe := filepath.Join(t.TempDir(), "RemoteDeck.exe")
	in, err := os.Open(srcExe)
	if err != nil {
		t.Fatal(err)
	}
	out, err := os.Create(tmpExe)
	if err != nil {
		_ = in.Close()
		t.Fatal(err)
	}
	if _, err := io.Copy(out, in); err != nil {
		_ = in.Close()
		_ = out.Close()
		t.Fatal(err)
	}
	_ = in.Close()
	_ = out.Close()

	err = patchExe(tmpExe, icoPath, versionMeta{
		CompanyName:      "RemoteDeck",
		FileDescription:  "RemoteDeck",
		ProductName:      "RemoteDeck",
		OriginalFilename: "RemoteDeck.exe",
		InternalName:     "RemoteDeck",
		Version:          "1.2.8",
	})
	if err != nil {
		t.Fatalf("patchExe failed: %v", err)
	}

	icons, err := enumerateResources(tmpExe, rtIcon)
	if err != nil {
		t.Fatalf("enumerate RT_ICON failed: %v", err)
	}
	if len(icons) != 7 {
		t.Fatalf("expected 7 RT_ICON entries after patch, got %d", len(icons))
	}
	groups, err := enumerateResources(tmpExe, rtGroupIcon)
	if err != nil || len(groups) != 1 || groups[0].nameID != 1 {
		t.Fatalf("unexpected RT_GROUP_ICON entries: err=%v groups=%+v", err, groups)
	}

	for key, want := range map[string]string{
		"ProductName":      "RemoteDeck",
		"FileDescription":  "RemoteDeck",
		"CompanyName":      "RemoteDeck",
		"OriginalFilename": "RemoteDeck.exe",
		"FileVersion":      "1.2.8.0",
		"ProductVersion":   "1.2.8.0",
	} {
		got, ok := queryVersionString(tmpExe, key)
		if !ok || got != want {
			t.Fatalf("VerQueryValue(%s) = %q (ok=%v), want %q", key, got, ok, want)
		}
	}
}
