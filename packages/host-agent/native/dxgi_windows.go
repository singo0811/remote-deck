//go:build windows

package main

import (
	"encoding/binary"
	"fmt"
	"runtime"
	"sync"
	"syscall"
	"time"
	"unsafe"
)

var (
	d3d11                  = syscall.NewLazyDLL("d3d11.dll")
	procD3D11CreateDevice  = d3d11.NewProc("D3D11CreateDevice")
	dxgiDll                = syscall.NewLazyDLL("dxgi.dll")
	procCreateDXGIFactory1 = dxgiDll.NewProc("CreateDXGIFactory1")
)

var (
	iidIDXGIFactory1   = guid{0x770aae78, 0xf26f, 0x4dba, [8]byte{0xa8, 0x29, 0x25, 0x3c, 0x83, 0xd1, 0xb3, 0x87}}
	iidIDXGIDevice     = guid{0x54ec77fa, 0x1377, 0x44e6, [8]byte{0x8c, 0x32, 0x88, 0xfd, 0x5f, 0x44, 0xc8, 0x4c}}
	iidIDXGIAdapter    = guid{0x2411e7e1, 0x12ac, 0x4ccf, [8]byte{0xbd, 0x14, 0x97, 0x98, 0xe8, 0x53, 0x4d, 0xc0}}
	iidIDXGIOutput1    = guid{0x00cddea8, 0x939b, 0x4b83, [8]byte{0xa3, 0x40, 0xa6, 0x85, 0x22, 0x66, 0x66, 0xcc}}
	iidID3D11Texture2D = guid{0x6f15aaf2, 0xd208, 0x4e89, [8]byte{0x9a, 0xb4, 0x48, 0x95, 0x35, 0xd3, 0x4f, 0x9c}}
)

const (
	d3dDriverTypeUnknown       = 0
	d3dDriverTypeHardware      = 1
	d3d11CreateDeviceBgra      = 0x20
	d3d11SdkVersion            = 7
	d3d11UsageStaging          = 3
	d3d11CpuAccessRead         = 0x20000
	d3d11MapRead               = 1
	dxgiErrorWaitTimeout       = 0x887A0027
	dxgiErrorAccessLost        = 0x887A0026
	dxgiErrorSessionDisconnect = 0x887A0028
)

type dxgiOutputDesc struct {
	DeviceName         [32]uint16
	DesktopCoordinates rect
	AttachedToDesktop  int32
	Rotation           uint32
	Monitor            uintptr
}

type dxgiSampleDesc struct {
	Count   uint32
	Quality uint32
}

type d3d11Texture2DDesc struct {
	Width          uint32
	Height         uint32
	MipLevels      uint32
	ArraySize      uint32
	Format         uint32
	SampleDesc     dxgiSampleDesc
	Usage          uint32
	BindFlags      uint32
	CPUAccessFlags uint32
	MiscFlags      uint32
}

type d3d11MappedSubresource struct {
	PData      uintptr
	RowPitch   uint32
	DepthPitch uint32
}

type dxgiCapturer struct {
	device       uintptr
	context      uintptr
	dupl         uintptr
	stagingTex   uintptr
	dispID       int
	srcW         int
	srcH         int
	cachedScaled []byte
	cachedOutW   int
	cachedOutH   int
	disabledTill time.Time
}

var dxgiState dxgiCapturer

func (d *dxgiCapturer) release() {
	if d.stagingTex != 0 {
		comRelease(d.stagingTex)
		d.stagingTex = 0
	}
	if d.dupl != 0 {
		comRelease(d.dupl)
		d.dupl = 0
	}
	if d.context != 0 {
		comRelease(d.context)
		d.context = 0
	}
	if d.device != 0 {
		comRelease(d.device)
		d.device = 0
	}
	d.srcW = 0
	d.srcH = 0
	d.cachedOutW = 0
	d.cachedOutH = 0
}

