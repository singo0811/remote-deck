//go:build windows

// remote-deck-svc: a tiny LocalSystem watchdog that keeps the RemoteDeck host
// agent running inside the interactive console session.
//
// Why not a classic SCM service? The host agent needs the interactive desktop
// (GDI capture + SendInput), which a Session 0 service cannot touch. Instead we
// run at boot as SYSTEM through a scheduled task and launch the agent *into* the
// logged-on session via WTSQueryUserToken + CreateProcessAsUser, restarting it
// whenever it exits.
package main

import (
	"bytes"
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"
	"unsafe"
)

var (
	kernel32 = syscall.NewLazyDLL("kernel32.dll")
	advapi32 = syscall.NewLazyDLL("advapi32.dll")
	wtsapi32 = syscall.NewLazyDLL("wtsapi32.dll")
	userenv  = syscall.NewLazyDLL("userenv.dll")

	procWTSGetActiveConsoleSessionId = kernel32.NewProc("WTSGetActiveConsoleSessionId")
	procOpenProcessToken             = advapi32.NewProc("OpenProcessToken")
	procDuplicateTokenEx             = advapi32.NewProc("DuplicateTokenEx")
	procCreateProcessAsUserW         = advapi32.NewProc("CreateProcessAsUserW")
	procWTSQueryUserToken            = wtsapi32.NewProc("WTSQueryUserToken")
	procCreateEnvironmentBlock       = userenv.NewProc("CreateEnvironmentBlock")
	procDestroyEnvironmentBlock      = userenv.NewProc("DestroyEnvironmentBlock")
	procCloseHandle                  = kernel32.NewProc("CloseHandle")
	procWaitForSingleObject          = kernel32.NewProc("WaitForSingleObject")
	procTerminateProcess             = kernel32.NewProc("TerminateProcess")
	procGetExitCodeProcess           = kernel32.NewProc("GetExitCodeProcess")
	procCreateToolhelp32Snapshot     = kernel32.NewProc("CreateToolhelp32Snapshot")
	procProcess32FirstW              = kernel32.NewProc("Process32FirstW")
	procProcess32NextW               = kernel32.NewProc("Process32NextW")
	procLocalFree                    = kernel32.NewProc("LocalFree")
	procGetNamedSecurityInfoW        = advapi32.NewProc("GetNamedSecurityInfoW")
	procGetAclInformation            = advapi32.NewProc("GetAclInformation")
	procGetAce                       = advapi32.NewProc("GetAce")
	procConvertSidToStringSidW       = advapi32.NewProc("ConvertSidToStringSidW")
	procCreateJobObjectW             = kernel32.NewProc("CreateJobObjectW")
	procSetInformationJobObject      = kernel32.NewProc("SetInformationJobObject")
	procAssignProcessToJobObject     = kernel32.NewProc("AssignProcessToJobObject")
	procTerminateJobObject           = kernel32.NewProc("TerminateJobObject")
)

const (
	tokenAssignPrimary    = 0x0001
	tokenDuplicate        = 0x0002
	tokenQuery            = 0x0008
	tokenAdjustPrivileges = 0x0020
	tokenAdjustDefault    = 0x0080
	tokenAdjustSessionID  = 0x0100
	securityImpersonation = 2
	tokenPrimary          = 1
	startfUseShowWindow   = 0x00000001
	startfUseStdHandles   = 0x00000100
	createUnicodeEnv      = 0x00000400
	th32csSnapProcess     = 0x00000002
	invalidHandle         = ^uintptr(0)
	infinite              = 0xFFFFFFFF
	waitTimeout           = 0x00000102
)

type startupInfoW struct {
	Cb            uint32
	_             *uint16
	Desktop       *uint16
	Title         *uint16
	X, Y          int32
	XSize, YSize  int32
	XCountChars   int32
	YCountChars   int32
	FillAttribute uint32
	Flags         uint32
	ShowWindow    uint16
	_             uint16
	_             *byte
	StdInput      uintptr
	StdOutput     uintptr
	StdErr        uintptr
}

