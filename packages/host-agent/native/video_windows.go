//go:build windows

package main

import (
	"context"
	"fmt"
	"os/exec"
	"strings"
	"sync"
	"syscall"
	"time"
)

const createNoWindow = 0x08000000

func configureHiddenCmd(cmd *exec.Cmd) {
	if cmd == nil {
		return
	}
	cmd.SysProcAttr = &syscall.SysProcAttr{
		HideWindow:    true,
		CreationFlags: createNoWindow,
	}
}

var (
	encListOnce     sync.Once
	encListCache    string
	nvencOnce       sync.Once
	nvencFastOK     bool
	nvencHevcOnce   sync.Once
	nvencHevcOK     bool
	nvenc444Once    sync.Once
	nvenc444OK      bool
	hevcNv444Once   sync.Once
	hevcNv444OK     bool
	qsvOnce         sync.Once
	qsvOK           bool
	qsvHevcOnce     sync.Once
	qsvHevcOK       bool
	qsvHevc444Once  sync.Once
	qsvHevc444OK    bool
)

func ffmpegEncodersList(ffmpeg string) string {
	encListOnce.Do(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 1200*time.Millisecond)
		defer cancel()
		cmd := exec.CommandContext(ctx, ffmpeg, "-hide_banner", "-encoders")
		configureHiddenCmd(cmd)
		out, err := cmd.Output()
		if err == nil {
			encListCache = string(out)
		}
	})
	return encListCache
}

func videoCapabilities() map[string]any {
	avail := videoEncoderAvailable()
	if !avail {
		return map[string]any{"h264": false, "hevc": false, "chroma444": false}
	}
	list := ffmpegEncodersList("ffmpeg")
	hevc := strings.Contains(list, "libx265") || strings.Contains(list, "hevc_qsv") || strings.Contains(list, "hevc_nvenc")
	return map[string]any{
		"h264":      true,
		"hevc":      hevc,
		"chroma444": true,
	}
}

func testQsvEncoder(ffmpeg, encoder, muxer string) bool {
	ctx, cancel := context.WithTimeout(context.Background(), 1200*time.Millisecond)
	defer cancel()
	cmd := exec.CommandContext(ctx, ffmpeg,
		"-hide_banner", "-loglevel", "error",
		"-f", "lavfi", "-i", "testsrc=size=320x240:rate=10:duration=0.2",
		"-c:v", encoder, "-f", muxer, "pipe:1",
	)
	configureHiddenCmd(cmd)
	out, err := cmd.Output()
	return err == nil && len(out) > 0
}

// Intel Quick Sync: hardware H.264/HEVC without touching the CPU.
func useQsvEncoder(ffmpeg string) bool {
	qsvOnce.Do(func() {
		qsvOK = testQsvEncoder(ffmpeg, "h264_qsv", "h264")
	})
	return qsvOK
}

func useQsvHevcEncoder(ffmpeg string) bool {
	qsvHevcOnce.Do(func() {
		if strings.Contains(ffmpegEncodersList(ffmpeg), "hevc_qsv") {
			qsvHevcOK = testQsvEncoder(ffmpeg, "hevc_qsv", "hevc")
		}
	})
	return qsvHevcOK
}

func useQsvHevc444Encoder(ffmpeg string) bool {
	qsvHevc444Once.Do(func() {
		if !strings.Contains(ffmpegEncodersList(ffmpeg), "hevc_qsv") {
			return
		}
		ctx, cancel := context.WithTimeout(context.Background(), 1200*time.Millisecond)
		defer cancel()
		cmd := exec.CommandContext(ctx, ffmpeg,
			"-hide_banner", "-loglevel", "error",
			"-f", "lavfi", "-i", "testsrc=size=320x240:rate=10:duration=0.2",
			"-c:v", "hevc_qsv", "-profile:v", "rext", "-pix_fmt", "vuyx", "-f", "hevc", "pipe:1",
		)
		configureHiddenCmd(cmd)
		out, err := cmd.Output()
		qsvHevc444OK = err == nil && len(out) > 0
	})
	return qsvHevc444OK
}

