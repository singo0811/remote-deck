//go:build windows

package main

import (
	"bytes"
	"encoding/json"
	"image/png"
	"os"
	"os/exec"
	"path/filepath"
	"sync"
	"testing"
	"time"
	"unsafe"
)

func TestBgraScaleCopyQuality(t *testing.T) {
	// 1) 1:1 copy
	src := make([]byte, 4*4*4)
	for i := 0; i < len(src); i += 4 {
		src[i+0] = byte(i)
		src[i+1] = byte(i + 1)
		src[i+2] = byte(i + 2)
		src[i+3] = 255
	}
	dst1 := make([]byte, len(src))
	bgraScaleCopy(src, 16, 4, 4, dst1, 4, 4)
	if !bytes.Equal(src, dst1) {
		t.Fatalf("1:1 bgraScaleCopy mismatch")
	}

	// 2) Area-average 2x downscale: alternating black/white columns should average to ~128 gray,
	// never dropping columns or aliasing to pure 0/255 like nearest-neighbor.
	const cw, ch = 8, 4
	checker := make([]byte, cw*ch*4)
	for y := 0; y < ch; y++ {
		for x := 0; x < cw; x++ {
			off := (y*cw + x) * 4
			v := byte(0)
			if x%2 == 1 {
				v = 255
			}
			checker[off+0] = v
			checker[off+1] = v
			checker[off+2] = v
			checker[off+3] = 255
		}
	}
	dst2 := make([]byte, (cw/2)*(ch/2)*4)
	bgraScaleCopy(checker, cw*4, cw, ch, dst2, cw/2, ch/2)
	for i := 0; i < len(dst2); i += 4 {
		if dst2[i] < 110 || dst2[i] > 145 || dst2[i+3] != 255 {
			t.Fatalf("expected anti-aliased gray pixel (~128), got BGRA=(%d,%d,%d,%d)", dst2[i], dst2[i+1], dst2[i+2], dst2[i+3])
		}
	}

	// 3) Bilinear 1.25x downscale & 2x upscale stay smooth and keep alpha=255.
	const sw, sh = 100, 80
	grad := make([]byte, sw*sh*4)
	for y := 0; y < sh; y++ {
		for x := 0; x < sw; x++ {
			off := (y*sw + x) * 4
			grad[off+0] = byte(x * 2)
			grad[off+1] = byte(y * 3)
			grad[off+2] = byte((x + y) & 0xff)
			grad[off+3] = 255
		}
	}
	dstBil := make([]byte, 80*64*4)
	bgraScaleCopy(grad, sw*4, sw, sh, dstBil, 80, 64)
	for x := 1; x < 80; x++ {
		prevB := dstBil[(32*80+(x-1))*4]
		curB := dstBil[(32*80+x)*4]
		if curB < prevB {
			t.Fatalf("bilinear downscale broken monotonicity at x=%d: %d < %d", x, curB, prevB)
		}
	}
	dstUp := make([]byte, 200*160*4)
	bgraScaleCopy(grad, sw*4, sw, sh, dstUp, 200, 160)
	if dstUp[3] != 255 || dstUp[len(dstUp)-1] != 255 {
		t.Fatalf("upscale alpha missing")
	}
}

func TestHevcAccessUnitsKeepParameterSetsOnIDR(t *testing.T) {
	vps := []byte{0, 0, 0, 1, 0x40, 0x01, 0x11}
	sps := []byte{0, 0, 1, 0x42, 0x01, 0x22}
	pps := []byte{0, 0, 1, 0x44, 0x01, 0x33}
	idr := []byte{0, 0, 0, 1, 0x26, 0x01, 0x80, 0xAA}
	pFirst := []byte{0, 0, 1, 0x02, 0x01, 0x80, 0xBB}
	pCont := []byte{0, 0, 1, 0x02, 0x01, 0x00, 0xCC}

	stream := bytes.Join([][]byte{vps, sps, pps, idr, pFirst, pCont, idr}, nil)
	type emitted struct {
		meta    map[string]any
		payload []byte
	}
	var out []emitted
	pumpVideoPacketsCodec(bytes.NewReader(stream), func(meta, payload []byte) {
		var m map[string]any
		_ = json.Unmarshal(meta, &m)
		out = append(out, emitted{meta: m, payload: append([]byte(nil), payload...)})
	}, 1280, 720, "hevc", false)

	if len(out) != 3 {
		t.Fatalf("expected 3 HEVC AUs, got %d", len(out))
	}
	if out[0].meta["codec"] != "hevc" || out[0].meta["key"] != true {
		t.Fatalf("expected first AU to be HEVC keyframe, got %+v", out[0].meta)
	}
	if out[1].meta["key"] != false || !bytes.Equal(out[1].payload, bytes.Join([][]byte{pFirst, pCont}, nil)) {
		t.Fatalf("expected P slices to merge into one AU")
	}
	expectedIDR := bytes.Join([][]byte{vps, sps, pps, idr}, nil)
	if out[2].meta["key"] != true || !bytes.Equal(out[2].payload, expectedIDR) {
		t.Fatalf("second IDR missing prepended VPS/SPS/PPS: got %x want %x", out[2].payload, expectedIDR)
	}
}