type processEntry32W struct {
	Size            uint32
	CntUsage        uint32
	ProcessID       uint32
	DefaultHeapID   uintptr
	ModuleID        uint32
	CntThreads      uint32
	ParentProcessID uint32
	PriClassBase    int32
	Flags           uint32
	ExeFile         [260]uint16
}

type launcherConfig struct {
	AppPath string   `json:"appPath"`
	Args    []string `json:"args"`
	Restart bool     `json:"restart"`
}

var (
	cfgPath string
	logFile *os.File
	logMu   sync.Mutex
)

func logf(format string, a ...any) {
	logMu.Lock()
	defer logMu.Unlock()
	line := fmt.Sprintf("%s %s\n", time.Now().Format("2006-01-02 15:04:05"), fmt.Sprintf(format, a...))
	if logFile != nil {
		_, _ = logFile.WriteString(line)
	}
	fmt.Print(line)
}

func sysLogPath() string {
	base := os.Getenv("ProgramData")
	if base == "" {
		base = filepath.Join(os.Getenv("SystemDrive")+`\`, "ProgramData")
	}
	dir := filepath.Join(base, "RemoteDeck", "service")
	_ = os.MkdirAll(dir, 0o755)
	return filepath.Join(dir, "svc.log")
}

func filterAllowedArgs(args []string) []string {
	out := make([]string, 0, len(args))
	for _, a := range args {
		switch a {
		case "--secure-desktop", "--headless", "--disable-gpu":
			out = append(out, a)
		}
	}
	return out
}

func loadConfig() (launcherConfig, error) {
	var cfg launcherConfig
	raw, err := os.ReadFile(cfgPath)
	if err != nil {
		return cfg, err
	}
	clean := bytes.TrimPrefix(raw, []byte{0xEF, 0xBB, 0xBF})
	if err := json.Unmarshal(clean, &cfg); err != nil {
		return cfg, err
	}
	cfg.AppPath = filepath.Clean(strings.TrimSpace(cfg.AppPath))
	if cfg.AppPath == "" || cfg.AppPath == "." {
		return cfg, fmt.Errorf("appPath is empty in %s", cfgPath)
	}
	if !strings.EqualFold(filepath.Base(cfg.AppPath), "RemoteDeck.exe") {
		return cfg, fmt.Errorf("unexpected appPath executable %q in %s", cfg.AppPath, cfgPath)
	}
	cfg.Args = filterAllowedArgs(cfg.Args)
	return cfg, nil
}

func utf16PtrString(p *uint16) string {
	if p == nil {
		return ""
	}
	var buf [256]uint16
	base := unsafe.Pointer(p)
	for i := 0; i < len(buf); i++ {
		ch := *(*uint16)(unsafe.Add(base, uintptr(i)*2))
		buf[i] = ch
		if ch == 0 {
			return syscall.UTF16ToString(buf[:i])
		}
	}
	return syscall.UTF16ToString(buf[:])
}

func sidString(psid uintptr) string {
	if psid == 0 {
		return ""
	}
	var strPtr *uint16
	r, _, _ := procConvertSidToStringSidW.Call(psid, uintptr(unsafe.Pointer(&strPtr)))
	if r == 0 || strPtr == nil {
		return ""
	}
	defer procLocalFree.Call(uintptr(unsafe.Pointer(strPtr)))
	return strings.ToUpper(utf16PtrString(strPtr))
}

func isPrivilegedSidStr(sid string) bool {
	switch sid {
	case "S-1-5-18", // SYSTEM
		"S-1-5-32-544", // Administrators
		"S-1-5-19",     // LocalService
		"S-1-5-20",     // NetworkService
		"S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464": // TrustedInstaller
		return true
	default:
		return false
	}
}

func hasSafeAdminSecurity(target string) bool {
	p16, err := syscall.UTF16PtrFromString(target)
	if err != nil {
		return false
	}
	attrs, err := syscall.GetFileAttributes(p16)
	if err != nil {
		return false
	}
	const fileAttrReparsePoint = 0x0400
	if attrs&fileAttrReparsePoint != 0 {
		return false
	}

	const (
		seFileObject             = 1
		ownerSecurityInformation = 0x00000001
		daclSecurityInformation  = 0x00000004
	)
	var ownerSid uintptr
	var dacl uintptr
	var secDesc uintptr
	r, _, _ := procGetNamedSecurityInfoW.Call(
		uintptr(unsafe.Pointer(p16)),
		seFileObject,
		ownerSecurityInformation|daclSecurityInformation,
		uintptr(unsafe.Pointer(&ownerSid)),
		0,
		uintptr(unsafe.Pointer(&dacl)),
		0,
		uintptr(unsafe.Pointer(&secDesc)),
	)
	if r != 0 || secDesc == 0 {
		return false
	}
	defer procLocalFree.Call(secDesc)

	ownerStr := sidString(ownerSid)
	if ownerStr != "S-1-5-18" && ownerStr != "S-1-5-32-544" && ownerStr != "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464" {
		return false
	}
	if dacl == 0 {
		return false
	}

	type aclSizeInfo struct {
		AceCount      uint32
		AclBytesInUse uint32
		AclBytesFree  uint32
	}
	var info aclSizeInfo
	const aclSizeInformation = 2
	ok, _, _ := procGetAclInformation.Call(dacl, uintptr(unsafe.Pointer(&info)), unsafe.Sizeof(info), aclSizeInformation)
	if ok == 0 {
		return false
	}

	const (
		accessAllowedAceType = 0
		inheritOnlyAce       = 0x08
		writeMask            = 0x00000002 | 0x00000004 | 0x00000010 | 0x00000040 | 0x00000100 | 0x00010000 | 0x00040000 | 0x00080000 | 0x10000000 | 0x40000000
	)
	type aceHeader struct {
		AceType  byte
		AceFlags byte
		AceSize  uint16
	}
	type accessAllowedAce struct {
		Header   aceHeader
		Mask     uint32
		SidStart uint32
	}
	for i := uint32(0); i < info.AceCount; i++ {
		var pAce unsafe.Pointer
		if got, _, _ := procGetAce.Call(dacl, uintptr(i), uintptr(unsafe.Pointer(&pAce))); got == 0 || pAce == nil {
			return false
		}
		ace := (*accessAllowedAce)(pAce)
		if ace.Header.AceType != accessAllowedAceType || (ace.Header.AceFlags&inheritOnlyAce) != 0 {
			continue
		}
		if ace.Mask&writeMask == 0 {
			continue
		}
		sid := sidString(uintptr(unsafe.Pointer(&ace.SidStart)))
		if sid == "S-1-3-0" { // CREATOR OWNER
			continue
		}
		if !isPrivilegedSidStr(sid) {
			return false
		}
	}
	return true
}

// isAdminProtectedPath verifies that the executable and every ancestor directory
// up to the volume root are owned by SYSTEM/Administrators/TrustedInstaller
// without non-admin write ACEs, blocking directory-swap substitution before
// LocalSystem execution.
func isAdminProtectedPath(appPath string) bool {
	clean := filepath.Clean(strings.TrimSpace(appPath))
	if !filepath.IsAbs(clean) {
		return false
	}
	st, err := os.Lstat(clean)
	if err != nil || st.IsDir() || (st.Mode()&os.ModeSymlink) != 0 {
		return false
	}
	if !hasSafeAdminSecurity(clean) {
		return false
	}
	volRoot := filepath.VolumeName(clean) + string(filepath.Separator)
	dir := filepath.Dir(clean)
	for {
		if !hasSafeAdminSecurity(dir) {
			return false
		}
		if strings.EqualFold(dir, volRoot) {
			break
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			break
		}
		dir = parent
	}
	return true
}

func createKillOnCloseJob() uintptr {
	hJob, _, _ := procCreateJobObjectW.Call(0, 0)
	if hJob == 0 {
		return 0
	}
	// JOBOBJECT_EXTENDED_LIMIT_INFORMATION (9) with JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE (0x2000).
	type ioCounters struct {
		ReadOperationCount  uint64
		WriteOperationCount uint64
		OtherOperationCount uint64
		ReadTransferCount   uint64
		WriteTransferCount  uint64
		OtherTransferCount  uint64
	}
	type basicLimitInfo struct {
		PerProcessUserTimeLimit int64
		PerJobUserTimeLimit     int64
		LimitFlags              uint32
		_                       uint32
		MinimumWorkingSetSize   uintptr
		MaximumWorkingSetSize   uintptr
		ActiveProcessLimit      uint32
		_                       uint32
		Affinity                uintptr
		PriorityClass           uint32
		SchedulingClass         uint32
	}
	type extendedLimitInfo struct {
		BasicLimitInformation basicLimitInfo
		IoInfo                ioCounters
		ProcessMemoryLimit    uintptr
		JobMemoryLimit        uintptr
		PeakProcessMemoryUsed uintptr
		PeakJobMemoryUsed     uintptr
	}
	const (
		jobObjectExtendedLimitInfo = 9
		jobLimitKillOnJobClose     = 0x00002000
	)
	var info extendedLimitInfo
	info.BasicLimitInformation.LimitFlags = jobLimitKillOnJobClose
	r, _, _ := procSetInformationJobObject.Call(
		hJob,
		jobObjectExtendedLimitInfo,
		uintptr(unsafe.Pointer(&info)),
		unsafe.Sizeof(info),
	)
	if r == 0 {
		procCloseHandle.Call(hJob)
		return 0
	}
	return hJob
}

func activeConsoleSession() uint32 {
	r, _, _ := procWTSGetActiveConsoleSessionId.Call()
	return uint32(r)
}

func enableTcbPrivilege() {
	// LocalSystem already holds SeTcbPrivilege; this is a no-op safety net for
	// runs started by a privileged task.
	type luid struct{ Low, High uint32 }
	type tokenPrivileges struct {
		Count uint32
		Priv  [1]struct {
			Luid       luid
			Attributes uint32
		}
	}
	proc := advapi32.NewProc("LookupPrivilegeValueW")
	procAdjust := advapi32.NewProc("AdjustTokenPrivileges")
	procOpen := advapi32.NewProc("OpenProcessToken")
	procGetCurrent := kernel32.NewProc("GetCurrentProcess")
	var name, _ = syscall.UTF16PtrFromString("SeTcbPrivilege")
	var l luid
	if r, _, _ := proc.Call(0, uintptr(unsafe.Pointer(name)), uintptr(unsafe.Pointer(&l))); r == 0 {
		return
	}
	hProc, _, _ := procGetCurrent.Call()
	var tok uintptr
	if r, _, _ := procOpen.Call(hProc, tokenAdjustPrivileges|tokenQuery, uintptr(unsafe.Pointer(&tok))); r == 0 {
		return
	}
	defer procCloseHandle.Call(tok)
	tp := tokenPrivileges{Count: 1}
	tp.Priv[0].Luid = l
	tp.Priv[0].Attributes = 0x00000002 // SE_PRIVILEGE_ENABLED
	procAdjust.Call(tok, 0, uintptr(unsafe.Pointer(&tp)), 0, 0, 0)
}

// sessionToken prefers the logged-on user's token; falls back to winlogon's
// SYSTEM token ONLY when both cfgPath and appPath reside in admin-protected locations.
func sessionToken(sessionID uint32, system bool, appPath string) (uintptr, error) {
	if system {
		if cfgPath == "" || !isAdminProtectedPath(cfgPath) || !isAdminProtectedPath(appPath) {
			return 0, fmt.Errorf("refusing SYSTEM launch unless config and appPath are admin-protected (cfg=%q app=%q)", cfgPath, appPath)
		}
		if tok, err := winlogonToken(sessionID); err == nil && tok != 0 {
			return tok, nil
		}
		return 0, fmt.Errorf("winlogon SYSTEM token unavailable for session %d", sessionID)
	}
	var tok uintptr
	r, _, err := procWTSQueryUserToken.Call(uintptr(sessionID), uintptr(unsafe.Pointer(&tok)))
	if r == 0 || tok == 0 {
		if cfgPath != "" && appPath != "" && isAdminProtectedPath(cfgPath) && isAdminProtectedPath(appPath) {
			if sysTok, sysErr := winlogonToken(sessionID); sysErr == nil && sysTok != 0 {
				return sysTok, nil
			}
		}
		return 0, fmt.Errorf("WTSQueryUserToken failed: %v", err)
	}
	var dup uintptr
	r, _, err = procDuplicateTokenEx.Call(
		tok, tokenAssignPrimary|tokenDuplicate|tokenQuery|tokenAdjustDefault|tokenAdjustSessionID,
		0, securityImpersonation, tokenPrimary, uintptr(unsafe.Pointer(&dup)),
	)
	procCloseHandle.Call(tok)
	if r == 0 || dup == 0 {
		return 0, fmt.Errorf("DuplicateTokenEx failed: %v", err)
	}
	return dup, nil
}

// winlogonToken duplicates the SYSTEM token of the winlogon.exe process living
// in the target session, which can access the secure (lock) desktop.
func winlogonToken(sessionID uint32) (uintptr, error) {
	hSnap, _, _ := procCreateToolhelp32Snapshot.Call(th32csSnapProcess, 0)
	if hSnap == invalidHandle || hSnap == 0 {
		return 0, fmt.Errorf("CreateToolhelp32Snapshot failed")
	}
	defer procCloseHandle.Call(hSnap)

	var pe processEntry32W
	pe.Size = uint32(unsafe.Sizeof(pe))
	r, _, _ := procProcess32FirstW.Call(hSnap, uintptr(unsafe.Pointer(&pe)))
	for r != 0 {
		name := syscall.UTF16ToString(pe.ExeFile[:])
		if name == "winlogon.exe" {
			if sid := processSession(pe.ProcessID); sid == sessionID {
				if tok, err := duplicateProcessToken(pe.ProcessID); err == nil {
					return tok, nil
				}
			}
		}
		pe.Size = uint32(unsafe.Sizeof(pe))
		r, _, _ = procProcess32NextW.Call(hSnap, uintptr(unsafe.Pointer(&pe)))
	}
	return 0, fmt.Errorf("no winlogon.exe found in session %d", sessionID)
}

func processSession(pid uint32) uint32 {
	proc := kernel32.NewProc("ProcessIdToSessionId")
	var sid uint32
	r, _, _ := proc.Call(uintptr(pid), uintptr(unsafe.Pointer(&sid)))
	if r == 0 {
		return 0
	}
	return sid
}

func duplicateProcessToken(pid uint32) (uintptr, error) {
	procOpen := kernel32.NewProc("OpenProcess")
	const processQueryLimited = 0x1000
	hProc, _, err := procOpen.Call(processQueryLimited, 0, uintptr(pid))
	if hProc == 0 {
		return 0, err
	}
	defer procCloseHandle.Call(hProc)

	var tok uintptr
	if r, _, err := procOpenProcessToken.Call(hProc, tokenDuplicate|tokenQuery|tokenAssignPrimary|tokenAdjustDefault|tokenAdjustSessionID, uintptr(unsafe.Pointer(&tok))); r == 0 {
		return 0, err
	}
	defer procCloseHandle.Call(tok)

	var dup uintptr
	r, _, err := procDuplicateTokenEx.Call(
		tok, tokenAssignPrimary|tokenDuplicate|tokenQuery|tokenAdjustDefault|tokenAdjustSessionID,
		0, securityImpersonation, tokenPrimary, uintptr(unsafe.Pointer(&dup)),
	)
	if r == 0 {
		return 0, err
	}
	return dup, nil
}

func launchInSession(cfg launcherConfig, sessionID uint32, asSystem bool) (uintptr, uintptr, error) {
	tok, err := sessionToken(sessionID, asSystem, cfg.AppPath)
	if err != nil {
		return 0, 0, err
	}

	var envBlock uintptr
	procCreateEnvironmentBlock.Call(uintptr(unsafe.Pointer(&envBlock)), tok, 0)

	cmdline := syscall.EscapeArg(cfg.AppPath)
	for _, a := range cfg.Args {
		cmdline += " " + syscall.EscapeArg(a)
	}
	cmdPtr, _ := syscall.UTF16PtrFromString(cmdline)
	desktop, _ := syscall.UTF16PtrFromString("winsta0\\default")

	var si startupInfoW
	si.Cb = uint32(unsafe.Sizeof(si))
	si.Desktop = desktop
	si.Flags = startfUseShowWindow
	si.ShowWindow = 1

	var pi struct {
		Process   uintptr
		Thread    uintptr
		ProcessID uint32
		ThreadID  uint32
	}
	createFlags := uintptr(createUnicodeEnv)
	r, _, callErr := procCreateProcessAsUserW.Call(
		tok,
		0,
		uintptr(unsafe.Pointer(cmdPtr)),
		0, 0,
		0,
		createFlags,
		envBlock,
		0,
		uintptr(unsafe.Pointer(&si)),
		uintptr(unsafe.Pointer(&pi)),
	)
	if envBlock != 0 {
		procDestroyEnvironmentBlock.Call(envBlock)
	}
	procCloseHandle.Call(tok)
	if r == 0 {
		return 0, 0, fmt.Errorf("CreateProcessAsUser failed: %v", callErr)
	}
	procCloseHandle.Call(pi.Thread)
	return pi.Process, uintptr(pi.ProcessID), nil
}

func watch(cfg launcherConfig, asSystem bool) {
	logf("watchdog start: app=%s args=%v sessionAware=%v", cfg.AppPath, cfg.Args, true)
	enableTcbPrivilege()

	var proc uintptr
	var job uintptr
	var runningSid uint32
	runningAppPath := ""
	runningArgsKey := ""
	var launchedAt time.Time
	failures := 0
	backoffSec := 2

	closeChild := func(terminate bool) {
		if job != 0 {
			if terminate {
				procTerminateJobObject.Call(job, 0)
			}
			procCloseHandle.Call(job)
			job = 0
		}
		if proc != 0 {
			if terminate {
				procTerminateProcess.Call(proc, 0)
				procWaitForSingleObject.Call(proc, 3000)
			}
			procCloseHandle.Call(proc)
			proc = 0
		}
	}

	for {
		sid := activeConsoleSession()
		if proc == 0 {
			if sid == 0xFFFFFFFF {
				time.Sleep(5 * time.Second)
				continue
			}
			if fresh, err := loadConfig(); err == nil && fresh.AppPath != "" {
				cfg = fresh
			}
			h, pid, err := launchInSession(cfg, sid, asSystem)
			if err != nil {
				failures++
				logf("launch failed (session %d, attempt %d): %v", sid, failures, err)
				time.Sleep(10 * time.Second)
				continue
			}
			proc = h
			if hJob := createKillOnCloseJob(); hJob != 0 {
				if assigned, _, _ := procAssignProcessToJobObject.Call(hJob, proc); assigned != 0 {
					job = hJob
				} else {
					procCloseHandle.Call(hJob)
				}
			}
			runningSid = sid
			runningAppPath = cfg.AppPath
			runningArgsKey = strings.Join(cfg.Args, "\x00")
			launchedAt = time.Now()
			failures = 0
			logf("agent started in session %d (pid %d)", sid, pid)
		}

		// Wait up to 5s for the child to exit, then re-check the session and config.
		r, _, _ := procWaitForSingleObject.Call(proc, 5000)
		if r == 0 { // WAIT_OBJECT_0 -> exited
			var code uint32
			procGetExitCodeProcess.Call(proc, uintptr(unsafe.Pointer(&code)))
			closeChild(false)
			if !launchedAt.IsZero() && time.Since(launchedAt) < 10*time.Second {
				if backoffSec < 30 {
					backoffSec *= 2
					if backoffSec > 30 {
						backoffSec = 30
					}
				}
			} else {
				backoffSec = 2
			}
			logf("agent exited with code %d, restarting in %ds", code, backoffSec)
			if fresh, err := loadConfig(); err == nil {
				cfg = fresh
			}
			if !cfg.Restart {
				logf("restart disabled; watchdog idle")
				return
			}
			time.Sleep(time.Duration(backoffSec) * time.Second)
			continue
		}

		if r == waitTimeout {
			fresh, err := loadConfig()
			freshArgsKey := strings.Join(fresh.Args, "\x00")
			configChanged := err == nil && fresh.AppPath != "" &&
				(!strings.EqualFold(fresh.AppPath, runningAppPath) || freshArgsKey != runningArgsKey)
			sessionChanged := sid != 0xFFFFFFFF && sid != runningSid
			if configChanged || sessionChanged {
				logf("reloading agent (configChanged=%v, sessionChanged=%v, oldSid=%d, newSid=%d)", configChanged, sessionChanged, runningSid, sid)
				if configChanged {
					cfg = fresh
				}
				closeChild(true)
				backoffSec = 2
			}
		}
	}
}

func main() {
	cfgFile := flag.String("config", "", "path to launcher config json")
	selfTest := flag.Bool("selftest", false, "print environment facts and exit")
	systemMode := flag.Bool("system-session", false, "launch using the SYSTEM token of the session (lock-screen capable)")
	flag.Parse()

	logFile, _ = os.OpenFile(sysLogPath(), os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o644)

	cfgPath = *cfgFile
	if cfgPath == "" {
		cfgPath = filepath.Join(filepath.Dir(os.Args[0]), "svc-config.json")
	}

	if *selfTest {
		sid := activeConsoleSession()
		logf("selftest: elevated=%v activeConsoleSession=%d", isElevated(), sid)
		var loadedCfg launcherConfig
		if cfg, err := loadConfig(); err == nil {
			loadedCfg = cfg
			logf("selftest: config ok app=%s adminProtected=%v", cfg.AppPath, isAdminProtectedPath(cfg.AppPath))
		} else {
			logf("selftest: config error: %v", err)
		}
		if tok, err := sessionToken(sid, *systemMode, loadedCfg.AppPath); err == nil {
			procCloseHandle.Call(tok)
			logf("selftest: session token acquired for session %d", sid)
		} else {
			logf("selftest: session token unavailable: %v", err)
		}
		return
	}

	cfg, err := loadConfig()
	if err != nil {
		logf("fatal: %v", err)
		os.Exit(1)
	}
	watch(cfg, *systemMode)
}

func isElevated() bool {
	hProc, _, _ := kernel32.NewProc("GetCurrentProcess").Call()
	var tok uintptr
	if r, _, _ := procOpenProcessToken.Call(hProc, tokenQuery, uintptr(unsafe.Pointer(&tok))); r == 0 {
		return false
	}
	defer procCloseHandle.Call(tok)
	type tokenElevation struct{ Elevated uint32 }
	var e tokenElevation
	var n uint32
	r, _, _ := advapi32.NewProc("GetTokenInformation").Call(tok, 20, uintptr(unsafe.Pointer(&e)), unsafe.Sizeof(e), uintptr(unsafe.Pointer(&n)))
	return r != 0 && e.Elevated != 0
}
