//go:build windows

package main

import (
	"bytes"
	"encoding/base64"
	"encoding/binary"
	"fmt"
	"hash/fnv"
	"image"
	"image/color"
	"image/jpeg"
	"image/png"
	"os"
	"runtime"
	"sync"
	"syscall"
	"time"
	"unsafe"
)

var (
	user32   = syscall.NewLazyDLL("user32.dll")
	gdi32    = syscall.NewLazyDLL("gdi32.dll")
	kernel32 = syscall.NewLazyDLL("kernel32.dll")

	procSetProcessDpiAwarenessContext = user32.NewProc("SetProcessDpiAwarenessContext")
	procSetProcessDPIAware            = user32.NewProc("SetProcessDPIAware")
	procEnumDisplayMonitors           = user32.NewProc("EnumDisplayMonitors")
	procGetMonitorInfoW               = user32.NewProc("GetMonitorInfoW")
	procGetDC                         = user32.NewProc("GetDC")
	procReleaseDC                     = user32.NewProc("ReleaseDC")
	procGetSystemMetrics              = user32.NewProc("GetSystemMetrics")
	procGetCursorPos                  = user32.NewProc("GetCursorPos")
	procGetCursorInfo                 = user32.NewProc("GetCursorInfo")
	procGetIconInfo                   = user32.NewProc("GetIconInfo")
	procDrawIconEx                    = user32.NewProc("DrawIconEx")
	procLoadCursorW                   = user32.NewProc("LoadCursorW")

	procCreateCompatibleDC     = gdi32.NewProc("CreateCompatibleDC")
	procDeleteDC               = gdi32.NewProc("DeleteDC")
	procCreateCompatibleBitmap = gdi32.NewProc("CreateCompatibleBitmap")
	procCreateDIBSection       = gdi32.NewProc("CreateDIBSection")
	procGdiFlush               = gdi32.NewProc("GdiFlush")
	procSelectObject           = gdi32.NewProc("SelectObject")
	procDeleteObject           = gdi32.NewProc("DeleteObject")
	procBitBlt                 = gdi32.NewProc("BitBlt")
	procStretchBlt             = gdi32.NewProc("StretchBlt")
	procSetStretchBltMode      = gdi32.NewProc("SetStretchBltMode")
	procSetBrushOrgEx          = gdi32.NewProc("SetBrushOrgEx")
	procGetDIBits              = gdi32.NewProc("GetDIBits")
	procGetObjectW             = gdi32.NewProc("GetObjectW")
)

const (
	smXVirtualScreen   = 76
	smYVirtualScreen   = 77
	smCXVirtualScreen  = 78
	smCYVirtualScreen  = 79
	srccopy            = 0x00CC0020
	captureblt         = 0x40000000
	halftoneStretch    = 4
	biRGB              = 0
	dibRGBColors       = 0
	monitorinfoPrimary = 1
	cursorShowing      = 0x00000001
	diNormal           = 0x0003
)

type rect struct {
	Left, Top, Right, Bottom int32
}

type point struct {
	X, Y int32
}

type monitorInfoExW struct {
	CbSize    uint32
	RcMonitor rect
	RcWork    rect
	DwFlags   uint32
	SzDevice  [32]uint16
}

type bitmapInfoHeader struct {
	BiSize          uint32
	BiWidth         int32
	BiHeight        int32
	BiPlanes        uint16
	BiBitCount      uint16
	BiCompression   uint32
	BiSizeImage     uint32
	BiXPelsPerMeter int32
	BiYPelsPerMeter int32
	BiClrUsed       uint32
	BiClrImportant  uint32
}

type displayInfo struct {
	ID      int                 `json:"id"`
	Name    string              `json:"name"`
	Left    int                 `json:"left"`
	Top     int                 `json:"top"`
	Width   int                 `json:"width"`
	Height  int                 `json:"height"`
	Primary bool                `json:"primary"`
	Modes   []displayModeOption `json:"modes,omitempty"`
}

func initPlatform() {
	// Per-Monitor DPI Aware v2 = -4
	dpiCtx := ^uintptr(3)
	r, _, _ := procSetProcessDpiAwarenessContext.Call(dpiCtx)
	if r == 0 {
		procSetProcessDPIAware.Call()
	}
}

type cursorInfo struct {
	CbSize      uint32
	Flags       uint32
	HCursor     uintptr
	PtScreenPos point
}

type iconInfo struct {
	FIcon    int32
	XHotspot uint32
	YHotspot uint32
	HbmMask  uintptr
	HbmColor uintptr
}

type winBitmap struct {
	BmType       int32
	BmWidth      int32
	BmHeight     int32
	BmWidthBytes int32
	BmPlanes     uint16
	BmBitsPixel  uint16
	BmBits       uintptr
}

type sessionFrameState struct {
	buf      []byte
	w        int
	h        int
	dispID   int
	hash     string
	lastUsed time.Time
}

const maxSessionFrameStates = 4

var (
	dispCacheMu      sync.RWMutex
	dispCache        []displayInfo
	dispCacheAt      time.Time
	captureMu        sync.Mutex
	captureRawBuf    []byte
	sessionFrames    = make(map[string]*sessionFrameState)
	dxgiCachedHash   string
	dxgiCachedW      int
	dxgiCachedH      int
	dxgiCachedDispID int
	roiVideoBuf      []byte
	prevVideoRoiKey  string
	captureRGBA      *image.RGBA
	captureJpegBuf   bytes.Buffer
	captureRefineBuf bytes.Buffer
	// Reused across frames: allocating tens of MB per frame caused GC spikes
	// (capture p95 was 69ms with a 129ms tail).
	subPixBuf     []byte
	stripPixBufs  [][]byte
	stripJpegBufs []bytes.Buffer

	cachedMemDC   uintptr
	cachedDibBmp  uintptr
	cachedOldObj  uintptr
	cachedDibPtr  uintptr
	cachedDibW    int
	cachedDibH    int
)

func invalidateCaptureCache() {
	captureMu.Lock()
	dxgiCachedHash = ""
	dxgiState.cachedOutW = 0
	dxgiState.cachedOutH = 0
	captureMu.Unlock()
}

func normalizeSessionKey(sessionID string) string {
	if sessionID == "" {
		return "default"
	}
	return sessionID
}

func getSessionFrameState(states map[string]*sessionFrameState, sessionID string) *sessionFrameState {
	return states[normalizeSessionKey(sessionID)]
}

func canUseDirtyAgainstState(st *sessionFrameState, allowDirty, forceKey bool, lastHash string, outW, outH, dispID, needRaw int) bool {
	if !allowDirty || forceKey || lastHash == "" || st == nil {
		return false
	}
	return st.hash == lastHash && st.w == outW && st.h == outH && st.dispID == dispID && len(st.buf) == needRaw
}

func saveSessionFrameState(states map[string]*sessionFrameState, sessionID string, raw []byte, outW, outH, dispID int, hash string, now time.Time) {
	key := normalizeSessionKey(sessionID)
	st := states[key]
	if st == nil {
		if len(states) >= maxSessionFrameStates {
			var oldestKey string
			var oldestAt time.Time
			for k, v := range states {
				if oldestKey == "" || v.lastUsed.Before(oldestAt) {
					oldestKey = k
					oldestAt = v.lastUsed
				}
			}
			if oldestKey != "" {
				delete(states, oldestKey)
			}
		}
		st = &sessionFrameState{}
		states[key] = st
	}
	need := len(raw)
	if cap(st.buf) < need {
		st.buf = make([]byte, need)
	}
	st.buf = st.buf[:need]
	copy(st.buf, raw)
	st.w = outW
	st.h = outH
	st.dispID = dispID
	st.hash = hash
	st.lastUsed = now
}

func listDisplaysFresh() ([]displayInfo, error) {
	displays, err := listDisplaysRaw()
	if err != nil {
		return nil, err
	}
	dispCacheMu.Lock()
	dispCache = displays
	dispCacheAt = time.Now()
	dispCacheMu.Unlock()
	return displays, nil
}

