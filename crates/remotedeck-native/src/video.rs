//! Hardware-accelerated video encoder pipeline supporting NVIDIA NVENC,
//! Intel QSV, AMD AMF (H.264 / HEVC / AV1), and software x264/x265 fallback.

use crate::ipc::{emit_json, emit_video_packet};
use remotedeck_protocol::VideoCapabilities;
use std::io::{Read, Write};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::{Arc, Mutex, OnceLock};
use std::thread;

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

fn configure_hidden(cmd: &mut Command) {
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);
    #[cfg(not(windows))]
    let _ = cmd;
}

fn find_ffmpeg() -> Option<String> {
    let mut cmd = Command::new("ffmpeg");
    cmd.arg("-version")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    configure_hidden(&mut cmd);
    cmd.status()
        .ok()
        .filter(|s| s.success())
        .map(|_| "ffmpeg".to_string())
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
    pub h264_qsv: bool,
    pub h264_amf: bool,
    pub hevc_nvenc: bool,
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
                h264_qsv: false,
                h264_amf: false,
                hevc_nvenc: false,
                hevc_qsv: false,
                hevc_amf: false,
                av1_nvenc: false,
                av1_qsv: false,
                av1_amf: false,
            };
        }
        let h264_nvenc = test_encoder("h264_nvenc", "h264", &["-preset", "p4", "-tune", "ull", "-zerolatency", "1", "-pix_fmt", "yuv420p"]);
        let hevc_nvenc = test_encoder("hevc_nvenc", "hevc", &["-preset", "p4", "-tune", "ull", "-zerolatency", "1", "-pix_fmt", "yuv420p"]);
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
        let chroma444 = h264_nvenc || hevc_nvenc || libx264 || libx265;

        ProbedEncoders {
            caps: VideoCapabilities {
                h264,
                hevc,
                av1,
                chroma444,
                encoders,
            },
            h264_nvenc,
            h264_qsv,
            h264_amf,
            hevc_nvenc,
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
    stdin: ChildStdin,
    width: usize,
    height: usize,
    fps: i32,
    codec: String,
    encoder_name: String,
}

fn encoder_slot() -> &'static Mutex<Option<ActiveEncoder>> {
    static SLOT: OnceLock<Mutex<Option<ActiveEncoder>>> = OnceLock::new();
    SLOT.get_or_init(|| Mutex::new(None))
}

