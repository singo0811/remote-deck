//! Hardware-accelerated video encoder pipeline supporting NVIDIA NVENC,
//! Intel QSV, AMD AMF (H.264 / HEVC / AV1), and software x264/x265 fallback.
//!
//! Groups Annex-B H.264/HEVC byte streams into complete Access Units with
//! cached VPS/SPS/PPS headers prepended to IDR frames and monotonic timestamps
//! so WebCodecs `VideoDecoder` decodes smoothly with zero mid-frame stalls.

use crate::ipc::{emit_json, emit_video_packet};
use remotedeck_protocol::VideoCapabilities;
use std::io::{Read, Write};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

static VIDEO_SEQ: AtomicU64 = AtomicU64::new(0);

fn configure_hidden(cmd: &mut Command) {
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);
    #[cfg(not(windows))]
    let _ = cmd;
}

fn now_unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn find_ffmpeg() -> Option<String> {
    if let Ok(explicit) = std::env::var("REMOTEDECK_FFMPEG_PATH") {
        let p = explicit.trim();
        if !p.is_empty() && std::path::Path::new(p).exists() {
            return Some(p.to_string());
        }
    }
    for cand in ["ffmpeg", "C:\\ffmpeg\\bin\\ffmpeg.exe", "C:\\Program Files\\ffmpeg\\bin\\ffmpeg.exe"] {
        let mut cmd = Command::new(cand);
        cmd.arg("-version")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        configure_hidden(&mut cmd);
        if cmd.status().map(|s| s.success()).unwrap_or(false) {
            return Some(cand.to_string());
        }
    }
    None
}

fn encoder_list() -> &'static str {
    static CACHE: OnceLock<String> = OnceLock::new();
    CACHE.get_or_init(|| {
        let Some(ffmpeg) = find_ffmpeg() else {
            return String::new();
        };
        let mut cmd = Command::new(ffmpeg);
        cmd.args(["-hide_banner", "-encoders"])
            .stdin(Stdio::null())
            .stderr(Stdio::null());
        configure_hidden(&mut cmd);
        cmd.output()
            .ok()
            .map(|o| String::from_utf8_lossy(&o.stdout).into_owned())
            .unwrap_or_default()
    })
}

fn test_encoder(encoder: &str, muxer: &str, extra: &[&str]) -> bool {
    let list = encoder_list();
    if !list.contains(encoder) {
        return false;
    }
    let Some(ffmpeg) = find_ffmpeg() else {
        return false;
    };
    let mut cmd = Command::new(ffmpeg);
    cmd.args([
        "-hide_banner",
        "-loglevel",
        "error",
        "-f",
        "lavfi",
        "-i",
        "testsrc=size=256x256:rate=15:duration=0.15",
        "-c:v",
        encoder,
    ]);
    cmd.args(extra);
    cmd.args(["-f", muxer, "pipe:1"])
        .stdin(Stdio::null())
        .stderr(Stdio::null());
    configure_hidden(&mut cmd);
    cmd.output()
        .map(|o| o.status.success() && !o.stdout.is_empty())
        .unwrap_or(false)
}

#[derive(Debug, Clone)]
pub struct ProbedEncoders {
    pub caps: VideoCapabilities,
    pub h264_nvenc: bool,
    pub h264_nvenc_444: bool,
    pub h264_qsv: bool,
    pub h264_amf: bool,
    pub hevc_nvenc: bool,
    pub hevc_nvenc_444: bool,
    pub hevc_qsv: bool,
    pub hevc_amf: bool,
    pub av1_nvenc: bool,
    pub av1_qsv: bool,
    pub av1_amf: bool,
}

