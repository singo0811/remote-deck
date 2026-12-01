//go:build windows

package main

import (
	"archive/tar"
	"archive/zip"
	"bytes"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
	"unsafe"

	"github.com/klauspost/compress/zstd"
)

var installerVersion = "1.2.0"

type installOpts struct {
	Silent     bool
	NoLaunch   bool
	WaitPid    int
	Dest       string
	CustomDest bool
}

func parseInstallerArgs(args []string) installOpts {
	var opts installOpts
	for i := 0; i < len(args); i++ {
		raw := strings.TrimSpace(args[i])
		low := strings.ToLower(raw)
		switch {
		case low == "/s" || low == "-s" || low == "--silent":
			opts.Silent = true
		case low == "--no-launch":
			opts.NoLaunch = true
		case low == "--wait-pid" && i+1 < len(args):
			i++
			opts.WaitPid, _ = strconv.Atoi(strings.TrimSpace(args[i]))
		case strings.HasPrefix(low, "--wait-pid="):
			opts.WaitPid, _ = strconv.Atoi(strings.TrimSpace(raw[len("--wait-pid="):]))
		case low == "--dest" && i+1 < len(args):
			i++
			opts.Dest = strings.TrimSpace(args[i])
			opts.CustomDest = opts.Dest != ""
		case strings.HasPrefix(low, "--dest="):
			opts.Dest = strings.TrimSpace(raw[len("--dest="):])
			opts.CustomDest = opts.Dest != ""
		}
	}
	return opts
}

func openAppendedZip(exePath string) (*zip.Reader, *os.File, error) {
	f, err := os.Open(exePath)
	if err != nil {
		return nil, nil, err
	}
	st, err := f.Stat()
	if err != nil {
		_ = f.Close()
		return nil, nil, err
	}
	zr, err := zip.NewReader(f, st.Size())
	if err != nil {
		_ = f.Close()
		return nil, nil, err
	}
	return zr, f, nil
}

func resolveSafeDest(baseDir, relSlash string) (string, error) {
	cleanSlash := strings.TrimPrefix(strings.ReplaceAll(relSlash, "\\", "/"), "/")
	if cleanSlash == "" || cleanSlash == "." {
		return "", nil
	}
	relNative := filepath.Clean(filepath.FromSlash(cleanSlash))
	if relNative == "." || relNative == ".." || strings.HasPrefix(relNative, ".."+string(os.PathSeparator)) || filepath.IsAbs(relNative) {
		return "", fmt.Errorf("unsafe archive path: %s", relSlash)
	}
	target := filepath.Join(baseDir, relNative)
	relCheck, err := filepath.Rel(baseDir, target)
	if err != nil || relCheck == ".." || strings.HasPrefix(relCheck, ".."+string(os.PathSeparator)) || filepath.IsAbs(relCheck) {
		return "", fmt.Errorf("path escapes stage dir: %s", relSlash)
	}
	return target, nil
}

func writeStreamToFile(target string, mode os.FileMode, src io.Reader) error {
	if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
		return err
	}
	out, err := os.OpenFile(target, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, mode)
	if err != nil {
		return err
	}
	_, copyErr := io.Copy(out, src)
	closeErr := out.Close()
	if copyErr != nil {
		return copyErr
	}
	return closeErr
}

func writeZipEntryFile(entry *zip.File, target string) error {
	rc, err := entry.Open()
	if err != nil {
		return err
	}
	defer rc.Close()
	return writeStreamToFile(target, 0o644, rc)
}

const (
	zstTrailerMagic = "RDECKZST"
	zstTrailerSize  = 24
)

