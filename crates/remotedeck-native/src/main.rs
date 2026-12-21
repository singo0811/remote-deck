//! RemoteDeck Rust Native Host Core (`remote-native-rs`).
//!
//! Drop-in framed binary IPC helper compatible with `packages/host-agent/src/native-bridge.mjs`
//! with priority input dispatch, OpenUU-style single-window enumeration & capture,
//! static-frame zero-encode skip, and NVENC/QSV/AMF/AV1 encoder probing.

mod audio;
mod clipboard;
#[cfg(windows)]
mod dxgi;
mod input;
mod ipc;
mod privacy;
mod pty;
mod screen;
mod video;

use ipc::{emit_clipboard, emit_json, emit_screen_frame};
use remotedeck_protocol::{
    read_ipc_frame, CaptureReq, ClipboardReq, DisplayModeReq, KeyReq, MouseReq, PtyCloseReq,
    PtyOpenReq, PtyResizeReq, TextReq, CMD_AUDIO_START, CMD_AUDIO_STOP, CMD_CAPTURE,
    CMD_CLIPBOARD, CMD_DISPLAYS, CMD_DISPLAY_MODE, CMD_KEY, CMD_LIST_WINDOWS, CMD_MOUSE,
    CMD_PRIVACY, CMD_PTY_CLOSE, CMD_PTY_INPUT, CMD_PTY_OPEN, CMD_PTY_RESIZE, CMD_SYS_INFO,
    CMD_TEXT, CMD_VIDEO_START, CMD_VIDEO_STOP,
};
use serde::Deserialize;
use std::io::{self, BufReader};
use std::sync::mpsc;
use std::thread;

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct ReqIdOnly {
    req_id: String,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct PrivacyReq {
    req_id: String,
    enabled: bool,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct AudioStartReq {
    low_bandwidth: bool,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct VideoStartReq {
    width: usize,
    height: usize,
    fps: i32,
    quality: i32,
    codec: String,
    target_kbps: i32,
    chroma444: bool,
}

fn main() {
    screen::init_platform();

    let stdin = io::stdin();
    let mut reader = BufReader::with_capacity(256 * 1024, stdin.lock());

    // Dedicated single capture worker thread with stale-request coalescing so
    // transient slow frames never build an infinite 5s-timeout backlog.
    let (cap_tx, cap_rx) = mpsc::channel::<CaptureReq>();
    thread::spawn(move || {
        while let Ok(mut req) = cap_rx.recv() {
            while let Ok(newer) = cap_rx.try_recv() {
                if !req.req_id.is_empty() {
                    emit_json(&serde_json::json!({
                        "reqId": req.req_id,
                        "op": "capture_error",
                        "error": "superseded",
                    }));
                }
                req = newer;
            }
            match screen::capture_display(&req) {
                Ok(out) => emit_screen_frame(&out.meta, &out.jpeg),
                Err(err) => emit_json(&serde_json::json!({
                    "reqId": req.req_id,
                    "op": "capture_error",
                    "error": err,
                })),
            }
        }
    });

    loop {
        let frame = match read_ipc_frame(&mut reader) {
            Ok(Some(f)) => f,
            Ok(None) => break,
            Err(e) => {
                eprintln!("[remote-native-rs] stdin error: {e}");
                break;
            }
        };

        match frame.frame_type {
            CMD_DISPLAYS => {
                let req: ReqIdOnly = serde_json::from_slice(&frame.payload).unwrap_or_default();
                match screen::list_displays_fresh() {
                    Ok(displays) => emit_json(&serde_json::json!({
                        "reqId": req.req_id,
                        "op": "displays",
                        "displays": displays,
                        "engine": "rust",
                    })),
                    Err(err) => emit_json(&serde_json::json!({
                        "reqId": req.req_id,
                        "op": "displays",
                        "error": err,
                    })),
                }
            }

            CMD_LIST_WINDOWS => {
                let req: ReqIdOnly = serde_json::from_slice(&frame.payload).unwrap_or_default();
                let windows = screen::list_windows();
                emit_json(&serde_json::json!({
                    "reqId": req.req_id,
                    "op": "windows",
                    "windows": windows,
                    "engine": "rust",
                }));
            }

            CMD_CAPTURE => {
                match serde_json::from_slice::<CaptureReq>(&frame.payload) {
                    Ok(req) => {
                        let _ = cap_tx.send(req);
                    }
                    Err(e) => emit_json(&serde_json::json!({
                        "op": "capture_error",
                        "error": e.to_string(),
                    })),
                }
            }

            // High-priority control plane: runs immediately on the dispatch thread.
            CMD_MOUSE => {
                if let Ok(req) = serde_json::from_slice::<MouseReq>(&frame.payload) {
                    let res = input::inject_mouse(&req);
                    if !req.req_id.is_empty() {
                        match res {
                            Ok(()) => emit_json(&serde_json::json!({
                                "reqId": req.req_id,
                                "op": "mouse",
                                "ok": true,
                            })),
                            Err(e) => emit_json(&serde_json::json!({
                                "reqId": req.req_id,
                                "op": "mouse",
                                "ok": false,
                                "error": e,
                            })),
                        }
                    } else if let Err(e) = res {
                        eprintln!("[remote-native-rs] mouse error: {e}");
                    }
                }
            }

            CMD_KEY => {
                if let Ok(req) = serde_json::from_slice::<KeyReq>(&frame.payload) {
                    if let Err(e) = input::inject_key(&req) {
                        eprintln!("[remote-native-rs] key error: {e}");
                    }
                }
            }

            CMD_TEXT => {
                if let Ok(req) = serde_json::from_slice::<TextReq>(&frame.payload) {
                    if let Err(e) = input::inject_text(&req.text) {
                        eprintln!("[remote-native-rs] text error: {e}");
                    }
                }
            }

            CMD_CLIPBOARD => {
                if let Ok(req) = serde_json::from_slice::<ClipboardReq>(&frame.payload) {
                    match req.op.as_str() {
                        "set" => {
                            let res = if !req.image_base64.is_empty() {
                                clipboard::set_clipboard_image_base64(&req.image_base64)
                            } else {
                                clipboard::set_clipboard_text(&req.text)
                            };
                            emit_clipboard(&serde_json::json!({
                                "reqId": req.req_id,
                                "op": "set",
                                "ok": res.is_ok(),
                                "error": res.err().unwrap_or_default(),
                            }));
                        }
                        "watch" => {
                            clipboard::set_clipboard_watch(req.enabled);
                            emit_clipboard(&serde_json::json!({
                                "reqId": req.req_id,
                                "op": "watch",
                                "enabled": req.enabled,
                            }));
                        }
                        _ => {
                            let (text, image_b64, err) = clipboard::get_clipboard_content();
                            emit_clipboard(&serde_json::json!({
                                "reqId": req.req_id,
                                "op": "get",
                                "text": text,
                                "imageBase64": image_b64,
                                "error": err,
                            }));
                        }
                    }
                }
            }

            CMD_AUDIO_START => {
                let req: AudioStartReq = serde_json::from_slice(&frame.payload).unwrap_or_default();
                audio::start_audio_capture(req.low_bandwidth);
            }

            CMD_AUDIO_STOP => audio::stop_audio_capture(),

            CMD_VIDEO_START => {
                if let Ok(req) = serde_json::from_slice::<VideoStartReq>(&frame.payload) {
                    let codec = if req.codec.is_empty() { "h264" } else { req.codec.as_str() };
                    if let Err(err) = video::start_video_encoder_if_needed(video::VideoStartConfig {
                        width: req.width,
                        height: req.height,
                        fps: req.fps,
                        quality: req.quality,
                        codec,
                        target_kbps: req.target_kbps,
                        chroma444: req.chroma444,
                        force_key: false,
                    }) {
                        emit_json(&serde_json::json!({
                            "op": "video_error",
                            "error": err,
                        }));
                    }
                }
            }

            CMD_VIDEO_STOP => video::stop_video_encoder(),

            CMD_PRIVACY => {
                let payload = frame.payload;
                thread::spawn(move || {
                    if let Ok(req) = serde_json::from_slice::<PrivacyReq>(&payload) {
                        let res = privacy::set_privacy_screen(req.enabled);
                        emit_json(&serde_json::json!({
                            "reqId": req.req_id,
                            "op": "privacy",
                            "enabled": req.enabled && res.is_ok(),
                            "error": res.err().unwrap_or_default(),
                        }));
                    }
                });
            }

            CMD_SYS_INFO => {
                let payload = frame.payload;
                thread::spawn(move || {
                    let req: ReqIdOnly = serde_json::from_slice(&payload).unwrap_or_default();
                    let caps = video::video_capabilities();
                    emit_json(&serde_json::json!({
                        "reqId": req.req_id,
                        "op": "sysinfo",
                        "engine": "rust",
                        "elevated": privacy::is_process_elevated(),
                        "videoEncoder": video::video_encoder_available(),
                        "videoCapabilities": caps,
                        "features": ["dxgi_capture", "single_window_capture", "amd_amf", "wasapi_audio", "conpty", "priority_control", "pty_replay", "separate_cursor"],
                    }));
                });
            }

            CMD_DISPLAY_MODE => {
                let payload = frame.payload;
                thread::spawn(move || {
                    if let Ok(req) = serde_json::from_slice::<DisplayModeReq>(&payload) {
                        if req.restore || req.width <= 0 || req.height <= 0 {
                            screen::restore_all_display_modes();
                            let displays = screen::list_displays_fresh().unwrap_or_default();
                            emit_json(&serde_json::json!({
                                "reqId": req.req_id,
                                "op": "display_mode",
                                "ok": true,
                                "restored": true,
                                "displays": displays,
                            }));
                        } else {
                            match screen::set_display_mode(req.display_id, req.width, req.height) {
                                Ok(disp) => emit_json(&serde_json::json!({
                                    "reqId": req.req_id,
                                    "op": "display_mode",
                                    "ok": true,
                                    "display": disp,
                                })),
                                Err(err) => emit_json(&serde_json::json!({
                                    "reqId": req.req_id,
                                    "op": "display_mode",
                                    "ok": false,
                                    "error": err,
                                })),
                            }
                        }
                    }
                });
            }

            CMD_PTY_OPEN => {
                if let Ok(req) = serde_json::from_slice::<PtyOpenReq>(&frame.payload) {
                    pty::open_pty(req);
                }
            }

            CMD_PTY_INPUT => {
                if frame.payload.len() >= 4 {
                    let id_len = u32::from_be_bytes([
                        frame.payload[0],
                        frame.payload[1],
                        frame.payload[2],
                        frame.payload[3],
                    ]) as usize;
                    if 4 + id_len <= frame.payload.len() {
                        let id = String::from_utf8_lossy(&frame.payload[4..4 + id_len]).into_owned();
                        pty::write_pty(&id, &frame.payload[4 + id_len..]);
                    }
                }
            }

            CMD_PTY_RESIZE => {
                if let Ok(req) = serde_json::from_slice::<PtyResizeReq>(&frame.payload) {
                    pty::resize_pty(&req.id, req.cols, req.rows);
                }
            }

            CMD_PTY_CLOSE => {
                let payload = frame.payload;
                thread::spawn(move || {
                    if let Ok(req) = serde_json::from_slice::<PtyCloseReq>(&payload) {
                        pty::close_pty(&req.id);
                    }
                });
            }

            _ => {}
        }
    }

    pty::close_all_ptys();
    audio::stop_audio_capture();
    video::stop_video_encoder();
    clipboard::set_clipboard_watch(false);
    let _ = privacy::set_privacy_screen(false);
    screen::restore_all_display_modes();
    #[cfg(windows)]
    dxgi::release_dxgi();
}
