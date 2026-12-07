//go:build windows

package main

import (
	"fmt"
	"math"
	"sort"
	"strings"
	"sync"
	"syscall"
	"time"
	"unsafe"
)

var (
	procEnumDisplaySettingsW     = user32.NewProc("EnumDisplaySettingsW")
	procChangeDisplaySettingsExW = user32.NewProc("ChangeDisplaySettingsExW")
)

const (
	enumCurrentSettings    = ^uintptr(0)
	dmBitsPerPelFlag       = 0x00040000
	dmPelsWidthFlag        = 0x00080000
	dmPelsHeightFlag       = 0x00100000
	dmDisplayFrequencyFlag = 0x00400000
)

// devModeW mirrors Win32 DEVMODEW (220 bytes).
type devModeW struct {
	DmDeviceName       [32]uint16
	DmSpecVersion      uint16
	DmDriverVersion    uint16
	DmSize             uint16
	DmDriverExtra      uint16
	DmFields           uint32
	Union              [16]byte
	DmColor            int16
	DmDuplex           int16
	DmYResolution      int16
	DmTTOption         int16
	DmCollate          int16
	DmFormName         [32]uint16
	DmLogPixels        uint16
	DmBitsPerPel       uint32
	DmPelsWidth        uint32
	DmPelsHeight       uint32
	DmDisplayFlags     uint32
	DmDisplayFrequency uint32
	DmICMMethod        uint32
	DmICMIntent        uint32
	DmMediaType        uint32
	DmDitherType       uint32
	DmReserved1        uint32
	DmReserved2        uint32
	DmPanningWidth     uint32
	DmPanningHeight    uint32
}

type displayModeCandidate struct {
	Width      uint32
	Height     uint32
	Freq       uint32
	BitsPerPel uint32
}

type displayModeOption struct {
	Width  int `json:"width"`
	Height int `json:"height"`
	Freq   int `json:"freq"`
}

func dedupeDisplayModes(candidates []displayModeCandidate) []displayModeOption {
	bestBySize := map[[2]uint32]uint32{}
	for _, m := range candidates {
		if m.BitsPerPel != 0 && m.BitsPerPel < 32 {
			continue
		}
		if m.Width < 1024 || m.Height < 720 {
			continue
		}
		key := [2]uint32{m.Width, m.Height}
		if cur, ok := bestBySize[key]; !ok || m.Freq > cur {
			bestBySize[key] = m.Freq
		}
	}
	out := make([]displayModeOption, 0, len(bestBySize))
	for k, freq := range bestBySize {
		out = append(out, displayModeOption{
			Width:  int(k[0]),
			Height: int(k[1]),
			Freq:   int(freq),
		})
	}
	sort.Slice(out, func(i, j int) bool {
		areaI := out[i].Width * out[i].Height
		areaJ := out[j].Width * out[j].Height
		if areaI != areaJ {
			return areaI > areaJ
		}
		if out[i].Width != out[j].Width {
			return out[i].Width > out[j].Width
		}
		return out[i].Freq > out[j].Freq
	})
	if len(out) > 16 {
		out = out[:16]
	}
	return out
}

func enumerateDisplayModes(devName string) []displayModeOption {
	devPtr := displayDevicePtr(devName)
	var candidates []displayModeCandidate
	for i := uintptr(0); i < 512; i++ {
		var cand devModeW
		cand.DmSize = uint16(unsafe.Sizeof(cand))
		r, _, _ := procEnumDisplaySettingsW.Call(uintptr(unsafe.Pointer(devPtr)), i, uintptr(unsafe.Pointer(&cand)))
		if r == 0 {
			break
		}
		candidates = append(candidates, displayModeCandidate{
			Width:      cand.DmPelsWidth,
			Height:     cand.DmPelsHeight,
			Freq:       cand.DmDisplayFrequency,
			BitsPerPel: cand.DmBitsPerPel,
		})
	}
	return dedupeDisplayModes(candidates)
}