func (d *dxgiCapturer) ensureInit(disp displayInfo) error {
	if time.Now().Before(d.disabledTill) {
		return fmt.Errorf("dxgi cooldown")
	}
	if d.dupl != 0 && d.dispID == disp.ID && d.srcW == disp.Width && d.srcH == disp.Height {
		return nil
	}
	d.release()

	if err := procD3D11CreateDevice.Find(); err != nil {
		d.disabledTill = time.Now().Add(60 * time.Second)
		return err
	}

	var matchedAdapter uintptr
	var matchedOut1 uintptr
	if procCreateDXGIFactory1.Find() == nil {
		var factory uintptr
		hrFac, _, _ := procCreateDXGIFactory1.Call(uintptr(unsafe.Pointer(&iidIDXGIFactory1)), uintptr(unsafe.Pointer(&factory)))
		if int32(hrFac) >= 0 && factory != 0 {
			for aIdx := uint32(0); aIdx < 16 && matchedOut1 == 0; aIdx++ {
				var adapter1 uintptr
				hrA, _, _ := syscall.SyscallN(comMethod(factory, 12), factory, uintptr(aIdx), uintptr(unsafe.Pointer(&adapter1))) // EnumAdapters1
				if int32(hrA) < 0 || adapter1 == 0 {
					break
				}
				for oIdx := uint32(0); oIdx < 16; oIdx++ {
					var outPtr uintptr
					hrO, _, _ := syscall.SyscallN(comMethod(adapter1, 7), adapter1, uintptr(oIdx), uintptr(unsafe.Pointer(&outPtr))) // EnumOutputs
					if int32(hrO) < 0 || outPtr == 0 {
						break
					}
					var desc dxgiOutputDesc
					hrDesc, _, _ := syscall.SyscallN(comMethod(outPtr, 7), outPtr, uintptr(unsafe.Pointer(&desc))) // GetDesc
					if int32(hrDesc) >= 0 && desc.AttachedToDesktop != 0 &&
						int(desc.DesktopCoordinates.Left) == disp.Left &&
						int(desc.DesktopCoordinates.Top) == disp.Top &&
						int(desc.DesktopCoordinates.Right-desc.DesktopCoordinates.Left) == disp.Width &&
						int(desc.DesktopCoordinates.Bottom-desc.DesktopCoordinates.Top) == disp.Height {
						var out1 uintptr
						hrQ, _, _ := syscall.SyscallN(comMethod(outPtr, 0), outPtr, uintptr(unsafe.Pointer(&iidIDXGIOutput1)), uintptr(unsafe.Pointer(&out1)))
						comRelease(outPtr)
						if int32(hrQ) >= 0 && out1 != 0 {
							matchedOut1 = out1
							matchedAdapter = adapter1
						}
						break
					}
					comRelease(outPtr)
				}
				if matchedAdapter == 0 {
					comRelease(adapter1)
				}
			}
			comRelease(factory)
		}
	}

	var dev, ctx uintptr
	var featLevel uint32
	var hr uintptr
	if matchedAdapter != 0 {
		// Pass D3D_DRIVER_TYPE_UNKNOWN (0) whenever specifying an explicit IDXGIAdapter.
		hr, _, _ = procD3D11CreateDevice.Call(
			matchedAdapter,
			d3dDriverTypeUnknown,
			0,
			d3d11CreateDeviceBgra,
			0,
			0,
			d3d11SdkVersion,
			uintptr(unsafe.Pointer(&dev)),
			uintptr(unsafe.Pointer(&featLevel)),
			uintptr(unsafe.Pointer(&ctx)),
		)
		comRelease(matchedAdapter)
	} else {
		hr, _, _ = procD3D11CreateDevice.Call(
			0,
			d3dDriverTypeHardware,
			0,
			d3d11CreateDeviceBgra,
			0,
			0,
			d3d11SdkVersion,
			uintptr(unsafe.Pointer(&dev)),
			uintptr(unsafe.Pointer(&featLevel)),
			uintptr(unsafe.Pointer(&ctx)),
		)
	}
	if int32(hr) < 0 || dev == 0 || ctx == 0 {
		if matchedOut1 != 0 {
			comRelease(matchedOut1)
		}
		if ctx != 0 {
			comRelease(ctx)
		}
		if dev != 0 {
			comRelease(dev)
		}
		d.disabledTill = time.Now().Add(10 * time.Second)
		return fmt.Errorf("D3D11CreateDevice hr=0x%x", uint32(hr))
	}

	if matchedOut1 == 0 {
		var dxgiDev uintptr
		hr, _, _ = syscall.SyscallN(comMethod(dev, 0), dev, uintptr(unsafe.Pointer(&iidIDXGIDevice)), uintptr(unsafe.Pointer(&dxgiDev)))
		if int32(hr) < 0 || dxgiDev == 0 {
			comRelease(ctx)
			comRelease(dev)
			d.disabledTill = time.Now().Add(10 * time.Second)
			return fmt.Errorf("QI IDXGIDevice failed: 0x%x", uint32(hr))
		}

		var adapter uintptr
		hr, _, _ = syscall.SyscallN(comMethod(dxgiDev, 6), dxgiDev, uintptr(unsafe.Pointer(&iidIDXGIAdapter)), uintptr(unsafe.Pointer(&adapter))) // GetParent
		comRelease(dxgiDev)
		if int32(hr) < 0 || adapter == 0 {
			comRelease(ctx)
			comRelease(dev)
			d.disabledTill = time.Now().Add(10 * time.Second)
			return fmt.Errorf("GetParent IDXGIAdapter failed: 0x%x", uint32(hr))
		}

		for idx := uint32(0); idx < 16; idx++ {
			var outPtr uintptr
			hr, _, _ = syscall.SyscallN(comMethod(adapter, 7), adapter, uintptr(idx), uintptr(unsafe.Pointer(&outPtr))) // EnumOutputs
			if int32(hr) < 0 || outPtr == 0 {
				break
			}
			var desc dxgiOutputDesc
			hrDesc, _, _ := syscall.SyscallN(comMethod(outPtr, 7), outPtr, uintptr(unsafe.Pointer(&desc))) // GetDesc
			if int32(hrDesc) >= 0 && desc.AttachedToDesktop != 0 {
				if int(desc.DesktopCoordinates.Left) == disp.Left && int(desc.DesktopCoordinates.Top) == disp.Top &&
					int(desc.DesktopCoordinates.Right-desc.DesktopCoordinates.Left) == disp.Width &&
					int(desc.DesktopCoordinates.Bottom-desc.DesktopCoordinates.Top) == disp.Height {
					var out1 uintptr
					hrQ, _, _ := syscall.SyscallN(comMethod(outPtr, 0), outPtr, uintptr(unsafe.Pointer(&iidIDXGIOutput1)), uintptr(unsafe.Pointer(&out1)))
					comRelease(outPtr)
					if int32(hrQ) >= 0 && out1 != 0 {
						matchedOut1 = out1
					}
					break
				}
			}
			comRelease(outPtr)
		}
		comRelease(adapter)
	}

	if matchedOut1 == 0 {
		comRelease(ctx)
		comRelease(dev)
		d.disabledTill = time.Now().Add(5 * time.Second)
		return fmt.Errorf("no matching DXGI output for display %d", disp.ID)
	}

	var dupl uintptr
	hr, _, _ = syscall.SyscallN(comMethod(matchedOut1, 22), matchedOut1, dev, uintptr(unsafe.Pointer(&dupl))) // DuplicateOutput
	comRelease(matchedOut1)
	if int32(hr) < 0 || dupl == 0 {
		comRelease(ctx)
		comRelease(dev)
		d.disabledTill = time.Now().Add(5 * time.Second)
		return fmt.Errorf("DuplicateOutput failed: 0x%x", uint32(hr))
	}

	d.device = dev
	d.context = ctx
	d.dupl = dupl
	d.dispID = disp.ID
	d.srcW = disp.Width
	d.srcH = disp.Height
	d.cachedOutW = 0
	d.cachedOutH = 0
	return nil
}

