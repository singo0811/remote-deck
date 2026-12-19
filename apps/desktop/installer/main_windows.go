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
	"io/fs"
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
	Silent         bool
	NoLaunch       bool
	WaitPid        int
	Dest           string
	ExtractOnly    bool
	UserChosenDest bool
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
			opts.ExtractOnly = opts.Dest != ""
		case strings.HasPrefix(low, "--dest="):
			opts.Dest = strings.TrimSpace(raw[len("--dest="):])
			opts.ExtractOnly = opts.Dest != ""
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

func buildAsyncRemoveCmd(dir string) *exec.Cmd {
	cmd := exec.Command("cmd.exe")
	cmd.Env = append(os.Environ(), "RD_RM_DIR="+dir)
	cmd.SysProcAttr = &syscall.SysProcAttr{
		HideWindow:    true,
		CreationFlags: 0x08000000,
		CmdLine:       `cmd.exe /c "ping 127.0.0.1 -n 3 >nul & rd /s /q "%RD_RM_DIR%" >nul 2>&1 & if exist "%RD_RM_DIR%" (ping 127.0.0.1 -n 6 >nul & rd /s /q "%RD_RM_DIR%" >nul 2>&1)"`,
	}
	return cmd
}

func scheduleAsyncRemoveDir(dir string) {
	if strings.TrimSpace(dir) == "" {
		return
	}
	cmd := buildAsyncRemoveCmd(dir)
	_ = cmd.Start()
}

func isUnsafeOverwriteDir(dir string) bool {
	info, err := os.Stat(dir)
	if err != nil || !info.IsDir() {
		return false
	}
	if _, err := os.Stat(filepath.Join(dir, "RemoteDeck.exe")); err == nil {
		return false
	}
	if _, err := os.Stat(filepath.Join(dir, "resources", "app")); err == nil {
		return false
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return false
	}
	return len(entries) > 0
}

func retireExistingDir(destDir string) bool {
	if _, err := os.Stat(destDir); os.IsNotExist(err) {
		return true
	}
	for attempt := 0; attempt < 5; attempt++ {
		retired := fmt.Sprintf("%s.old-%d", destDir, time.Now().UnixMilli())
		if err := os.Rename(destDir, retired); err == nil {
			scheduleAsyncRemoveDir(retired)
			return true
		}
		time.Sleep(200 * time.Millisecond)
	}
	// Never run os.RemoveAll on a locked directory, which would partially corrupt a running install.
	return false
}

func renameDirWithRetry(src, dst string, attempts int, baseDelay time.Duration, onRetry func(attempt int)) error {
	if attempts < 1 {
		attempts = 1
	}
	if baseDelay <= 0 {
		baseDelay = 100 * time.Millisecond
	}
	var lastErr error
	for attempt := 1; attempt <= attempts; attempt++ {
		if attempt > 1 {
			if onRetry != nil {
				onRetry(attempt)
			}
			delay := baseDelay * time.Duration(attempt-1)
			if delay > 500*time.Millisecond {
				delay = 500 * time.Millisecond
			}
			time.Sleep(delay)
		}
		lastErr = os.Rename(src, dst)
		if lastErr == nil {
			return nil
		}
	}
	return lastErr
}

func copyFileWithRetry(src, dst string, mode os.FileMode) error {
	if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
		return err
	}
	var lastErr error
	for attempt := 1; attempt <= 6; attempt++ {
		if attempt > 1 {
			delay := 100 * time.Millisecond * time.Duration(attempt-1)
			if delay > 400*time.Millisecond {
				delay = 400 * time.Millisecond
			}
			time.Sleep(delay)
		}
		in, err := os.Open(src)
		if err != nil {
			lastErr = err
			continue
		}
		lastErr = writeStreamToFile(dst, mode, in)
		_ = in.Close()
		if lastErr == nil {
			return nil
		}
	}
	return lastErr
}