func TestEncoderCrfAndBitrateMonotonic(t *testing.T) {
	if crf := encoderSharpCrf(95); crf > 12 {
		t.Fatalf("expected high-quality sharp CRF <= 12, got %d", crf)
	}
	if crf := encoderCrf(30); crf != 32 {
		t.Fatalf("expected min-quality CRF == 32, got %d", crf)
	}
	if crf := encoderCrf(95); crf != 16 {
		t.Fatalf("expected max-quality CRF == 16, got %d", crf)
	}
	if encoderSharpCrf(90) > encoderSharpCrf(60) {
		t.Fatalf("expected sharp CRF to decrease as quality rises")
	}
	if encoderTargetKbps(1920, 1080, 24, 90) <= encoderTargetKbps(1920, 1080, 24, 60) {
		t.Fatalf("expected higher bitrate at higher quality")
	}
}

func TestEncodeRefineFrameProducesLosslessPNG(t *testing.T) {
	const w, h = 64, 48
	raw := make([]byte, w*h*4)
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			off := (y*w + x) * 4
			// Crisp red-on-white vertical stripe pattern (worst case for 4:2:0 chroma blur)
			if x%2 == 0 {
				raw[off+0], raw[off+1], raw[off+2], raw[off+3] = 20, 20, 240, 255
			} else {
				raw[off+0], raw[off+1], raw[off+2], raw[off+3] = 250, 250, 250, 255
			}
		}
	}
	captureMu.Lock()
	meta, data, err := encodeRefineFrame(
		raw, w, h,
		displayInfo{ID: 0, Width: w, Height: h},
		captureReq{ReqID: "ref1", Seq: 7},
		ptNorm{nx: 0.5, ny: 0.5}, nil, "abc123", "dxgi", 1.2, true, time.Now(),
	)
	captureMu.Unlock()
	if err != nil {
		t.Fatalf("encodeRefineFrame failed: %v", err)
	}
	if meta["format"] != "png" || meta["refined"] != true {
		t.Fatalf("expected lossless png refinement meta, got %+v", meta)
	}
	img, err := png.Decode(bytes.NewReader(data))
	if err != nil {
		t.Fatalf("png.Decode failed: %v", err)
	}
	// Verify zero chroma bleed on pixel (0,0) and (1,0)
	c0 := img.At(0, 0)
	r0, g0, b0, _ := c0.RGBA()
	if r0>>8 != 240 || g0>>8 != 20 || b0>>8 != 20 {
		t.Fatalf("pixel (0,0) color mismatch: (%d,%d,%d)", r0>>8, g0>>8, b0>>8)
	}
	c1 := img.At(1, 0)
	r1, g1, b1, _ := c1.RGBA()
	if r1>>8 != 250 || g1>>8 != 250 || b1>>8 != 250 {
		t.Fatalf("pixel (1,0) color mismatch: (%d,%d,%d)", r1>>8, g1>>8, b1>>8)
	}
}

func TestDevModeStructAndPicker(t *testing.T) {
	if got := unsafe.Sizeof(devModeW{}); got != 220 {
		t.Fatalf("expected DEVMODEW size 220 bytes, got %d", got)
	}
	modes := []displayModeCandidate{
		{Width: 3440, Height: 1440, Freq: 144, BitsPerPel: 32},
		{Width: 1920, Height: 1080, Freq: 60, BitsPerPel: 32},
		{Width: 1920, Height: 1080, Freq: 120, BitsPerPel: 32},
		{Width: 1280, Height: 720, Freq: 60, BitsPerPel: 32},
	}
	exact, ok := pickBestDisplayMode(modes, 1920, 1080, 60)
	if !ok || exact.Width != 1920 || exact.Height != 1080 || exact.Freq != 60 {
		t.Fatalf("unexpected exact mode pick: %+v ok=%v", exact, ok)
	}
	closest, ok := pickBestDisplayMode(modes, 1600, 900, 60)
	if !ok || closest.Width != 1920 || closest.Height != 1080 {
		t.Fatalf("unexpected closest 16:9 mode pick: %+v ok=%v", closest, ok)
	}
	small, ok := pickBestDisplayMode(modes, 1366, 768, 60)
	if !ok || small.Width != 1280 || small.Height != 720 {
		t.Fatalf("unexpected 1366x768 mode pick: %+v ok=%v", small, ok)
	}
}