pub fn probed_encoders() -> &'static ProbedEncoders {
    static PROBED: OnceLock<ProbedEncoders> = OnceLock::new();
    PROBED.get_or_init(|| {
        let list = encoder_list();
        if list.is_empty() {
            return ProbedEncoders {
                caps: VideoCapabilities::default(),
                h264_nvenc: false,
                h264_nvenc_444: false,
                h264_qsv: false,
                h264_amf: false,
                hevc_nvenc: false,
                hevc_nvenc_444: false,
                hevc_qsv: false,
                hevc_amf: false,
                av1_nvenc: false,
                av1_qsv: false,
                av1_amf: false,
            };
        }
        let h264_nvenc = test_encoder("h264_nvenc", "h264", &["-preset", "p4", "-tune", "ull", "-zerolatency", "1", "-pix_fmt", "yuv420p"]);
        let h264_nvenc_444 = h264_nvenc && test_encoder("h264_nvenc", "h264", &["-preset", "p4", "-tune", "ull", "-zerolatency", "1", "-profile:v", "high444p", "-pix_fmt", "yuv444p"]);
        let hevc_nvenc = test_encoder("hevc_nvenc", "hevc", &["-preset", "p4", "-tune", "ull", "-zerolatency", "1", "-pix_fmt", "yuv420p"]);
        let hevc_nvenc_444 = hevc_nvenc && test_encoder("hevc_nvenc", "hevc", &["-preset", "p4", "-tune", "ull", "-zerolatency", "1", "-profile:v", "rext", "-pix_fmt", "yuv444p"]);
        let av1_nvenc = test_encoder("av1_nvenc", "ivf", &["-preset", "p4", "-tune", "ull", "-pix_fmt", "yuv420p"]);
        let h264_qsv = !h264_nvenc && test_encoder("h264_qsv", "h264", &["-preset", "faster", "-look_ahead", "0"]);
        let hevc_qsv = !hevc_nvenc && test_encoder("hevc_qsv", "hevc", &["-preset", "faster", "-look_ahead", "0"]);
        let av1_qsv = !av1_nvenc && test_encoder("av1_qsv", "ivf", &["-preset", "faster"]);
        let h264_amf = !h264_nvenc && !h264_qsv && test_encoder("h264_amf", "h264", &["-quality", "speed", "-usage", "ultralowlatency"]);
        let hevc_amf = !hevc_nvenc && !hevc_qsv && test_encoder("hevc_amf", "hevc", &["-quality", "speed", "-usage", "ultralowlatency"]);
        let av1_amf = !av1_nvenc && !av1_qsv && test_encoder("av1_amf", "ivf", &["-quality", "speed", "-usage", "ultralowlatency"]);
        let libx264 = list.contains("libx264");
        let libx265 = list.contains("libx265");

        let mut encoders = Vec::new();
        for (ok, name) in [
            (h264_nvenc, "h264_nvenc"),
            (hevc_nvenc, "hevc_nvenc"),
            (av1_nvenc, "av1_nvenc"),
            (h264_qsv, "h264_qsv"),
            (hevc_qsv, "hevc_qsv"),
            (av1_qsv, "av1_qsv"),
            (h264_amf, "h264_amf"),
            (hevc_amf, "hevc_amf"),
            (av1_amf, "av1_amf"),
            (libx264, "libx264"),
            (libx265, "libx265"),
        ] {
            if ok {
                encoders.push(name.to_string());
            }
        }
        let h264 = h264_nvenc || h264_qsv || h264_amf || libx264;
        let hevc = hevc_nvenc || hevc_qsv || hevc_amf || libx265;
        let av1 = av1_nvenc || av1_qsv || av1_amf;
        let chroma444 = h264_nvenc_444 || hevc_nvenc_444 || libx264 || libx265;

        ProbedEncoders {
            caps: VideoCapabilities {
                h264,
                hevc,
                av1,
                chroma444,
                encoders,
            },
            h264_nvenc,
            h264_nvenc_444,
            h264_qsv,
            h264_amf,
            hevc_nvenc,
            hevc_nvenc_444,
            hevc_qsv,
            hevc_amf,
            av1_nvenc,
            av1_qsv,
            av1_amf,
        }
    })
}

pub fn video_capabilities() -> VideoCapabilities {
    probed_encoders().caps.clone()
}

pub fn video_encoder_available() -> bool {
    let caps = &probed_encoders().caps;
    caps.h264 || caps.hevc || caps.av1
}

struct ActiveEncoder {
    child: Child,
    running: Arc<AtomicBool>,
    started_at: Instant,
    width: usize,
    height: usize,
    fps: i32,
    kbps: i32,
    codec: String,
    chroma444: bool,
    encoder_name: String,
}

fn encoder_slot() -> &'static Mutex<Option<ActiveEncoder>> {
    static SLOT: OnceLock<Mutex<Option<ActiveEncoder>>> = OnceLock::new();
    SLOT.get_or_init(|| Mutex::new(None))
}

/// Separate write lock so `stop_video_encoder()` can kill `ffmpeg` immediately
/// without ever deadlocking against a blocked `stdin.write_all(bgra)` call.
fn stdin_slot() -> &'static Mutex<Option<(Arc<AtomicBool>, ChildStdin)>> {
    static STDIN: OnceLock<Mutex<Option<(Arc<AtomicBool>, ChildStdin)>>> = OnceLock::new();
    STDIN.get_or_init(|| Mutex::new(None))
}

