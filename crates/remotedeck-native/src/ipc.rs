use remotedeck_protocol::{
    encode_pty_output_payload, encode_screen_frame_payload, write_ipc_frame, EVT_CLIPBOARD,
    EVT_JSON, EVT_PTY_OPENED, EVT_PTY_OUTPUT, EVT_SCREEN_FRAME, EVT_VIDEO_PACKET,
};
use serde::Serialize;
use std::io;
use std::sync::{Mutex, OnceLock};

fn stdout_lock() -> &'static Mutex<io::Stdout> {
    static LOCK: OnceLock<Mutex<io::Stdout>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(io::stdout()))
}

pub fn write_frame(frame_type: u8, payload: &[u8]) {
    let Ok(mut out) = stdout_lock().lock() else {
        return;
    };
    let _ = write_ipc_frame(&mut *out, frame_type, payload);
}

pub fn write_json_frame<T: Serialize>(frame_type: u8, value: &T) {
    if let Ok(bytes) = serde_json::to_vec(value) {
        write_frame(frame_type, &bytes);
    }
}

pub fn emit_json<T: Serialize>(value: &T) {
    write_json_frame(EVT_JSON, value);
}

pub fn emit_clipboard<T: Serialize>(value: &T) {
    write_json_frame(EVT_CLIPBOARD, value);
}

pub fn emit_screen_frame<T: Serialize>(meta: &T, image_bytes: &[u8]) {
    if let Ok(meta_bytes) = serde_json::to_vec(meta) {
        let payload = encode_screen_frame_payload(&meta_bytes, image_bytes);
        write_frame(EVT_SCREEN_FRAME, &payload);
    }
}

pub fn emit_video_packet<T: Serialize>(meta: &T, data: &[u8]) {
    if let Ok(meta_bytes) = serde_json::to_vec(meta) {
        let payload = encode_screen_frame_payload(&meta_bytes, data);
        write_frame(EVT_VIDEO_PACKET, &payload);
    }
}

pub fn emit_pty_opened(id: &str, mode: &str) {
    write_json_frame(
        EVT_PTY_OPENED,
        &serde_json::json!({ "id": id, "mode": mode }),
    );
}

pub fn emit_pty_output(id: &str, data: &[u8]) {
    if data.is_empty() {
        return;
    }
    let payload = encode_pty_output_payload(id, data);
    write_frame(EVT_PTY_OUTPUT, &payload);
}
