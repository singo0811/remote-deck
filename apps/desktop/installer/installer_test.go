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