fn encoder_target_kbps(w: usize, h: usize, fps: i32, quality: i32) -> i32 {
    if w == 0 || h == 0 || fps <= 0 {
        return 2500;
    }
    let q = quality.clamp(30, 100);
    let bpp = if q <= 95 {
        0.032 + (q - 30) as f64 / 65.0 * 0.168
    } else {
        0.200 + (q - 95) as f64 / 5.0 * 0.020
    };
    let kbps = (w as f64) * (h as f64) * (fps as f64) * bpp / 1000.0;
    (kbps.round() as i32).clamp(800, 45_000)
}

fn resolve_target_kbps(w: usize, h: usize, fps: i32, quality: i32, explicit_kbps: i32) -> i32 {
    if explicit_kbps > 0 {
        explicit_kbps.clamp(500, 60_000)
    } else {
        encoder_target_kbps(w, h, fps, quality)
    }
}

fn bitrate_changed_enough(prev_kbps: i32, next_kbps: i32) -> bool {
    if prev_kbps <= 0 || next_kbps <= 0 {
        return true;
    }
    (prev_kbps - next_kbps).abs() * 100 >= prev_kbps * 15
}

fn encoder_sharp_crf(quality: i32) -> i32 {
    let q = quality.clamp(30, 100);
    if q > 95 {
        (12 - ((q - 95) * 2 / 5)).max(10)
    } else {
        32 - ((q - 30) * 20 / 65)
    }
}