func copyDirWithRetry(srcDir, dstDir string) error {
	if err := os.MkdirAll(dstDir, 0o755); err != nil {
		return err
	}
	return filepath.WalkDir(srcDir, func(path string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		rel, err := filepath.Rel(srcDir, path)
		if err != nil {
			return err
		}
		if rel == "." {
			return nil
		}
		target := filepath.Join(dstDir, rel)
		if d.IsDir() {
			return os.MkdirAll(target, 0o755)
		}
		return copyFileWithRetry(path, target, fileModeForTarget(target))
	})
}

func commitStageDir(
	stageDir, destDir string,
	extractOnly bool,
	renameAttempts int,
	retryDelay time.Duration,
	report func(pct int, msg string),
) (string, bool, error) {
	notify := func(pct int, msg string) {
		if report != nil {
			report(pct, msg)
		}
	}

	renameErr := renameDirWithRetry(stageDir, destDir, renameAttempts, retryDelay, func(attempt int) {
		if attempt == 2 {
			notify(89, "正在等待系统安全扫描完成...")
		}
	})
	if renameErr == nil {
		return destDir, false, nil
	}

	writeInstallerLog("Direct stage rename failed (" + renameErr.Error() + "); falling back to file copy into " + destDir)
	notify(90, "目录重命名受限，正在安全写入安装目录...")

	copyErr := copyDirWithRetry(stageDir, destDir)
	if copyErr == nil {
		if _, statErr := os.Stat(filepath.Join(destDir, "RemoteDeck.exe")); statErr == nil {
			scheduleAsyncRemoveDir(stageDir)
			return destDir, false, nil
		} else {
			copyErr = statErr
		}
	}

	lastErr := copyErr
	if !extractOnly {
		altDir := pickFallbackDestDir(destDir)
		writeInstallerLog("Primary dest copy failed (" + copyErr.Error() + "); falling back to alternate dir " + altDir)
		if altRenameErr := renameDirWithRetry(stageDir, altDir, 4, retryDelay, nil); altRenameErr == nil {
			return altDir, false, nil
		}
		altCopyErr := copyDirWithRetry(stageDir, altDir)
		if altCopyErr == nil {
			if _, statErr := os.Stat(filepath.Join(altDir, "RemoteDeck.exe")); statErr == nil {
				scheduleAsyncRemoveDir(stageDir)
				return altDir, false, nil
			} else {
				altCopyErr = statErr
			}
		}
		lastErr = altCopyErr
	}

	return "", true, fmt.Errorf(
		"写入安装目录失败，可能被安全软件（Windows Defender / 360 / 火绒等）拦截或目录无写入权限。建议暂时放行或点击「浏览」改选其他目录（如 D:\\RemoteDeck）后重试。\n\n详细信息: %w",
		lastErr,
	)
}

func stripNumericFallbackSuffixes(baseDir string) string {
	dir := filepath.Dir(baseDir)
	name := filepath.Base(baseDir)
	for {
		idx := strings.LastIndexByte(name, '-')
		if idx <= 0 || idx == len(name)-1 {
			break
		}
		tail := name[idx+1:]
		allDigits := true
		for i := 0; i < len(tail); i++ {
			if tail[i] < '0' || tail[i] > '9' {
				allDigits = false
				break
			}
		}
		if !allDigits {
			break
		}
		name = name[:idx]
	}
	return filepath.Join(dir, name)
}

func pickFallbackDestDir(baseDir string) string {
	cleanBase := stripNumericFallbackSuffixes(baseDir)
	for i := 2; i <= 50; i++ {
		cand := fmt.Sprintf("%s-%d", cleanBase, i)
		if _, err := os.Stat(cand); os.IsNotExist(err) {
			return cand
		}
	}
	return fmt.Sprintf("%s-%d", cleanBase, time.Now().Unix())
}

func isUserLocalRemoteDeckPath(appPath string) bool {
	low := strings.ToLower(filepath.Clean(strings.TrimSpace(appPath)))
	return strings.Contains(low, `\appdata\local\programs\remotedeck`)
}