func (d *dxgiCapturer) ensureStaging(srcTex uintptr) error {
	if d.stagingTex != 0 {
		return nil
	}
	var desc d3d11Texture2DDesc
	syscall.SyscallN(comMethod(srcTex, 10), srcTex, uintptr(unsafe.Pointer(&desc))) // GetDesc
	const (
		dxgiFormatB8G8R8A8Unorm     = 87
		dxgiFormatB8G8R8A8UnormSRGB = 91
	)
	if desc.Format != dxgiFormatB8G8R8A8Unorm && desc.Format != dxgiFormatB8G8R8A8UnormSRGB {
		return fmt.Errorf("unsupported DXGI format: %d", desc.Format)
	}
	if int(desc.Width) != d.srcW || int(desc.Height) != d.srcH {
		return fmt.Errorf("DXGI surface size mismatch: %dx%d != %dx%d", desc.Width, desc.Height, d.srcW, d.srcH)
	}
	desc.Usage = d3d11UsageStaging
	desc.BindFlags = 0
	desc.CPUAccessFlags = d3d11CpuAccessRead
	desc.MiscFlags = 0
	desc.MipLevels = 1
	desc.ArraySize = 1
	desc.SampleDesc = dxgiSampleDesc{Count: 1, Quality: 0}

	var staging uintptr
	hr, _, _ := syscall.SyscallN(comMethod(d.device, 5), d.device, uintptr(unsafe.Pointer(&desc)), 0, uintptr(unsafe.Pointer(&staging))) // CreateTexture2D
	if int32(hr) < 0 || staging == 0 {
		return fmt.Errorf("CreateTexture2D staging failed: 0x%x", uint32(hr))
	}
	d.stagingTex = staging
	return nil
}

