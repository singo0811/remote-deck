//go:build windows

package main

import (
	"archive/tar"
	"archive/zip"
	"bytes"
	"encoding/binary"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/klauspost/compress/zstd"
)

func TestParseInstallerArgs(t *testing.T) {
	opts := parseInstallerArgs([]string{"/S", "--wait-pid", "4321", "--no-launch", "--dest=C:\\Temp\\rd"})
	if !opts.Silent || opts.WaitPid != 4321 || !opts.NoLaunch || opts.Dest != `C:\Temp\rd` || !opts.ExtractOnly {
		t.Fatalf("unexpected parsed opts: %+v", opts)
	}
}

func TestInstallPathHelpers(t *testing.T) {
	cases := [][2]string{
		{`D:\`, `D:\RemoteDeck`},
		{`D:`, `D:\RemoteDeck`},
		{`d:/`, `D:\RemoteDeck`},
		{`D:\Apps\RemoteDeck`, `D:\Apps\RemoteDeck`},
	}
	for _, c := range cases {
		if got := normalizeInstallDir(c[0]); got != c[1] {
			t.Fatalf("normalizeInstallDir(%q) = %q, want %q", c[0], got, c[1])
		}
	}

	appendCases := [][2]string{
		{`D:\`, `D:\RemoteDeck`},
		{`D:\Tools`, `D:\Tools\RemoteDeck`},
		{`D:\Tools\RemoteDeck`, `D:\Tools\RemoteDeck`},
	}
	for _, c := range appendCases {
		if got := appendAppDirIfNeeded(c[0]); got != c[1] {
			t.Fatalf("appendAppDirIfNeeded(%q) = %q, want %q", c[0], got, c[1])
		}
	}

	hint := formatDiskSpaceHint(`C:\RemoteDeck`)
	if !strings.Contains(hint, "可用空间") || !strings.Contains(hint, "C:") {
		t.Fatalf("unexpected disk space hint: %q", hint)
	}
}

func TestOpenAppendedZipAndExtractPayload(t *testing.T) {
	tmp := t.TempDir()
	sfxPath := filepath.Join(tmp, "stub-setup.exe")

	// Construct fake PE prefix + appended zip archive
	var buf bytes.Buffer
	buf.WriteString("MZ\x90\x00FAKE_PE_HEADER_PADDING_FOR_TEST")
	zw := zip.NewWriter(&buf)
	files := map[string]string{
		"payload/RemoteDeck.exe":          "exe-bytes",
		"payload/resources/app/test.txt":  "hello-installer",
		"卸载.cmd":                          "@echo off",
		"安装.cmd":                          "should-not-copy-into-dest",
	}
	for name, content := range files {
		w, err := zw.Create(name)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := w.Write([]byte(content)); err != nil {
			t.Fatal(err)
		}
	}
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(sfxPath, buf.Bytes(), 0o644); err != nil {
		t.Fatal(err)
	}

	zr, f, err := openAppendedZip(sfxPath)
	if err != nil {
		t.Fatalf("openAppendedZip failed: %v", err)
	}
	defer f.Close()

	stageDir := filepath.Join(tmp, "out")
	if err := extractPayloadFromZip(zr, stageDir, nil); err != nil {
		t.Fatalf("extractPayloadFromZip failed: %v", err)
	}

	gotExe, err := os.ReadFile(filepath.Join(stageDir, "RemoteDeck.exe"))
	if err != nil || string(gotExe) != "exe-bytes" {
		t.Fatalf("missing extracted RemoteDeck.exe: err=%v got=%q", err, string(gotExe))
	}
	gotNested, err := os.ReadFile(filepath.Join(stageDir, "resources", "app", "test.txt"))
	if err != nil || string(gotNested) != "hello-installer" {
		t.Fatalf("missing extracted nested file: err=%v got=%q", err, string(gotNested))
	}
	if _, err := os.Stat(filepath.Join(stageDir, "卸载.cmd")); err != nil {
		t.Fatalf("missing 卸载.cmd: %v", err)
	}
	if _, err := os.Stat(filepath.Join(stageDir, "安装.cmd")); !os.IsNotExist(err) {
		t.Fatalf("安装.cmd should not be extracted into installed app dir")
	}

	// Verify ZIP-Slip path traversal is rejected
	var badBuf bytes.Buffer
	bw := zip.NewWriter(&badBuf)
	w, err := bw.Create("payload/../../evil.txt")
	if err != nil {
		t.Fatal(err)
	}
	_, _ = w.Write([]byte("evil"))
	_ = bw.Close()

	badPath := filepath.Join(tmp, "bad.exe")
	_ = os.WriteFile(badPath, badBuf.Bytes(), 0o644)
	bzr, bf, err := openAppendedZip(badPath)
	if err != nil {
		t.Fatal(err)
	}
	defer bf.Close()
	if err := extractPayloadFromZip(bzr, filepath.Join(tmp, "bad-out"), nil); err == nil {
		t.Fatalf("expected ZIP-Slip path traversal to fail")
	}
}

func TestRetireExistingDirLockedNonDestructive(t *testing.T) {
	tmp := t.TempDir()
	target := filepath.Join(tmp, "RemoteDeck-1.2.0")
	if err := os.MkdirAll(target, 0o755); err != nil {
		t.Fatal(err)
	}
	lockedPath := filepath.Join(target, "locked.bin")
	keepPath := filepath.Join(target, "keep.txt")
	if err := os.WriteFile(lockedPath, []byte("locked"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(keepPath, []byte("preserve"), 0o644); err != nil {
		t.Fatal(err)
	}

	f, err := os.Open(lockedPath)
	if err != nil {
		t.Fatal(err)
	}

	if retireExistingDir(target) {
		_ = f.Close()
		t.Fatalf("expected retireExistingDir to return false while locked file is open")
	}
	got, err := os.ReadFile(keepPath)
	if err != nil || string(got) != "preserve" {
		_ = f.Close()
		t.Fatalf("expected keep.txt to remain intact when retire fails, err=%v got=%q", err, string(got))
	}
	if fb := pickFallbackDestDir(target); fb != target+"-2" {
		_ = f.Close()
		t.Fatalf("unexpected fallback dir: got %q want %q", fb, target+"-2")
	}

	_ = f.Close()
	if !retireExistingDir(target) {
		t.Fatalf("expected retireExistingDir to succeed once lock is released")
	}
	if _, err := os.Stat(target); !os.IsNotExist(err) {
		t.Fatalf("expected original target dir to be renamed away")
	}
}

func TestOpenAppendedTarZstAndExtractPayload(t *testing.T) {
	tmp := t.TempDir()
	sfxPath := filepath.Join(tmp, "stub-zst-setup.exe")
	longRel := "payload/resources/app/node_modules/" + strings.Repeat("nested-dir-", 8) + "deep-file.mjs"

	var tarBuf bytes.Buffer
	zw, err := zstd.NewWriter(&tarBuf)
	if err != nil {
		t.Fatal(err)
	}
	tw := tar.NewWriter(zw)
	files := map[string]string{
		"payload/RemoteDeck.exe": "exe-zstd-bytes",
		longRel:                  "export const deep = true;",
		"卸载.cmd":                 "@echo off",
		"安装.cmd":                 "skip-me",
		"使用说明.txt":               "skip-readme",
	}
	fileCount := 0
	for name, content := range files {
		fileCount++
		if err := tw.WriteHeader(&tar.Header{
			Name:     name,
			Mode:     0o644,
			Size:     int64(len(content)),
			Typeflag: tar.TypeReg,
		}); err != nil {
			t.Fatal(err)
		}
		if _, err := tw.Write([]byte(content)); err != nil {
			t.Fatal(err)
		}
	}
	if err := tw.Close(); err != nil {
		t.Fatal(err)
	}
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}

	var trailer [zstTrailerSize]byte
	copy(trailer[0:8], zstTrailerMagic)
	binary.LittleEndian.PutUint64(trailer[8:16], uint64(tarBuf.Len()))
	binary.LittleEndian.PutUint64(trailer[16:24], uint64(fileCount))

	var exeBuf bytes.Buffer
	exeBuf.WriteString("MZ\x90\x00FAKE_PE_HEADER_FOR_ZSTD_TEST")
	exeBuf.Write(tarBuf.Bytes())
	exeBuf.Write(trailer[:])
	if err := os.WriteFile(sfxPath, exeBuf.Bytes(), 0o644); err != nil {
		t.Fatal(err)
	}

	f, off, length, count, ok, err := openAppendedTarZst(sfxPath)
	if err != nil || !ok {
		t.Fatalf("openAppendedTarZst failed: ok=%v err=%v", ok, err)
	}
	defer f.Close()
	if count != fileCount {
		t.Fatalf("unexpected fileCount: got %d want %d", count, fileCount)
	}

	stageDir := filepath.Join(tmp, "out")
	if err := extractPayloadFromTarZst(io.NewSectionReader(f, off, length), count, stageDir, nil); err != nil {
		t.Fatalf("extractPayloadFromTarZst failed: %v", err)
	}

	if b, err := os.ReadFile(filepath.Join(stageDir, "RemoteDeck.exe")); err != nil || string(b) != "exe-zstd-bytes" {
		t.Fatalf("missing extracted RemoteDeck.exe: err=%v got=%q", err, string(b))
	}
	longTrimmed := strings.TrimPrefix(longRel, "payload/")
	if b, err := os.ReadFile(filepath.Join(stageDir, filepath.FromSlash(longTrimmed))); err != nil || string(b) != "export const deep = true;" {
		t.Fatalf("missing long extracted path: err=%v got=%q", err, string(b))
	}
	if _, err := os.Stat(filepath.Join(stageDir, "卸载.cmd")); err != nil {
		t.Fatalf("missing 卸载.cmd: %v", err)
	}
	for _, skipped := range []string{"安装.cmd", "使用说明.txt"} {
		if _, err := os.Stat(filepath.Join(stageDir, skipped)); !os.IsNotExist(err) {
			t.Fatalf("%s should have been skipped", skipped)
		}
	}

	// Verify Tar-Slip traversal is rejected
	var badBuf bytes.Buffer
	bzw, _ := zstd.NewWriter(&badBuf)
	btw := tar.NewWriter(bzw)
	_ = btw.WriteHeader(&tar.Header{Name: "payload/../../evil.txt", Mode: 0o644, Size: 4, Typeflag: tar.TypeReg})
	_, _ = btw.Write([]byte("evil"))
	_ = btw.Close()
	_ = bzw.Close()
	if err := extractPayloadFromTarZst(bytes.NewReader(badBuf.Bytes()), 1, filepath.Join(tmp, "bad-out"), nil); err == nil {
		t.Fatalf("expected Tar-Slip path traversal to fail")
	}
}

func makeTestStageDir(t *testing.T, base, name string) string {
	t.Helper()
	dir := filepath.Join(base, name)
	nested := filepath.Join(dir, "resources", "app")
	if err := os.MkdirAll(nested, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "RemoteDeck.exe"), []byte("exe-binary-payload"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(nested, "app.js"), []byte("console.log('ok');"), 0o644); err != nil {
		t.Fatal(err)
	}
	return dir
}

func TestCommitStageDirRetriesTransientLock(t *testing.T) {
	tmp := t.TempDir()
	stageDir := makeTestStageDir(t, tmp, "RemoteDeck.staging-101")
	destDir := filepath.Join(tmp, "RemoteDeck")

	f, err := os.Open(filepath.Join(stageDir, "RemoteDeck.exe"))
	if err != nil {
		t.Fatal(err)
	}
	doneClose := make(chan struct{})
	go func() {
		time.Sleep(180 * time.Millisecond)
		_ = f.Close()
		close(doneClose)
	}()

	finalDest, cleanupSync, err := commitStageDir(stageDir, destDir, false, 12, 80*time.Millisecond, nil)
	<-doneClose
	if err != nil {
		t.Fatalf("commitStageDir failed on transient lock: %v", err)
	}
	if finalDest != destDir {
		t.Fatalf("unexpected finalDest: got %q want %q", finalDest, destDir)
	}
	if cleanupSync {
		t.Fatalf("expected cleanupSync=false after successful rename")
	}
	if b, err := os.ReadFile(filepath.Join(destDir, "RemoteDeck.exe")); err != nil || string(b) != "exe-binary-payload" {
		t.Fatalf("missing RemoteDeck.exe after retry rename: err=%v got=%q", err, string(b))
	}
	if _, err := os.Stat(stageDir); !os.IsNotExist(err) {
		t.Fatalf("expected stageDir to be moved away after rename")
	}
}

func TestCommitStageDirFallsBackToCopyWhenStageLocked(t *testing.T) {
	tmp := t.TempDir()
	stageDir := makeTestStageDir(t, tmp, "RemoteDeck.staging-202")
	destDir := filepath.Join(tmp, "RemoteDeck")

	f, err := os.Open(filepath.Join(stageDir, "RemoteDeck.exe"))
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()

	finalDest, cleanupSync, err := commitStageDir(stageDir, destDir, false, 3, 40*time.Millisecond, nil)
	if err != nil {
		t.Fatalf("commitStageDir failed under persistent rename lock: %v", err)
	}
	if finalDest != destDir {
		t.Fatalf("unexpected finalDest: got %q want %q", finalDest, destDir)
	}
	if cleanupSync {
		t.Fatalf("expected cleanupSync=false when copy succeeded")
	}
	if b, err := os.ReadFile(filepath.Join(destDir, "RemoteDeck.exe")); err != nil || string(b) != "exe-binary-payload" {
		t.Fatalf("missing RemoteDeck.exe after copy fallback: err=%v got=%q", err, string(b))
	}
	if b, err := os.ReadFile(filepath.Join(destDir, "resources", "app", "app.js")); err != nil || string(b) != "console.log('ok');" {
		t.Fatalf("missing nested app.js after copy fallback: err=%v got=%q", err, string(b))
	}
}

func TestCommitStageDirFallsBackToAltDirWhenDestBlocked(t *testing.T) {
	tmp := t.TempDir()
	stageDir := makeTestStageDir(t, tmp, "RemoteDeck.staging-303")
	destDir := filepath.Join(tmp, "RemoteDeck")
	// Make destDir a non-empty directory where RemoteDeck.exe is a directory so both Rename and Copy fail.
	if err := os.MkdirAll(filepath.Join(destDir, "RemoteDeck.exe"), 0o755); err != nil {
		t.Fatal(err)
	}

	finalDest, cleanupSync, err := commitStageDir(stageDir, destDir, false, 2, 30*time.Millisecond, nil)
	if err != nil {
		t.Fatalf("commitStageDir failed when primary dest blocked: %v", err)
	}
	wantAlt := destDir + "-2"
	if finalDest != wantAlt {
		t.Fatalf("unexpected fallback finalDest: got %q want %q", finalDest, wantAlt)
	}
	if cleanupSync {
		t.Fatalf("expected cleanupSync=false after fallback move")
	}
	if b, err := os.ReadFile(filepath.Join(wantAlt, "RemoteDeck.exe")); err != nil || string(b) != "exe-binary-payload" {
		t.Fatalf("missing RemoteDeck.exe in altDir: err=%v got=%q", err, string(b))
	}
}

func TestPickFallbackDestDirDoesNotStackSuffixes(t *testing.T) {
	tmp := t.TempDir()
	stacked := filepath.Join(tmp, "RemoteDeck-1.2.1-2-2-2")
	wantFirst := filepath.Join(tmp, "RemoteDeck-1.2.1-2")
	if got := pickFallbackDestDir(stacked); got != wantFirst {
		t.Fatalf("pickFallbackDestDir(%q) = %q, want %q", stacked, got, wantFirst)
	}
	if err := os.MkdirAll(wantFirst, 0o755); err != nil {
		t.Fatal(err)
	}
	wantSecond := filepath.Join(tmp, "RemoteDeck-1.2.1-3")
	if got := pickFallbackDestDir(stacked); got != wantSecond {
		t.Fatalf("pickFallbackDestDir(%q) when -2 exists = %q, want %q", stacked, got, wantSecond)
	}
	dotted := filepath.Join(tmp, "RemoteDeck-1.2.0")
	if got := pickFallbackDestDir(dotted); got != dotted+"-2" {
		t.Fatalf("pickFallbackDestDir(%q) = %q, want %q", dotted, got, dotted+"-2")
	}
}

func TestIsUnsafeOverwriteDir(t *testing.T) {
	tmp := t.TempDir()
	missing := filepath.Join(tmp, "does-not-exist")
	if isUnsafeOverwriteDir(missing) {
		t.Fatalf("expected non-existent dir to be safe")
	}

	emptyDir := filepath.Join(tmp, "empty")
	if err := os.MkdirAll(emptyDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if isUnsafeOverwriteDir(emptyDir) {
		t.Fatalf("expected empty dir to be safe")
	}

	unrelatedDir := filepath.Join(tmp, "D-Apps")
	if err := os.MkdirAll(unrelatedDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(unrelatedDir, "notes.txt"), []byte("user data"), 0o644); err != nil {
		t.Fatal(err)
	}
	if !isUnsafeOverwriteDir(unrelatedDir) {
		t.Fatalf("expected non-empty unrelated dir to be flagged unsafe")
	}

	existingInstall := filepath.Join(tmp, "ExistingRD")
	if err := os.MkdirAll(existingInstall, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(existingInstall, "RemoteDeck.exe"), []byte("exe"), 0o644); err != nil {
		t.Fatal(err)
	}
	if isUnsafeOverwriteDir(existingInstall) {
		t.Fatalf("expected existing RemoteDeck install dir to be safe to upgrade")
	}
}

func TestBuildAsyncRemoveCmdUsesEnvWithoutBrokenQuotes(t *testing.T) {
	target := `C:\Users\Test User\AppData\Local\Programs\RemoteDeck.old-123`
	cmd := buildAsyncRemoveCmd(target)
	if cmd.SysProcAttr == nil || !strings.Contains(cmd.SysProcAttr.CmdLine, "%RD_RM_DIR%") {
		t.Fatalf("expected CmdLine to reference %%RD_RM_DIR%%, got: %+v", cmd.SysProcAttr)
	}
	if strings.Contains(cmd.SysProcAttr.CmdLine, `\"`) {
		t.Fatalf("CmdLine must not contain escaped backslash-quotes: %q", cmd.SysProcAttr.CmdLine)
	}
	foundEnv := false
	for _, e := range cmd.Env {
		if e == "RD_RM_DIR="+target {
			foundEnv = true
			break
		}
	}
	if !foundEnv {
		t.Fatalf("expected RD_RM_DIR=%q in cmd.Env", target)
	}
}

func TestRunInstallSilentRejectsUnsafeOverwriteDir(t *testing.T) {
	tmp := t.TempDir()
	unsafeTarget := filepath.Join(tmp, "SharedTools")
	if err := os.MkdirAll(unsafeTarget, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(unsafeTarget, "existing.txt"), []byte("keep-me"), 0o644); err != nil {
		t.Fatal(err)
	}
	err := runInstall(installOpts{
		Silent:      true,
		ExtractOnly: true,
		NoLaunch:    true,
		Dest:        unsafeTarget,
	}, nil)
	if err == nil {
		t.Fatalf("expected runInstall silent mode to reject non-empty unrelated target directory")
	}
	if !strings.Contains(err.Error(), "非空") {
		t.Fatalf("unexpected error for unsafe overwrite dir: %v", err)
	}
	if data, rerr := os.ReadFile(filepath.Join(unsafeTarget, "existing.txt")); rerr != nil || string(data) != "keep-me" {
		t.Fatalf("existing user file must remain untouched: err=%v data=%q", rerr, string(data))
	}
}