func listDisplaysCached() ([]displayInfo, error) {
	dispCacheMu.RLock()
	if len(dispCache) > 0 && time.Since(dispCacheAt) < 2*time.Second {
		out := dispCache
		dispCacheMu.RUnlock()
		return out, nil
	}
	dispCacheMu.RUnlock()
	return listDisplaysFresh()
}

func listDisplays() ([]displayInfo, error) {
	return listDisplaysFresh()
}

var (
	enumDisplaysMu   sync.Mutex
	enumDisplaysOnce sync.Once
	enumDisplaysCb   uintptr
	enumDisplaysBuf  []displayInfo
)

func initEnumDisplaysCallback() {
	enumDisplaysOnce.Do(func() {
		enumDisplaysCb = syscall.NewCallback(func(hMonitor uintptr, hdcMonitor uintptr, lprcMonitor *rect, dwData uintptr) uintptr {
			var mi monitorInfoExW
			mi.CbSize = uint32(unsafe.Sizeof(mi))
			ret, _, _ := procGetMonitorInfoW.Call(hMonitor, uintptr(unsafe.Pointer(&mi)))
			if ret != 0 {
				name := syscall.UTF16ToString(mi.SzDevice[:])
				if name == "" {
					name = fmt.Sprintf("Display %d", len(enumDisplaysBuf)+1)
				}
				enumDisplaysBuf = append(enumDisplaysBuf, displayInfo{
					ID:      len(enumDisplaysBuf),
					Name:    name,
					Left:    int(mi.RcMonitor.Left),
					Top:     int(mi.RcMonitor.Top),
					Width:   int(mi.RcMonitor.Right - mi.RcMonitor.Left),
					Height:  int(mi.RcMonitor.Bottom - mi.RcMonitor.Top),
					Primary: (mi.DwFlags & monitorinfoPrimary) != 0,
					Modes:   enumerateDisplayModes(name),
				})
			}
			return 1
		})
	})
}

func listDisplaysRaw() ([]displayInfo, error) {
	initEnumDisplaysCallback()
	enumDisplaysMu.Lock()
	enumDisplaysBuf = nil
	ret, _, err := procEnumDisplayMonitors.Call(0, 0, enumDisplaysCb, 0)
	displays := make([]displayInfo, len(enumDisplaysBuf))
	copy(displays, enumDisplaysBuf)
	enumDisplaysBuf = nil
	enumDisplaysMu.Unlock()
	if ret == 0 && len(displays) == 0 {
		return nil, fmt.Errorf("EnumDisplayMonitors failed: %v", err)
	}
	if len(displays) == 0 {
		w, _, _ := procGetSystemMetrics.Call(smCXVirtualScreen)
		h, _, _ := procGetSystemMetrics.Call(smCYVirtualScreen)
		l, _, _ := procGetSystemMetrics.Call(smXVirtualScreen)
		t, _, _ := procGetSystemMetrics.Call(smYVirtualScreen)
		displays = append(displays, displayInfo{
			ID:      0,
			Name:    "Primary",
			Left:    int(int32(l)),
			Top:     int(int32(t)),
			Width:   int(int32(w)),
			Height:  int(int32(h)),
			Primary: true,
		})
	}
	return displays, nil
}

func resolveDisplay(displayID int) (displayInfo, error) {
	displays, err := listDisplaysCached()
	if err != nil {
		return displayInfo{}, err
	}
	if displayID >= 0 && displayID < len(displays) {
		return displays[displayID], nil
	}
	for _, d := range displays {
		if d.Primary {
			return d, nil
		}
	}
	return displays[0], nil
}

// Go-side pacing: the node/Electron main loop cannot fire timers on time while it
// drains frame pipes, so the producer enforces the cadence itself. Callers may
// simply request frames back-to-back; each call returns at the next slot.
var (
	paceMu       sync.Mutex
	paceNextSlot time.Time
)

func waitForSlot(paceMS int) {
	if paceMS <= 0 {
		return
	}
	paceMu.Lock()
	now := time.Now()
	if paceNextSlot.IsZero() || paceNextSlot.Before(now.Add(-time.Duration(paceMS)*2*time.Millisecond)) {
		paceNextSlot = now
	}
	slot := paceNextSlot
	paceMu.Unlock()

	if wait := time.Until(slot); wait > 0 {
		time.Sleep(wait)
	}
	paceMu.Lock()
	paceNextSlot = paceNextSlot.Add(time.Duration(paceMS) * time.Millisecond)
	paceMu.Unlock()
}

type captureJobResult struct {
	meta map[string]any
	data []byte
	err  error
}

type captureJob struct {
	req    captureReq
	respCh chan captureJobResult
}

var (
	captureWorkerOnce sync.Once
	captureJobCh      chan captureJob
)

func ensureCaptureWorker() chan captureJob {
	captureWorkerOnce.Do(func() {
		ch := make(chan captureJob, 16)
		captureJobCh = ch
		go func() {
			runtime.LockOSThread()
			for job := range ch {
				meta, data, err := captureDisplayWorker(job.req)
				job.respCh <- captureJobResult{meta: meta, data: data, err: err}
			}
		}()
	})
	return captureJobCh
}

func captureDisplay(req captureReq) (map[string]any, []byte, error) {
	waitForSlot(req.PaceMS)
	job := captureJob{
		req:    req,
		respCh: make(chan captureJobResult, 1),
	}
	ensureCaptureWorker() <- job
	res := <-job.respCh
	return res.meta, res.data, res.err
}

var captureDesktopTracker stickyDesktopTracker