func testNvencPipeline(ffmpeg, encoder, profile, pixFmt, muxer string) bool {
	const w, h = 256, 256
	cmd := exec.Command(ffmpeg,
		"-hide_banner", "-loglevel", "error",
		"-f", "rawvideo", "-pix_fmt", "bgra",
		"-s", "256x256", "-r", "30", "-i", "pipe:0",
		"-c:v", encoder, "-preset", "p1", "-tune", "ull", "-zerolatency", "1",
		"-profile:v", profile, "-rc", "cbr", "-b:v", "2000k",
		"-pix_fmt", pixFmt, "-f", muxer, "pipe:1",
	)
	configureHiddenCmd(cmd)
	in, err := cmd.StdinPipe()
	if err != nil {
		return false
	}
	out, err := cmd.StdoutPipe()
	if err != nil {
		_ = in.Close()
		return false
	}
	if err := cmd.Start(); err != nil {
		_ = in.Close()
		return false
	}
	frame := make([]byte, w*h*4)
	gotCh := make(chan bool, 1)
	go func() {
		buf := make([]byte, 4096)
		n, _ := out.Read(buf)
		gotCh <- n > 0
	}()
	_, _ = in.Write(frame)
	var ok bool
	select {
	case ok = <-gotCh:
	case <-time.After(1500 * time.Millisecond):
		ok = false
	}
	_ = in.Close()
	if cmd.Process != nil {
		_ = cmd.Process.Kill()
	}
	_ = cmd.Wait()
	return ok
}

func useFastNvencEncoder(ffmpeg string) bool {
	nvencOnce.Do(func() {
		nvencFastOK = testNvencPipeline(ffmpeg, "h264_nvenc", "baseline", "yuv420p", "h264")
	})
	return nvencFastOK
}

func useNvenc444Encoder(ffmpeg string) bool {
	nvenc444Once.Do(func() {
		nvenc444OK = testNvencPipeline(ffmpeg, "h264_nvenc", "high444p", "yuv444p", "h264")
	})
	return nvenc444OK
}

func useNvencHevcEncoder(ffmpeg string) bool {
	nvencHevcOnce.Do(func() {
		if strings.Contains(ffmpegEncodersList(ffmpeg), "hevc_nvenc") {
			nvencHevcOK = testNvencPipeline(ffmpeg, "hevc_nvenc", "main", "yuv420p", "hevc")
		}
	})
	return nvencHevcOK
}

func useHevcNvenc444Encoder(ffmpeg string) bool {
	hevcNv444Once.Do(func() {
		if strings.Contains(ffmpegEncodersList(ffmpeg), "hevc_nvenc") {
			hevcNv444OK = testNvencPipeline(ffmpeg, "hevc_nvenc", "rext", "yuv444p", "hevc")
		}
	})
	return hevcNv444OK
}

func startVideoEncoder(w, h, fps, quality int) error {
	return startVideoEncoderWithBitrate(w, h, fps, quality, 0, "h264", false)
}

func startVideoEncoderWithOpts(w, h, fps, quality int, codec string, chroma444 bool) error {
	return startVideoEncoderWithBitrate(w, h, fps, quality, 0, codec, chroma444)
}

