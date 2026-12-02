//go:build windows

package main

import (
	"testing"
	"time"
)

func makeSOLID(w, h int, b, g, r byte) []byte {
	buf := make([]byte, w*h*4)
	for i := 0; i < len(buf); i += 4 {
		buf[i] = b
		buf[i+1] = g
		buf[i+2] = r
		buf[i+3] = 255
	}
	return buf
}

func paintRect(buf []byte, w, x0, y0, rw, rh int, b, g, r byte) {
	for y := y0; y < y0+rh; y++ {
		for x := x0; x < x0+rw; x++ {
			off := (y*w + x) * 4
			buf[off] = b
			buf[off+1] = g
			buf[off+2] = r
			buf[off+3] = 255
		}
	}
}

func TestComputeDirtyRectsMultiBand(t *testing.T) {
	const w, h = 640, 480
	prev := makeSOLID(w, h, 10, 20, 30)
	cur := append([]byte(nil), prev...)
	paintRect(cur, w, 40, 20, 80, 40, 200, 10, 10)
	paintRect(cur, w, 300, 320, 100, 60, 10, 220, 30)

	rects := computeDirtyRects(prev, cur, w, h, maxDirtyRects)
	if len(rects) != 2 {
		t.Fatalf("expected 2 separate dirty rects, got %d (%+v)", len(rects), rects)
	}
	if rects[0].Y > 20 || rects[0].Y+rects[0].H < 60 {
		t.Fatalf("first dirty rect missed top region: %+v", rects[0])
	}
	if rects[1].Y > 320 || rects[1].Y+rects[1].H < 380 {
		t.Fatalf("second dirty rect missed bottom region: %+v", rects[1])
	}
}

func TestSessionFrameStateIsolationAndLRU(t *testing.T) {
	states := make(map[string]*sessionFrameState)
	t0 := time.Unix(1000, 0)
	f1 := makeSOLID(64, 64, 1, 2, 3)
	f2 := makeSOLID(64, 64, 9, 8, 7)

	saveSessionFrameState(states, "s1", f1, 64, 64, 0, "h1", t0)
	saveSessionFrameState(states, "s2", f2, 64, 64, 0, "h2", t0.Add(time.Second))

	s1 := getSessionFrameState(states, "s1")
	s2 := getSessionFrameState(states, "s2")
	if !canUseDirtyAgainstState(s1, true, false, "h1", 64, 64, 0, len(f1)) {
		t.Fatal("s1 should allow dirty with matching hash")
	}
	if canUseDirtyAgainstState(s1, true, false, "h2", 64, 64, 0, len(f1)) {
		t.Fatal("s1 must reject dirty when LastHash does not match s1's stored hash")
	}
	if canUseDirtyAgainstState(s1, true, true, "h1", 64, 64, 0, len(f1)) {
		t.Fatal("s1 must reject dirty when forceKey is set")
	}
	if s2.buf[0] != 9 || s1.buf[0] != 1 {
		t.Fatal("session buffers crossed between s1 and s2")
	}

	saveSessionFrameState(states, "s3", f1, 64, 64, 0, "h3", t0.Add(2*time.Second))
	saveSessionFrameState(states, "s4", f1, 64, 64, 0, "h4", t0.Add(3*time.Second))
	saveSessionFrameState(states, "s5", f1, 64, 64, 0, "h5", t0.Add(4*time.Second))

	if len(states) != maxSessionFrameStates {
		t.Fatalf("expected LRU cap %d, got %d", maxSessionFrameStates, len(states))
	}
	if getSessionFrameState(states, "s1") != nil {
		t.Fatal("expected oldest session s1 to be evicted")
	}
}