func captureDisplayWorker(req captureReq) (map[string]any, []byte, error) {
	startedAt := time.Now()
	captureMu.Lock()
	defer captureMu.Unlock()

	// When running as SYSTEM in the interactive session, stay attached to the
	// active input desktop across frames and only release DXGI when the desktop
	// actually transitions (Default <-> Winlogon).
	captureDesktopTracker.syncInputDesktop(func() { dxgiState.release() })

	disp, err := resolveDisplay(req.DisplayID)
	if err != nil {
		return nil, nil, err
	}
	if disp.Width <= 0 || disp.Height <= 0 {
		return nil, nil, fmt.Errorf("invalid display size %dx%d", disp.Width, disp.Height)
	}

	scale := req.Scale
	if scale <= 0.1 || scale > 1.0 {
		scale = 0.75
	}
	quality := req.Quality
	if quality < 15 || quality > 100 {
		quality = 70
	}

	outW := int(float64(disp.Width) * scale)
	outH := int(float64(disp.Height) * scale)
	if req.MaxWidth > 0 && outW > req.MaxWidth && disp.Width > 0 {
		outW = req.MaxWidth
		outH = int(float64(disp.Height) * float64(req.MaxWidth) / float64(disp.Width))
	}
	if req.Video || req.RefineLossless {
		// yuv420p encoders require even width and height; keep idle refine aligned.
		outW &^= 1
		outH &^= 1
	}
	if outW < 64 {
		outW = 64
	}
	if outH < 64 {
		outH = 64
	}

	hdcScreen, _, err := procGetDC.Call(0)
	if hdcScreen == 0 {
		return nil, nil, fmt.Errorf("GetDC failed: %v", err)
	}
	defer procReleaseDC.Call(0, hdcScreen)

	if err := ensureCaptureSurface(hdcScreen, outW, outH); err != nil {
		return nil, nil, err
	}
	hdcMem := cachedMemDC
	needRaw := outW * outH * 4
	raw := unsafe.Slice((*byte)(unsafe.Pointer(cachedDibPtr)), needRaw)

	captureBackend := "dxgi"
	capBackendStart := time.Now()
	usedDxgi, desktopChanged, dxgiErr := dxgiState.captureToBuffer(disp, raw, outW, outH)
	backendMs := float64(time.Since(capBackendStart).Microseconds()) / 1000
	if !usedDxgi || dxgiErr != nil {
		captureBackend = "gdi"
		rop := uintptr(srccopy)
		if os.Getenv("REMOTEDECK_GDI_CAPTUREBLT") == "1" {
			rop |= captureblt
		}
		if outW == disp.Width && outH == disp.Height {
			ok, _, err := procBitBlt.Call(
				hdcMem, 0, 0, uintptr(outW), uintptr(outH),
				hdcScreen, uintptr(disp.Left), uintptr(disp.Top),
				rop,
			)
			if ok == 0 {
				return nil, nil, fmt.Errorf("BitBlt failed: %v", err)
			}
		} else {
			procSetStretchBltMode.Call(hdcMem, halftoneStretch)
			procSetBrushOrgEx.Call(hdcMem, 0, 0, 0)
			ok, _, err := procStretchBlt.Call(
				hdcMem, 0, 0, uintptr(outW), uintptr(outH),
				hdcScreen, uintptr(disp.Left), uintptr(disp.Top), uintptr(disp.Width), uintptr(disp.Height),
				rop,
			)
			if ok == 0 {
				return nil, nil, fmt.Errorf("StretchBlt failed: %v", err)
			}
		}
	}

	if !req.SeparateCursor {
		drawSystemCursor(hdcMem, raw, disp, outW, outH)
		dxgiCachedHash = ""
	}
	procGdiFlush.Call()

	cursor := readNormalizedCursor(disp)
	var cursorShapeOut map[string]any
	if req.SeparateCursor {
		if shape := captureCursorShape(); shape != nil && shape.ID != req.CursorShapeID {
			cursorShapeOut = map[string]any{
				"id":  shape.ID,
				"w":   shape.W,
				"h":   shape.H,
				"hx":  shape.HotX,
				"hy":  shape.HotY,
				"png": shape.PngB64,
			}
			if shape.CSS != "" {
				cursorShapeOut["css"] = shape.CSS
			}
		}
	}

	// Fast unchanged path when DXGI reported no desktop damage and cursor is separate.
	if usedDxgi && !desktopChanged && !req.ForceKey && !req.RefineLossless && !req.Video &&
		req.SeparateCursor && req.LastHash != "" && dxgiCachedHash == req.LastHash &&
		dxgiCachedW == outW && dxgiCachedH == outH && dxgiCachedDispID == disp.ID {
		resp := map[string]any{
			"reqId":        req.ReqID,
			"displayId":    disp.ID,
			"width":        outW,
			"height":       outH,
			"nativeWidth":  disp.Width,
			"nativeHeight": disp.Height,
			"seq":          req.Seq,
			"hash":         dxgiCachedHash,
			"unchanged":    true,
			"cursorX":      cursor.nx,
			"cursorY":      cursor.ny,
		}
		if cursorShapeOut != nil {
			resp["cursorShape"] = cursorShapeOut
		}
		return resp, nil, nil
	}

	// Compute sampled FNV-1a hash + cursor position to skip unchanged frames quickly
	h := fnv.New64a()
	step := 64
	for i := 0; i < len(raw); i += step {
		end := i + 16
		if end > len(raw) {
			end = len(raw)
		}
		_, _ = h.Write(raw[i:end])
	}
	if !req.SeparateCursor {
		var curBuf [8]byte
		binary.LittleEndian.PutUint32(curBuf[0:4], uint32(cursor.px))
		binary.LittleEndian.PutUint32(curBuf[4:8], uint32(cursor.py))
		_, _ = h.Write(curBuf[:])
	}
	frameHash := fmt.Sprintf("%x", h.Sum64())
	if usedDxgi && req.SeparateCursor {
		dxgiCachedHash = frameHash
		dxgiCachedW = outW
		dxgiCachedH = outH
		dxgiCachedDispID = disp.ID
	} else {
		dxgiCachedHash = ""
	}

	// Idle static sharpness refinement: emit one lossless PNG (full 4:4:4 RGB)
	// frame when the desktop rests without disturbing the active video encoder.
	if req.RefineLossless {
		return encodeRefineFrame(raw, outW, outH, disp, req, cursor, cursorShapeOut, frameHash, captureBackend, backendMs, usedDxgi, startedAt)
	}

	// Video stream mode: pipe raw BGRA (or ROI crop) straight into ffmpeg.
	if req.Video {
		roiKey := ""
		var roiMeta *videoRoiMeta
		vidBuf := raw
		vidW := outW
		vidH := outH
		if req.RoiW > 0.01 && req.RoiH > 0.01 {
			cx := int(req.RoiX * float64(outW))
			cy := int(req.RoiY * float64(outH))
			cw := int(req.RoiW * float64(outW))
			ch := int(req.RoiH * float64(outH))
			if cx < 0 { cx = 0 }
			if cy < 0 { cy = 0 }
			cw &^= 1
			ch &^= 1
			if cw < 64 { cw = 64 }
			if ch < 64 { ch = 64 }
			if cx+cw > outW { cx = outW - cw }
			if cy+ch > outH { cy = outH - ch }
			if cx < 0 { cx = 0; cw = outW &^ 1 }
			if cy < 0 { cy = 0; ch = outH &^ 1 }
			roiKey = fmt.Sprintf("%d:%d:%d:%d:%d:%d", cx, cy, cw, ch, outW, outH)
			needCrop := cw * ch * 4
			if len(roiVideoBuf) < needCrop {
				roiVideoBuf = make([]byte, needCrop)
			}
			cropBuf := roiVideoBuf[:needCrop]
			rowBytes := cw * 4
			srcStride := outW * 4
			for row := 0; row < ch; row++ {
				srcOff := (cy+row)*srcStride + cx*4
				dstOff := row * rowBytes
				copy(cropBuf[dstOff:dstOff+rowBytes], raw[srcOff:srcOff+rowBytes])
			}
			vidBuf = cropBuf
			vidW = cw
			vidH = ch
			roiMeta = &videoRoiMeta{
				X:          float64(cx) / float64(outW),
				Y:          float64(cy) / float64(outH),
				W:          float64(cw) / float64(outW),
				H:          float64(ch) / float64(outH),
				FullWidth:  outW,
				FullHeight: outH,
			}
		}
		if !req.ForceKey && req.LastHash != "" && req.LastHash == frameHash && prevVideoRoiKey == roiKey && videoRunning.Load() {
			resp := map[string]any{
				"reqId":        req.ReqID,
				"displayId":    disp.ID,
				"width":        vidW,
				"height":       vidH,
				"nativeWidth":  disp.Width,
				"nativeHeight": disp.Height,
				"seq":          req.Seq,
				"hash":         frameHash,
				"unchanged":    true,
				"cursorX":      cursor.nx,
				"cursorY":      cursor.ny,
				"video":        true,
				"backend":      captureBackend,
				"bt":           backendMs,
				"gdi":          !usedDxgi,
			}
			if cursorShapeOut != nil {
				resp["cursorShape"] = cursorShapeOut
			}
			return resp, nil, nil
		}
		if req.ForceKey {
			stopVideoEncoder()
		}
		prevVideoRoiKey = roiKey
		setVideoRoiMeta(roiMeta)
		if err := startVideoEncoderIfNeededWithBitrate(vidW, vidH, req.FPS, req.Quality, req.TargetKbps, req.VideoCodec, req.Chroma444); err != nil {
			return nil, nil, err
		}
		if err := feedVideoFrame(vidBuf, vidW, vidH); err != nil {
			return nil, nil, err
		}
		resp := map[string]any{
			"reqId":        req.ReqID,
			"displayId":    disp.ID,
			"width":        vidW,
			"height":       vidH,
			"nativeWidth":  disp.Width,
			"nativeHeight": disp.Height,
			"seq":          req.Seq,
			"hash":         frameHash,
			"unchanged":    false,
			"cursorX":      cursor.nx,
			"cursorY":      cursor.ny,
			"video":        true,
			"backend":      captureBackend,
			"bt":           backendMs,
			"gdi":          !usedDxgi,
			"codec":        normalizeVideoCodec(req.VideoCodec),
		}
		if roiMeta != nil {
			resp["fullWidth"] = outW
			resp["fullHeight"] = outH
			resp["roi"] = map[string]float64{"x": roiMeta.X, "y": roiMeta.Y, "w": roiMeta.W, "h": roiMeta.H}
		}
		if cursorShapeOut != nil {
			resp["cursorShape"] = cursorShapeOut
		}
		return resp, nil, nil
	}

	if req.LastHash != "" && req.LastHash == frameHash {
		resp := map[string]any{
			"reqId":        req.ReqID,
			"displayId":    disp.ID,
			"width":        outW,
			"height":       outH,
			"nativeWidth":  disp.Width,
			"nativeHeight": disp.Height,
			"seq":          req.Seq,
			"hash":         frameHash,
			"unchanged":    true,
			"cursorX":      cursor.nx,
			"cursorY":      cursor.ny,
		}
		if cursorShapeOut != nil {
			resp["cursorShape"] = cursorShapeOut
		}
		return resp, nil, nil
	}

	// Detect dirty regions only when the previous frame state belongs to this
	// exact session, display, resolution, and baseline hash.
	useDirty := false
	var rects []dirtyRect
	sessState := getSessionFrameState(sessionFrames, req.SessionID)
	if canUseDirtyAgainstState(sessState, req.AllowDirty, req.ForceKey, req.LastHash, outW, outH, disp.ID, needRaw) {
		rects = computeDirtyRects(sessState.buf, raw, outW, outH, maxDirtyRects)
		if len(rects) == 0 {
			saveSessionFrameState(sessionFrames, req.SessionID, raw, outW, outH, disp.ID, frameHash, startedAt)
			resp := map[string]any{
				"reqId":        req.ReqID,
				"displayId":    disp.ID,
				"width":        outW,
				"height":       outH,
				"nativeWidth":  disp.Width,
				"nativeHeight": disp.Height,
				"seq":          req.Seq,
				"hash":         frameHash,
				"unchanged":    true,
				"cursorX":      cursor.nx,
				"cursorY":      cursor.ny,
			}
			if cursorShapeOut != nil {
				resp["cursorShape"] = cursorShapeOut
			}
			return resp, nil, nil
		}
		total := 0
		for _, r := range rects {
			total += r.W * r.H
		}
		if total > 0 && total*100 < outW*outH*45 {
			useDirty = true
		}
	}

	saveSessionFrameState(sessionFrames, req.SessionID, raw, outW, outH, disp.ID, frameHash, startedAt)

	baseMeta := func() map[string]any {
		m := map[string]any{
			"reqId":        req.ReqID,
			"displayId":    disp.ID,
			"width":        outW,
			"height":       outH,
			"nativeWidth":  disp.Width,
			"nativeHeight": disp.Height,
			"seq":          req.Seq,
			"hash":         frameHash,
			"unchanged":    false,
			"cursorX":      cursor.nx,
			"cursorY":      cursor.ny,
			"backend":      captureBackend,
			"bt":           backendMs,
			"gdi":          !usedDxgi,
			"t":            float64(time.Since(startedAt).Microseconds()) / 1000,
		}
		if cursorShapeOut != nil {
			m["cursorShape"] = cursorShapeOut
		}
		return m
	}

	encodeRect := func(r dirtyRect, buf *bytes.Buffer) ([]byte, error) {
		need := r.W * r.H * 4
		if cap(subPixBuf) < need {
			subPixBuf = make([]byte, need)
		}
		subImg := &image.RGBA{Pix: subPixBuf[:need], Stride: r.W * 4, Rect: image.Rect(0, 0, r.W, r.H)}
		bgraSubToRgba(raw, subImg.Pix, outW, r.X, r.Y, r.W, r.H)
		if err := jpeg.Encode(buf, subImg, &jpeg.Options{Quality: quality}); err != nil {
			return nil, err
		}
		out := make([]byte, buf.Len())
		copy(out, buf.Bytes())
		return out, nil
	}

	if useDirty {
		// Emit rects[0..n-2] with more=true and return the final rect so the
		// caller knows when the complete batch for this reqId has arrived.
		for i := 0; i < len(rects)-1; i++ {
			r := rects[i]
			captureJpegBuf.Reset()
			extra, encErr := encodeRect(r, &captureJpegBuf)
			if encErr != nil {
				return nil, nil, encErr
			}
			m := baseMeta()
			m["dirty"] = map[string]int{"x": r.X, "y": r.Y, "w": r.W, "h": r.H}
			m["more"] = true
			writeScreenFrame(m, extra)
		}
		last := rects[len(rects)-1]
		captureJpegBuf.Reset()
		jpegBytes, err := encodeRect(last, &captureJpegBuf)
		if err != nil {
			return nil, nil, err
		}
		meta := baseMeta()
		meta["dirty"] = map[string]int{"x": last.X, "y": last.Y, "w": last.W, "h": last.H}
		return meta, jpegBytes, nil
	}

	// Region-of-interest: encode only the requested sub-rectangle, at 1:1 pixels.
	if req.RoiW > 0.01 && req.RoiH > 0.01 {
		cx := int(req.RoiX * float64(outW))
		cy := int(req.RoiY * float64(outH))
		cw := int(req.RoiW * float64(outW))
		ch := int(req.RoiH * float64(outH))
		if cx < 0 { cx = 0 }
		if cy < 0 { cy = 0 }
		if cx+cw > outW { cw = outW - cx }
		if cy+ch > outH { ch = outH - cy }
		if cw > 8 && ch > 8 {
			need := cw * ch * 4
			if cap(subPixBuf) < need {
				subPixBuf = make([]byte, need)
			}
			sub := &image.RGBA{Pix: subPixBuf[:need], Stride: cw * 4, Rect: image.Rect(0, 0, cw, ch)}
			bgraSubToRgba(raw, sub.Pix, outW, cx, cy, cw, ch)
			captureJpegBuf.Reset()
			if err := jpeg.Encode(&captureJpegBuf, sub, &jpeg.Options{Quality: quality}); err != nil {
				return nil, nil, err
			}
			out := make([]byte, captureJpegBuf.Len())
			copy(out, captureJpegBuf.Bytes())
			m := baseMeta()
			m["width"] = cw
			m["height"] = ch
			m["fullWidth"] = outW
			m["fullHeight"] = outH
			m["roi"] = map[string]float64{"x": req.RoiX, "y": req.RoiY, "w": req.RoiW, "h": req.RoiH}
			return m, out, nil
		}
	}

	// Split the full frame into horizontal strips encoded in parallel: JPEG is
	// single-threaded, and on >=1280px desktops that was the fps ceiling.
	// Each strip is a valid JPEG, sent as an independent dirty rectangle, which
	// the client already knows how to composite.
	//
	// Never split the "keyframe" (lastHash == "" or forceKey: the client lost its
	// baseline, e.g. after a scale/zoom change): it must arrive as ONE plain
	// frame so the client can resize its canvas before patches land.
	keyFrame := req.LastHash == "" || req.ForceKey
	if req.AllowDirty && !req.SingleFrame && !keyFrame && outW >= 1280 && outH >= 240 && quality >= 50 {
		stripCount := runtime.NumCPU()
		if outW < 1800 {
			if stripCount > 4 {
				stripCount = 4
			}
		} else if stripCount > 6 {
			stripCount = 6
		}
		if stripCount > 1 {
			stripH := (outH + stripCount - 1) / stripCount
			type stripResult struct {
				idx  int
				y0   int
				h    int
				data []byte
				err  error
			}
			results := make([]stripResult, stripCount)
			for len(stripPixBufs) < stripCount {
				stripPixBufs = append(stripPixBufs, nil)
			}
			for len(stripJpegBufs) < stripCount {
				var nb bytes.Buffer
				stripJpegBufs = append(stripJpegBufs, nb)
			}
			var wg sync.WaitGroup
			activeStrips := 0
			for i := 0; i < stripCount; i++ {
				y0 := i * stripH
				y1 := y0 + stripH
				if y1 > outH {
					y1 = outH
				}
				if y0 >= y1 {
					break
				}
				activeStrips++
				wg.Add(1)
				go func(idx, top, bottom int) {
					defer wg.Done()
					sh := bottom - top
					need := outW * sh * 4
					if cap(stripPixBufs[idx]) < need {
						stripPixBufs[idx] = make([]byte, need)
					}
					sub := &image.RGBA{Pix: stripPixBufs[idx][:need], Stride: outW * 4, Rect: image.Rect(0, 0, outW, sh)}
					bgraSubToRgba(raw, sub.Pix, outW, 0, top, outW, sh)
					buf := &stripJpegBufs[idx]
					buf.Reset()
					if err := jpeg.Encode(buf, sub, &jpeg.Options{Quality: quality}); err != nil {
						results[idx] = stripResult{idx: idx, err: err}
						return
					}
					out := make([]byte, buf.Len())
					copy(out, buf.Bytes())
					results[idx] = stripResult{idx: idx, y0: top, h: bottom - top, data: out}
				}(i, y0, y1)
			}
			wg.Wait()

			valid := make([]stripResult, 0, activeStrips)
			allStripsOK := true
			for i := 0; i < activeStrips; i++ {
				r := results[i]
				if r.err != nil || len(r.data) == 0 {
					allStripsOK = false
					break
				}
				valid = append(valid, r)
			}
			if allStripsOK && len(valid) > 0 {
				for i := 0; i < len(valid)-1; i++ {
					r := valid[i]
					m := baseMeta()
					m["dirty"] = map[string]int{"x": 0, "y": r.y0, "w": outW, "h": r.h}
					m["more"] = true
					writeScreenFrame(m, r.data)
				}
				last := valid[len(valid)-1]
				meta := baseMeta()
				meta["dirty"] = map[string]int{"x": 0, "y": last.y0, "w": outW, "h": last.h}
				return meta, last.data, nil
			}
		}
	}

	if captureRGBA == nil || captureRGBA.Bounds().Dx() != outW || captureRGBA.Bounds().Dy() != outH {
		captureRGBA = image.NewRGBA(image.Rect(0, 0, outW, outH))
	}
	rgba := captureRGBA
	bgraToRgbaParallel(raw, rgba.Pix, outW, outH)

	captureJpegBuf.Reset()
	if err := jpeg.Encode(&captureJpegBuf, rgba, &jpeg.Options{Quality: quality}); err != nil {
		return nil, nil, err
	}
	jpegCopy := make([]byte, captureJpegBuf.Len())
	copy(jpegCopy, captureJpegBuf.Bytes())
	return baseMeta(), jpegCopy, nil
}

