package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"os/exec"
	"sync"
	"sync/atomic"
	"time"
)

// Shared H.264 Annex-B pipeline used by both the Windows pipe-fed ffmpeg
// encoder and native screen-grab encoders on macOS/Linux.
type videoRoiMeta struct {
	X          float64 `json:"x"`
	Y          float64 `json:"y"`
	W          float64 `json:"w"`
	H          float64 `json:"h"`
	FullWidth  int     `json:"fullWidth"`
	FullHeight int     `json:"fullHeight"`
}

var (
	videoMu          sync.Mutex
	videoWriteMu     sync.Mutex
	videoCmd         *exec.Cmd
	videoDone        chan struct{}
	videoIn          io.WriteCloser
	videoRoiMu       sync.Mutex
	videoRoiCur      *videoRoiMeta
	videoRunning     atomic.Bool
	videoW           int
	videoH           int
	videoFPS         int
	videoKbps        int
	videoCodec       = "h264"
	videoChroma444   bool
	videoStarts      atomic.Uint64
	videoSeq         atomic.Uint64
	videoEncoderName string
)

func setVideoRoiMeta(roi *videoRoiMeta) {
	videoRoiMu.Lock()
	defer videoRoiMu.Unlock()
	videoRoiCur = roi
}

// boundedBuffer keeps the tail of ffmpeg's stderr for diagnostics.
type boundedBuffer struct {
	mu   sync.Mutex
	data []byte
	max  int
}

func (b *boundedBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.max == 0 {
		b.max = 4096
	}
	b.data = append(b.data, p...)
	if len(b.data) > b.max {
		b.data = b.data[len(b.data)-b.max:]
	}
	return len(p), nil
}

func (b *boundedBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return string(b.data)
}

func videoEncoderAvailable() bool {
	_, err := exec.LookPath("ffmpeg")
	return err == nil
}

func normalizeVideoCodec(codec string) string {
	if codec == "hevc" || codec == "h265" {
		return "hevc"
	}
	return "h264"
}

func startFfmpegVideoCmd(args []string, withStdin bool, w, h, fps, kbps int) error {
	return startFfmpegVideoCmdWithOpts(args, withStdin, w, h, fps, kbps, "h264", false)
}

func startFfmpegVideoCmdWithOpts(args []string, withStdin bool, w, h, fps, kbps int, codec string, chroma444 bool) error {
	normCodec := normalizeVideoCodec(codec)
	cmd := exec.Command("ffmpeg", args...)
	configureHiddenCmd(cmd)
	stderr := &boundedBuffer{}
	cmd.Stderr = stderr
	var stdin io.WriteCloser
	if withStdin {
		var err error
		stdin, err = cmd.StdinPipe()
		if err != nil {
			return err
		}
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		if stdin != nil {
			_ = stdin.Close()
		}
		return err
	}
	if err := cmd.Start(); err != nil {
		if stdin != nil {
			_ = stdin.Close()
		}
		return err
	}

	videoCmd = cmd
	videoIn = stdin
	videoW = w
	videoH = h
	videoFPS = fps
	videoKbps = kbps
	videoCodec = normCodec
	videoChroma444 = chroma444
	videoRunning.Store(true)

	done := make(chan struct{})
	videoDone = done
	go func() {
		pumpVideoPacketsCodec(stdout, func(meta, payload []byte) {
			if videoRunning.Load() {
				videoEmit(meta, payload)
			}
		}, w, h, normCodec, chroma444)
		err := cmd.Wait()
		intentionalStop := !videoRunning.Load()
		videoRunning.Store(false)
		if stdin != nil {
			_ = stdin.Close()
		}
		close(done)
		tail := stderr.String()
		if err != nil && !intentionalStop && tail != "" {
			writeJSONFrame(evtJSON, map[string]any{"op": "video_error", "error": tail})
		} else {
			writeJSONFrame(evtJSON, map[string]any{"op": "video_exit"})
		}
	}()
	return nil
}

