//go:build windows

package main

import (
	"archive/zip"
	"bytes"
	"os"
	"path/filepath"
	"testing"
)

func TestParseInstallerArgs(t *testing.T) {
	opts := parseInstallerArgs([]string{"/S", "--wait-pid", "4321", "--no-launch", "--dest=C:\\Temp\\rd"})
	if !opts.Silent || opts.WaitPid != 4321 || !opts.NoLaunch || opts.Dest != `C:\Temp\rd` || !opts.CustomDest {
		t.Fatalf("unexpected parsed opts: %+v", opts)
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