func encodeRefineFrame(
	raw []byte,
	outW, outH int,
	disp displayInfo,
	req captureReq,
	cursor ptNorm,
	cursorShapeOut map[string]any,
	frameHash string,
	captureBackend string,
	backendMs float64,
	usedDxgi bool,
	startedAt time.Time,
) (map[string]any, []byte, error) {
	var encImg *image.RGBA
	encW, encH := outW, outH
	var roiMap map[string]float64
	if req.RoiW > 0.01 && req.RoiH > 0.01 {
		cx := int(req.RoiX * float64(outW))
		cy := int(req.RoiY * float64(outH))
		cw := int(req.RoiW * float64(outW))
		ch := int(req.RoiH * float64(outH))
		if cx < 0 {
			cx = 0
		}
		if cy < 0 {
			cy = 0
		}
		if cx+cw > outW {
			cw = outW - cx
		}
		if cy+ch > outH {
			ch = outH - cy
		}
		if cw > 8 && ch > 8 {
			need := cw * ch * 4
			if cap(subPixBuf) < need {
				subPixBuf = make([]byte, need)
			}
			sub := &image.RGBA{Pix: subPixBuf[:need], Stride: cw * 4, Rect: image.Rect(0, 0, cw, ch)}
			bgraSubToRgba(raw, sub.Pix, outW, cx, cy, cw, ch)
			encImg = sub
			encW = cw
			encH = ch
			roiMap = map[string]float64{"x": req.RoiX, "y": req.RoiY, "w": req.RoiW, "h": req.RoiH}
		}
	}
	if encImg == nil {
		if captureRGBA == nil || captureRGBA.Bounds().Dx() != outW || captureRGBA.Bounds().Dy() != outH {
			captureRGBA = image.NewRGBA(image.Rect(0, 0, outW, outH))
		}
		bgraToRgbaParallel(raw, captureRGBA.Pix, outW, outH)
		encImg = captureRGBA
	}

	captureRefineBuf.Reset()
	format := "png"
	enc := png.Encoder{CompressionLevel: png.BestSpeed}
	if err := enc.Encode(&captureRefineBuf, encImg); err != nil {
		return nil, nil, err
	}
	if captureRefineBuf.Len() > 900_000 {
		captureRefineBuf.Reset()
		if err := jpeg.Encode(&captureRefineBuf, encImg, &jpeg.Options{Quality: 92}); err != nil {
			return nil, nil, err
		}
		format = "jpeg"
	}

	out := make([]byte, captureRefineBuf.Len())
	copy(out, captureRefineBuf.Bytes())
	meta := map[string]any{
		"reqId":        req.ReqID,
		"displayId":    disp.ID,
		"width":        encW,
		"height":       encH,
		"nativeWidth":  disp.Width,
		"nativeHeight": disp.Height,
		"seq":          req.Seq,
		"hash":         frameHash,
		"unchanged":    false,
		"format":       format,
		"refined":      true,
		"cursorX":      cursor.nx,
		"cursorY":      cursor.ny,
		"backend":      captureBackend,
		"bt":           backendMs,
		"gdi":          !usedDxgi,
		"t":            float64(time.Since(startedAt).Microseconds()) / 1000,
	}
	if roiMap != nil {
		meta["fullWidth"] = outW
		meta["fullHeight"] = outH
		meta["roi"] = roiMap
	}
	if cursorShapeOut != nil {
		meta["cursorShape"] = cursorShapeOut
	}
	return meta, out, nil
}