fn select_encoder_args(
    codec: &str,
    fps: i32,
    crf: i32,
    kbps: i32,
    chroma444: bool,
) -> (String, &'static str, Vec<String>) {
    let p = probed_encoders();
    let max_kbps = ((kbps as f32) * 1.5).round() as i32;
    let buf_kbps = ((kbps as f32) * 3.0).round().max(2000.0) as i32;
    let gop = (fps * 2).clamp(30, 60).to_string();
    let bt709_args = || -> Vec<String> {
        vec![
            "-vf".into(),
            "scale=out_color_matrix=bt709:out_range=pc:flags=bicubic+accurate_rnd+full_chroma_int".into(),
            "-color_range".into(), "pc".into(),
            "-colorspace".into(), "bt709".into(),
            "-color_primaries".into(), "bt709".into(),
            "-color_trc".into(), "bt709".into(),
        ]
    };

    if codec == "av1" && (p.av1_nvenc || p.av1_qsv || p.av1_amf) {
        if p.av1_nvenc {
            let mut args = bt709_args();
            args.extend([
                "-c:v".into(), "av1_nvenc".into(), "-preset".into(), "p4".into(),
                "-tune".into(), "ull".into(), "-bf".into(), "0".into(),
                "-rc-lookahead".into(), "0".into(), "-rc".into(), "vbr".into(),
                "-cq".into(), crf.to_string(), "-b:v".into(), format!("{kbps}k"),
                "-maxrate".into(), format!("{max_kbps}k"), "-bufsize".into(), format!("{buf_kbps}k"),
                "-pix_fmt".into(), "yuv420p".into(), "-g".into(), gop,
            ]);
            return ("av1_nvenc".into(), "ivf", args);
        }
        if p.av1_amf {
            return (
                "av1_amf".into(),
                "ivf",
                vec![
                    "-c:v".into(), "av1_amf".into(), "-quality".into(), "speed".into(),
                    "-usage".into(), "ultralowlatency".into(), "-b:v".into(), format!("{kbps}k"),
                    "-maxrate".into(), format!("{max_kbps}k"), "-g".into(), gop,
                ],
            );
        }
        return (
            "av1_qsv".into(),
            "ivf",
            vec![
                "-c:v".into(), "av1_qsv".into(), "-preset".into(), "faster".into(),
                "-b:v".into(), format!("{kbps}k"), "-maxrate".into(), format!("{max_kbps}k"),
                "-g".into(), gop,
            ],
        );
    }

    if codec == "hevc" {
        if p.hevc_nvenc {
            let use_444 = chroma444 && p.hevc_nvenc_444;
            let (profile, pix) = if use_444 { ("rext", "yuv444p") } else { ("main", "yuv420p") };
            let mut args = bt709_args();
            args.extend([
                "-c:v".into(), "hevc_nvenc".into(), "-preset".into(), "p4".into(),
                "-tune".into(), "ull".into(), "-zerolatency".into(), "1".into(),
                "-bf".into(), "0".into(), "-rc-lookahead".into(), "0".into(),
                "-no-scenecut".into(), "1".into(), "-forced-idr".into(), "1".into(),
                "-spatial-aq".into(), "1".into(), "-aq-strength".into(), "8".into(),
                "-profile:v".into(), profile.into(), "-rc".into(), "vbr".into(),
                "-cq".into(), crf.to_string(), "-b:v".into(), format!("{kbps}k"),
                "-maxrate".into(), format!("{max_kbps}k"), "-bufsize".into(), format!("{buf_kbps}k"),
                "-pix_fmt".into(), pix.into(), "-g".into(), gop,
            ]);
            return ("hevc_nvenc".into(), "hevc", args);
        }
        if p.hevc_qsv {
            return (
                "hevc_qsv".into(),
                "hevc",
                vec![
                    "-c:v".into(), "hevc_qsv".into(), "-preset".into(), "faster".into(),
                    "-global_quality".into(), crf.to_string(), "-look_ahead".into(), "0".into(),
                    "-async_depth".into(), "1".into(), "-bf".into(), "0".into(),
                    "-b:v".into(), format!("{kbps}k"), "-maxrate".into(), format!("{max_kbps}k"),
                    "-pix_fmt".into(), "nv12".into(), "-g".into(), gop,
                ],
            );
        }
        if p.hevc_amf {
            return (
                "hevc_amf".into(),
                "hevc",
                vec![
                    "-c:v".into(), "hevc_amf".into(), "-quality".into(), "speed".into(),
                    "-usage".into(), "ultralowlatency".into(), "-rc".into(), "cbr".into(),
                    "-b:v".into(), format!("{kbps}k"), "-maxrate".into(), format!("{max_kbps}k"),
                    "-g".into(), gop,
                ],
            );
        }
        return (
            "libx265".into(),
            "hevc",
            vec![
                "-c:v".into(), "libx265".into(), "-preset".into(), "ultrafast".into(),
                "-tune".into(), "zerolatency".into(), "-crf".into(), (crf + 2).min(34).to_string(),
                "-pix_fmt".into(), if chroma444 { "yuv444p" } else { "yuv420p" }.into(),
                "-g".into(), gop,
                "-x265-params".into(), "repeat-headers=1:bframes=0:scenecut=0:rc-lookahead=0:log-level=error".into(),
            ],
        );
    }

    // Default: H.264 ultra-low-latency
    if p.h264_nvenc {
        let use_444 = chroma444 && p.h264_nvenc_444;
        let (profile, pix) = if use_444 { ("high444p", "yuv444p") } else { ("high", "yuv420p") };
        let mut args = bt709_args();
        args.extend([
            "-c:v".into(), "h264_nvenc".into(), "-preset".into(), "p4".into(),
            "-tune".into(), "ull".into(), "-zerolatency".into(), "1".into(),
            "-bf".into(), "0".into(), "-rc-lookahead".into(), "0".into(),
            "-no-scenecut".into(), "1".into(), "-forced-idr".into(), "1".into(),
            "-spatial-aq".into(), "1".into(), "-aq-strength".into(), "8".into(),
            "-profile:v".into(), profile.into(), "-rc".into(), "vbr".into(),
            "-cq".into(), crf.to_string(), "-b:v".into(), format!("{kbps}k"),
            "-maxrate".into(), format!("{max_kbps}k"), "-bufsize".into(), format!("{buf_kbps}k"),
            "-pix_fmt".into(), pix.into(), "-g".into(), gop,
        ]);
        return ("h264_nvenc".into(), "h264", args);
    }
    if p.h264_qsv {
        return (
            "h264_qsv".into(),
            "h264",
            vec![
                "-c:v".into(), "h264_qsv".into(), "-preset".into(), "faster".into(),
                "-global_quality".into(), crf.to_string(), "-look_ahead".into(), "0".into(),
                "-async_depth".into(), "1".into(), "-bf".into(), "0".into(),
                "-b:v".into(), format!("{kbps}k"), "-maxrate".into(), format!("{max_kbps}k"),
                "-pix_fmt".into(), "nv12".into(), "-g".into(), gop,
            ],
        );
    }
    if p.h264_amf {
        return (
            "h264_amf".into(),
            "h264",
            vec![
                "-c:v".into(), "h264_amf".into(), "-quality".into(), "speed".into(),
                "-usage".into(), "ultralowlatency".into(), "-rc".into(), "cbr".into(),
                "-b:v".into(), format!("{kbps}k"), "-maxrate".into(), format!("{max_kbps}k"),
                "-g".into(), gop,
            ],
        );
    }
    (
        "libx264".into(),
        "h264",
        {
            let mut args = bt709_args();
            args.extend([
                "-c:v".into(), "libx264".into(), "-preset".into(), "veryfast".into(),
                "-tune".into(), "zerolatency".into(),
                "-profile:v".into(), if chroma444 { "high444" } else { "high" }.into(),
                "-crf".into(), crf.to_string(),
                "-maxrate".into(), format!("{max_kbps}k"), "-bufsize".into(), format!("{buf_kbps}k"),
                "-pix_fmt".into(), if chroma444 { "yuv444p" } else { "yuv420p" }.into(),
                "-g".into(), gop,
                "-x264-params".into(), "repeat-headers=1:scenecut=0:bframes=0:rc-lookahead=0:aq-mode=2:slice-max-size=65000".into(),
            ]);
            args
        },
    )
}