func isSystemBootConfig(doc map[string]any) bool {
	if doc == nil {
		return false
	}
	if appPath, _ := doc["appPath"].(string); strings.Contains(strings.ToLower(appPath), `\program files\`) {
		return true
	}
	if appPath, _ := doc["appPath"].(string); isUserLocalRemoteDeckPath(appPath) {
		return false
	}
	if sys, _ := doc["systemSession"].(bool); sys {
		return true
	}
	if argsRaw, ok := doc["args"].([]any); ok {
		for _, a := range argsRaw {
			if s, _ := a.(string); strings.EqualFold(s, "--secure-desktop") {
				return true
			}
		}
	}
	return false
}

func updateGuardianConfig(destDir string) {
	progData := os.Getenv("ProgramData")
	if progData == "" {
		progData = `C:\ProgramData`
	}
	dir := filepath.Join(progData, "RemoteDeck")
	serviceDir := filepath.Join(dir, "service")
	newExe := filepath.Join(destDir, "RemoteDeck.exe")
	isSys := false

	for _, cfgPath := range []string{filepath.Join(serviceDir, "svc-config.json"), filepath.Join(dir, "svc-config.json")} {
		if raw, err := os.ReadFile(cfgPath); err == nil {
			clean := bytes.TrimPrefix(raw, []byte{0xEF, 0xBB, 0xBF})
			var doc map[string]any
			if json.Unmarshal(clean, &doc) == nil && doc != nil {
				if isSystemBootConfig(doc) {
					isSys = true
				} else {
					doc["appPath"] = newExe
					if encoded, mErr := json.MarshalIndent(doc, "", "  "); mErr == nil {
						_ = os.WriteFile(cfgPath, append(encoded, '\n'), 0o644)
					}
				}
			}
		}
	}

	newSvc := filepath.Join(destDir, "resources", "app", "node_modules", "@remote-deck", "host-agent", "bin", "remote-deck-svc.exe")
	if srcBytes, err := os.ReadFile(newSvc); err == nil {
		for _, stagedSvc := range []string{filepath.Join(serviceDir, "remote-deck-svc.exe"), filepath.Join(dir, "remote-deck-svc.exe")} {
			if _, statErr := os.Stat(stagedSvc); statErr == nil {
				_ = os.WriteFile(stagedSvc, srcBytes, 0o755)
			}
		}
	}

	if isSys {
		pf := os.Getenv("ProgramFiles")
		if pf == "" {
			pf = `C:\Program Files`
		}
		pfDir := filepath.Join(pf, "RemoteDeck")
		if st, err := os.Stat(pfDir); err == nil && st.IsDir() && !strings.EqualFold(filepath.Clean(destDir), filepath.Clean(pfDir)) {
			_ = runHidden("robocopy", destDir, pfDir, "/MIR", "/NFL", "/NDL", "/NJH", "/NJS", "/NP")
		}
	}
	_ = runHidden("schtasks", "/Run", "/TN", "RemoteDeckBoot")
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
	_, _, _ = procSHChangeNotify.Call(0x08000000, 0x0000, 0, 0)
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

	destDir := normalizeInstallDir(opts.Dest)
	if destDir == "" {
		destDir = resolveDefaultInstallDir()
		if destDir == "" {
			return errors.New("无法确定默认安装目录（环境变量 LOCALAPPDATA 未设置）")
		}
	}
	if isUnsafeOverwriteDir(destDir) {
		return fmt.Errorf("所选安装目录非空，请选择空目录或末尾包含 \\RemoteDeck：%s", destDir)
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

	if !opts.ExtractOnly {
		report(83, "正在停止旧版本进程...")
		_ = runHidden("schtasks", "/End", "/TN", "RemoteDeckBoot")
		_ = runHidden("taskkill", "/IM", "remote-deck-svc.exe", "/T", "/F")
		_ = runHidden("taskkill", "/IM", "RemoteDeck.exe", "/T", "/F")
		_ = runHidden("taskkill", "/IM", "remote-native.exe", "/T", "/F")
		_ = runHidden("taskkill", "/IM", "remote-native-rs.exe", "/T", "/F")
		_ = runHidden("taskkill", "/IM", "remote-tsnet.exe", "/T", "/F")
		_ = runHidden("taskkill", "/IM", "cloudflared.exe", "/T", "/F")
		time.Sleep(500 * time.Millisecond)
	}

	report(88, "正在安装到目标目录...")
	if !retireExistingDir(destDir) {
		if opts.ExtractOnly {
			return errors.New("目标目录正被正在运行的 RemoteDeck 占用（可能是管理员权限实例），请先退出托盘中的 RemoteDeck 后重试")
		}
		destDir = pickFallbackDestDir(destDir)
		writeInstallerLog("Primary destDir locked; using fallback dir " + destDir)
	}
	finalDest, cleanupStageSync, err := commitStageDir(stageDir, destDir, opts.ExtractOnly, 14, 150*time.Millisecond, report)
	cleanupStage = cleanupStageSync
	if err != nil {
		return err
	}
	destDir = finalDest

	newExe := filepath.Join(destDir, "RemoteDeck.exe")
	iconPath := newExe

	if !opts.ExtractOnly {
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

// --- Install Path & Disk Helpers + Win32 Install Wizard ---

var errInstallCancelled = errors.New("install cancelled")

var (
	kernel32                 = syscall.NewLazyDLL("kernel32.dll")
	user32                   = syscall.NewLazyDLL("user32.dll")
	gdi32                    = syscall.NewLazyDLL("gdi32.dll")
	comctl32                 = syscall.NewLazyDLL("comctl32.dll")
	ole32                    = syscall.NewLazyDLL("ole32.dll")
	shell32                  = syscall.NewLazyDLL("shell32.dll")
	procGetModuleHandleW     = kernel32.NewProc("GetModuleHandleW")
	procGetDiskFreeSpaceExW  = kernel32.NewProc("GetDiskFreeSpaceExW")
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
	procGetWindowTextLengthW = user32.NewProc("GetWindowTextLengthW")
	procGetWindowTextW       = user32.NewProc("GetWindowTextW")
	procEnableWindow         = user32.NewProc("EnableWindow")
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
	procCoInitializeEx       = ole32.NewProc("CoInitializeEx")
	procCoUninitialize       = ole32.NewProc("CoUninitialize")
	procCoTaskMemFree        = ole32.NewProc("CoTaskMemFree")
	procSHBrowseForFolderW   = shell32.NewProc("SHBrowseForFolderW")
	procSHGetPathFromIDListW = shell32.NewProc("SHGetPathFromIDListW")
	procSHChangeNotify       = shell32.NewProc("SHChangeNotify")
)

const (
	wmDestroy     = 0x0002
	wmClose       = 0x0010
	wmSetFont     = 0x0030
	wmCommand     = 0x0111
	wmAppProgress = 0x8001
	wmAppDone     = 0x8002
	pbmSetRange32 = 0x0406
	pbmSetPos     = 0x0402
	enChange      = 0x0300

	ctrlStatusId  = 101
	ctrlProgId    = 102
	ctrlPathEdit  = 201
	ctrlBrowseBtn = 202
	ctrlInstall   = 203
	ctrlCancel    = 204
)

type browseInfoW struct {
	hwndOwner      uintptr
	pidlRoot       uintptr
	pszDisplayName *uint16
	lpszTitle      *uint16
	ulFlags        uint32
	lpfn           uintptr
	lParam         uintptr
	iImage         int32
}

func readSavedInstallLocation() string {
	subKey, _ := syscall.UTF16PtrFromString(`Software\Microsoft\Windows\CurrentVersion\Uninstall\RemoteDeck`)
	var hKey syscall.Handle
	if syscall.RegOpenKeyEx(syscall.HKEY_CURRENT_USER, subKey, 0, 0x0001, &hKey) != nil {
		return ""
	}
	defer syscall.RegCloseKey(hKey)

	valName, _ := syscall.UTF16PtrFromString("InstallLocation")
	var typ, n uint32
	if syscall.RegQueryValueEx(hKey, valName, nil, &typ, nil, &n) != nil || n < 2 || n > 4096 {
		return ""
	}
	buf := make([]uint16, (n+1)/2)
	if syscall.RegQueryValueEx(hKey, valName, nil, &typ, (*byte)(unsafe.Pointer(&buf[0])), &n) != nil {
		return ""
	}
	loc := strings.TrimSpace(syscall.UTF16ToString(buf))
	if loc == "" {
		return ""
	}
	tempClean := strings.ToLower(filepath.Clean(os.TempDir()))
	locClean := strings.ToLower(filepath.Clean(loc))
	if tempClean != "" && strings.HasPrefix(locClean, tempClean) {
		return ""
	}
	return loc
}

func normalizeInstallDir(raw string) string {
	s := strings.TrimSpace(raw)
	s = strings.Trim(s, `"'`)
	s = strings.TrimSpace(s)
	if s == "" {
		return ""
	}
	if len(s) == 2 && s[1] == ':' && ((s[0] >= 'a' && s[0] <= 'z') || (s[0] >= 'A' && s[0] <= 'Z')) {
		return strings.ToUpper(s[:1]) + `:\RemoteDeck`
	}
	clean := filepath.Clean(s)
	if filepath.Dir(clean) == clean {
		vol := filepath.VolumeName(clean)
		if vol != "" {
			return filepath.Join(strings.ToUpper(vol)+string(os.PathSeparator), "RemoteDeck")
		}
	}
	return clean
}

func appendAppDirIfNeeded(selected string) string {
	s := strings.TrimSpace(selected)
	if s == "" {
		return ""
	}
	clean := filepath.Clean(s)
	if filepath.Dir(clean) == clean || (len(clean) == 2 && clean[1] == ':') {
		return normalizeInstallDir(clean)
	}
	base := strings.ToLower(filepath.Base(clean))
	if base == "remotedeck" || strings.HasPrefix(base, "remotedeck-") {
		return clean
	}
	return filepath.Join(clean, "RemoteDeck")
}

func resolveDefaultInstallDir() string {
	if saved := normalizeInstallDir(readSavedInstallLocation()); saved != "" {
		return saved
	}
	localApp := os.Getenv("LOCALAPPDATA")
	if localApp == "" {
		return ""
	}
	return filepath.Join(localApp, "Programs", "RemoteDeck")
}

func formatDiskSpaceHint(dir string) string {
	clean := normalizeInstallDir(dir)
	if clean == "" {
		return `请输入有效的本地磁盘目录（如 D:\RemoteDeck）`
	}
	vol := filepath.VolumeName(clean)
	if len(vol) < 2 || vol[1] != ':' {
		return `请输入有效的本地磁盘目录（如 D:\RemoteDeck）`
	}
	root := strings.ToUpper(vol) + `\`
	rootPtr, _ := syscall.UTF16PtrFromString(root)
	var freeAvail, totalBytes, totalFree uint64
	ret, _, _ := procGetDiskFreeSpaceExW.Call(
		uintptr(unsafe.Pointer(rootPtr)),
		uintptr(unsafe.Pointer(&freeAvail)),
		uintptr(unsafe.Pointer(&totalBytes)),
		uintptr(unsafe.Pointer(&totalFree)),
	)
	if ret == 0 {
		return fmt.Sprintf("目标磁盘 %s 不可用，请重新选择目录", strings.ToUpper(vol))
	}
	gb := float64(freeAvail) / (1024 * 1024 * 1024)
	if gb >= 1 {
		return fmt.Sprintf("目标磁盘 %s 可用空间 %.1f GB（所需约 350 MB）", strings.ToUpper(vol), gb)
	}
	mb := float64(freeAvail) / (1024 * 1024)
	return fmt.Sprintf("目标磁盘 %s 可用空间 %.0f MB（所需约 350 MB）", strings.ToUpper(vol), mb)
}

func getWindowTextString(hwnd uintptr) string {
	n, _, _ := procGetWindowTextLengthW.Call(hwnd)
	if n == 0 {
		return ""
	}
	buf := make([]uint16, n+1)
	_, _, _ = procGetWindowTextW.Call(hwnd, uintptr(unsafe.Pointer(&buf[0])), uintptr(n+1))
	return syscall.UTF16ToString(buf)
}

func setWindowTextString(hwnd uintptr, text string) {
	ptr, _ := syscall.UTF16PtrFromString(text)
	_, _, _ = procSetWindowTextW.Call(hwnd, uintptr(unsafe.Pointer(ptr)))
}

func browseForFolder(owner uintptr, title string) string {
	dispBuf := make([]uint16, 260)
	titlePtr, _ := syscall.UTF16PtrFromString(title)
	bi := browseInfoW{
		hwndOwner:      owner,
		pszDisplayName: &dispBuf[0],
		lpszTitle:      titlePtr,
		ulFlags:        0x0041, // BIF_RETURNONLYFSDIRS | BIF_NEWDIALOGSTYLE
	}
	pidl, _, _ := procSHBrowseForFolderW.Call(uintptr(unsafe.Pointer(&bi)))
	if pidl == 0 {
		return ""
	}
	defer procCoTaskMemFree.Call(pidl)

	pathBuf := make([]uint16, 260)
	ok, _, _ := procSHGetPathFromIDListW.Call(pidl, uintptr(unsafe.Pointer(&pathBuf[0])))
	if ok == 0 {
		return ""
	}
	return strings.TrimSpace(syscall.UTF16ToString(pathBuf))
}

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

	hr, _, _ := procCoInitializeEx.Call(0, 0x2) // COINIT_APARTMENTTHREADED
	if hr == 0 || hr == 1 {
		defer procCoUninitialize.Call()
	}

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

	initialDir := normalizeInstallDir(opts.Dest)
	if initialDir == "" {
		initialDir = resolveDefaultInstallDir()
	}

	var (
		mu          sync.Mutex
		latestPct   int
		latestText  = formatDiskSpaceHint(initialDir)
		installing  bool
		finished    bool
		cancelled   bool
		installErr  error
		hwndMain    uintptr
		hwndStatus  uintptr
		hwndProg    uintptr
		hwndEdit    uintptr
		hwndBrowse  uintptr
		hwndInstall uintptr
		hwndCancel  uintptr
	)

	startWorker := func(chosenDir string) {
		runOpts := opts
		runOpts.Dest = chosenDir
		runOpts.ExtractOnly = false
		runOpts.UserChosenDest = true
		go func() {
			err := runInstall(runOpts, func(pct int, msg string) {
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
	}

	clsName, _ := syscall.UTF16PtrFromString("RemoteDeckInstallerWnd")
	wndProc := syscall.NewCallback(func(hwnd, msg, wParam, lParam uintptr) uintptr {
		switch msg {
		case wmCommand:
			ctrlID := int(wParam & 0xFFFF)
			notify := int((wParam >> 16) & 0xFFFF)
			switch {
			case ctrlID == ctrlPathEdit && notify == enChange:
				mu.Lock()
				busy := installing
				mu.Unlock()
				if !busy && hwndEdit != 0 && hwndStatus != 0 {
					setWindowTextString(hwndStatus, formatDiskSpaceHint(getWindowTextString(hwndEdit)))
				}
				return 0
			case ctrlID == ctrlBrowseBtn:
				mu.Lock()
				busy := installing
				mu.Unlock()
				if !busy {
					if picked := browseForFolder(hwnd, "请选择 RemoteDeck 安装目录"); picked != "" {
						nextDir := appendAppDirIfNeeded(picked)
						setWindowTextString(hwndEdit, nextDir)
						setWindowTextString(hwndStatus, formatDiskSpaceHint(nextDir))
					}
				}
				return 0
			case ctrlID == ctrlInstall:
				mu.Lock()
				busy := installing
				mu.Unlock()
				if busy {
					return 0
				}
				chosen := normalizeInstallDir(getWindowTextString(hwndEdit))
				vol := filepath.VolumeName(chosen)
				if chosen == "" || !filepath.IsAbs(chosen) || len(vol) < 2 || vol[1] != ':' {
					showErrorDialog("安装目录无效", `请输入或选择有效的本地磁盘路径，例如 D:\RemoteDeck`)
					return 0
				}
				if isUnsafeOverwriteDir(chosen) {
					showErrorDialog("所选目录非空", `该文件夹已包含其他文件。请选择空文件夹或在路径末尾加上 \RemoteDeck`)
					return 0
				}
				setWindowTextString(hwndEdit, chosen)
				mu.Lock()
				installing = true
				mu.Unlock()
				_, _, _ = procEnableWindow.Call(hwndEdit, 0)
				_, _, _ = procEnableWindow.Call(hwndBrowse, 0)
				_, _, _ = procEnableWindow.Call(hwndInstall, 0)
				_, _, _ = procEnableWindow.Call(hwndCancel, 0)
				setWindowTextString(hwndStatus, "正在准备安装...")
				startWorker(chosen)
				return 0
			case ctrlID == ctrlCancel:
				mu.Lock()
				busy := installing
				if !busy {
					cancelled = true
				}
				mu.Unlock()
				if !busy {
					_, _, _ = procDestroyWindow.Call(hwnd)
				}
				return 0
			}
		case wmAppProgress:
			mu.Lock()
			pct := latestPct
			txt := latestText
			mu.Unlock()
			if hwndStatus != 0 {
				setWindowTextString(hwndStatus, txt)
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
			busy := installing
			done := finished
			if !busy {
				cancelled = true
			}
			mu.Unlock()
			if !busy || done {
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

	winW := scale(492)
	winH := scale(246)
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
	editCls, _ := syscall.UTF16PtrFromString("EDIT")
	btnCls, _ := syscall.UTF16PtrFromString("BUTTON")
	progCls, _ := syscall.UTF16PtrFromString("msctls_progress32")

	hdrPtr, _ := syscall.UTF16PtrFromString("RemoteDeck " + installerVersion + " 安装程序")
	lblPtr, _ := syscall.UTF16PtrFromString(`安装位置（可选择任意磁盘，如 D:\RemoteDeck）：`)
	initPathPtr, _ := syscall.UTF16PtrFromString(initialDir)
	browsePtr, _ := syscall.UTF16PtrFromString("浏览...")
	initStatusPtr, _ := syscall.UTF16PtrFromString(latestText)
	emptyPtr, _ := syscall.UTF16PtrFromString("")
	installPtr, _ := syscall.UTF16PtrFromString("立即安装")
	cancelPtr, _ := syscall.UTF16PtrFromString("取消")

	hwndHeader, _, _ := procCreateWindowExW.Call(
		0, uintptr(unsafe.Pointer(staticCls)), uintptr(unsafe.Pointer(hdrPtr)),
		0x50000000, scale(22), scale(16), scale(432), scale(24), hwndMain, 100, hInst, 0,
	)
	hwndLabel, _, _ := procCreateWindowExW.Call(
		0, uintptr(unsafe.Pointer(staticCls)), uintptr(unsafe.Pointer(lblPtr)),
		0x50000000, scale(22), scale(46), scale(432), scale(18), hwndMain, 104, hInst, 0,
	)
	hwndEdit, _, _ = procCreateWindowExW.Call(
		0x00000200, // WS_EX_CLIENTEDGE
		uintptr(unsafe.Pointer(editCls)), uintptr(unsafe.Pointer(initPathPtr)),
		0x50010080, // WS_CHILD | WS_VISIBLE | WS_TABSTOP | ES_AUTOHSCROLL
		scale(22), scale(68), scale(346), scale(26), hwndMain, ctrlPathEdit, hInst, 0,
	)
	hwndBrowse, _, _ = procCreateWindowExW.Call(
		0, uintptr(unsafe.Pointer(btnCls)), uintptr(unsafe.Pointer(browsePtr)),
		0x50010000, scale(376), scale(67), scale(78), scale(28), hwndMain, ctrlBrowseBtn, hInst, 0,
	)
	hwndStatus, _, _ = procCreateWindowExW.Call(
		0, uintptr(unsafe.Pointer(staticCls)), uintptr(unsafe.Pointer(initStatusPtr)),
		0x50000000, scale(22), scale(104), scale(432), scale(20), hwndMain, ctrlStatusId, hInst, 0,
	)
	hwndProg, _, _ = procCreateWindowExW.Call(
		0, uintptr(unsafe.Pointer(progCls)), uintptr(unsafe.Pointer(emptyPtr)),
		0x50000001, scale(22), scale(128), scale(432), scale(18), hwndMain, ctrlProgId, hInst, 0,
	)
	hwndInstall, _, _ = procCreateWindowExW.Call(
		0, uintptr(unsafe.Pointer(btnCls)), uintptr(unsafe.Pointer(installPtr)),
		0x50010001, // BS_DEFPUSHBUTTON
		scale(268), scale(158), scale(96), scale(30), hwndMain, ctrlInstall, hInst, 0,
	)
	hwndCancel, _, _ = procCreateWindowExW.Call(
		0, uintptr(unsafe.Pointer(btnCls)), uintptr(unsafe.Pointer(cancelPtr)),
		0x50010000, scale(372), scale(158), scale(82), scale(30), hwndMain, ctrlCancel, hInst, 0,
	)

	_, _, _ = procSendMessageW.Call(hwndProg, pbmSetRange32, 0, 100)

	fontFace, _ := syscall.UTF16PtrFromString("Microsoft YaHei UI")
	hFontTitle, _, _ := procCreateFontW.Call(
		uintptr(int32(-((16*dpi + 48) / 96))),
		0, 0, 0, 600, 0, 0, 0, 1, 0, 0, 5, 0,
		uintptr(unsafe.Pointer(fontFace)),
	)
	hFont, _, _ := procCreateFontW.Call(
		uintptr(int32(-((13*dpi + 48) / 96))),
		0, 0, 0, 400, 0, 0, 0, 1, 0, 0, 5, 0,
		uintptr(unsafe.Pointer(fontFace)),
	)
	if hFontTitle != 0 {
		defer procDeleteObject.Call(hFontTitle)
		_, _, _ = procSendMessageW.Call(hwndHeader, wmSetFont, hFontTitle, 1)
	}
	if hFont != 0 {
		defer procDeleteObject.Call(hFont)
		for _, h := range []uintptr{hwndLabel, hwndEdit, hwndBrowse, hwndStatus, hwndInstall, hwndCancel} {
			if h != 0 {
				_, _, _ = procSendMessageW.Call(h, wmSetFont, hFont, 1)
			}
		}
	}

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
	wasCancelled := cancelled
	err := installErr
	mu.Unlock()
	if wasCancelled {
		return errInstallCancelled
	}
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
	if errors.Is(err, errInstallCancelled) {
		os.Exit(0)
	}
	if err != nil {
		writeInstallerLog("ERROR: " + err.Error())
		if !opts.Silent {
			showErrorDialog("RemoteDeck 安装失败", err.Error())
		}
		os.Exit(1)
	}
}