func ensureCaptureSurface(hdcScreen uintptr, w, h int) error {
	if cachedMemDC != 0 && cachedDibBmp != 0 && cachedDibPtr != 0 && cachedDibW == w && cachedDibH == h {
		return nil
	}
	if cachedMemDC != 0 {
		if cachedOldObj != 0 {
			procSelectObject.Call(cachedMemDC, cachedOldObj)
			cachedOldObj = 0
		}
		if cachedDibBmp != 0 {
			procDeleteObject.Call(cachedDibBmp)
			cachedDibBmp = 0
		}
		procDeleteDC.Call(cachedMemDC)
		cachedMemDC = 0
		cachedDibPtr = 0
	}

	hdcMem, _, err := procCreateCompatibleDC.Call(hdcScreen)
	if hdcMem == 0 {
		return fmt.Errorf("CreateCompatibleDC failed: %v", err)
	}
	var bmi bitmapInfoHeader
	bmi.BiSize = uint32(unsafe.Sizeof(bmi))
	bmi.BiWidth = int32(w)
	bmi.BiHeight = -int32(h)
	bmi.BiPlanes = 1
	bmi.BiBitCount = 32
	bmi.BiCompression = biRGB

	var bitsPtr uintptr
	hBmp, _, err := procCreateDIBSection.Call(
		hdcMem,
		uintptr(unsafe.Pointer(&bmi)),
		dibRGBColors,
		uintptr(unsafe.Pointer(&bitsPtr)),
		0,
		0,
	)
	if hBmp == 0 || bitsPtr == 0 {
		procDeleteDC.Call(hdcMem)
		return fmt.Errorf("CreateDIBSection failed: %v", err)
	}
	oldObj, _, _ := procSelectObject.Call(hdcMem, hBmp)
	cachedMemDC = hdcMem
	cachedDibBmp = hBmp
	cachedOldObj = oldObj
	cachedDibPtr = bitsPtr
	cachedDibW = w
	cachedDibH = h
	return nil
}