// --- Annex-B Access Unit splitter (ported 1:1 from Go video_common.go) ---

#[inline]
fn start_code_len(nal: &[u8]) -> usize {
    if nal.len() >= 4 && nal[0] == 0 && nal[1] == 0 && nal[2] == 0 && nal[3] == 1 {
        4
    } else {
        3
    }
}

#[inline]
fn find_start_code(b: &[u8], from: usize) -> Option<usize> {
    if b.len() < 3 || from >= b.len() {
        return None;
    }
    let mut i = from;
    while i + 3 <= b.len() {
        if b[i] == 0 && b[i + 1] == 0 && (b[i + 2] == 1 || (i + 4 <= b.len() && b[i + 2] == 0 && b[i + 3] == 1)) {
            return Some(i);
        }
        i += 1;
    }
    None
}

fn first_mb_in_slice(nal: &[u8]) -> Option<u32> {
    let off = start_code_len(nal) + 1;
    if off >= nal.len() {
        return None;
    }
    let base = off * 8;
    let mut zeros = 0usize;
    loop {
        let bit_pos = base + zeros;
        let byte_idx = bit_pos / 8;
        if byte_idx >= nal.len() {
            return None;
        }
        let bit = (nal[byte_idx] >> (7 - (bit_pos % 8))) & 1;
        if bit == 1 {
            break;
        }
        zeros += 1;
        if zeros > 31 {
            return None;
        }
    }
    let mut val: u32 = 0;
    let pos = base + zeros + 1;
    for i in 0..zeros {
        let bit_pos = pos + i;
        let byte_idx = bit_pos / 8;
        if byte_idx >= nal.len() {
            return None;
        }
        let bit = (nal[byte_idx] >> (7 - (bit_pos % 8))) & 1;
        val = (val << 1) | (bit as u32);
    }
    Some(((1u32 << zeros) - 1).wrapping_add(val))
}