// encoderTargetKbps derives a bitrate from the requested quality and pixel rate.
func encoderTargetKbps(w, h, fps, quality int) int {
	if w <= 0 || h <= 0 || fps <= 0 {
		return 2500
	}
	if quality < 30 {
		quality = 30
	}
	if quality > 100 {
		quality = 100
	}
	// bits per pixel per frame: 0.032 (thin) .. 0.200 at q=95 .. 0.220 at q=100.
	var bpp float64
	if quality <= 95 {
		bpp = 0.032 + float64(quality-30)/65.0*0.168
	} else {
		bpp = 0.200 + float64(quality-95)/5.0*0.020
	}
	kbps := float64(w) * float64(h) * float64(fps) * bpp / 1000.0
	if kbps < 800 {
		kbps = 800
	}
	if kbps > 45000 {
		kbps = 45000
	}
	return int(kbps)
}

func resolveTargetKbps(w, h, fps, quality, explicitKbps int) int {
	if explicitKbps > 0 {
		if explicitKbps < 500 {
			return 500
		}
		if explicitKbps > 60000 {
			return 60000
		}
		return explicitKbps
	}
	return encoderTargetKbps(w, h, fps, quality)
}

func bitrateChangedEnough(prevKbps, nextKbps int) bool {
	if prevKbps <= 0 || nextKbps <= 0 {
		return true
	}
	diff := nextKbps - prevKbps
	if diff < 0 {
		diff = -diff
	}
	return diff*100 >= prevKbps*15
}

// encoderCrf maps the UI quality (30..95) onto an x264/NVENC quality level
// (32..16): higher UI quality -> lower CRF/CQ -> sharper picture.
func encoderCrf(quality int) int {
	if quality < 30 {
		quality = 30
	}
	if quality > 95 {
		quality = 95
	}
	return 32 - int(float64(quality-30)/65.0*16.0)
}

// encoderSharpCrf maps UI quality (30..100) onto a sharp yet bounded CRF/CQ (32..10).
func encoderSharpCrf(quality int) int {
	if quality < 30 {
		quality = 30
	}
	if quality > 100 {
		quality = 100
	}
	if quality > 95 {
		crf := 12 - ((quality - 95) * 2 / 5)
		if crf < 10 {
			return 10
		}
		return crf
	}
	return 32 - int(float64(quality-30)/65.0*20.0)
}

func startVideoEncoderIfNeeded(w, h, fps, quality int) error {
	return startVideoEncoderIfNeededWithBitrate(w, h, fps, quality, 0, "h264", false)
}

func startVideoEncoderIfNeededWithOpts(w, h, fps, quality int, codec string, chroma444 bool) error {
	return startVideoEncoderIfNeededWithBitrate(w, h, fps, quality, 0, codec, chroma444)
}

func startVideoEncoderIfNeededWithBitrate(w, h, fps, quality, explicitKbps int, codec string, chroma444 bool) error {
	normCodec := normalizeVideoCodec(codec)
	videoMu.Lock()
	target := resolveTargetKbps(w, h, fps, quality, explicitKbps)
	need := !videoRunning.Load() || videoW != w || videoH != h || videoFPS != fps || bitrateChangedEnough(videoKbps, target) || videoCodec != normCodec || videoChroma444 != chroma444
	prevW, prevH, prevKbps := videoW, videoH, videoKbps
	videoMu.Unlock()
	if !need {
		return nil
	}
	err := startVideoEncoderWithBitrate(w, h, fps, quality, explicitKbps, normCodec, chroma444)
	videoMu.Lock()
	name := videoEncoderName
	videoMu.Unlock()
	writeJSONFrame(evtJSON, map[string]any{
		"op":        "video_start",
		"w":         w,
		"h":         h,
		"fps":       fps,
		"kbps":      target,
		"crf":       encoderSharpCrf(quality),
		"codec":     normCodec,
		"chroma444": chroma444,
		"encoder":   name,
		"prevW":     prevW,
		"prevH":     prevH,
		"prevK":     prevKbps,
		"seq":       videoStarts.Add(1),
		"error":     fmt.Sprint(err),
	})
	return err
}

func stopVideoEncoderLocked() {
	videoRunning.Store(false)
	if videoIn != nil {
		// Close stdin first so ffmpeg flushes frames still in its pipeline;
		// only kill it when it does not exit promptly.
		_ = videoIn.Close()
		videoIn = nil
	}
	if videoCmd != nil {
		select {
		case <-videoDone:
		case <-time.After(150 * time.Millisecond):
			_ = videoCmd.Process.Kill()
			<-videoDone
		}
		videoCmd = nil
		videoDone = nil
	}
}