func openAppendedTarZst(exePath string) (f *os.File, offset int64, length int64, fileCount int, ok bool, err error) {
	f, err = os.Open(exePath)
	if err != nil {
		return nil, 0, 0, 0, false, err
	}
	st, err := f.Stat()
	if err != nil {
		_ = f.Close()
		return nil, 0, 0, 0, false, err
	}
	if st.Size() < zstTrailerSize {
		_ = f.Close()
		return nil, 0, 0, 0, false, nil
	}
	var trailer [zstTrailerSize]byte
	if _, err := f.ReadAt(trailer[:], st.Size()-zstTrailerSize); err != nil {
		_ = f.Close()
		return nil, 0, 0, 0, false, err
	}
	if string(trailer[0:8]) != zstTrailerMagic {
		_ = f.Close()
		return nil, 0, 0, 0, false, nil
	}
	payloadLen := int64(binary.LittleEndian.Uint64(trailer[8:16]))
	count := int(binary.LittleEndian.Uint64(trailer[16:24]))
	if payloadLen <= 0 || payloadLen > st.Size()-zstTrailerSize {
		_ = f.Close()
		return nil, 0, 0, 0, false, fmt.Errorf("invalid zstd payload length: %d", payloadLen)
	}
	offset = st.Size() - zstTrailerSize - payloadLen
	return f, offset, payloadLen, count, true, nil
}

func fileModeForTarget(target string) os.FileMode {
	switch strings.ToLower(filepath.Ext(target)) {
	case ".exe", ".cmd", ".bat", ".dll":
		return 0o755
	default:
		return 0o644
	}
}

func extractPayloadFromTarZst(r io.Reader, fileTotal int, stageDir string, onProgress func(done, total int)) error {
	if err := os.MkdirAll(stageDir, 0o755); err != nil {
		return err
	}
	zr, err := zstd.NewReader(r)
	if err != nil {
		return err
	}
	defer zr.Close()

	tr := tar.NewReader(zr)
	doneFiles := 0
	for {
		hdr, err := tr.Next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return err
		}
		norm := strings.TrimPrefix(strings.ReplaceAll(hdr.Name, "\\", "/"), "/")
		if norm == "" || norm == "." || norm == "安装.cmd" || norm == "使用说明.txt" {
			continue
		}
		rel := norm
		low := strings.ToLower(norm)
		if strings.HasPrefix(low, "payload/") {
			rel = norm[len("payload/"):]
		}
		if rel == "" || rel == "." {
			continue
		}
		target, err := resolveSafeDest(stageDir, rel)
		if err != nil {
			return err
		}
		if target == "" {
			continue
		}

		switch hdr.Typeflag {
		case tar.TypeDir:
			if err := os.MkdirAll(target, 0o755); err != nil {
				return err
			}
		case tar.TypeReg, tar.TypeRegA:
			if err := writeStreamToFile(target, fileModeForTarget(target), tr); err != nil {
				return err
			}
			doneFiles++
			total := fileTotal
			if total <= 0 {
				total = doneFiles
			}
			if onProgress != nil && (doneFiles%8 == 0 || doneFiles >= total) {
				onProgress(doneFiles, total)
			}
		}
	}
	if onProgress != nil && doneFiles > 0 {
		total := fileTotal
		if total <= 0 {
			total = doneFiles
		}
		onProgress(doneFiles, total)
	}
	return nil
}

func extractPayloadFromZip(zr *zip.Reader, stageDir string, onProgress func(done, total int)) error {
	if err := os.MkdirAll(stageDir, 0o755); err != nil {
		return err
	}

	hasPayloadPrefix := false
	for _, zf := range zr.File {
		norm := strings.ReplaceAll(zf.Name, "\\", "/")
		if strings.HasPrefix(norm, "payload/") && !zf.FileInfo().IsDir() {
			hasPayloadPrefix = true
			break
		}
	}

	type mappedEntry struct {
		entry *zip.File
		rel   string
		isDir bool
	}

	items := make([]mappedEntry, 0, len(zr.File))
	fileTotal := 0
	for _, zf := range zr.File {
		norm := strings.TrimPrefix(strings.ReplaceAll(zf.Name, "\\", "/"), "/")
		rel := norm
		if hasPayloadPrefix {
			if strings.HasPrefix(norm, "payload/") {
				rel = strings.TrimPrefix(norm, "payload/")
			} else if norm == "卸载.cmd" {
				rel = norm
			} else {
				continue
			}
		}
		if rel == "" {
			continue
		}
		isDir := zf.FileInfo().IsDir() || strings.HasSuffix(norm, "/")
		items = append(items, mappedEntry{entry: zf, rel: rel, isDir: isDir})
		if !isDir {
			fileTotal++
		}
	}

	if fileTotal == 0 {
		fileTotal = 1
	}
	doneFiles := 0
	for _, it := range items {
		target, err := resolveSafeDest(stageDir, it.rel)
		if err != nil {
			return err
		}
		if target == "" {
			continue
		}
		if it.isDir {
			if err := os.MkdirAll(target, 0o755); err != nil {
				return err
			}
			continue
		}
		if err := writeZipEntryFile(it.entry, target); err != nil {
			return err
		}
		doneFiles++
		if onProgress != nil && (doneFiles%8 == 0 || doneFiles == fileTotal) {
			onProgress(doneFiles, fileTotal)
		}
	}
	return nil
}