fn pump_video_packets(
    mut stdout: impl Read,
    width: usize,
    height: usize,
    codec: &str,
    chroma444: bool,
    encoder_name: &str,
    run_flag: &AtomicBool,
) {
    let is_hevc = codec == "hevc";
    let is_av1 = codec == "av1";
    let mut buf = vec![0u8; 256 * 1024];

    if is_av1 {
        while let Ok(n) = stdout.read(&mut buf) {
            if n == 0 || !run_flag.load(Ordering::Relaxed) {
                break;
            }
            let seq = VIDEO_SEQ.fetch_add(1, Ordering::Relaxed) + 1;
            emit_video_packet(
                &serde_json::json!({
                    "codec": codec,
                    "encoder": encoder_name,
                    "key": seq == 1,
                    "seq": seq,
                    "ts": now_unix_ms(),
                    "width": width,
                    "height": height,
                }),
                &buf[..n],
            );
        }
        return;
    }

    let mut acc: Vec<u8> = Vec::with_capacity(512 * 1024);
    let mut au: Vec<u8> = Vec::with_capacity(256 * 1024);
    let mut au_has_vcl = false;
    let mut au_has_idr = false;
    let mut au_has_vps = false;
    let mut au_has_sps = false;
    let mut au_has_pps = false;
    let mut vps: Vec<u8> = Vec::new();
    let mut sps: Vec<u8> = Vec::new();
    let mut pps: Vec<u8> = Vec::new();

    let flush = |au: &mut Vec<u8>,
                 au_has_vcl: &mut bool,
                 au_has_idr: &mut bool,
                 au_has_vps: &mut bool,
                 au_has_sps: &mut bool,
                 au_has_pps: &mut bool,
                 vps: &[u8],
                 sps: &[u8],
                 pps: &[u8]| {
        if !*au_has_vcl || !run_flag.load(Ordering::Relaxed) {
            au.clear();
            *au_has_vcl = false;
            *au_has_idr = false;
            *au_has_vps = false;
            *au_has_sps = false;
            *au_has_pps = false;
            return;
        }
        let seq = VIDEO_SEQ.fetch_add(1, Ordering::Relaxed) + 1;
        let mut meta = serde_json::json!({
            "codec": codec,
            "key": *au_has_idr,
            "seq": seq,
            "ts": now_unix_ms(),
            "width": width,
            "height": height,
        });
        if chroma444 {
            meta["chroma444"] = serde_json::Value::Bool(true);
        }

        let need_hevc_hdr = is_hevc
            && *au_has_idr
            && (!*au_has_vps || !*au_has_sps || !*au_has_pps)
            && !vps.is_empty()
            && !sps.is_empty()
            && !pps.is_empty();
        let need_h264_hdr = !is_hevc
            && *au_has_idr
            && (!*au_has_sps || !*au_has_pps)
            && !sps.is_empty()
            && !pps.is_empty();

        if need_hevc_hdr || need_h264_hdr {
            let mut combined = Vec::with_capacity(vps.len() + sps.len() + pps.len() + au.len());
            if need_hevc_hdr {
                if !*au_has_vps {
                    combined.extend_from_slice(vps);
                }
                if !*au_has_sps {
                    combined.extend_from_slice(sps);
                }
                if !*au_has_pps {
                    combined.extend_from_slice(pps);
                }
            } else {
                combined.extend_from_slice(sps);
                combined.extend_from_slice(pps);
            }
            combined.extend_from_slice(au);
            emit_video_packet(&meta, &combined);
        } else {
            emit_video_packet(&meta, au);
        }

        au.clear();
        *au_has_vcl = false;
        *au_has_idr = false;
        *au_has_vps = false;
        *au_has_sps = false;
        *au_has_pps = false;
    };

    let consume = |nal: &[u8],
                   au: &mut Vec<u8>,
                   au_has_vcl: &mut bool,
                   au_has_idr: &mut bool,
                   au_has_vps: &mut bool,
                   au_has_sps: &mut bool,
                   au_has_pps: &mut bool,
                   vps: &mut Vec<u8>,
                   sps: &mut Vec<u8>,
                   pps: &mut Vec<u8>| {
        let header = start_code_len(nal);
        if header >= nal.len() {
            return;
        }
        if is_hevc {
            let nal_type = (nal[header] >> 1) & 0x3F;
            let is_vcl = nal_type <= 31;
            if is_vcl {
                let first_slice = header + 2 >= nal.len() || (nal[header + 2] & 0x80) != 0;
                if first_slice {
                    flush(au, au_has_vcl, au_has_idr, au_has_vps, au_has_sps, au_has_pps, vps, sps, pps);
                }
                if (16..=21).contains(&nal_type) {
                    *au_has_idr = true;
                }
            } else if matches!(nal_type, 32 | 33 | 34 | 35 | 39) {
                flush(au, au_has_vcl, au_has_idr, au_has_vps, au_has_sps, au_has_pps, vps, sps, pps);
            }
            match nal_type {
                32 => {
                    vps.clear();
                    vps.extend_from_slice(nal);
                    *au_has_vps = true;
                }
                33 => {
                    sps.clear();
                    sps.extend_from_slice(nal);
                    *au_has_sps = true;
                }
                34 => {
                    pps.clear();
                    pps.extend_from_slice(nal);
                    *au_has_pps = true;
                }
                _ => {}
            }
            au.extend_from_slice(nal);
            *au_has_vcl = *au_has_vcl || is_vcl;
            return;
        }

        let nal_type = nal[header] & 0x1F;
        let is_vcl = (1..=5).contains(&nal_type);
        if is_vcl {
            if first_mb_in_slice(nal).unwrap_or(0) == 0 {
                flush(au, au_has_vcl, au_has_idr, au_has_vps, au_has_sps, au_has_pps, vps, sps, pps);
            }
        } else if (6..=9).contains(&nal_type) {
            flush(au, au_has_vcl, au_has_idr, au_has_vps, au_has_sps, au_has_pps, vps, sps, pps);
        }
        match nal_type {
            5 => *au_has_idr = true,
            7 => {
                sps.clear();
                sps.extend_from_slice(nal);
                *au_has_sps = true;
            }
            8 => {
                pps.clear();
                pps.extend_from_slice(nal);
                *au_has_pps = true;
            }
            _ => {}
        }
        au.extend_from_slice(nal);
        *au_has_vcl = *au_has_vcl || is_vcl;
    };

    loop {
        match stdout.read(&mut buf) {
            Ok(n) if n > 0 => {
                acc.extend_from_slice(&buf[..n]);
                loop {
                    let Some(start) = find_start_code(&acc, 0) else {
                        break;
                    };
                    let sc_len = start_code_len(&acc[start..]);
                    let Some(next) = find_start_code(&acc, start + sc_len) else {
                        if start > 0 {
                            acc.drain(0..start);
                        }
                        break;
                    };
                    let nal = acc[start..next].to_vec();
                    acc.drain(0..next);
                    consume(
                        &nal,
                        &mut au,
                        &mut au_has_vcl,
                        &mut au_has_idr,
                        &mut au_has_vps,
                        &mut au_has_sps,
                        &mut au_has_pps,
                        &mut vps,
                        &mut sps,
                        &mut pps,
                    );
                }
            }
            _ => {
                if let Some(start) = find_start_code(&acc, 0) {
                    let tail = acc[start..].to_vec();
                    consume(
                        &tail,
                        &mut au,
                        &mut au_has_vcl,
                        &mut au_has_idr,
                        &mut au_has_vps,
                        &mut au_has_sps,
                        &mut au_has_pps,
                        &mut vps,
                        &mut sps,
                        &mut pps,
                    );
                }
                flush(&mut au, &mut au_has_vcl, &mut au_has_idr, &mut au_has_vps, &mut au_has_sps, &mut au_has_pps, &vps, &sps, &pps);
                break;
            }
        }
    }
}