func stopVideoEncoder() {
	videoMu.Lock()
	defer videoMu.Unlock()
	stopVideoEncoderLocked()
}

// feedVideoFrame writes one full BGRA frame into the encoder.
func feedVideoFrame(raw []byte, w, h int) error {
	videoMu.Lock()
	if !videoRunning.Load() || videoIn == nil {
		videoMu.Unlock()
		return fmt.Errorf("video encoder not running")
	}
	if w != videoW || h != videoH {
		rw, rh := videoW, videoH
		videoMu.Unlock()
		return fmt.Errorf("frame size %dx%d differs from encoder %dx%d", w, h, rw, rh)
	}
	in := videoIn
	videoMu.Unlock()

	videoWriteMu.Lock()
	defer videoWriteMu.Unlock()
	_, err := in.Write(raw)
	return err
}

// videoEmit lets tests capture packets instead of writing to stdout.
var videoEmit = func(metaBytes, payload []byte) {
	out := make([]byte, 4+len(metaBytes)+len(payload))
	out[0] = byte(len(metaBytes) >> 24)
	out[1] = byte(len(metaBytes) >> 16)
	out[2] = byte(len(metaBytes) >> 8)
	out[3] = byte(len(metaBytes))
	copy(out[4:], metaBytes)
	copy(out[4+len(metaBytes):], payload)
	_ = writeFrame(evtVideoPacket, out)
}

// pumpVideoPackets groups the Annex-B byte stream into access units and emits
// one binary frame per AU so the client can build EncodedVideoChunks.
func pumpVideoPackets(r io.Reader, emit func(metaBytes, payload []byte), width, height int) {
	pumpVideoPacketsCodec(r, emit, width, height, "h264", false)
}