// captureToBuffer tries DXGI Desktop Duplication and copies the scaled desktop BGRA into dst.
// Returns (usedDxgi=true, desktopChanged=bool, err).
func (d *dxgiCapturer) captureToBuffer(disp displayInfo, dst []byte, outW, outH int) (bool, bool, error) {
	if err := d.ensureInit(disp); err != nil {
		return false, false, err
	}

	var frameInfo [128]byte
	var res uintptr
	// Bounded wait: 0 would block until the desktop changes, which stalls the
	// capture loop (100ms+ gaps => visible stutter). 10ms keeps frames on budget;
	// on timeout we reuse the cached frame and report "unchanged".
	hr, _, _ := syscall.SyscallN(
		comMethod(d.dupl, 8), // AcquireNextFrame
		d.dupl,
		10,
		uintptr(unsafe.Pointer(&frameInfo[0])),
		uintptr(unsafe.Pointer(&res)),
	)

	if uint32(hr) == dxgiErrorWaitTimeout {
		need := outW * outH * 4
		if d.cachedOutW == outW && d.cachedOutH == outH && len(d.cachedScaled) == need {
			copy(dst, d.cachedScaled)
			return true, false, nil
		}
		// Scale mismatch or first frame hasn't arrived yet -> fallback to GDI once so first frame never stalls
		return false, false, fmt.Errorf("dxgi wait timeout before first frame")
	}

	if int32(hr) < 0 || res == 0 {
		u := uint32(hr)
		if u == dxgiErrorAccessLost || u == dxgiErrorSessionDisconnect {
			d.release()
			d.disabledTill = time.Now().Add(2 * time.Second)
		} else {
			d.release()
			d.disabledTill = time.Now().Add(5 * time.Second)
		}
		return false, false, fmt.Errorf("AcquireNextFrame failed: 0x%x", u)
	}

	// Cursor-only updates return S_OK with LastPresentTime==0 and AccumulatedFrames==0;
	// reuse the cached desktop pixels when the target resolution already matches.
	lastPresent := binary.LittleEndian.Uint64(frameInfo[0:8])
	accumFrames := binary.LittleEndian.Uint32(frameInfo[16:20])
	if lastPresent == 0 && accumFrames == 0 {
		need := outW * outH * 4
		if d.cachedOutW == outW && d.cachedOutH == outH && len(d.cachedScaled) == need {
			comRelease(res)
			syscall.SyscallN(comMethod(d.dupl, 14), d.dupl) // ReleaseFrame
			copy(dst, d.cachedScaled)
			return true, false, nil
		}
	}

	var tex uintptr
	hrQ, _, _ := syscall.SyscallN(comMethod(res, 0), res, uintptr(unsafe.Pointer(&iidID3D11Texture2D)), uintptr(unsafe.Pointer(&tex)))
	comRelease(res)
	if int32(hrQ) < 0 || tex == 0 {
		syscall.SyscallN(comMethod(d.dupl, 14), d.dupl) // ReleaseFrame
		return false, false, fmt.Errorf("QI ID3D11Texture2D failed: 0x%x", uint32(hrQ))
	}

	if err := d.ensureStaging(tex); err != nil {
		comRelease(tex)
		syscall.SyscallN(comMethod(d.dupl, 14), d.dupl)
		d.release()
		return false, false, err
	}

	syscall.SyscallN(comMethod(d.context, 47), d.context, d.stagingTex, tex) // CopyResource
	comRelease(tex)
	syscall.SyscallN(comMethod(d.dupl, 14), d.dupl) // ReleaseFrame

	var mapped d3d11MappedSubresource
	hrMap, _, _ := syscall.SyscallN(comMethod(d.context, 14), d.context, d.stagingTex, 0, d3d11MapRead, 0, uintptr(unsafe.Pointer(&mapped)))
	if int32(hrMap) < 0 || mapped.PData == 0 {
		return false, false, fmt.Errorf("Map staging failed: 0x%x", uint32(hrMap))
	}
	if int(mapped.RowPitch) < d.srcW*4 {
		syscall.SyscallN(comMethod(d.context, 15), d.context, d.stagingTex, 0) // Unmap
		d.release()
		d.disabledTill = time.Now().Add(5 * time.Second)
		return false, false, fmt.Errorf("invalid DXGI row pitch: %d < %d", mapped.RowPitch, d.srcW*4)
	}

	need := outW * outH * 4
	if cap(d.cachedScaled) < need {
		d.cachedScaled = make([]byte, need)
	}
	d.cachedScaled = d.cachedScaled[:need]
	srcSlice := unsafe.Slice((*byte)(unsafe.Pointer(mapped.PData)), int(mapped.RowPitch)*d.srcH)
	bgraScaleCopy(srcSlice, int(mapped.RowPitch), d.srcW, d.srcH, d.cachedScaled, outW, outH)
	syscall.SyscallN(comMethod(d.context, 15), d.context, d.stagingTex, 0) // Unmap

	d.cachedOutW = outW
	d.cachedOutH = outH
	copy(dst, d.cachedScaled)
	return true, true, nil
}

