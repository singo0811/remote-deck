//go:build windows

package main

import (
	"testing"
	"time"
)

func TestPrivacyScreenOverlayClickThroughAndLifecycle(t *testing.T) {
	t.Cleanup(func() {
		_ = setPrivacyScreen(false)
	})

	for cycle := 0; cycle < 2; cycle++ {
		t0 := time.Now()
		if err := setPrivacyScreen(true); err != nil {
			t.Fatalf("cycle %d setPrivacyScreen(true) failed: %v", cycle, err)
		}
		if elapsed := time.Since(t0); elapsed > time.Second {
			t.Fatalf("cycle %d setPrivacyScreen(true) took too long: %v", cycle, elapsed)
		}

		privacyMu.Lock()
		hwnd := privacyHwnd
		privacyMu.Unlock()
		if hwnd == 0 {
			t.Fatalf("cycle %d expected non-zero privacyHwnd", cycle)
		}

		idx := gwlExStyle
		exStyle, _, _ := procGetWindowLongPtrW.Call(hwnd, uintptr(idx))
		if (exStyle & wsExLayered) == 0 {
			t.Fatalf("cycle %d expected WS_EX_LAYERED on privacy overlay, got exStyle=0x%x", cycle, exStyle)
		}
		if (exStyle & wsExTransparent) == 0 {
			t.Fatalf("cycle %d expected WS_EX_TRANSPARENT on privacy overlay, got exStyle=0x%x", cycle, exStyle)
		}
		if (exStyle & wsExTopmost) == 0 {
			t.Fatalf("cycle %d expected WS_EX_TOPMOST on privacy overlay, got exStyle=0x%x", cycle, exStyle)
		}

		if err := setPrivacyScreen(false); err != nil {
			t.Fatalf("cycle %d setPrivacyScreen(false) failed: %v", cycle, err)
		}
		privacyMu.Lock()
		closedHwnd := privacyHwnd
		privacyMu.Unlock()
		if closedHwnd != 0 {
			t.Fatalf("cycle %d expected privacyHwnd=0 after disable, got 0x%x", cycle, closedHwnd)
		}
	}
}

func TestEncoderBitrateAndStopSafe(t *testing.T) {
	cases := []struct {
		w, h, fps, q int
	}{
		{0, 0, 0, 50},
		{640, 360, 12, 30},
		{1920, 1080, 24, 80},
		{3840, 2160, 30, 95},
	}
	for _, tc := range cases {
		kbps := encoderTargetKbps(tc.w, tc.h, tc.fps, tc.q)
		if kbps < 800 || kbps > 45000 {
			t.Fatalf("encoderTargetKbps(%+v) = %d out of [800, 45000]", tc, kbps)
		}
		crf := encoderSharpCrf(tc.q)
		if crf < 12 || crf > 32 {
			t.Fatalf("encoderSharpCrf(%d) = %d out of [12, 32]", tc.q, crf)
		}
	}
	stopVideoEncoder()
}