func TestHevcAnd444RealEncoding(t *testing.T) {
	if !videoEncoderAvailable() {
		t.Skip("ffmpeg not available")
	}
	caps := videoCapabilities()
	if caps["h264"] != true || caps["hevc"] != true || caps["chroma444"] != true {
		t.Fatalf("expected h264/hevc/chroma444 capabilities, got %+v", caps)
	}

	runCase := func(codec string, chroma444 bool, decFmt string) {
		type pkt struct {
			meta    map[string]any
			payload []byte
		}
		var mu sync.Mutex
		var pkts []pkt
		old := videoEmit
		videoEmit = func(metaBytes, payload []byte) {
			var m map[string]any
			_ = json.Unmarshal(metaBytes, &m)
			mu.Lock()
			pkts = append(pkts, pkt{meta: m, payload: append([]byte(nil), payload...)})
			mu.Unlock()
		}
		defer func() { videoEmit = old }()

		const w, h, fps, frames = 160, 120, 10, 6
		if err := startVideoEncoderWithOpts(w, h, fps, 90, codec, chroma444); err != nil {
			t.Fatalf("startVideoEncoderWithOpts(%s,444=%v): %v", codec, chroma444, err)
		}
		defer stopVideoEncoder()

		frame := make([]byte, w*h*4)
		for i := 0; i < frames; i++ {
			for y := 0; y < h; y++ {
				for x := 0; x < w; x++ {
					off := (y*w + x) * 4
					frame[off+0] = byte((x*2 + i*9) & 0xff)
					frame[off+1] = byte((y*2 + i*5) & 0xff)
					frame[off+2] = byte((i * 25) & 0xff)
					frame[off+3] = 255
				}
			}
			if err := feedVideoFrame(frame, w, h); err != nil {
				t.Fatalf("feedVideoFrame: %v", err)
			}
			time.Sleep(100 * time.Millisecond)
		}
		deadline := time.Now().Add(6 * time.Second)
		for time.Now().Before(deadline) {
			mu.Lock()
			n := len(pkts)
			mu.Unlock()
			if n >= 3 {
				break
			}
			time.Sleep(80 * time.Millisecond)
		}
		stopVideoEncoder()

		mu.Lock()
		got := append([]pkt(nil), pkts...)
		mu.Unlock()
		if len(got) < 2 {
			t.Fatalf("%s(444=%v) produced too few packets: %d", codec, chroma444, len(got))
		}
		if got[0].meta["codec"] != codec || got[0].meta["key"] != true {
			t.Fatalf("unexpected first packet meta: %+v", got[0].meta)
		}
		if chroma444 && got[0].meta["chroma444"] != true {
			t.Fatalf("expected chroma444=true in meta: %+v", got[0].meta)
		}

		var stream []byte
		for _, p := range got {
			stream = append(stream, p.payload...)
		}
		src := filepath.Join(t.TempDir(), "stream."+decFmt)
		if err := os.WriteFile(src, stream, 0o644); err != nil {
			t.Fatal(err)
		}
		out, err := exec.Command("ffmpeg", "-hide_banner", "-loglevel", "error", "-f", decFmt,
			"-i", src, "-f", "null", "-").CombinedOutput()
		if err != nil {
			t.Fatalf("ffmpeg decode %s failed: %v (%s)", codec, err, string(out))
		}
	}

	runCase("h264", true, "h264")
	runCase("hevc", false, "hevc")
	runCase("hevc", true, "hevc")
}

func TestDedupeAndEqualDisplayModes(t *testing.T) {
	cands := []displayModeCandidate{
		{Width: 800, Height: 600, Freq: 60, BitsPerPel: 32},
		{Width: 1920, Height: 1080, Freq: 60, BitsPerPel: 16},
		{Width: 1920, Height: 1080, Freq: 60, BitsPerPel: 32},
		{Width: 1920, Height: 1080, Freq: 120, BitsPerPel: 32},
		{Width: 3440, Height: 1440, Freq: 99, BitsPerPel: 32},
		{Width: 2560, Height: 1440, Freq: 60, BitsPerPel: 32},
	}
	opts := dedupeDisplayModes(cands)
	if len(opts) != 3 {
		t.Fatalf("expected 3 deduped modes, got %d (%+v)", len(opts), opts)
	}
	if opts[0].Width != 3440 || opts[1].Width != 2560 || opts[2].Width != 1920 || opts[2].Freq != 120 {
		t.Fatalf("unexpected mode sort/dedupe order: %+v", opts)
	}
	a := devModeW{DmPelsWidth: 3440, DmPelsHeight: 1440, DmDisplayFrequency: 99, DmBitsPerPel: 32}
	b := devModeW{DmPelsWidth: 3440, DmPelsHeight: 1440, DmDisplayFrequency: 99, DmBitsPerPel: 32}
	if !displayModesEqual(a, b) {
		t.Fatal("identical modes must compare equal")
	}
	b.DmDisplayFrequency = 60
	if displayModesEqual(a, b) {
		t.Fatal("different refresh rate must not compare equal")
	}
}