func startVideoEncoderWithBitrate(w, h, fps, quality, explicitKbps int, codec string, chroma444 bool) error {
	normCodec := normalizeVideoCodec(codec)
	kbps := resolveTargetKbps(w, h, fps, quality, explicitKbps)
	videoMu.Lock()
	defer videoMu.Unlock()
	if videoRunning.Load() {
		if videoW == w && videoH == h && videoFPS == fps && !bitrateChangedEnough(videoKbps, kbps) && videoCodec == normCodec && videoChroma444 == chroma444 {
			return nil
		}
		stopVideoEncoderLocked()
	}
	if w <= 0 || h <= 0 {
		return fmt.Errorf("invalid video size %dx%d", w, h)
	}
	if fps < 5 || fps > 60 {
		fps = 24
	}
	if !videoEncoderAvailable() {
		return fmt.Errorf("ffmpeg not found in PATH")
	}

	crf := encoderSharpCrf(quality)
	maxKbps := kbps + kbps/2
	bufKbps := maxKbps * 2
	gop := fps * 2
	if gop < 40 {
		gop = 40
	} else if gop > 120 {
		gop = 120
	}

	muxFormat := "h264"
	var encoderArgs []string
	if normCodec == "hevc" {
		muxFormat = "hevc"
		if chroma444 && useHevcNvenc444Encoder("ffmpeg") {
			videoEncoderName = "hevc_nvenc"
			encoderArgs = []string{
				"-c:v", "hevc_nvenc",
				"-preset", "p4",
				"-tune", "ull",
				"-zerolatency", "1",
				"-forced-idr", "1",
				"-spatial-aq", "1",
				"-aq-strength", "8",
				"-profile:v", "rext",
				"-rc", "vbr",
				"-cq", fmt.Sprintf("%d", crf),
				"-b:v", fmt.Sprintf("%dk", kbps),
				"-maxrate", fmt.Sprintf("%dk", maxKbps),
				"-bufsize", fmt.Sprintf("%dk", bufKbps),
				"-pix_fmt", "yuv444p",
				"-g", fmt.Sprintf("%d", gop),
			}
		} else if !chroma444 && useNvencHevcEncoder("ffmpeg") {
			videoEncoderName = "hevc_nvenc"
			encoderArgs = []string{
				"-c:v", "hevc_nvenc",
				"-preset", "p4",
				"-tune", "ull",
				"-zerolatency", "1",
				"-forced-idr", "1",
				"-spatial-aq", "1",
				"-aq-strength", "8",
				"-profile:v", "main",
				"-rc", "vbr",
				"-cq", fmt.Sprintf("%d", crf),
				"-b:v", fmt.Sprintf("%dk", kbps),
				"-maxrate", fmt.Sprintf("%dk", maxKbps),
				"-bufsize", fmt.Sprintf("%dk", bufKbps),
				"-pix_fmt", "yuv420p",
				"-g", fmt.Sprintf("%d", gop),
			}
		} else if chroma444 && useQsvHevc444Encoder("ffmpeg") {
			videoEncoderName = "hevc_qsv_444"
			encoderArgs = []string{
				"-c:v", "hevc_qsv",
				"-preset", "faster",
				"-global_quality", fmt.Sprintf("%d", crf),
				"-look_ahead", "0",
				"-async_depth", "1",
				"-bf", "0",
				"-idr_interval", "0",
				"-profile:v", "rext",
				"-b:v", fmt.Sprintf("%dk", kbps),
				"-maxrate", fmt.Sprintf("%dk", maxKbps),
				"-bufsize", fmt.Sprintf("%dk", bufKbps),
				"-pix_fmt", "vuyx",
				"-g", fmt.Sprintf("%d", gop),
			}
		} else if !chroma444 && useQsvHevcEncoder("ffmpeg") {
			videoEncoderName = "hevc_qsv"
			encoderArgs = []string{
				"-c:v", "hevc_qsv",
				"-preset", "faster",
				"-global_quality", fmt.Sprintf("%d", crf),
				"-look_ahead", "0",
				"-async_depth", "1",
				"-bf", "0",
				"-idr_interval", "0",
				"-b:v", fmt.Sprintf("%dk", kbps),
				"-maxrate", fmt.Sprintf("%dk", maxKbps),
				"-bufsize", fmt.Sprintf("%dk", bufKbps),
				"-pix_fmt", "nv12",
				"-g", fmt.Sprintf("%d", gop),
			}
		} else {
			videoEncoderName = "libx265"
			hevcCrf := crf + 2
			if hevcCrf > 32 {
				hevcCrf = 32
			}
			pixFmt := "yuv420p"
			if chroma444 {
				pixFmt = "yuv444p"
			}
			encoderArgs = []string{
				"-c:v", "libx265",
				"-preset", "ultrafast",
				"-tune", "zerolatency",
				"-crf", fmt.Sprintf("%d", hevcCrf),
				"-maxrate", fmt.Sprintf("%dk", maxKbps),
				"-bufsize", fmt.Sprintf("%dk", bufKbps),
				"-pix_fmt", pixFmt,
				"-g", fmt.Sprintf("%d", gop),
				"-x265-params", "repeat-headers=1:bframes=0:scenecut=0:rc-lookahead=0:aq-mode=2:deblock=-1,-1:log-level=error",
			}
		}
	} else {
		if chroma444 && useNvenc444Encoder("ffmpeg") {
			videoEncoderName = "h264_nvenc"
			encoderArgs = []string{
				"-c:v", "h264_nvenc",
				"-preset", "p4",
				"-tune", "ull",
				"-zerolatency", "1",
				"-forced-idr", "1",
				"-spatial-aq", "1",
				"-aq-strength", "8",
				"-profile:v", "high444p",
				"-rc", "vbr",
				"-cq", fmt.Sprintf("%d", crf),
				"-b:v", fmt.Sprintf("%dk", kbps),
				"-maxrate", fmt.Sprintf("%dk", maxKbps),
				"-bufsize", fmt.Sprintf("%dk", bufKbps),
				"-pix_fmt", "yuv444p",
				"-g", fmt.Sprintf("%d", gop),
			}
		} else if !chroma444 && useFastNvencEncoder("ffmpeg") {
			videoEncoderName = "h264_nvenc"
			encoderArgs = []string{
				"-c:v", "h264_nvenc",
				"-preset", "p4",
				"-tune", "ull",
				"-zerolatency", "1",
				"-forced-idr", "1",
				"-spatial-aq", "1",
				"-aq-strength", "8",
				"-profile:v", "high",
				"-rc", "vbr",
				"-cq", fmt.Sprintf("%d", crf),
				"-b:v", fmt.Sprintf("%dk", kbps),
				"-maxrate", fmt.Sprintf("%dk", maxKbps),
				"-bufsize", fmt.Sprintf("%dk", bufKbps),
				"-pix_fmt", "yuv420p",
				"-g", fmt.Sprintf("%d", gop),
			}
		} else if !chroma444 && useQsvEncoder("ffmpeg") {
			videoEncoderName = "h264_qsv"
			encoderArgs = []string{
				"-c:v", "h264_qsv",
				"-preset", "faster",
				"-global_quality", fmt.Sprintf("%d", crf),
				"-look_ahead", "0",
				"-async_depth", "1",
				"-bf", "0",
				"-idr_interval", "0",
				"-b:v", fmt.Sprintf("%dk", kbps),
				"-maxrate", fmt.Sprintf("%dk", maxKbps),
				"-bufsize", fmt.Sprintf("%dk", bufKbps),
				"-pix_fmt", "nv12",
				"-g", fmt.Sprintf("%d", gop),
			}
		} else {
			videoEncoderName = "libx264"
			profile := "high"
			pixFmt := "yuv420p"
			if chroma444 {
				profile = "high444"
				pixFmt = "yuv444p"
			}
			encoderArgs = []string{
				"-c:v", "libx264",
				"-preset", "veryfast",
				"-tune", "zerolatency",
				"-profile:v", profile,
				"-crf", fmt.Sprintf("%d", crf),
				"-maxrate", fmt.Sprintf("%dk", maxKbps),
				"-bufsize", fmt.Sprintf("%dk", bufKbps),
				"-pix_fmt", pixFmt,
				"-g", fmt.Sprintf("%d", gop),
				"-x264-params", "repeat-headers=1:scenecut=0:bframes=0:rc-lookahead=0:aq-mode=2:aq-strength=1.1:deblock=-1,-1:slice-max-size=65000",
			}
		}
	}
	args := []string{
		"-hide_banner", "-loglevel", "error",
		"-f", "rawvideo", "-pix_fmt", "bgra",
		"-s", fmt.Sprintf("%dx%d", w, h),
		"-r", fmt.Sprintf("%d", fps),
		"-i", "pipe:0",
	}
	args = append(args, encoderArgs...)
	args = append(args, "-flush_packets", "1", "-f", muxFormat, "pipe:1")
	return startFfmpegVideoCmdWithOpts(args, true, w, h, fps, kbps, normCodec, chroma444)
}