func scaleRowsParallel(dstW, dstH int, work func(y0, y1 int)) {
	workers := runtime.NumCPU()
	if workers > 6 {
		workers = 6
	}
	if workers <= 1 || dstW*dstH < 640*360 || dstH < 120 {
		work(0, dstH)
		return
	}
	rowsPerWorker := (dstH + workers - 1) / workers
	var wg sync.WaitGroup
	for i := 0; i < workers; i++ {
		y0 := i * rowsPerWorker
		y1 := y0 + rowsPerWorker
		if y1 > dstH {
			y1 = dstH
		}
		if y0 >= y1 {
			break
		}
		wg.Add(1)
		go func(startY, endY int) {
			defer wg.Done()
			work(startY, endY)
		}(y0, y1)
	}
	wg.Wait()
}

func bgraScaleCopy(src []byte, srcPitch, srcW, srcH int, dst []byte, dstW, dstH int) {
	dstStride := dstW * 4
	if dstW <= 0 || dstH <= 0 || srcW <= 0 || srcH <= 0 {
		return
	}
	if srcW == dstW && srcH == dstH {
		for y := 0; y < dstH; y++ {
			sOff := y * srcPitch
			dOff := y * dstStride
			copy(dst[dOff:dOff+dstStride], src[sOff:sOff+dstStride])
		}
		return
	}

	// Area-average (box filter) downscaling for >= 1.5x reduction prevents
	// single-pixel text stroke drop-outs and jagged aliasing.
	if srcW*2 >= dstW*3 || srcH*2 >= dstH*3 {
		x0s := make([]int, dstW)
		x1s := make([]int, dstW)
		for x := 0; x < dstW; x++ {
			x0 := int((int64(x) * int64(srcW)) / int64(dstW))
			x1 := int((int64(x+1) * int64(srcW)) / int64(dstW))
			if x1 <= x0 {
				x1 = x0 + 1
			}
			if x1 > srcW {
				x1 = srcW
			}
			if x0 >= srcW {
				x0 = srcW - 1
			}
			x0s[x] = x0
			x1s[x] = x1
		}

		scaleRowsParallel(dstW, dstH, func(y0, y1 int) {
			for y := y0; y < y1; y++ {
				sy0 := int((int64(y) * int64(srcH)) / int64(dstH))
				sy1 := int((int64(y+1) * int64(srcH)) / int64(dstH))
				if sy1 <= sy0 {
					sy1 = sy0 + 1
				}
				if sy1 > srcH {
					sy1 = srcH
				}
				if sy0 >= srcH {
					sy0 = srcH - 1
				}
				dRow := y * dstStride
				ny := sy1 - sy0
				for x := 0; x < dstW; x++ {
					sx0 := x0s[x]
					sx1 := x1s[x]
					count := ny * (sx1 - sx0)
					var sumB, sumG, sumR int
					for sy := sy0; sy < sy1; sy++ {
						sRow := sy * srcPitch
						for sx := sx0; sx < sx1; sx++ {
							si := sRow + sx*4
							sumB += int(src[si+0])
							sumG += int(src[si+1])
							sumR += int(src[si+2])
						}
					}
					half := count >> 1
					di := dRow + x*4
					dst[di+0] = byte((sumB + half) / count)
					dst[di+1] = byte((sumG + half) / count)
					dst[di+2] = byte((sumR + half) / count)
					dst[di+3] = 255
				}
			}
		})
		return
	}

	// Center-aligned 8-bit fixed-point bilinear interpolation for < 1.5x downscale or upscale.
	sx0s := make([]int, dstW)
	sx1s := make([]int, dstW)
	wxs := make([]int, dstW)
	iwxs := make([]int, dstW)
	for x := 0; x < dstW; x++ {
		u := ((float64(x)+0.5)*float64(srcW)/float64(dstW)) - 0.5
		if u < 0 {
			u = 0
		}
		x0 := int(u)
		if x0 >= srcW-1 {
			x0 = srcW - 1
			sx0s[x] = x0 * 4
			sx1s[x] = x0 * 4
			wxs[x] = 0
			iwxs[x] = 256
			continue
		}
		wx := int((u-float64(x0))*256.0 + 0.5)
		if wx < 0 {
			wx = 0
		} else if wx > 256 {
			wx = 256
		}
		sx0s[x] = x0 * 4
		sx1s[x] = (x0 + 1) * 4
		wxs[x] = wx
		iwxs[x] = 256 - wx
	}

	scaleRowsParallel(dstW, dstH, func(y0, y1 int) {
		for y := y0; y < y1; y++ {
			v := ((float64(y)+0.5)*float64(srcH)/float64(dstH)) - 0.5
			if v < 0 {
				v = 0
			}
			sy0 := int(v)
			var sy1, wy int
			if sy0 >= srcH-1 {
				sy0 = srcH - 1
				sy1 = sy0
				wy = 0
			} else {
				sy1 = sy0 + 1
				wy = int((v-float64(sy0))*256.0 + 0.5)
				if wy < 0 {
					wy = 0
				} else if wy > 256 {
					wy = 256
				}
			}
			iwy := 256 - wy
			row0 := sy0 * srcPitch
			row1 := sy1 * srcPitch
			dRow := y * dstStride
			for x := 0; x < dstW; x++ {
				o0 := sx0s[x]
				o1 := sx1s[x]
				wx := wxs[x]
				iwx := iwxs[x]

				p00 := row0 + o0
				p10 := row0 + o1
				p01 := row1 + o0
				p11 := row1 + o1

				topB := int(src[p00+0])*iwx + int(src[p10+0])*wx
				botB := int(src[p01+0])*iwx + int(src[p11+0])*wx
				topG := int(src[p00+1])*iwx + int(src[p10+1])*wx
				botG := int(src[p01+1])*iwx + int(src[p11+1])*wx
				topR := int(src[p00+2])*iwx + int(src[p10+2])*wx
				botR := int(src[p01+2])*iwx + int(src[p11+2])*wx

				di := dRow + x*4
				dst[di+0] = byte((topB*iwy + botB*wy + 32768) >> 16)
				dst[di+1] = byte((topG*iwy + botG*wy + 32768) >> 16)
				dst[di+2] = byte((topR*iwy + botR*wy + 32768) >> 16)
				dst[di+3] = 255
			}
		}
	})
}