func writeInstallerLog(msg string) {
	dir := filepath.Join(os.TempDir(), "RemoteDeck-Updates")
	_ = os.MkdirAll(dir, 0o755)
	p := filepath.Join(dir, "installer.log")
	f, err := os.OpenFile(p, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o644)
	if err != nil {
		return
	}
	_, _ = fmt.Fprintf(f, "[%s] %s\n", time.Now().Format(time.RFC3339), msg)
	_ = f.Close()
}

func runHidden(name string, args ...string) error {
	cmd := exec.Command(name, args...)
	cmd.SysProcAttr = &syscall.SysProcAttr{
		HideWindow:    true,
		CreationFlags: 0x08000000, // CREATE_NO_WINDOW
	}
	return cmd.Run()
}

func waitForPidExit(pid int) {
	if pid <= 0 {
		return
	}
	h, err := syscall.OpenProcess(0x00100000, false, uint32(pid)) // SYNCHRONIZE
	if err != nil {
		return
	}
	defer syscall.CloseHandle(h)
	_, _ = syscall.WaitForSingleObject(h, 12000)
}

func retireExistingDir(destDir string) bool {
	if _, err := os.Stat(destDir); os.IsNotExist(err) {
		return true
	}
	for attempt := 0; attempt < 3; attempt++ {
		retired := fmt.Sprintf("%s.old-%d", destDir, time.Now().UnixMilli())
		if err := os.Rename(destDir, retired); err == nil {
			cmd := exec.Command("cmd.exe", "/c", fmt.Sprintf(`ping 127.0.0.1 -n 3 >nul & rd /s /q "%s"`, retired))
			cmd.SysProcAttr = &syscall.SysProcAttr{
				HideWindow:    true,
				CreationFlags: 0x08000000,
			}
			_ = cmd.Start()
			return true
		}
		time.Sleep(250 * time.Millisecond)
	}
	// Never run os.RemoveAll on a locked directory, which would partially corrupt a running install.
	return false
}

func pickFallbackDestDir(baseDir string) string {
	for i := 2; i <= 50; i++ {
		cand := fmt.Sprintf("%s-%d", baseDir, i)
		if _, err := os.Stat(cand); os.IsNotExist(err) {
			return cand
		}
	}
	return fmt.Sprintf("%s-%d", baseDir, time.Now().Unix())
}