pub fn stop_video_encoder() {
    let old = encoder_slot().lock().ok().and_then(|mut g| g.take());
    if let Some(mut enc) = old {
        enc.running.store(false, Ordering::SeqCst);
        // Kill ffmpeg first: breaks the Windows anonymous pipe immediately so any
        // blocked `stdin.write_all` on the capture worker wakes up with BrokenPipe.
        let _ = enc.child.kill();
        let _ = enc.child.wait();
    }
    if let Ok(mut wg) = stdin_slot().try_lock() {
        *wg = None;
    }
}

pub fn start_video_encoder_if_needed(
    width: usize,
    height: usize,
    fps: i32,
    quality: i32,
    codec: &str,
    target_kbps: i32,
    chroma444: bool,
    force_key: bool,
) -> Result<String, String> {
    let w = width & !1;
    let h = height & !1;
    if w < 64 || h < 64 {
        return Err("invalid video dimensions".into());
    }
    let norm_fps = fps.clamp(10, 120);
    let norm_codec = match codec {
        "hevc" => "hevc",
        "av1" => "av1",
        _ => "h264",
    };
    let kbps = resolve_target_kbps(w, h, norm_fps, quality, target_kbps);
    let crf = encoder_sharp_crf(quality);

    let (prev_w, prev_h, prev_k) = {
        let guard = encoder_slot().lock().map_err(|_| "encoder lock poisoned".to_string())?;
        if let Some(enc) = guard.as_ref() {
            let params_match = enc.running.load(Ordering::Relaxed)
                && enc.width == w
                && enc.height == h
                && enc.fps == norm_fps
                && enc.codec == norm_codec
                && enc.chroma444 == chroma444
                && !bitrate_changed_enough(enc.kbps, kbps);
            // Cooldown force_key restarts so rapid keyframe requests never enter a restart freeze loop.
            let allow_reuse = params_match
                && (!force_key || enc.started_at.elapsed() < Duration::from_millis(2000));
            if allow_reuse {
                return Ok(enc.encoder_name.clone());
            }
            (enc.width, enc.height, enc.kbps)
        } else {
            (0, 0, 0)
        }
    };

    stop_video_encoder();

    let Some(ffmpeg) = find_ffmpeg() else {
        return Err("ffmpeg not available".into());
    };
    let (encoder_name, mux_fmt, enc_args) =
        select_encoder_args(norm_codec, norm_fps, crf, kbps, chroma444);

    let mut cmd = Command::new(ffmpeg);
    cmd.args([
        "-hide_banner",
        "-loglevel",
        "error",
        "-f",
        "rawvideo",
        "-pix_fmt",
        "bgra",
        "-s",
        &format!("{w}x{h}"),
        "-r",
        &norm_fps.to_string(),
        "-i",
        "pipe:0",
    ]);
    cmd.args(enc_args);
    cmd.args(["-flush_packets", "1", "-f", mux_fmt, "pipe:1"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    configure_hidden(&mut cmd);

    let mut child = cmd.spawn().map_err(|e| format!("spawn ffmpeg failed: {e}"))?;
    let stdin = child.stdin.take().ok_or("ffmpeg stdin missing")?;
    let stdout = child.stdout.take().ok_or("ffmpeg stdout missing")?;
    let stderr = child.stderr.take();

    let stderr_tail = Arc::new(Mutex::new(String::new()));
    if let Some(mut se) = stderr {
        let tail_ref = Arc::clone(&stderr_tail);
        thread::spawn(move || {
            let mut tmp = [0u8; 2048];
            while let Ok(n) = se.read(&mut tmp) {
                if n == 0 {
                    break;
                }
                if let Ok(mut g) = tail_ref.lock() {
                    g.push_str(&String::from_utf8_lossy(&tmp[..n]));
                    if g.len() > 2048 {
                        let mut drop_len = g.len() - 2048;
                        while drop_len < g.len() && !g.is_char_boundary(drop_len) {
                            drop_len += 1;
                        }
                        g.drain(0..drop_len);
                    }
                }
            }
        });
    }

    let run_flag = Arc::new(AtomicBool::new(true));
    let run_flag_reader = Arc::clone(&run_flag);
    let codec_owned = norm_codec.to_string();
    let enc_name_clone = encoder_name.clone();
    thread::spawn(move || {
        pump_video_packets(stdout, w, h, &codec_owned, chroma444, &enc_name_clone, &run_flag_reader);
        let tail = stderr_tail.lock().map(|g| g.trim().to_string()).unwrap_or_default();
        if run_flag_reader.swap(false, Ordering::SeqCst) {
            if !tail.is_empty() {
                emit_json(&serde_json::json!({ "op": "video_error", "error": tail }));
            } else {
                emit_json(&serde_json::json!({ "op": "video_exit" }));
            }
        }
    });

    let run_flag_stdin = Arc::clone(&run_flag);
    if let Ok(mut wg) = stdin_slot().lock() {
        *wg = Some((run_flag_stdin, stdin));
    }
    if let Ok(mut guard) = encoder_slot().lock() {
        *guard = Some(ActiveEncoder {
            child,
            running: run_flag,
            started_at: Instant::now(),
            width: w,
            height: h,
            fps: norm_fps,
            kbps,
            codec: norm_codec.to_string(),
            chroma444,
            encoder_name: encoder_name.clone(),
        });
    }

    // Match the exact `op: "video_start"` contract expected by HostAgent.
    let seq = VIDEO_SEQ.load(Ordering::Relaxed);
    emit_json(&serde_json::json!({
        "op": "video_start",
        "w": w,
        "h": h,
        "fps": norm_fps,
        "kbps": kbps,
        "crf": crf,
        "codec": norm_codec,
        "chroma444": chroma444,
        "encoder": encoder_name,
        "prevW": prev_w,
        "prevH": prev_h,
        "prevK": prev_k,
        "seq": seq,
        "error": "",
        "engine": "rust",
    }));

    Ok(encoder_name)
}

pub fn push_video_bgra(bgra: &[u8]) -> Result<(), String> {
    let write_res = {
        let mut wg = stdin_slot().lock().map_err(|_| "video stdin lock poisoned".to_string())?;
        let Some((ref running, ref mut stdin)) = *wg else {
            return Err("video encoder not started".into());
        };
        if !running.load(Ordering::Relaxed) {
            return Err("video encoder stopped".into());
        }
        match stdin.write_all(bgra) {
            Ok(()) => {
                let _ = stdin.flush();
                Ok(())
            }
            Err(e) => {
                running.store(false, Ordering::SeqCst);
                *wg = None;
                Err(format!("video write failed: {e}"))
            }
        }
    };
    if write_res.is_err() {
        stop_video_encoder();
    }
    write_res
}
