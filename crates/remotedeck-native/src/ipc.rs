use remotedeck_protocol::{
    encode_pty_output_payload, encode_screen_frame_payload, EVT_CLIPBOARD, EVT_JSON,
    EVT_PTY_OPENED, EVT_PTY_OUTPUT, EVT_SCREEN_FRAME, EVT_VIDEO_PACKET, MAX_IPC_FRAME_BYTES,
};
use serde::Serialize;
use std::io::{self, Write};
use std::sync::{Mutex, OnceLock};

fn stdout_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

pub fn write_frame(frame_type: u8, payload: &[u8]) {
    if payload.len() > MAX_IPC_FRAME_BYTES as usize {
        return;
    }
    let Ok(_guard) = stdout_lock().lock() else {
        return;
    };
    let mut framed = Vec::with_capacity(5 + payload.len());
    framed.push(frame_type);
    framed.extend_from_slice(&(payload.len() as u32).to_be_bytes());
    framed.extend_from_slice(payload);
    let mut out = io::stdout().lock();
    let _ = out.write_all(&framed);
    let _ = out.flush();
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
