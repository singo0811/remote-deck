//go:build windows

package main

import (
	"image"
	"image/color"
	"testing"
)

func setCursorTestBGRA(buf []byte, w, x, y int, r, g, b, a uint8) {
	off := (y*w + x) * 4
	buf[off+0] = b
	buf[off+1] = g
	buf[off+2] = r
	buf[off+3] = a
}

func makeTransparentCursorTestPix(w, h int) (blackPix []byte, whitePix []byte) {
	blackPix = make([]byte, w*h*4)
	whitePix = make([]byte, w*h*4)
	for i := 0; i < w*h*4; i += 4 {
		// On black background: 0; on white background: 255 -> alpha = 0 (transparent).
		whitePix[i+0] = 255
		whitePix[i+1] = 255
		whitePix[i+2] = 255
		whitePix[i+3] = 255
		blackPix[i+3] = 255
	}
	return blackPix, whitePix
}

func TestBuildCursorNRGBA(t *testing.T) {
	t.Run("xor monochrome I-beam gets white halo", func(t *testing.T) {
		const w, h = 17, 17
		blackPix, whitePix := makeTransparentCursorTestPix(w, h)
		// Top & bottom serifs at y=4 and y=12, x=6..10; vertical stem at x=8, y=4..12.
		for x := 6; x <= 10; x++ {
			setCursorTestBGRA(blackPix, w, x, 4, 255, 255, 255, 255)
			setCursorTestBGRA(whitePix, w, x, 4, 0, 0, 0, 255)
			setCursorTestBGRA(blackPix, w, x, 12, 255, 255, 255, 255)
			setCursorTestBGRA(whitePix, w, x, 12, 0, 0, 0, 255)
		}
		for y := 4; y <= 12; y++ {
			setCursorTestBGRA(blackPix, w, 8, y, 255, 255, 255, 255)
			setCursorTestBGRA(whitePix, w, 8, y, 0, 0, 0, 255)
		}

		img, hasVisible, hadXor := buildCursorNRGBA(blackPix, whitePix, w, h)
		if !hasVisible || !hadXor {
			t.Fatalf("expected hasVisible=true, hadXor=true, got visible=%v xor=%v", hasVisible, hadXor)
		}
		if got := img.NRGBAAt(8, 8); got != (color.NRGBA{R: 18, G: 22, B: 30, A: 255}) {
			t.Fatalf("expected dark stem at (8,8), got %+v", got)
		}
		for _, pt := range [][2]int{{7, 8}, {9, 8}, {8, 3}} {
			if got := img.NRGBAAt(pt[0], pt[1]); got != (color.NRGBA{R: 255, G: 255, B: 255, A: 245}) {
				t.Fatalf("expected cardinal halo at %v, got %+v", pt, got)
			}
		}
		if got := img.NRGBAAt(5, 3); got != (color.NRGBA{R: 255, G: 255, B: 255, A: 195}) {
			t.Fatalf("expected diagonal halo at (5,3), got %+v", got)
		}
		for _, pt := range [][2]int{{0, 0}, {5, 8}, {11, 8}} {
			if got := img.NRGBAAt(pt[0], pt[1]); got.A != 0 {
				t.Fatalf("expected transparent outside halo at %v, got %+v", pt, got)
			}
		}
	})

	t.Run("pure dark non-XOR cursor gets white halo", func(t *testing.T) {
		const w, h = 16, 16
		blackPix, whitePix := makeTransparentCursorTestPix(w, h)
		for y := 3; y <= 12; y++ {
			setCursorTestBGRA(blackPix, w, 8, y, 10, 10, 10, 255)
			setCursorTestBGRA(whitePix, w, 8, y, 10, 10, 10, 255)
		}

		img, hasVisible, hadXor := buildCursorNRGBA(blackPix, whitePix, w, h)
		if !hasVisible || hadXor {
			t.Fatalf("expected hasVisible=true, hadXor=false, got visible=%v xor=%v", hasVisible, hadXor)
		}
		if got := img.NRGBAAt(7, 8); got != (color.NRGBA{R: 255, G: 255, B: 255, A: 245}) {
			t.Fatalf("expected cardinal white halo at (7,8), got %+v", got)
		}
	})

	t.Run("normal black-and-white arrow stays untouched", func(t *testing.T) {
		const w, h = 16, 16
		blackPix, whitePix := makeTransparentCursorTestPix(w, h)
		// Dark outline at (4,4) and white interior at (5,5)
		setCursorTestBGRA(blackPix, w, 4, 4, 0, 0, 0, 255)
		setCursorTestBGRA(whitePix, w, 4, 4, 0, 0, 0, 255)
		setCursorTestBGRA(blackPix, w, 5, 5, 255, 255, 255, 255)
		setCursorTestBGRA(whitePix, w, 5, 5, 255, 255, 255, 255)

		img, hasVisible, hadXor := buildCursorNRGBA(blackPix, whitePix, w, h)
		if !hasVisible || hadXor {
			t.Fatalf("expected hasVisible=true, hadXor=false, got visible=%v xor=%v", hasVisible, hadXor)
		}
		if got := img.NRGBAAt(3, 4); got.A != 0 {
			t.Fatalf("expected normal arrow neighbor (3,4) to remain transparent, got %+v", got)
		}
	})

	t.Run("all transparent cursor reports not visible", func(t *testing.T) {
		const w, h = 16, 16
		blackPix, whitePix := makeTransparentCursorTestPix(w, h)
		_, hasVisible, hadXor := buildCursorNRGBA(blackPix, whitePix, w, h)
		if hasVisible || hadXor {
			t.Fatalf("expected hasVisible=false, hadXor=false, got visible=%v xor=%v", hasVisible, hadXor)
		}
	})

	t.Run("partial channel XOR is detected and haloed", func(t *testing.T) {
		const w, h = 16, 16
		blackPix, whitePix := makeTransparentCursorTestPix(w, h)
		setCursorTestBGRA(blackPix, w, 8, 8, 255, 0, 0, 255)
		setCursorTestBGRA(whitePix, w, 8, 8, 0, 0, 0, 255)

		img, hasVisible, hadXor := buildCursorNRGBA(blackPix, whitePix, w, h)
		if !hasVisible || !hadXor {
			t.Fatalf("expected hasVisible=true, hadXor=true, got visible=%v xor=%v", hasVisible, hadXor)
		}
		if got := img.NRGBAAt(8, 8); got != (color.NRGBA{R: 18, G: 22, B: 30, A: 255}) {
			t.Fatalf("expected XOR pixel at (8,8), got %+v", got)
		}
		if got := img.NRGBAAt(7, 8); got != (color.NRGBA{R: 255, G: 255, B: 255, A: 245}) {
			t.Fatalf("expected cardinal halo at (7,8), got %+v", got)
		}
	})

	t.Run("anti-aliased dark cursor gets white halo", func(t *testing.T) {
		const w, h = 16, 16
		blackPix, whitePix := makeTransparentCursorTestPix(w, h)
		for y := 3; y <= 10; y++ {
			setCursorTestBGRA(blackPix, w, 8, y, 10, 10, 10, 255)
			setCursorTestBGRA(whitePix, w, 8, y, 10, 10, 10, 255)
		}
		// 2 mid-gray AA pixels, 0 bright pixels -> darkRatio = 8/10 = 80% >= 70%
		for y := 4; y <= 5; y++ {
			setCursorTestBGRA(blackPix, w, 9, y, 120, 120, 120, 255)
			setCursorTestBGRA(whitePix, w, 9, y, 120, 120, 120, 255)
		}

		img, hasVisible, hadXor := buildCursorNRGBA(blackPix, whitePix, w, h)
		if !hasVisible || hadXor {
			t.Fatalf("expected hasVisible=true, hadXor=false, got visible=%v xor=%v", hasVisible, hadXor)
		}
		if got := img.NRGBAAt(7, 8); got != (color.NRGBA{R: 255, G: 255, B: 255, A: 245}) {
			t.Fatalf("expected white halo at (7,8), got %+v", got)
		}
	})

	t.Run("black cursor with existing white border stays untouched", func(t *testing.T) {
		const w, h = 16, 16
		blackPix, whitePix := makeTransparentCursorTestPix(w, h)
		for i := 0; i < 12; i++ {
			x, y := 2+(i%4), 2+(i/4)
			setCursorTestBGRA(blackPix, w, x, y, 0, 0, 0, 255)
			setCursorTestBGRA(whitePix, w, x, y, 0, 0, 0, 255)
		}
		for i := 0; i < 8; i++ {
			x, y := 2+i, 6
			setCursorTestBGRA(blackPix, w, x, y, 255, 255, 255, 255)
			setCursorTestBGRA(whitePix, w, x, y, 255, 255, 255, 255)
		}

		img, hasVisible, _ := buildCursorNRGBA(blackPix, whitePix, w, h)
		if !hasVisible {
			t.Fatalf("expected hasVisible=true")
		}
		if got := img.NRGBAAt(1, 2); got.A != 0 {
			t.Fatalf("expected exterior pixel (1,2) untouched, got %+v", got)
		}
	})

	t.Run("pure white un-outlined cursor gets dark halo", func(t *testing.T) {
		const w, h = 16, 16
		blackPix, whitePix := makeTransparentCursorTestPix(w, h)
		for y := 4; y <= 13; y++ {
			setCursorTestBGRA(blackPix, w, 8, y, 250, 250, 250, 255)
			setCursorTestBGRA(whitePix, w, 8, y, 250, 250, 250, 255)
		}

		img, hasVisible, hadXor := buildCursorNRGBA(blackPix, whitePix, w, h)
		if !hasVisible || hadXor {
			t.Fatalf("expected hasVisible=true, hadXor=false, got visible=%v xor=%v", hasVisible, hadXor)
		}
		if got := img.NRGBAAt(7, 8); got != (color.NRGBA{R: 18, G: 22, B: 30, A: 225}) {
			t.Fatalf("expected dark cardinal halo at (7,8), got %+v", got)
		}
		if got := img.NRGBAAt(7, 3); got != (color.NRGBA{R: 18, G: 22, B: 30, A: 170}) {
			t.Fatalf("expected dark diagonal halo at (7,3), got %+v", got)
		}
	})
}