func updateGuardianConfig(destDir string) {
	progData := os.Getenv("ProgramData")
	if progData == "" {
		progData = `C:\ProgramData`
	}
	dir := filepath.Join(progData, "RemoteDeck")
	cfgPath := filepath.Join(dir, "svc-config.json")
	newExe := filepath.Join(destDir, "RemoteDeck.exe")

	if raw, err := os.ReadFile(cfgPath); err == nil {
		clean := bytes.TrimPrefix(raw, []byte{0xEF, 0xBB, 0xBF})
		var doc map[string]any
		if json.Unmarshal(clean, &doc) == nil && doc != nil {
			doc["appPath"] = newExe
			if encoded, mErr := json.MarshalIndent(doc, "", "  "); mErr == nil {
				_ = os.WriteFile(cfgPath, append(encoded, '\n'), 0o644)
			}
		}
	}

	newSvc := filepath.Join(destDir, "resources", "app", "node_modules", "@remote-deck", "host-agent", "bin", "remote-deck-svc.exe")
	stagedSvc := filepath.Join(dir, "remote-deck-svc.exe")
	if srcBytes, err := os.ReadFile(newSvc); err == nil {
		if _, statErr := os.Stat(stagedSvc); statErr == nil {
			_ = os.WriteFile(stagedSvc, srcBytes, 0o755)
		}
	}
}

func psSingleQuote(s string) string {
	return strings.ReplaceAll(s, "'", "''")
}

func createShortcuts(destDir, newExe, iconPath string) {
	script := fmt.Sprintf(
		"$ws = New-Object -ComObject WScript.Shell; "+
			"$d = [Environment]::GetFolderPath('Desktop'); "+
			"$p = [Environment]::GetFolderPath('Programs'); "+
			"foreach ($dst in @((Join-Path $d 'RemoteDeck.lnk'), (Join-Path $p 'RemoteDeck.lnk'))) { "+
			"$s = $ws.CreateShortcut($dst); "+
			"$s.TargetPath = '%s'; "+
			"$s.WorkingDirectory = '%s'; "+
			"$s.IconLocation = '%s,0'; "+
			"$s.Description = 'RemoteDeck 远程桌面'; "+
			"$s.Save() }",
		psSingleQuote(newExe),
		psSingleQuote(destDir),
		psSingleQuote(iconPath),
	)
	_ = runHidden("powershell.exe", "-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", script)
}

var (
	advapi32            = syscall.NewLazyDLL("advapi32.dll")
	procRegCreateKeyExW = advapi32.NewProc("RegCreateKeyExW")
	procRegSetValueExW  = advapi32.NewProc("RegSetValueExW")
	procRegCloseKey     = advapi32.NewProc("RegCloseKey")
)

const (
	hkeyCurrentUser = uintptr(0x80000001)
	regSz           = 1
	regDword        = 4
	keyWrite        = 0x20006
)

func setRegStr(hKey syscall.Handle, name, val string) {
	nPtr, _ := syscall.UTF16PtrFromString(name)
	vU16, _ := syscall.UTF16FromString(val)
	_, _, _ = procRegSetValueExW.Call(
		uintptr(hKey),
		uintptr(unsafe.Pointer(nPtr)),
		0,
		regSz,
		uintptr(unsafe.Pointer(&vU16[0])),
		uintptr(len(vU16)*2),
	)
}

func setRegDword(hKey syscall.Handle, name string, val uint32) {
	nPtr, _ := syscall.UTF16PtrFromString(name)
	_, _, _ = procRegSetValueExW.Call(
		uintptr(hKey),
		uintptr(unsafe.Pointer(nPtr)),
		0,
		regDword,
		uintptr(unsafe.Pointer(&val)),
		4,
	)
}

func registerUninstallEntry(destDir, version, iconPath string) {
	subKey, _ := syscall.UTF16PtrFromString(`Software\Microsoft\Windows\CurrentVersion\Uninstall\RemoteDeck`)
	var hKey syscall.Handle
	ret, _, _ := procRegCreateKeyExW.Call(
		hkeyCurrentUser,
		uintptr(unsafe.Pointer(subKey)),
		0,
		0,
		0,
		keyWrite,
		0,
		uintptr(unsafe.Pointer(&hKey)),
		0,
	)
	if ret != 0 {
		return
	}
	defer procRegCloseKey.Call(uintptr(hKey))

	setRegStr(hKey, "DisplayName", "RemoteDeck")
	setRegStr(hKey, "DisplayVersion", version)
	setRegStr(hKey, "Publisher", "RemoteDeck")
	setRegStr(hKey, "DisplayIcon", iconPath+",0")
	setRegStr(hKey, "InstallLocation", destDir)
	setRegStr(hKey, "UninstallString", `"`+filepath.Join(destDir, "卸载.cmd")+`"`)
	setRegDword(hKey, "NoModify", 1)
	setRegDword(hKey, "NoRepair", 1)
}