func cursorBitmapSize(ii iconInfo) (int, int) {
	var bm winBitmap
	if ii.HbmColor != 0 {
		n, _, _ := procGetObjectW.Call(ii.HbmColor, unsafe.Sizeof(bm), uintptr(unsafe.Pointer(&bm)))
		if n > 0 && bm.BmWidth > 0 && bm.BmHeight > 0 {
			return int(bm.BmWidth), int(bm.BmHeight)
		}
	}
	if ii.HbmMask != 0 {
		n, _, _ := procGetObjectW.Call(ii.HbmMask, unsafe.Sizeof(bm), uintptr(unsafe.Pointer(&bm)))
		if n > 0 && bm.BmWidth > 0 && bm.BmHeight > 0 {
			h := int(bm.BmHeight)
			// Monochrome cursor masks stack AND mask above XOR mask.
			if h > 1 && h%2 == 0 {
				h /= 2
			}
			return int(bm.BmWidth), h
		}
	}
	return 32, 32
}

func scaleCursorDims(srcW, srcH, hotX, hotY int) (cw, ch, hx, hy int) {
	if srcW <= 0 {
		srcW = 32
	}
	if srcH <= 0 {
		srcH = 32
	}
	cw, ch = srcW, srcH
	maxDim := cw
	if ch > maxDim {
		maxDim = ch
	}
	if maxDim > 64 {
		cw = (cw*64 + maxDim/2) / maxDim
		ch = (ch*64 + maxDim/2) / maxDim
		if cw < 1 {
			cw = 1
		}
		if ch < 1 {
			ch = 1
		}
	} else if maxDim < 16 {
		cw = (cw*16 + maxDim/2) / maxDim
		ch = (ch*16 + maxDim/2) / maxDim
		if cw < 1 {
			cw = 1
		}
		if ch < 1 {
			ch = 1
		}
	}
	hx = (hotX*cw + srcW/2) / srcW
	hy = (hotY*ch + srcH/2) / srcH
	if hx < 0 {
		hx = 0
	} else if hx >= cw {
		hx = cw - 1
	}
	if hy < 0 {
		hy = 0
	} else if hy >= ch {
		hy = ch - 1
	}
	return cw, ch, hx, hy
}

var (
	standardCursorsOnce sync.Once
	standardCursorNames map[uintptr]string
)

func standardCursorCSS(hCursor uintptr) string {
	if hCursor == 0 {
		return ""
	}
	standardCursorsOnce.Do(func() {
		defs := []struct {
			id  uintptr
			css string
		}{
			{32512, "default"},
			{32513, "text"},
			{32514, "wait"},
			{32515, "crosshair"},
			{32642, "nwse-resize"},
			{32643, "nesw-resize"},
			{32644, "ew-resize"},
			{32645, "ns-resize"},
			{32646, "move"},
			{32648, "not-allowed"},
			{32649, "pointer"},
			{32650, "progress"},
			{32651, "help"},
		}
		m := make(map[uintptr]string, len(defs))
		for _, d := range defs {
			h, _, _ := procLoadCursorW.Call(0, d.id)
			if h != 0 {
				m[h] = d.css
			}
		}
		standardCursorNames = m
	})
	return standardCursorNames[hCursor]
}

func blendCursorNRGBA(bgra []byte, dstW, dstH int, src *image.NRGBA, drawX, drawY, cw, ch int) {
	if src == nil || cw <= 0 || ch <= 0 || dstW <= 0 || dstH <= 0 || len(bgra) < dstW*dstH*4 {
		return
	}
	sb := src.Bounds()
	sw, sh := sb.Dx(), sb.Dy()
	if sw <= 0 || sh <= 0 {
		return
	}
	for dy := 0; dy < ch; dy++ {
		py := drawY + dy
		if py < 0 || py >= dstH {
			continue
		}
		sy := sb.Min.Y + (dy*sh)/ch
		rowOff := py * dstW * 4
		for dx := 0; dx < cw; dx++ {
			px := drawX + dx
			if px < 0 || px >= dstW {
				continue
			}
			sx := sb.Min.X + (dx*sw)/cw
			c := src.NRGBAAt(sx, sy)
			if c.A == 0 {
				continue
			}
			off := rowOff + px*4
			if c.A == 255 {
				bgra[off+0] = c.B
				bgra[off+1] = c.G
				bgra[off+2] = c.R
				bgra[off+3] = 255
				continue
			}
			a := int(c.A)
			inv := 255 - a
			bgra[off+0] = uint8((int(bgra[off+0])*inv + int(c.B)*a + 127) / 255)
			bgra[off+1] = uint8((int(bgra[off+1])*inv + int(c.G)*a + 127) / 255)
			bgra[off+2] = uint8((int(bgra[off+2])*inv + int(c.R)*a + 127) / 255)
			bgra[off+3] = 255
		}
	}
}

func drawSystemCursor(hdcMem uintptr, raw []byte, disp displayInfo, outW, outH int) {
	procGdiFlush.Call()
	var ci cursorInfo
	ci.CbSize = uint32(unsafe.Sizeof(ci))
	r, _, _ := procGetCursorInfo.Call(uintptr(unsafe.Pointer(&ci)))
	if r == 0 || (ci.Flags&cursorShowing) == 0 || ci.HCursor == 0 {
		return
	}
	if ci.PtScreenPos.X < int32(disp.Left)-64 || ci.PtScreenPos.X > int32(disp.Left+disp.Width)+64 ||
		ci.PtScreenPos.Y < int32(disp.Top)-64 || ci.PtScreenPos.Y > int32(disp.Top+disp.Height)+64 {
		return
	}
	scaleX := float64(outW) / float64(disp.Width)
	scaleY := float64(outH) / float64(disp.Height)
	if shape := captureCursorShape(); shape != nil && shape.Img != nil && shape.W > 0 && shape.H > 0 {
		srcW, srcH := shape.SrcW, shape.SrcH
		if srcW <= 0 {
			srcW = shape.W
		}
		if srcH <= 0 {
			srcH = shape.H
		}
		cw := int(float64(srcW) * scaleX)
		ch := int(float64(srcH) * scaleY)
		if cw < 16 {
			cw = 16
		}
		if ch < 16 {
			ch = 16
		}
		hxScaled := (shape.HotX*cw + shape.W/2) / shape.W
		hyScaled := (shape.HotY*ch + shape.H/2) / shape.H
		drawX := int(float64(ci.PtScreenPos.X-int32(disp.Left))*scaleX) - hxScaled
		drawY := int(float64(ci.PtScreenPos.Y-int32(disp.Top))*scaleY) - hyScaled
		blendCursorNRGBA(raw, outW, outH, shape.Img, drawX, drawY, cw, ch)
		return
	}
	var ii iconInfo
	var hotX, hotY int32
	srcW, srcH := 32, 32
	ok, _, _ := procGetIconInfo.Call(ci.HCursor, uintptr(unsafe.Pointer(&ii)))
	if ok != 0 {
		hotX = int32(ii.XHotspot)
		hotY = int32(ii.YHotspot)
		srcW, srcH = cursorBitmapSize(ii)
		if ii.HbmMask != 0 {
			procDeleteObject.Call(ii.HbmMask)
		}
		if ii.HbmColor != 0 {
			procDeleteObject.Call(ii.HbmColor)
		}
	}
	drawX := int(float64(ci.PtScreenPos.X-int32(disp.Left)-hotX) * scaleX)
	drawY := int(float64(ci.PtScreenPos.Y-int32(disp.Top)-hotY) * scaleY)
	cw := int(float64(srcW) * scaleX)
	ch := int(float64(srcH) * scaleY)
	if cw < 16 {
		cw = 16
	}
	if ch < 16 {
		ch = 16
	}
	procDrawIconEx.Call(hdcMem, uintptr(drawX), uintptr(drawY), ci.HCursor, uintptr(cw), uintptr(ch), 0, 0, diNormal)
}

type cachedCursorShape struct {
	ID         uint64
	Handle     uintptr
	W          int
	H          int
	HotX       int
	HotY       int
	SrcW       int
	SrcH       int
	CSS        string
	PngB64     string
	Img        *image.NRGBA
	PngHash    uint64
	CapturedAt time.Time
	IsStandard bool
}