func displayModesEqual(a, b devModeW) bool {
	if a.DmPelsWidth != b.DmPelsWidth || a.DmPelsHeight != b.DmPelsHeight || a.DmDisplayFrequency != b.DmDisplayFrequency {
		return false
	}
	if a.DmBitsPerPel != 0 && b.DmBitsPerPel != 0 && a.DmBitsPerPel != b.DmBitsPerPel {
		return false
	}
	return true
}

func pickBestDisplayMode(modes []displayModeCandidate, targetW, targetH, origFreq uint32) (displayModeCandidate, bool) {
	var valid []displayModeCandidate
	for _, m := range modes {
		if m.BitsPerPel != 0 && m.BitsPerPel < 32 {
			continue
		}
		if m.Width < 1024 || m.Height < 720 {
			continue
		}
		valid = append(valid, m)
	}
	if len(valid) == 0 {
		return displayModeCandidate{}, false
	}

	freqScore := func(freq uint32) int {
		if origFreq == 0 {
			return int(freq)
		}
		if freq == origFreq {
			return 100000
		}
		if freq < origFreq {
			return 50000 + int(freq)
		}
		return 10000 - int(freq-origFreq)
	}

	var exact []displayModeCandidate
	for _, m := range valid {
		if m.Width == targetW && m.Height == targetH {
			exact = append(exact, m)
		}
	}
	if len(exact) > 0 {
		best := exact[0]
		for _, m := range exact[1:] {
			if freqScore(m.Freq) > freqScore(best.Freq) {
				best = m
			}
		}
		return best, true
	}

	targetAspect := float64(targetW) / float64(targetH)
	best := valid[0]
	bestCost := math.MaxFloat64
	bestFreq := freqScore(best.Freq)
	for _, m := range valid {
		aspect := float64(m.Width) / float64(m.Height)
		aspectDiff := math.Abs(aspect - targetAspect)
		sizeDiff := math.Abs(float64(m.Width)-float64(targetW)) + math.Abs(float64(m.Height)-float64(targetH))
		upscalePenalty := 0.0
		if m.Width < targetW && m.Height < targetH {
			upscalePenalty = 10.0
		}
		cost := aspectDiff*10000.0 + sizeDiff + upscalePenalty
		fs := freqScore(m.Freq)
		if cost+1e-6 < bestCost || (math.Abs(cost-bestCost) < 1e-6 && fs > bestFreq) {
			best = m
			bestCost = cost
			bestFreq = fs
			continue
		}
		// If identical resolution matches cost identically, prefer better refresh rate.
		if m.Width == best.Width && m.Height == best.Height && fs > bestFreq {
			best = m
			bestCost = cost
			bestFreq = fs
		}
	}
	return best, true
}

var (
	displayModeMu     sync.Mutex
	savedDisplayModes = map[string]devModeW{}
)

func displayDevicePtr(devName string) *uint16 {
	if strings.HasPrefix(devName, "\\\\.\\") {
		if p, err := syscall.UTF16PtrFromString(devName); err == nil {
			return p
		}
	}
	return nil
}