func runInstall(opts installOpts, onProgress func(pct int, msg string)) error {
	report := func(pct int, msg string) {
		if onProgress != nil {
			onProgress(pct, msg)
		}
	}

	report(2, "正在准备安装 RemoteDeck "+installerVersion+"...")
	if opts.WaitPid > 0 {
		waitForPidExit(opts.WaitPid)
	}

	exePath, err := os.Executable()
	if err != nil {
		return fmt.Errorf("无法定位安装程序路径: %w", err)
	}

	destDir := opts.Dest
	if destDir == "" {
		localApp := os.Getenv("LOCALAPPDATA")
		if localApp == "" {
			return errors.New("环境变量 LOCALAPPDATA 未设置")
		}
		destDir = filepath.Join(localApp, "Programs", "RemoteDeck-"+installerVersion)
	}

	if err := os.MkdirAll(filepath.Dir(destDir), 0o755); err != nil {
		return err
	}

	stageDir := fmt.Sprintf("%s.staging-%d", destDir, os.Getpid())
	_ = os.RemoveAll(stageDir)
	cleanupStage := true
	defer func() {
		if cleanupStage {
			_ = os.RemoveAll(stageDir)
		}
	}()

	report(5, "正在解压程序文件...")
	reportExtract := func(done, total int) {
		if total <= 0 {
			total = 1
		}
		pct := 5 + (done*75)/total
		if pct > 80 {
			pct = 80
		}
		pct100 := (done * 100) / total
		if pct100 > 100 {
			pct100 = 100
		}
		report(pct, fmt.Sprintf("正在解压程序文件 (%d%%)...", pct100))
	}

	if zstFile, zstOff, zstLen, zstFiles, ok, zstErr := openAppendedTarZst(exePath); ok {
		defer zstFile.Close()
		err = extractPayloadFromTarZst(io.NewSectionReader(zstFile, zstOff, zstLen), zstFiles, stageDir, reportExtract)
		if err != nil {
			return fmt.Errorf("解压安装包失败: %w", err)
		}
	} else if zstErr != nil {
		return fmt.Errorf("读取内嵌安装包数据失败: %w", zstErr)
	} else {
		zr, archiveFile, err := openAppendedZip(exePath)
		if err != nil {
			return fmt.Errorf("未找到内嵌安装包数据 (%w)", err)
		}
		defer archiveFile.Close()
		err = extractPayloadFromZip(zr, stageDir, reportExtract)
		if err != nil {
			return fmt.Errorf("解压安装包失败: %w", err)
		}
	}

	stagedExe := filepath.Join(stageDir, "RemoteDeck.exe")
	if _, err := os.Stat(stagedExe); err != nil {
		return errors.New("安装包内缺少 RemoteDeck.exe")
	}

	if !opts.CustomDest {
		report(83, "正在停止旧版本进程...")
		_ = runHidden("taskkill", "/IM", "RemoteDeck.exe", "/F")
		_ = runHidden("taskkill", "/IM", "remote-native.exe", "/F")
		time.Sleep(300 * time.Millisecond)
	}

	report(88, "正在安装到目标目录...")
	if !retireExistingDir(destDir) {
		if opts.CustomDest {
			return errors.New("目标目录正被正在运行的 RemoteDeck 占用（可能是管理员权限实例），请先退出托盘中的 RemoteDeck 后重试")
		}
		destDir = pickFallbackDestDir(destDir)
		writeInstallerLog("Primary destDir locked; using fallback dir " + destDir)
	}
	if err := os.Rename(stageDir, destDir); err != nil {
		return fmt.Errorf("写入安装目录失败: %w", err)
	}
	cleanupStage = false

	newExe := filepath.Join(destDir, "RemoteDeck.exe")
	iconPath := filepath.Join(destDir, "resources", "app", "apps", "desktop", "assets", "remotedeck.ico")
	if _, err := os.Stat(iconPath); err != nil {
		iconPath = newExe
	}

	if !opts.CustomDest {
		report(92, "正在更新快捷方式与系统配置...")
		updateGuardianConfig(destDir)
		createShortcuts(destDir, newExe, iconPath)
		registerUninstallEntry(destDir, installerVersion, iconPath)
	}

	if !opts.NoLaunch {
		report(98, "正在启动 RemoteDeck...")
		cmd := exec.Command(newExe)
		cmd.Dir = destDir
		if err := cmd.Start(); err != nil {
			return fmt.Errorf("安装已完成，但启动程序失败: %w", err)
		}
	}

	report(100, "安装完成")
	writeInstallerLog(fmt.Sprintf("Installed RemoteDeck v%s to %s (silent=%v)", installerVersion, destDir, opts.Silent))
	return nil
}