var (
	cursorShapeMu     sync.Mutex
	cursorShapeSeq    uint64
	cursorShapeCached *cachedCursorShape
)

func renderIconDib(hdcRef uintptr, hCursor uintptr, w, h int, fillByte byte) ([]byte, bool) {
	hdcMem, _, _ := procCreateCompatibleDC.Call(hdcRef)
	if hdcMem == 0 {
		return nil, false
	}
	defer procDeleteDC.Call(hdcMem)
	var bmi bitmapInfoHeader
	bmi.BiSize = uint32(unsafe.Sizeof(bmi))
	bmi.BiWidth = int32(w)
	bmi.BiHeight = -int32(h)
	bmi.BiPlanes = 1
	bmi.BiBitCount = 32
	bmi.BiCompression = biRGB
	var bitsPtr uintptr
	hBmp, _, _ := procCreateDIBSection.Call(hdcMem, uintptr(unsafe.Pointer(&bmi)), dibRGBColors, uintptr(unsafe.Pointer(&bitsPtr)), 0, 0)
	if hBmp == 0 || bitsPtr == 0 {
		return nil, false
	}
	defer procDeleteObject.Call(hBmp)
	oldObj, _, _ := procSelectObject.Call(hdcMem, hBmp)
	defer procSelectObject.Call(hdcMem, oldObj)

	pix := unsafe.Slice((*byte)(unsafe.Pointer(bitsPtr)), w*h*4)
	for i := range pix {
		pix[i] = fillByte
	}
	okDraw, _, _ := procDrawIconEx.Call(hdcMem, 0, 0, hCursor, uintptr(w), uintptr(h), 0, 0, diNormal)
	if okDraw == 0 {
		return nil, false
	}
	procGdiFlush.Call()
	out := make([]byte, len(pix))
	copy(out, pix)
	return out, true
}

func buildCursorNRGBA(blackPix, whitePix []byte, w, h int) (*image.NRGBA, bool, bool) {
	if w <= 0 || h <= 0 || len(blackPix) < w*h*4 || len(whitePix) < w*h*4 {
		return nil, false, false
	}
	img := image.NewNRGBA(image.Rect(0, 0, w, h))
	xorMask := make([]bool, w*h)
	darkMask := make([]bool, w*h)
	brightMask := make([]bool, w*h)
	hasVisible := false
	hadXor := false
	opaqueCount := 0
	darkCount := 0
	brightCount := 0

	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			idx := y*w + x
			off := idx * 4
			bB, gB, rB := int(blackPix[off+0]), int(blackPix[off+1]), int(blackPix[off+2])
			bW, gW, rW := int(whitePix[off+0]), int(whitePix[off+1]), int(whitePix[off+2])
			if (rB-rW) > 16 || (gB-gW) > 16 || (bB-bW) > 16 {
				// XOR-inverted monochrome cursor pixels (e.g. text I-beam): draw crisp dark stem; Pass 2 adds white outline.
				xorMask[idx] = true
				hadXor = true
				hasVisible = true
				img.SetNRGBA(x, y, color.NRGBA{R: 18, G: 22, B: 30, A: 255})
				continue
			}
			aR := 255 - (rW - rB)
			aG := 255 - (gW - gB)
			aB := 255 - (bW - bB)
			a := (aR + aG + aB) / 3
			if a <= 4 {
				img.SetNRGBA(x, y, color.NRGBA{0, 0, 0, 0})
				continue
			}
			if a > 255 {
				a = 255
			}
			rr := (rB * 255) / a
			gg := (gB * 255) / a
			bb := (bB * 255) / a
			if rr > 255 {
				rr = 255
			}
			if gg > 255 {
				gg = 255
			}
			if bb > 255 {
				bb = 255
			}
			img.SetNRGBA(x, y, color.NRGBA{R: uint8(rr), G: uint8(gg), B: uint8(bb), A: uint8(a)})
			hasVisible = true
			if a >= 160 {
				opaqueCount++
				luma := (299*rr + 587*gg + 114*bb) / 1000
				if luma < 80 {
					darkCount++
					darkMask[idx] = true
				} else if luma >= 180 {
					brightCount++
					brightMask[idx] = true
				}
			}
		}
	}

	var outlineSrc []bool
	haloCardinal := color.NRGBA{R: 255, G: 255, B: 255, A: 245}
	haloDiagonal := color.NRGBA{R: 255, G: 255, B: 255, A: 195}
	if hadXor {
		outlineSrc = xorMask
	} else if opaqueCount > 0 && darkCount*10 >= opaqueCount*7 && brightCount*10 < opaqueCount {
		outlineSrc = darkMask
	} else if opaqueCount > 0 && brightCount*10 >= opaqueCount*8 && darkCount*10 < opaqueCount {
		outlineSrc = brightMask
		haloCardinal = color.NRGBA{R: 18, G: 22, B: 30, A: 225}
		haloDiagonal = color.NRGBA{R: 18, G: 22, B: 30, A: 170}
	}

	if outlineSrc != nil {
		hasSrc := func(px, py int) bool {
			if px < 0 || px >= w || py < 0 || py >= h {
				return false
			}
			return outlineSrc[py*w+px]
		}
		for y := 0; y < h; y++ {
			for x := 0; x < w; x++ {
				if img.NRGBAAt(x, y).A >= 200 {
					continue
				}
				if hasSrc(x-1, y) || hasSrc(x+1, y) || hasSrc(x, y-1) || hasSrc(x, y+1) {
					img.SetNRGBA(x, y, haloCardinal)
				} else if hasSrc(x-1, y-1) || hasSrc(x+1, y-1) || hasSrc(x-1, y+1) || hasSrc(x+1, y+1) {
					img.SetNRGBA(x, y, haloDiagonal)
				}
			}
		}
	}

	return img, hasVisible, hadXor
}

func captureCursorShape() *cachedCursorShape {
	var ci cursorInfo
	ci.CbSize = uint32(unsafe.Sizeof(ci))
	r, _, _ := procGetCursorInfo.Call(uintptr(unsafe.Pointer(&ci)))
	if r == 0 || (ci.Flags&cursorShowing) == 0 || ci.HCursor == 0 {
		return nil
	}
	cursorShapeMu.Lock()
	defer cursorShapeMu.Unlock()
	css := standardCursorCSS(ci.HCursor)
	isStd := css != ""
	if cursorShapeCached != nil && cursorShapeCached.Handle == ci.HCursor &&
		(cursorShapeCached.IsStandard || time.Since(cursorShapeCached.CapturedAt) < 250*time.Millisecond) {
		return cursorShapeCached
	}
	var ii iconInfo
	var hotX, hotY int
	srcW, srcH := 32, 32
	if ok, _, _ := procGetIconInfo.Call(ci.HCursor, uintptr(unsafe.Pointer(&ii))); ok != 0 {
		hotX = int(ii.XHotspot)
		hotY = int(ii.YHotspot)
		srcW, srcH = cursorBitmapSize(ii)
		if ii.HbmMask != 0 {
			procDeleteObject.Call(ii.HbmMask)
		}
		if ii.HbmColor != 0 {
			procDeleteObject.Call(ii.HbmColor)
		}
	}
	cw, ch, hotX, hotY := scaleCursorDims(srcW, srcH, hotX, hotY)
	hdcScreen, _, _ := procGetDC.Call(0)
	if hdcScreen == 0 {
		return nil
	}
	defer procReleaseDC.Call(0, hdcScreen)
	blackPix, okB := renderIconDib(hdcScreen, ci.HCursor, cw, ch, 0x00)
	whitePix, okW := renderIconDib(hdcScreen, ci.HCursor, cw, ch, 0xFF)
	if !okB || !okW {
		return nil
	}
	img, hasVisible, _ := buildCursorNRGBA(blackPix, whitePix, cw, ch)
	if !hasVisible || img == nil {
		return nil
	}
	var pngBuf bytes.Buffer
	if err := png.Encode(&pngBuf, img); err != nil {
		return nil
	}
	pngBytes := pngBuf.Bytes()
	hFn := fnv.New64a()
	_, _ = hFn.Write(pngBytes)
	pngHash := hFn.Sum64()
	now := time.Now()
	if cursorShapeCached != nil &&
		cursorShapeCached.Handle == ci.HCursor &&
		cursorShapeCached.PngHash == pngHash &&
		cursorShapeCached.W == cw &&
		cursorShapeCached.H == ch &&
		cursorShapeCached.HotX == hotX &&
		cursorShapeCached.HotY == hotY {
		cursorShapeCached.CapturedAt = now
		return cursorShapeCached
	}
	cursorShapeSeq++
	cursorShapeCached = &cachedCursorShape{
		ID:         cursorShapeSeq,
		Handle:     ci.HCursor,
		W:          cw,
		H:          ch,
		HotX:       hotX,
		HotY:       hotY,
		SrcW:       srcW,
		SrcH:       srcH,
		CSS:        css,
		PngB64:     base64.StdEncoding.EncodeToString(pngBytes),
		Img:        img,
		PngHash:    pngHash,
		CapturedAt: now,
		IsStandard: isStd,
	}
	return cursorShapeCached
}