func setDisplayMode(displayID, targetW, targetH int) (map[string]any, error) {
	if targetW < 800 || targetH < 600 {
		return nil, fmt.Errorf("invalid target resolution %dx%d", targetW, targetH)
	}
	disp, err := resolveDisplay(displayID)
	if err != nil {
		return nil, err
	}
	devKey := disp.Name
	if devKey == "" {
		devKey = "Primary"
	}
	devPtr := displayDevicePtr(disp.Name)

	displayModeMu.Lock()
	defer displayModeMu.Unlock()

	var orig devModeW
	orig.DmSize = uint16(unsafe.Sizeof(orig))
	ok, _, _ := procEnumDisplaySettingsW.Call(uintptr(unsafe.Pointer(devPtr)), enumCurrentSettings, uintptr(unsafe.Pointer(&orig)))
	if ok == 0 {
		return nil, fmt.Errorf("EnumDisplaySettingsW failed for %s", devKey)
	}
	if _, exists := savedDisplayModes[devKey]; !exists {
		savedDisplayModes[devKey] = orig
	}
	baseline := savedDisplayModes[devKey]

	var rawModes []devModeW
	var candidates []displayModeCandidate
	for i := uintptr(0); i < 512; i++ {
		var cand devModeW
		cand.DmSize = uint16(unsafe.Sizeof(cand))
		r, _, _ := procEnumDisplaySettingsW.Call(uintptr(unsafe.Pointer(devPtr)), i, uintptr(unsafe.Pointer(&cand)))
		if r == 0 {
			break
		}
		rawModes = append(rawModes, cand)
		candidates = append(candidates, displayModeCandidate{
			Width:      cand.DmPelsWidth,
			Height:     cand.DmPelsHeight,
			Freq:       cand.DmDisplayFrequency,
			BitsPerPel: cand.DmBitsPerPel,
		})
	}
	picked, found := pickBestDisplayMode(candidates, uint32(targetW), uint32(targetH), baseline.DmDisplayFrequency)
	if !found {
		return nil, fmt.Errorf("no matching display mode found for %dx%d", targetW, targetH)
	}

	var chosen devModeW
	for _, m := range rawModes {
		if m.DmPelsWidth == picked.Width && m.DmPelsHeight == picked.Height && m.DmDisplayFrequency == picked.Freq && m.DmBitsPerPel == picked.BitsPerPel {
			chosen = m
			break
		}
	}
	if chosen.DmSize == 0 {
		return nil, fmt.Errorf("failed to resolve picked mode %dx%d", picked.Width, picked.Height)
	}
	if displayModesEqual(orig, chosen) {
		displays, _ := listDisplaysCached()
		return map[string]any{
			"ok":             true,
			"unchanged":      true,
			"width":          int(orig.DmPelsWidth),
			"height":         int(orig.DmPelsHeight),
			"freq":           int(orig.DmDisplayFrequency),
			"originalWidth":  int(baseline.DmPelsWidth),
			"originalHeight": int(baseline.DmPelsHeight),
			"displays":       displays,
		}, nil
	}
	chosen.DmFields |= dmBitsPerPelFlag | dmPelsWidthFlag | dmPelsHeightFlag | dmDisplayFrequencyFlag

	ret, _, _ := procChangeDisplaySettingsExW.Call(
		uintptr(unsafe.Pointer(devPtr)),
		uintptr(unsafe.Pointer(&chosen)),
		0,
		0,
		0,
	)
	if int32(ret) != 0 {
		return nil, fmt.Errorf("ChangeDisplaySettingsExW failed (code %d)", int32(ret))
	}

	dispCacheMu.Lock()
	dispCacheAt = time.Time{}
	dispCacheMu.Unlock()
	displays, _ := listDisplaysFresh()

	return map[string]any{
		"ok":             true,
		"width":          int(chosen.DmPelsWidth),
		"height":         int(chosen.DmPelsHeight),
		"freq":           int(chosen.DmDisplayFrequency),
		"originalWidth":  int(baseline.DmPelsWidth),
		"originalHeight": int(baseline.DmPelsHeight),
		"displays":       displays,
	}, nil
}

func restoreAllDisplayModes() {
	displayModeMu.Lock()
	defer displayModeMu.Unlock()
	if len(savedDisplayModes) == 0 {
		return
	}
	for devKey, orig := range savedDisplayModes {
		devPtr := displayDevicePtr(devKey)
		var cur devModeW
		cur.DmSize = uint16(unsafe.Sizeof(cur))
		ok, _, _ := procEnumDisplaySettingsW.Call(uintptr(unsafe.Pointer(devPtr)), enumCurrentSettings, uintptr(unsafe.Pointer(&cur)))
		if ok != 0 && displayModesEqual(cur, orig) {
			continue
		}
		origCopy := orig
		origCopy.DmSize = uint16(unsafe.Sizeof(origCopy))
		origCopy.DmFields |= dmBitsPerPelFlag | dmPelsWidthFlag | dmPelsHeightFlag | dmDisplayFrequencyFlag
		procChangeDisplaySettingsExW.Call(
			uintptr(unsafe.Pointer(devPtr)),
			uintptr(unsafe.Pointer(&origCopy)),
			0,
			0,
			0,
		)
	}
	savedDisplayModes = map[string]devModeW{}
	dispCacheMu.Lock()
	dispCacheAt = time.Time{}
	dispCacheMu.Unlock()
}