// --- Win32 Minimal Progress Dialog (shown in non-silent mode) ---

var (
	kernel32                 = syscall.NewLazyDLL("kernel32.dll")
	user32                   = syscall.NewLazyDLL("user32.dll")
	gdi32                    = syscall.NewLazyDLL("gdi32.dll")
	comctl32                 = syscall.NewLazyDLL("comctl32.dll")
	procGetModuleHandleW     = kernel32.NewProc("GetModuleHandleW")
	procRegisterClassExW     = user32.NewProc("RegisterClassExW")
	procCreateWindowExW      = user32.NewProc("CreateWindowExW")
	procDefWindowProcW       = user32.NewProc("DefWindowProcW")
	procGetMessageW          = user32.NewProc("GetMessageW")
	procTranslateMessage     = user32.NewProc("TranslateMessage")
	procDispatchMessageW     = user32.NewProc("DispatchMessageW")
	procPostMessageW         = user32.NewProc("PostMessageW")
	procSendMessageW         = user32.NewProc("SendMessageW")
	procPostQuitMessage      = user32.NewProc("PostQuitMessage")
	procDestroyWindow        = user32.NewProc("DestroyWindow")
	procSetWindowTextW       = user32.NewProc("SetWindowTextW")
	procLoadIconW            = user32.NewProc("LoadIconW")
	procLoadCursorW          = user32.NewProc("LoadCursorW")
	procGetSystemMetrics     = user32.NewProc("GetSystemMetrics")
	procMessageBoxW          = user32.NewProc("MessageBoxW")
	procGetDC                = user32.NewProc("GetDC")
	procReleaseDC            = user32.NewProc("ReleaseDC")
	procGetDeviceCaps        = gdi32.NewProc("GetDeviceCaps")
	procCreateFontW          = gdi32.NewProc("CreateFontW")
	procDeleteObject         = gdi32.NewProc("DeleteObject")
	procInitCommonControlsEx = comctl32.NewProc("InitCommonControlsEx")
)

const (
	wmDestroy     = 0x0002
	wmClose       = 0x0010
	wmSetFont     = 0x0030
	wmAppProgress = 0x8001
	wmAppDone     = 0x8002
	pbmSetRange32 = 0x0406
	pbmSetPos     = 0x0402
)

type wndClassExW struct {
	cbSize        uint32
	style         uint32
	lpfnWndProc   uintptr
	cbClsExtra    int32
	cbWndExtra    int32
	hInstance     uintptr
	hIcon         uintptr
	hCursor       uintptr
	hbrBackground uintptr
	lpszMenuName  *uint16
	lpszClassName *uint16
	hIconSm       uintptr
}

type point struct{ x, y int32 }

type msgStruct struct {
	hwnd    uintptr
	message uint32
	wParam  uintptr
	lParam  uintptr
	time    uint32
	pt      point
}

type initCommonControlsEx struct {
	dwSize uint32
	dwICC  uint32
}