type dirtyRect struct{ X, Y, W, H int }

const maxDirtyRects = 4

// computeDirtyRects returns up to maxRects tight rectangles covering changed
// pixels. Neighbouring row bands are merged until the budget is met.
func computeDirtyRects(prev, cur []byte, w, h, maxRects int) []dirtyRect {
	if w <= 0 || h <= 0 || maxRects < 1 {
		return nil
	}
	stride := w * 4
	rows := make([]int, 0, h/4+1)
	for y := 0; y < h; y++ {
		off := y * stride
		if !bytes.Equal(prev[off:off+stride], cur[off:off+stride]) {
			rows = append(rows, y)
		}
	}
	if len(rows) == 0 {
		return nil
	}

	type band struct{ y0, y1 int }
	bands := make([]band, 0, len(rows)/2+1)
	start, prevY := rows[0], rows[0]
	for _, y := range rows[1:] {
		if y == prevY+1 {
			prevY = y
			continue
		}
		bands = append(bands, band{start, prevY})
		start, prevY = y, y
	}
	bands = append(bands, band{start, prevY})

	for len(bands) > maxRects {
		best, bestGap := 0, 1<<30
		for i := 0; i+1 < len(bands); i++ {
			gap := bands[i+1].y0 - bands[i].y1
			if gap < bestGap {
				bestGap, best = gap, i
			}
		}
		bands[best] = band{bands[best].y0, bands[best+1].y1}
		bands = append(bands[:best+1], bands[best+2:]...)
	}

	const pad = 8
	out := make([]dirtyRect, 0, len(bands))
	for _, b := range bands {
		minX, maxX := w, -1
		for y := b.y0; y <= b.y1; y++ {
			row := y * stride
			for x := 0; x < minX; x++ {
				i := row + x*4
				if prev[i] != cur[i] || prev[i+1] != cur[i+1] || prev[i+2] != cur[i+2] {
					minX = x
					break
				}
			}
			for x := w - 1; x > maxX; x-- {
				i := row + x*4
				if prev[i] != cur[i] || prev[i+1] != cur[i+1] || prev[i+2] != cur[i+2] {
					maxX = x
					break
				}
			}
			if minX == 0 && maxX == w-1 {
				break
			}
		}
		if maxX < minX {
			continue
		}
		x0, y0 := minX-pad, b.y0-pad
		if x0 < 0 {
			x0 = 0
		}
		if y0 < 0 {
			y0 = 0
		}
		x1, y1 := maxX+1+pad, b.y1+1+pad
		if x1 > w {
			x1 = w
		}
		if y1 > h {
			y1 = h
		}
		if x1 <= x0 || y1 <= y0 {
			continue
		}
		out = append(out, dirtyRect{X: x0, Y: y0, W: x1 - x0, H: y1 - y0})
	}
	return out
}

func computeDirtyBounds(prev, cur []byte, w, h int) (bool, int, int, int, int) {
	stride := w * 4
	minY := h
	maxY := -1
	for y := 0; y < h; y++ {
		off := y * stride
		if !bytes.Equal(prev[off:off+stride], cur[off:off+stride]) {
			if y < minY {
				minY = y
			}
			maxY = y
		}
	}
	if maxY < minY {
		return false, 0, 0, 0, 0
	}
	minX := w
	maxX := -1
	for y := minY; y <= maxY; y++ {
		row := y * stride
		// Find first differing pixel in row from left
		for x := 0; x < minX; x++ {
			i := row + x*4
			if prev[i] != cur[i] || prev[i+1] != cur[i+1] || prev[i+2] != cur[i+2] {
				minX = x
				break
			}
		}
		// Find last differing pixel in row from right
		for x := w - 1; x > maxX; x-- {
			i := row + x*4
			if prev[i] != cur[i] || prev[i+1] != cur[i+1] || prev[i+2] != cur[i+2] {
				maxX = x
				break
			}
		}
		if minX == 0 && maxX == w-1 {
			break
		}
	}
	if maxX < minX {
		return false, 0, 0, 0, 0
	}
	pad := 8
	x0 := minX - pad
	if x0 < 0 {
		x0 = 0
	}
	y0 := minY - pad
	if y0 < 0 {
		y0 = 0
	}
	x1 := maxX + 1 + pad
	if x1 > w {
		x1 = w
	}
	y1 := maxY + 1 + pad
	if y1 > h {
		y1 = h
	}
	return true, x0, y0, x1, y1
}

func bgraSubToRgba(raw, dst []byte, fullW, x0, y0, dw, dh int) {
	fullStride := fullW * 4
	dstStride := dw * 4
	for y := 0; y < dh; y++ {
		srcRow := (y0+y)*fullStride + x0*4
		dstRow := y * dstStride
		for x := 0; x < dw; x++ {
			si := srcRow + x*4
			di := dstRow + x*4
			dst[di+0] = raw[si+2]
			dst[di+1] = raw[si+1]
			dst[di+2] = raw[si+0]
			dst[di+3] = 255
		}
	}
}

func bgraToRgbaParallel(raw []byte, dst []byte, w, h int) {
	workers := runtime.NumCPU()
	if workers > 8 {
		workers = 8
	}
	if workers < 2 || h < 64 {
		bgraToRgbaRows(raw, dst, w, 0, h)
		return
	}
	var wg sync.WaitGroup
	rowsPer := (h + workers - 1) / workers
	for wi := 0; wi < workers; wi++ {
		y0 := wi * rowsPer
		y1 := y0 + rowsPer
		if y1 > h {
			y1 = h
		}
		if y0 >= y1 {
			break
		}
		wg.Add(1)
		go func(startY, endY int) {
			defer wg.Done()
			bgraToRgbaRows(raw, dst, w, startY, endY)
		}(y0, y1)
	}
	wg.Wait()
}

func bgraToRgbaRows(raw []byte, dst []byte, w, startY, endY int) {
	stride := w * 4
	for y := startY; y < endY; y++ {
		base := y * stride
		end := base + stride
		for i := base; i < end; i += 4 {
			dst[i+0] = raw[i+2]
			dst[i+1] = raw[i+1]
			dst[i+2] = raw[i+0]
			dst[i+3] = 255
		}
	}
}

type ptNorm struct {
	px int32
	py int32
	nx float64
	ny float64
}

func readNormalizedCursor(disp displayInfo) ptNorm {
	var pt point
	r, _, _ := procGetCursorPos.Call(uintptr(unsafe.Pointer(&pt)))
	if r == 0 || disp.Width <= 0 || disp.Height <= 0 {
		return ptNorm{}
	}
	nx := float64(pt.X-int32(disp.Left)) / float64(disp.Width)
	ny := float64(pt.Y-int32(disp.Top)) / float64(disp.Height)
	if nx < 0 {
		nx = 0
	} else if nx > 1 {
		nx = 1
	}
	if ny < 0 {
		ny = 0
	} else if ny > 1 {
		ny = 1
	}
	return ptNorm{px: pt.X, py: pt.Y, nx: nx, ny: ny}
}