func TestBlendCursorNRGBA(t *testing.T) {
	src := image.NewNRGBA(image.Rect(0, 0, 2, 2))
	src.SetNRGBA(0, 0, color.NRGBA{R: 10, G: 20, B: 30, A: 255})
	src.SetNRGBA(1, 0, color.NRGBA{R: 255, G: 255, B: 255, A: 128})
	src.SetNRGBA(0, 1, color.NRGBA{R: 0, G: 0, B: 0, A: 0})
	src.SetNRGBA(1, 1, color.NRGBA{R: 200, G: 100, B: 50, A: 255})

	dstW, dstH := 4, 4
	bgra := make([]byte, dstW*dstH*4)
	for i := 0; i < len(bgra); i += 4 {
		bgra[i+0] = 128
		bgra[i+1] = 128
		bgra[i+2] = 128
		bgra[i+3] = 255
	}

	blendCursorNRGBA(bgra, dstW, dstH, src, 1, 1, 2, 2)
	// Opaque pixel at (1,1) -> BGRA(30,20,10,255)
	p00 := (1*dstW + 1) * 4
	if bgra[p00+0] != 30 || bgra[p00+1] != 20 || bgra[p00+2] != 10 || bgra[p00+3] != 255 {
		t.Fatalf("opaque BGRA mismatch: got (%d,%d,%d,%d)", bgra[p00], bgra[p00+1], bgra[p00+2], bgra[p00+3])
	}
	// Semi-transparent white A=128 blended over 128 -> ~192
	p10 := (1*dstW + 2) * 4
	if bgra[p10+0] < 190 || bgra[p10+0] > 193 {
		t.Fatalf("semi-transparent blend mismatch: got B=%d", bgra[p10+0])
	}
	// Transparent pixel at (1,2) untouched
	p01 := (2*dstW + 1) * 4
	if bgra[p01+0] != 128 || bgra[p01+1] != 128 || bgra[p01+2] != 128 {
		t.Fatalf("transparent pixel mutated canvas: got (%d,%d,%d)", bgra[p01], bgra[p01+1], bgra[p01+2])
	}

	// Out-of-bounds clipping must not panic.
	blendCursorNRGBA(bgra, dstW, dstH, src, -2, -2, 3, 3)
	blendCursorNRGBA(bgra, dstW, dstH, src, 3, 3, 4, 4)
}

func TestScaleCursorDims(t *testing.T) {
	cw, ch, hx, hy := scaleCursorDims(32, 32, 10, 5)
	if cw != 32 || ch != 32 || hx != 10 || hy != 5 {
		t.Fatalf("32x32 mismatch: got (%d,%d,%d,%d)", cw, ch, hx, hy)
	}

	cw, ch, hx, hy = scaleCursorDims(48, 48, 24, 24)
	if cw != 48 || ch != 48 || hx != 24 || hy != 24 {
		t.Fatalf("48x48 mismatch: got (%d,%d,%d,%d)", cw, ch, hx, hy)
	}

	cw, ch, hx, hy = scaleCursorDims(96, 96, 48, 48)
	if cw != 64 || ch != 64 || hx != 32 || hy != 32 {
		t.Fatalf("96x96 mismatch: got (%d,%d,%d,%d)", cw, ch, hx, hy)
	}

	cw, ch, hx, hy = scaleCursorDims(32, 32, 99, -5)
	if cw != 32 || ch != 32 || hx != 31 || hy != 0 {
		t.Fatalf("clamped hotspot mismatch: got (%d,%d,%d,%d)", cw, ch, hx, hy)
	}
}
