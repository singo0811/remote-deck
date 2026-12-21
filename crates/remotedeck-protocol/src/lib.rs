//! Shared RemoteDeck wire protocol, framing codec, RTC video chunking,
//! priority queue, and quality preset resolver.
//!
//! Designed for exact binary compatibility with `packages/host-agent/native/main.go`,
//! `packages/host-agent/src/native-bridge.mjs`, and `packages/shared/src/rtc-video.mjs`.

use serde::{Deserialize, Serialize};
use std::collections::VecDeque;
use std::io::{self, Read, Write};
use std::time::{Duration, Instant};

pub const MAX_IPC_FRAME_BYTES: u32 = 32 * 1024 * 1024;

// --- Native IPC command opcodes (Parent -> Native Helper) ---
pub const CMD_DISPLAYS: u8 = 0x01;
pub const CMD_CAPTURE: u8 = 0x02;
pub const CMD_MOUSE: u8 = 0x03;
pub const CMD_KEY: u8 = 0x04;
pub const CMD_TEXT: u8 = 0x05;
pub const CMD_CLIPBOARD: u8 = 0x06;
pub const CMD_AUDIO_START: u8 = 0x07;
pub const CMD_AUDIO_STOP: u8 = 0x08;
pub const CMD_PRIVACY: u8 = 0x09;
pub const CMD_SYS_INFO: u8 = 0x0A;
pub const CMD_VIDEO_START: u8 = 0x0C;
pub const CMD_VIDEO_STOP: u8 = 0x0D;
pub const CMD_DISPLAY_MODE: u8 = 0x0E;
/// Enumerate visible top-level windows for OpenUU-style single-window remote.
pub const CMD_LIST_WINDOWS: u8 = 0x0F;
pub const CMD_PTY_OPEN: u8 = 0x10;
pub const CMD_PTY_INPUT: u8 = 0x11;
pub const CMD_PTY_RESIZE: u8 = 0x12;
pub const CMD_PTY_CLOSE: u8 = 0x13;

// --- Native IPC event opcodes (Native Helper -> Parent) ---
pub const EVT_JSON: u8 = 0x81;
pub const EVT_SCREEN_FRAME: u8 = 0x82;
pub const EVT_CLIPBOARD: u8 = 0x83;
pub const EVT_AUDIO_FRAME: u8 = 0x84;
pub const EVT_VIDEO_PACKET: u8 = 0x85;
pub const EVT_PTY_OPENED: u8 = 0x90;
pub const EVT_PTY_OUTPUT: u8 = 0x91;
pub const EVT_PTY_EXIT: u8 = 0x92;

// --- WebRTC video data channel framing (mirrors packages/shared/src/rtc-video.mjs) ---
pub const RTC_VIDEO_CHANNEL: &str = "remotedeck-video-v1";
pub const RTC_VIDEO_MAX_FRAME: usize = 2 * 1024 * 1024;
pub const RTC_VIDEO_HEADER_BYTES: usize = 8;
pub const RTC_VIDEO_CHUNK_BYTES: usize = 12 * 1024 - RTC_VIDEO_HEADER_BYTES;
pub const RTC_VIDEO_MAX_CHUNKS: usize = RTC_VIDEO_MAX_FRAME.div_ceil(RTC_VIDEO_CHUNK_BYTES);

pub const DC_CHUNK_KIND: u8 = 9;
pub const DC_CHUNK_HEADER_BYTES: usize = 10;
pub const DC_CHUNK_PAYLOAD_BYTES: usize = 48 * 1024;
pub const DC_MAX_MESSAGE_BYTES: usize = 8 * 1024 * 1024;