fn select_encoder_args(
    codec: &str,
    fps: i32,
    quality: i32,
    target_kbps: i32,
    chroma444: bool,
) -> (String, &'static str, Vec<String>) {
    let p = probed_encoders();
    let q = quality.clamp(30, 98);
    let crf = ((100 - q) as f32 * 0.45 + 14.0).round().clamp(14.0, 36.0) as i32;
    let kbps = if target_kbps > 0 {
        target_kbps.clamp(1000, 60_000)
    } else {
        (1500 + q * 160).clamp(2000, 25_000)
    };
    let max_kbps = (kbps as f32 * 1.4).round() as i32;
    let buf_kbps = (kbps as f32 * 0.6).round().max(1200.0) as i32;
    let gop = (fps.max(15) * 2).to_string();

    if codec == "av1" && (p.av1_nvenc || p.av1_qsv || p.av1_amf) {
        if p.av1_nvenc {
            return (
                "av1_nvenc".into(),
                "ivf",
                vec![
                    "-c:v".into(), "av1_nvenc".into(), "-preset".into(), "p4".into(),
                    "-tune".into(), "ull".into(), "-rc".into(), "vbr".into(),
                    "-cq".into(), crf.to_string(), "-b:v".into(), format!("{kbps}k"),
                    "-maxrate".into(), format!("{max_kbps}k"), "-bufsize".into(), format!("{buf_kbps}k"),
                    "-pix_fmt".into(), "yuv420p".into(), "-g".into(), gop,
                ],
            );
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
            let (profile, pix) = if chroma444 { ("rext", "yuv444p") } else { ("main", "yuv420p") };
            return (
                "hevc_nvenc".into(),
                "hevc",
                vec![
                    "-c:v".into(), "hevc_nvenc".into(), "-preset".into(), "p4".into(),
                    "-tune".into(), "ull".into(), "-zerolatency".into(), "1".into(),
                    "-forced-idr".into(), "1".into(), "-spatial-aq".into(), "1".into(),
                    "-aq-strength".into(), "8".into(), "-profile:v".into(), profile.into(),
                    "-rc".into(), "vbr".into(), "-cq".into(), crf.to_string(),
                    "-b:v".into(), format!("{kbps}k"), "-maxrate".into(), format!("{max_kbps}k"),
                    "-bufsize".into(), format!("{buf_kbps}k"), "-pix_fmt".into(), pix.into(),
                    "-g".into(), gop,
                ],
            );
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

    // Default: H.264
    if p.h264_nvenc {
        let (profile, pix) = if chroma444 { ("high444p", "yuv444p") } else { ("high", "yuv420p") };
        return (
            "h264_nvenc".into(),
            "h264",
            vec![
                "-c:v".into(), "h264_nvenc".into(), "-preset".into(), "p4".into(),
                "-tune".into(), "ull".into(), "-zerolatency".into(), "1".into(),
                "-forced-idr".into(), "1".into(), "-spatial-aq".into(), "1".into(),
                "-aq-strength".into(), "8".into(), "-profile:v".into(), profile.into(),
                "-rc".into(), "vbr".into(), "-cq".into(), crf.to_string(),
                "-b:v".into(), format!("{kbps}k"), "-maxrate".into(), format!("{max_kbps}k"),
                "-bufsize".into(), format!("{buf_kbps}k"), "-pix_fmt".into(), pix.into(),
                "-g".into(), gop,
            ],
        );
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
        vec![
            "-c:v".into(), "libx264".into(), "-preset".into(), "veryfast".into(),
            "-tune".into(), "zerolatency".into(),
            "-profile:v".into(), if chroma444 { "high444" } else { "high" }.into(),
            "-crf".into(), crf.to_string(),
            "-maxrate".into(), format!("{max_kbps}k"), "-bufsize".into(), format!("{buf_kbps}k"),
            "-pix_fmt".into(), if chroma444 { "yuv444p" } else { "yuv420p" }.into(),
            "-g".into(), gop,
            "-x264-params".into(), "repeat-headers=1:scenecut=0:bframes=0:rc-lookahead=0:aq-mode=2:slice-max-size=65000".into(),
        ],
    )
}

fn contains_keyframe(data: &[u8], codec: &str) -> bool {
    let mut i = 0;
    while i + 4 < data.len() {
        let start = if data[i] == 0 && data[i + 1] == 0 && data[i + 2] == 1 {
            i + 3
        } else if i + 5 < data.len()
            && data[i] == 0
            && data[i + 1] == 0
            && data[i + 2] == 0
            && data[i + 3] == 1
        {
            i + 4
        } else {
            i += 1;
            continue;
        };
        if start < data.len() {
            if codec == "hevc" {
                let nal_type = (data[start] >> 1) & 0x3F;
                if matches!(nal_type, 19 | 20 | 32 | 33 | 34) {
                    return true;
                }
            } else {
                let nal_type = data[start] & 0x1F;
                if matches!(nal_type, 5 | 7 | 8) {
                    return true;
                }
            }
        }
        i = start + 1;
    }
    false
}

pub fn stop_video_encoder() {
    if let Ok(mut guard) = encoder_slot().lock() {
        if let Some(mut enc) = guard.take() {
            drop(enc.stdin);
            let _ = enc.child.kill();
            let _ = enc.child.wait();
        }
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

    {
        let guard = encoder_slot().lock().map_err(|_| "encoder lock poisoned".to_string())?;
        if let Some(enc) = guard.as_ref() {
            if enc.width == w && enc.height == h && enc.fps == norm_fps && enc.codec == norm_codec {
                return Ok(enc.encoder_name.clone());
            }
        }
    }
    stop_video_encoder();

    let Some(ffmpeg) = find_ffmpeg() else {
        return Err("ffmpeg not available".into());
    };
    let (encoder_name, mux_fmt, enc_args) =
        select_encoder_args(norm_codec, norm_fps, quality, target_kbps, chroma444);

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
    let mut stdout = child.stdout.take().ok_or("ffmpeg stdout missing")?;

    let seq_counter = Arc::new(Mutex::new(0u64));
    let codec_owned = norm_codec.to_string();
    let enc_name_clone = encoder_name.clone();
    thread::spawn(move || {
        let mut buf = vec![0u8; 256 * 1024];
        loop {
            match stdout.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    let chunk = &buf[..n];
                    let seq = {
                        let mut g = seq_counter.lock().unwrap();
                        *g += 1;
                        *g
                    };
                    let key = contains_keyframe(chunk, &codec_owned);
                    emit_video_packet(
                        &serde_json::json!({
                            "codec": codec_owned,
                            "encoder": enc_name_clone,
                            "width": w,
                            "height": h,
                            "fps": norm_fps,
                            "key": key,
                            "seq": seq,
                        }),
                        chunk,
                    );
                }
            }
        }
    });

    if let Ok(mut guard) = encoder_slot().lock() {
        *guard = Some(ActiveEncoder {
            child,
            stdin,
            width: w,
            height: h,
            fps: norm_fps,
            codec: norm_codec.to_string(),
            encoder_name: encoder_name.clone(),
        });
    }

    emit_json(&serde_json::json!({
        "op": "video_started",
        "codec": norm_codec,
        "encoder": encoder_name,
        "width": w,
        "height": h,
        "fps": norm_fps,
        "engine": "rust",
    }));

    Ok(encoder_name)
}

pub fn push_video_bgra(bgra: &[u8]) -> Result<(), String> {
    let mut guard = encoder_slot().lock().map_err(|_| "encoder lock poisoned".to_string())?;
    let Some(enc) = guard.as_mut() else {
        return Err("video encoder not started".into());
    };
    enc.stdin
        .write_all(bgra)
        .map_err(|e| format!("video write failed: {e}"))?;
    let _ = enc.stdin.flush();
    Ok(())
}