func showErrorDialog(title, text string) {
	tPtr, _ := syscall.UTF16PtrFromString(title)
	mPtr, _ := syscall.UTF16PtrFromString(text)
	_, _, _ = procMessageBoxW.Call(0, uintptr(unsafe.Pointer(mPtr)), uintptr(unsafe.Pointer(tPtr)), 0x00000010)
}

func runWithProgressUI(opts installOpts) error {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()

	icc := initCommonControlsEx{dwSize: 8, dwICC: 0x00000020}
	_, _, _ = procInitCommonControlsEx.Call(uintptr(unsafe.Pointer(&icc)))

	hInst, _, _ := procGetModuleHandleW.Call(0)
	hIcon, _, _ := procLoadIconW.Call(hInst, 1)
	if hIcon == 0 {
		hIcon, _, _ = procLoadIconW.Call(0, 32512)
	}
	hCursor, _, _ := procLoadCursorW.Call(0, 32512)

	hdc, _, _ := procGetDC.Call(0)
	dpi := int32(96)
	if hdc != 0 {
		if d, _, _ := procGetDeviceCaps.Call(hdc, 88); d >= 96 {
			dpi = int32(d)
		}
		_, _, _ = procReleaseDC.Call(0, hdc)
	}
	scale := func(px int32) uintptr {
		return uintptr((px*dpi + 48) / 96)
	}

	var (
		mu         sync.Mutex
		latestPct  int
		latestText = "正在准备安装..."
		finished   bool
		installErr error
		hwndMain   uintptr
		hwndStatus uintptr
		hwndProg   uintptr
	)

	clsName, _ := syscall.UTF16PtrFromString("RemoteDeckInstallerWnd")
	wndProc := syscall.NewCallback(func(hwnd, msg, wParam, lParam uintptr) uintptr {
		switch msg {
		case wmAppProgress:
			mu.Lock()
			pct := latestPct
			txt := latestText
			mu.Unlock()
			if hwndStatus != 0 {
				tPtr, _ := syscall.UTF16PtrFromString(txt)
				_, _, _ = procSetWindowTextW.Call(hwndStatus, uintptr(unsafe.Pointer(tPtr)))
			}
			if hwndProg != 0 {
				_, _, _ = procSendMessageW.Call(hwndProg, pbmSetPos, uintptr(pct), 0)
			}
			return 0
		case wmAppDone:
			mu.Lock()
			finished = true
			mu.Unlock()
			_, _, _ = procDestroyWindow.Call(hwnd)
			return 0
		case wmClose:
			mu.Lock()
			done := finished
			mu.Unlock()
			if done {
				_, _, _ = procDestroyWindow.Call(hwnd)
			}
			return 0
		case wmDestroy:
			_, _, _ = procPostQuitMessage.Call(0)
			return 0
		}
		ret, _, _ := procDefWindowProcW.Call(hwnd, msg, wParam, lParam)
		return ret
	})

	wc := wndClassExW{
		cbSize:        uint32(unsafe.Sizeof(wndClassExW{})),
		lpfnWndProc:   wndProc,
		hInstance:     hInst,
		hIcon:         hIcon,
		hIconSm:       hIcon,
		hCursor:       hCursor,
		hbrBackground: 16, // COLOR_BTNFACE + 1
		lpszClassName: clsName,
	}
	_, _, _ = procRegisterClassExW.Call(uintptr(unsafe.Pointer(&wc)))

	winW := scale(420)
	winH := scale(152)
	screenW, _, _ := procGetSystemMetrics.Call(0)
	screenH, _, _ := procGetSystemMetrics.Call(1)
	x := uintptr(0)
	y := uintptr(0)
	if screenW > winW {
		x = (screenW - winW) / 2
	}
	if screenH > winH {
		y = (screenH - winH) / 2
	}

	titlePtr, _ := syscall.UTF16PtrFromString("RemoteDeck " + installerVersion + " 安装")
	hwndMain, _, _ = procCreateWindowExW.Call(
		0,
		uintptr(unsafe.Pointer(clsName)),
		uintptr(unsafe.Pointer(titlePtr)),
		0x10C80000, // WS_OVERLAPPED | WS_CAPTION | WS_SYSMENU | WS_VISIBLE
		x, y, winW, winH,
		0, 0, hInst, 0,
	)
	if hwndMain == 0 {
		return runInstall(opts, nil)
	}

	staticCls, _ := syscall.UTF16PtrFromString("STATIC")
	progCls, _ := syscall.UTF16PtrFromString("msctls_progress32")
	initTxtPtr, _ := syscall.UTF16PtrFromString(latestText)
	subTxtPtr, _ := syscall.UTF16PtrFromString("安装完成后将自动为您打开 RemoteDeck")
	emptyPtr, _ := syscall.UTF16PtrFromString("")

	hwndStatus, _, _ = procCreateWindowExW.Call(
		0,
		uintptr(unsafe.Pointer(staticCls)),
		uintptr(unsafe.Pointer(initTxtPtr)),
		0x50000000, // WS_CHILD | WS_VISIBLE
		scale(22), scale(22), scale(360), scale(22),
		hwndMain, 101, hInst, 0,
	)
	hwndProg, _, _ = procCreateWindowExW.Call(
		0,
		uintptr(unsafe.Pointer(progCls)),
		uintptr(unsafe.Pointer(emptyPtr)),
		0x50000001, // WS_CHILD | WS_VISIBLE | PBS_SMOOTH
		scale(22), scale(52), scale(360), scale(20),
		hwndMain, 102, hInst, 0,
	)
	hwndSub, _, _ := procCreateWindowExW.Call(
		0,
		uintptr(unsafe.Pointer(staticCls)),
		uintptr(unsafe.Pointer(subTxtPtr)),
		0x50000000,
		scale(22), scale(84), scale(360), scale(18),
		hwndMain, 103, hInst, 0,
	)

	_, _, _ = procSendMessageW.Call(hwndProg, pbmSetRange32, 0, 100)

	fontFace, _ := syscall.UTF16PtrFromString("Microsoft YaHei UI")
	hFont, _, _ := procCreateFontW.Call(
		uintptr(int32(-((14*dpi + 48) / 96))),
		0, 0, 0, 400, 0, 0, 0, 1, 0, 0, 5, 0,
		uintptr(unsafe.Pointer(fontFace)),
	)
	if hFont != 0 {
		defer procDeleteObject.Call(hFont)
		_, _, _ = procSendMessageW.Call(hwndStatus, wmSetFont, hFont, 1)
		_, _, _ = procSendMessageW.Call(hwndSub, wmSetFont, hFont, 1)
	}

	go func() {
		err := runInstall(opts, func(pct int, msg string) {
			mu.Lock()
			latestPct = pct
			latestText = msg
			mu.Unlock()
			_, _, _ = procPostMessageW.Call(hwndMain, wmAppProgress, 0, 0)
		})
		mu.Lock()
		installErr = err
		mu.Unlock()
		_, _, _ = procPostMessageW.Call(hwndMain, wmAppDone, 0, 0)
	}()

	var m msgStruct
	for {
		ret, _, _ := procGetMessageW.Call(uintptr(unsafe.Pointer(&m)), 0, 0, 0)
		if int32(ret) <= 0 {
			break
		}
		_, _, _ = procTranslateMessage.Call(uintptr(unsafe.Pointer(&m)))
		_, _, _ = procDispatchMessageW.Call(uintptr(unsafe.Pointer(&m)))
	}

	mu.Lock()
	err := installErr
	mu.Unlock()
	return err
}

func main() {
	opts := parseInstallerArgs(os.Args[1:])
	var err error
	if opts.Silent {
		err = runInstall(opts, nil)
	} else {
		err = runWithProgressUI(opts)
	}
	if err != nil {
		writeInstallerLog("ERROR: " + err.Error())
		if !opts.Silent {
			showErrorDialog("RemoteDeck 安装失败", err.Error())
		}
		os.Exit(1)
	}
}