// --- Wire structs ---

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct DisplayModeOption {
    pub width: i32,
    pub height: i32,
    pub freq: i32,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct DisplayInfo {
    pub id: i32,
    pub name: String,
    pub left: i32,
    pub top: i32,
    pub width: i32,
    pub height: i32,
    pub primary: bool,
    #[serde(skip_serializing_if = "Vec::is_empty", default)]
    pub modes: Vec<DisplayModeOption>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct WindowInfo {
    pub id: u64,
    pub title: String,
    pub process_name: String,
    pub pid: u32,
    pub left: i32,
    pub top: i32,
    pub width: i32,
    pub height: i32,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct CaptureReq {
    pub req_id: String,
    pub session_id: String,
    pub display_id: i32,
    /// Optional HWND for OpenUU-style single-window remote capture.
    pub window_id: u64,
    pub scale: f64,
    pub max_width: i32,
    pub single_frame: bool,
    pub quality: i32,
    pub last_hash: String,
    pub seq: u64,
    pub allow_dirty: bool,
    pub force_key: bool,
    pub separate_cursor: bool,
    pub cursor_shape_id: u64,
    pub video: bool,
    pub video_codec: String,
    pub chroma444: bool,
    pub refine_lossless: bool,
    pub fps: i32,
    pub target_kbps: i32,
    pub pace_ms: i32,
    pub roi_x: f64,
    pub roi_y: f64,
    pub roi_w: f64,
    pub roi_h: f64,
}

fn default_neg_one() -> f64 {
    -1.0
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct MouseReq {
    pub req_id: String,
    pub action: String,
    #[serde(default = "default_neg_one")]
    pub x: f64,
    #[serde(default = "default_neg_one")]
    pub y: f64,
    pub dx: f64,
    pub dy: f64,
    pub button: String,
    pub delta_x: i32,
    pub delta_y: i32,
    pub display_id: i32,
    pub window_id: u64,
}

impl Default for MouseReq {
    fn default() -> Self {
        Self {
            req_id: String::new(),
            action: String::new(),
            x: -1.0,
            y: -1.0,
            dx: 0.0,
            dy: 0.0,
            button: String::new(),
            delta_x: 0,
            delta_y: 0,
            display_id: 0,
            window_id: 0,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct KeyMods {
    pub ctrl: bool,
    pub alt: bool,
    pub shift: bool,
    pub meta: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct KeyReq {
    pub action: String,
    pub vk: i32,
    pub code: String,
    pub mods: KeyMods,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct TextReq {
    pub text: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct ClipboardReq {
    pub req_id: String,
    pub op: String,
    pub text: String,
    pub image_base64: String,
    pub enabled: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct DisplayModeReq {
    pub req_id: String,
    pub display_id: i32,
    pub width: i32,
    pub height: i32,
    pub restore: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct PtyOpenReq {
    pub id: String,
    pub cols: i32,
    pub rows: i32,
    pub shell: String,
    pub cwd: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct PtyResizeReq {
    pub id: String,
    pub cols: i32,
    pub rows: i32,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct PtyCloseReq {
    pub id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct VideoCapabilities {
    pub h264: bool,
    pub hevc: bool,
    pub av1: bool,
    pub chroma444: bool,
    #[serde(skip_serializing_if = "Vec::is_empty", default)]
    pub encoders: Vec<String>,
}

// --- Framed IPC helpers ---

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IpcFrame {
    pub frame_type: u8,
    pub payload: Vec<u8>,
}

pub fn encode_ipc_frame(frame_type: u8, payload: &[u8]) -> io::Result<Vec<u8>> {
    if payload.len() > MAX_IPC_FRAME_BYTES as usize {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            format!("frame too large: {}", payload.len()),
        ));
    }
    let mut out = Vec::with_capacity(5 + payload.len());
    out.push(frame_type);
    out.extend_from_slice(&(payload.len() as u32).to_be_bytes());
    out.extend_from_slice(payload);
    Ok(out)
}

pub fn write_ipc_frame<W: Write>(writer: &mut W, frame_type: u8, payload: &[u8]) -> io::Result<()> {
    if payload.len() > MAX_IPC_FRAME_BYTES as usize {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            format!("frame too large: {}", payload.len()),
        ));
    }
    let mut hdr = [0u8; 5];
    hdr[0] = frame_type;
    hdr[1..5].copy_from_slice(&(payload.len() as u32).to_be_bytes());
    writer.write_all(&hdr)?;
    if !payload.is_empty() {
        writer.write_all(payload)?;
    }
    writer.flush()
}

pub fn read_ipc_frame<R: Read>(reader: &mut R) -> io::Result<Option<IpcFrame>> {
    let mut hdr = [0u8; 5];
    match reader.read_exact(&mut hdr) {
        Ok(()) => {}
        Err(e) if e.kind() == io::ErrorKind::UnexpectedEof => return Ok(None),
        Err(e) => return Err(e),
    }
    let frame_type = hdr[0];
    let len = u32::from_be_bytes([hdr[1], hdr[2], hdr[3], hdr[4]]);
    if len > MAX_IPC_FRAME_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("frame too large: {len}"),
        ));
    }
    let mut payload = vec![0u8; len as usize];
    if len > 0 {
        reader.read_exact(&mut payload)?;
    }
    Ok(Some(IpcFrame { frame_type, payload }))
}

pub fn encode_screen_frame_payload(meta_json: &[u8], image_bytes: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(4 + meta_json.len() + image_bytes.len());
    out.extend_from_slice(&(meta_json.len() as u32).to_be_bytes());
    out.extend_from_slice(meta_json);
    out.extend_from_slice(image_bytes);
    out
}

pub fn encode_pty_output_payload(id: &str, data: &[u8]) -> Vec<u8> {
    let id_bytes = id.as_bytes();
    let mut out = Vec::with_capacity(4 + id_bytes.len() + data.len());
    out.extend_from_slice(&(id_bytes.len() as u32).to_be_bytes());
    out.extend_from_slice(id_bytes);
    out.extend_from_slice(data);
    out
}

// --- RTC Video Packetizer & Assembler (mirrors packages/shared/src/rtc-video.mjs) ---

pub fn packetize_rtc_video(seq: u32, frame: &[u8]) -> Vec<Vec<u8>> {
    if frame.is_empty() || frame.len() > RTC_VIDEO_MAX_FRAME {
        return Vec::new();
    }
    let count = frame.len().div_ceil(RTC_VIDEO_CHUNK_BYTES);
    let mut packets = Vec::with_capacity(count);
    for index in 0..count {
        let start = index * RTC_VIDEO_CHUNK_BYTES;
        let end = (start + RTC_VIDEO_CHUNK_BYTES).min(frame.len());
        let slice = &frame[start..end];
        let mut pkt = Vec::with_capacity(RTC_VIDEO_HEADER_BYTES + slice.len());
        pkt.extend_from_slice(&seq.to_be_bytes());
        pkt.extend_from_slice(&(index as u16).to_be_bytes());
        pkt.extend_from_slice(&(count as u16).to_be_bytes());
        pkt.extend_from_slice(slice);
        packets.push(pkt);
    }
    packets
}

type FrameSlot = (u32, Instant, Vec<Option<Vec<u8>>>, usize, usize);

pub struct RtcVideoAssembler {
    frames: VecDeque<FrameSlot>,
    last_delivered: u32,
}

impl Default for RtcVideoAssembler {
    fn default() -> Self {
        Self::new()
    }
}

impl RtcVideoAssembler {
    pub fn new() -> Self {
        Self {
            frames: VecDeque::new(),
            last_delivered: 0,
        }
    }

    pub fn push(&mut self, raw: &[u8], now: Instant) -> Option<(Vec<u8>, bool)> {
        if raw.len() <= RTC_VIDEO_HEADER_BYTES
            || raw.len() > RTC_VIDEO_HEADER_BYTES + RTC_VIDEO_CHUNK_BYTES
        {
            return None;
        }
        let seq = u32::from_be_bytes([raw[0], raw[1], raw[2], raw[3]]);
        let index = u16::from_be_bytes([raw[4], raw[5]]) as usize;
        let count = u16::from_be_bytes([raw[6], raw[7]]) as usize;
        if seq <= self.last_delivered || count == 0 || count > RTC_VIDEO_MAX_CHUNKS || index >= count
        {
            return None;
        }
        let payload = &raw[RTC_VIDEO_HEADER_BYTES..];
        if index + 1 < count && payload.len() != RTC_VIDEO_CHUNK_BYTES {
            return None;
        }
        if index * RTC_VIDEO_CHUNK_BYTES + payload.len() > RTC_VIDEO_MAX_FRAME {
            return None;
        }

        self.frames
            .retain(|(_, started, _, _, _)| now.duration_since(*started) <= Duration::from_millis(250));

        let pos = match self.frames.iter().position(|(s, _, _, _, _)| *s == seq) {
            Some(p) => p,
            None => {
                if self.frames.len() >= 4 {
                    self.frames.pop_front();
                }
                self.frames
                    .push_back((seq, now, vec![None; count], 0, 0));
                self.frames.len() - 1
            }
        };

        let (_, _, parts, received, length) = &mut self.frames[pos];
        if parts.len() != count || parts[index].is_some() {
            return None;
        }
        parts[index] = Some(payload.to_vec());
        *received += 1;
        *length += payload.len();
        if *received != count {
            return None;
        }

        let total_len = *length;
        let mut out = Vec::with_capacity(total_len);
        for part in parts.iter().flatten() {
            out.extend_from_slice(part);
        }
        let gap = self.last_delivered != 0 && seq != self.last_delivered + 1;
        self.last_delivered = seq;
        self.frames.retain(|(s, _, _, _, _)| *s > seq);
        Some((out, gap))
    }
}

// --- Priority Tx Queue (PiuLink-inspired: IDR/bulk never starve input) ---

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum TxPriority {
    Control = 0, // mouse, key, text, ack, ping
    Audio = 1,   // low-latency audio frames
    Video = 2,   // droppable under budget pressure
    Bulk = 3,    // file chunks, clipboard images
}

pub struct PriorityTxQueue<T> {
    control: VecDeque<T>,
    audio: VecDeque<T>,
    video: VecDeque<T>,
    bulk: VecDeque<T>,
    max_video_depth: usize,
    pub dropped_video: u64,
}

impl<T> PriorityTxQueue<T> {
    pub fn new(max_video_depth: usize) -> Self {
        Self {
            control: VecDeque::new(),
            audio: VecDeque::new(),
            video: VecDeque::new(),
            bulk: VecDeque::new(),
            max_video_depth: max_video_depth.max(1),
            dropped_video: 0,
        }
    }

    pub fn push(&mut self, prio: TxPriority, item: T) {
        match prio {
            TxPriority::Control => self.control.push_back(item),
            TxPriority::Audio => self.audio.push_back(item),
            TxPriority::Video => {
                while self.video.len() >= self.max_video_depth {
                    self.video.pop_front();
                    self.dropped_video += 1;
                }
                self.video.push_back(item);
            }
            TxPriority::Bulk => self.bulk.push_back(item),
        }
    }

    pub fn pop(&mut self) -> Option<(TxPriority, T)> {
        if let Some(v) = self.control.pop_front() {
            return Some((TxPriority::Control, v));
        }
        if let Some(v) = self.audio.pop_front() {
            return Some((TxPriority::Audio, v));
        }
        if let Some(v) = self.video.pop_front() {
            return Some((TxPriority::Video, v));
        }
        self.bulk.pop_front().map(|v| (TxPriority::Bulk, v))
    }

    pub fn len(&self) -> usize {
        self.control.len() + self.audio.len() + self.video.len() + self.bulk.len()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }
}

// --- Quality presets (mirrors packages/shared/src/presets.mjs) ---

#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QualityPreset {
    pub key: &'static str,
    pub fps: i32,
    pub quality: i32,
    pub target_kbps: i32,
    pub default_max_width: i32,
    pub idle_refine: bool,
}

pub const QUALITY_PRESETS: &[QualityPreset] = &[
    QualityPreset { key: "auto", fps: 30, quality: 84, target_kbps: 0, default_max_width: 0, idle_refine: true },
    QualityPreset { key: "eco", fps: 24, quality: 56, target_kbps: 2000, default_max_width: 1280, idle_refine: false },
    QualityPreset { key: "hd", fps: 30, quality: 74, target_kbps: 5000, default_max_width: 1920, idle_refine: true },
    QualityPreset { key: "uhd", fps: 30, quality: 85, target_kbps: 12000, default_max_width: 2560, idle_refine: true },
    QualityPreset { key: "extreme", fps: 60, quality: 91, target_kbps: 24000, default_max_width: 3840, idle_refine: true },
    QualityPreset { key: "original", fps: 60, quality: 98, target_kbps: 45000, default_max_width: 0, idle_refine: true },
];

pub fn resolve_quality_preset(key: &str) -> QualityPreset {
    let norm = if key == "balanced" { "hd" } else { key };
    QUALITY_PRESETS
        .iter()
        .copied()
        .find(|p| p.key == norm)
        .unwrap_or(QUALITY_PRESETS[0])
}

/// Fast 64-bit FNV-1a hash used for static-frame zero-encode skip detection.
pub fn fnv1a64(bytes: &[u8]) -> u64 {
    let mut hash: u64 = 0xcbf29ce484222325;
    for &b in bytes {
        hash ^= b as u64;
        hash = hash.wrapping_mul(0x100000001b3);
    }
    hash
}

/// Sampled frame hash for BGRA buffers (16 bytes per 64-byte chunk, matching Go native)
/// so single typed characters and blinking carets trigger updates reliably.
pub fn fast_frame_hash_hex(bgra: &[u8], width: usize, height: usize) -> String {
    let mut hash: u64 = 0xcbf29ce484222325;
    hash ^= (width as u64).wrapping_mul(0x9e3779b97f4a7c15);
    hash ^= (height as u64).wrapping_mul(0xbf58476d1ce4e5b9);
    let mut i = 0;
    while i < bgra.len() {
        let end = (i + 16).min(bgra.len());
        let mut j = i;
        while j + 4 <= end {
            let px = u32::from_le_bytes([bgra[j], bgra[j + 1], bgra[j + 2], bgra[j + 3]]);
            hash ^= px as u64;
            hash = hash.wrapping_mul(0x100000001b3);
            j += 4;
        }
        i += 64;
    }
    format!("{hash:016x}")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    #[test]
    fn ipc_frame_roundtrip() {
        let encoded = encode_ipc_frame(CMD_CAPTURE, br#"{"reqId":"r1"}"#).unwrap();
        let mut cursor = Cursor::new(encoded);
        let decoded = read_ipc_frame(&mut cursor).unwrap().unwrap();
        assert_eq!(decoded.frame_type, CMD_CAPTURE);
        assert_eq!(decoded.payload, br#"{"reqId":"r1"}"#);
        assert!(read_ipc_frame(&mut cursor).unwrap().is_none());
    }

    #[test]
    fn rtc_video_chunk_and_reassemble() {
        let frame: Vec<u8> = (0..(RTC_VIDEO_CHUNK_BYTES * 2 + 123))
            .map(|i| (i % 251) as u8)
            .collect();
        let packets = packetize_rtc_video(7, &frame);
        assert_eq!(packets.len(), 3);
        let mut asm = RtcVideoAssembler::new();
        let now = Instant::now();
        assert!(asm.push(&packets[2], now).is_none());
        assert!(asm.push(&packets[0], now).is_none());
        let (out, gap) = asm.push(&packets[1], now).unwrap();
        assert!(!gap);
        assert_eq!(out, frame);
    }

    #[test]
    fn priority_queue_never_starves_control_and_drops_stale_video() {
        let mut q = PriorityTxQueue::new(2);
        q.push(TxPriority::Bulk, "file-1");
        q.push(TxPriority::Video, "vid-1");
        q.push(TxPriority::Video, "vid-2");
        q.push(TxPriority::Video, "vid-3");
        q.push(TxPriority::Audio, "aud-1");
        q.push(TxPriority::Control, "key-down");

        assert_eq!(q.dropped_video, 1);
        assert_eq!(q.pop(), Some((TxPriority::Control, "key-down")));
        assert_eq!(q.pop(), Some((TxPriority::Audio, "aud-1")));
        assert_eq!(q.pop(), Some((TxPriority::Video, "vid-2")));
        assert_eq!(q.pop(), Some((TxPriority::Video, "vid-3")));
        assert_eq!(q.pop(), Some((TxPriority::Bulk, "file-1")));
        assert!(q.is_empty());
    }

    #[test]
    fn preset_resolution_handles_balanced_alias() {
        assert_eq!(resolve_quality_preset("balanced").key, "hd");
        assert_eq!(resolve_quality_preset("original").fps, 60);
        assert_eq!(resolve_quality_preset("unknown").key, "auto");
    }

    #[test]
    fn fast_frame_hash_detects_single_sampled_change() {
        let mut a = vec![0u8; 4096];
        let h1 = fast_frame_hash_hex(&a, 32, 32);
        assert_eq!(h1, fast_frame_hash_hex(&a, 32, 32));
        a[256] = 42;
        assert_ne!(h1, fast_frame_hash_hex(&a, 32, 32));
    }
}