func pumpVideoPacketsCodec(r io.Reader, emit func(metaBytes, payload []byte), width, height int, codec string, chroma444 bool) {
	normCodec := normalizeVideoCodec(codec)
	isHevc := normCodec == "hevc"

	buf := make([]byte, 256*1024)
	acc := make([]byte, 0, 512*1024)
	var au bytes.Buffer
	auHasVCL, auHasIDR := false, false
	var vps, sps, pps []byte
	var auHasVPS, auHasSPS, auHasPPS bool
	flush := func() {
		if !auHasVCL {
			return
		}
		metaMap := map[string]any{
			"codec":  normCodec,
			"key":    auHasIDR,
			"seq":    videoSeq.Add(1),
			"ts":     time.Now().UnixMilli(),
			"width":  width,
			"height": height,
		}
		if chroma444 {
			metaMap["chroma444"] = true
		}
		videoRoiMu.Lock()
		roiSnap := videoRoiCur
		videoRoiMu.Unlock()
		if roiSnap != nil {
			metaMap["fullWidth"] = roiSnap.FullWidth
			metaMap["fullHeight"] = roiSnap.FullHeight
			metaMap["roi"] = map[string]float64{
				"x": roiSnap.X,
				"y": roiSnap.Y,
				"w": roiSnap.W,
				"h": roiSnap.H,
			}
		}
		meta, _ := json.Marshal(metaMap)
		payload := au.Bytes()
		if isHevc {
			if auHasIDR && (!auHasVPS || !auHasSPS || !auHasPPS) && len(vps) > 0 && len(sps) > 0 && len(pps) > 0 {
				var hdr []byte
				if !auHasVPS {
					hdr = append(hdr, vps...)
				}
				if !auHasSPS {
					hdr = append(hdr, sps...)
				}
				if !auHasPPS {
					hdr = append(hdr, pps...)
				}
				payload = append(hdr, payload...)
			}
		} else if auHasIDR && (!auHasSPS || !auHasPPS) && len(sps) > 0 && len(pps) > 0 {
			withConfig := make([]byte, 0, len(sps)+len(pps)+len(payload))
			withConfig = append(withConfig, sps...)
			withConfig = append(withConfig, pps...)
			payload = append(withConfig, payload...)
		}
		emit(meta, payload)
		au.Reset()
		auHasVCL, auHasIDR, auHasVPS, auHasSPS, auHasPPS = false, false, false, false, false
	}
	consume := func(nal []byte) {
		header := startCodeLen(nal)
		if header >= len(nal) {
			return
		}
		if isHevc {
			nalType := (nal[header] >> 1) & 0x3f
			isVCL := nalType <= 31
			if isVCL {
				firstSlice := header+2 >= len(nal) || (nal[header+2]&0x80) != 0
				if firstSlice {
					flush()
				}
				if nalType >= 16 && nalType <= 21 {
					auHasIDR = true
				}
			} else if nalType == 32 || nalType == 33 || nalType == 34 || nalType == 35 || nalType == 39 {
				flush()
			}
			switch nalType {
			case 32:
				vps = append(vps[:0], nal...)
				auHasVPS = true
			case 33:
				sps = append(sps[:0], nal...)
				auHasSPS = true
			case 34:
				pps = append(pps[:0], nal...)
				auHasPPS = true
			}
			au.Write(nal)
			auHasVCL = auHasVCL || isVCL
			return
		}

		nalType := nal[header] & 0x1f
		isVCL := nalType >= 1 && nalType <= 5
		if isVCL {
			// Multiple slices of the same picture belong to one access unit.
			if mb, ok := firstMbInSlice(nal); !ok || mb == 0 {
				flush()
			}
		} else if nalType >= 6 && nalType <= 9 {
			// Prefix NALs belong with the next picture, including IDR headers.
			flush()
		}
		switch nalType {
		case 5:
			auHasIDR = true
		case 7:
			sps = append(sps[:0], nal...)
			auHasSPS = true
		case 8:
			pps = append(pps[:0], nal...)
			auHasPPS = true
		}
		au.Write(nal)
		auHasVCL = auHasVCL || isVCL
	}

	for {
		n, err := r.Read(buf)
		if n > 0 {
			acc = append(acc, buf[:n]...)
			// Split accumulated bytes into NAL units (start code delimited).
			for {
				start := findStartCode(acc, 0)
				if start < 0 {
					break
				}
				next := findStartCode(acc, start+startCodeLen(acc[start:]))
				if next < 0 {
					// Keep the partial NAL for the next read.
					acc = acc[start:]
					break
				}
				nal := acc[start:next]
				acc = acc[next:]
				consume(nal)
			}
		}
		if err != nil {
			// Flush the trailing NAL (held back while waiting for its end) too,
			// keeping the same access-unit boundaries as the streaming path.
			if start := findStartCode(acc, 0); start >= 0 {
				consume(acc[start:])
			}
			flush()
			return
		}
	}
}

func findStartCode(b []byte, from int) int {
	for i := from; i+3 <= len(b); i++ {
		if b[i] == 0 && b[i+1] == 0 && (b[i+2] == 1 ||
			(i+4 <= len(b) && b[i+2] == 0 && b[i+3] == 1)) {
			return i
		}
	}
	return -1
}

func startCodeLen(nal []byte) int {
	if len(nal) >= 4 && nal[0] == 0 && nal[1] == 0 && nal[2] == 0 && nal[3] == 1 {
		return 4
	}
	return 3
}

// firstMbInSlice parses the leading ue(v) of a slice header (RFC 6184 / H.264).
func firstMbInSlice(nal []byte) (int, bool) {
	off := startCodeLen(nal) + 1 // skip start code + NAL header
	if off >= len(nal) {
		return 0, false
	}
	zeros := 0
	base := off * 8
	for {
		bitPos := base + zeros
		if bitPos/8 >= len(nal) {
			return 0, false
		}
		bit := (nal[bitPos/8] >> (7 - uint(bitPos%8))) & 1
		if bit == 1 {
			break
		}
		zeros++
		if zeros > 31 {
			return 0, false
		}
	}
	val := 0
	pos := base + zeros + 1
	for i := 0; i < zeros; i++ {
		if pos/8 >= len(nal) {
			return 0, false
		}
		bit := (nal[pos/8] >> (7 - uint(pos%8))) & 1
		val = (val << 1) | int(bit)
		pos++
	}
	return (1 << uint(zeros)) - 1 + val, true
}
