//! Windows clipboard read/write (UTF-16 text + PNG DIB) and sequence watcher.

use crate::ipc::emit_clipboard;
use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::thread;
use std::time::Duration;

#[cfg(windows)]
use windows_sys::Win32::Foundation::GlobalFree;
#[cfg(windows)]
use windows_sys::Win32::Graphics::Gdi::BITMAPINFOHEADER;
#[cfg(windows)]
use windows_sys::Win32::System::DataExchange::{
    CloseClipboard, EmptyClipboard, GetClipboardData, GetClipboardSequenceNumber,
    IsClipboardFormatAvailable, OpenClipboard, SetClipboardData,
};
#[cfg(windows)]
use windows_sys::Win32::System::Memory::{
    GlobalAlloc, GlobalLock, GlobalSize, GlobalUnlock, GMEM_MOVEABLE,
};

#[cfg(windows)]
const CF_UNICODETEXT: u32 = 13;
#[cfg(windows)]
const CF_DIB: u32 = 8;
const MAX_CLIPBOARD_PNG_BYTES: usize = 6 * 1024 * 1024;
const MAX_CLIPBOARD_DECODE_RAW_BYTES: usize = 16 * 1024 * 1024;
const MAX_CLIPBOARD_DECODE_OUT_BYTES: usize = 64 * 1024 * 1024;

static CLIP_WATCHING: AtomicBool = AtomicBool::new(false);
static CLIP_WATCH_GEN: AtomicU64 = AtomicU64::new(0);
static LAST_SET_CLIP_SEQ: AtomicU32 = AtomicU32::new(0);

#[cfg(windows)]
pub fn get_clipboard_text() -> Result<String, String> {
    unsafe {
        if OpenClipboard(std::ptr::null_mut()) == 0 {
            return Err("OpenClipboard failed".into());
        }
        let h = GetClipboardData(CF_UNICODETEXT);
        if h.is_null() {
            CloseClipboard();
            return Ok(String::new());
        }
        let ptr = GlobalLock(h) as *const u16;
        if ptr.is_null() {
            CloseClipboard();
            return Ok(String::new());
        }
        let max_units = GlobalSize(h) / 2;
        let slice = std::slice::from_raw_parts(ptr, max_units);
        let end = slice.iter().position(|&c| c == 0).unwrap_or(slice.len());
        let text = String::from_utf16_lossy(&slice[..end]);
        GlobalUnlock(h);
        CloseClipboard();
        Ok(text)
    }
}

#[cfg(windows)]
pub fn set_clipboard_text(text: &str) -> Result<(), String> {
    let utf16: Vec<u16> = text.encode_utf16().chain(std::iter::once(0)).collect();
    let byte_len = utf16.len() * 2;
    unsafe {
        if OpenClipboard(std::ptr::null_mut()) == 0 {
            return Err("OpenClipboard failed".into());
        }
        EmptyClipboard();
        let hmem = GlobalAlloc(GMEM_MOVEABLE, byte_len);
        if hmem.is_null() {
            CloseClipboard();
            return Err("GlobalAlloc failed".into());
        }
        let ptr = GlobalLock(hmem) as *mut u16;
        if ptr.is_null() {
            GlobalFree(hmem);
            CloseClipboard();
            return Err("GlobalLock failed".into());
        }
        std::ptr::copy_nonoverlapping(utf16.as_ptr(), ptr, utf16.len());
        GlobalUnlock(hmem);
        if SetClipboardData(CF_UNICODETEXT, hmem).is_null() {
            GlobalFree(hmem);
            CloseClipboard();
            return Err("SetClipboardData failed".into());
        }
        CloseClipboard();
        LAST_SET_CLIP_SEQ.store(GetClipboardSequenceNumber(), Ordering::SeqCst);
        Ok(())
    }
}

#[cfg(windows)]
pub fn get_clipboard_png_base64() -> Result<String, String> {
    unsafe {
        if IsClipboardFormatAvailable(CF_DIB) == 0 {
            return Ok(String::new());
        }
        if OpenClipboard(std::ptr::null_mut()) == 0 {
            return Err("OpenClipboard failed".into());
        }
        let h = GetClipboardData(CF_DIB);
        if h.is_null() {
            CloseClipboard();
            return Ok(String::new());
        }
        let size = GlobalSize(h);
        let ptr = GlobalLock(h) as *const u8;
        if ptr.is_null() || size < std::mem::size_of::<BITMAPINFOHEADER>() {
            if !ptr.is_null() {
                GlobalUnlock(h);
            }
            CloseClipboard();
            return Ok(String::new());
        }
        let hdr = &*(ptr as *const BITMAPINFOHEADER);
        let w = hdr.biWidth as usize;
        let top_down = hdr.biHeight < 0;
        let h_px = hdr.biHeight.unsigned_abs() as usize;
        let bpp = hdr.biBitCount as usize;
        if w == 0 || h_px == 0 || w > 4096 || h_px > 4096 || (bpp != 24 && bpp != 32) {
            GlobalUnlock(h);
            CloseClipboard();
            return Ok(String::new());
        }
        let mut offset = hdr.biSize as usize;
        if hdr.biSize == 40 && hdr.biCompression == 3 {
            offset += 12;
        }
        let stride = (w * bpp).div_ceil(32) * 4;
        if offset + stride * h_px > size {
            GlobalUnlock(h);
            CloseClipboard();
            return Ok(String::new());
        }
        let pix = std::slice::from_raw_parts(ptr.add(offset), stride * h_px);
        let mut rgba = vec![0u8; w * h_px * 4];
        for y in 0..h_px {
            let sy = if top_down { y } else { h_px - 1 - y };
            for x in 0..w {
                let si = sy * stride + x * (bpp / 8);
                let di = (y * w + x) * 4;
                rgba[di] = pix[si + 2];
                rgba[di + 1] = pix[si + 1];
                rgba[di + 2] = pix[si];
                rgba[di + 3] = if bpp == 32 && pix[si + 3] != 0 { pix[si + 3] } else { 255 };
            }
        }
        GlobalUnlock(h);
        CloseClipboard();

        let mut png_bytes = Vec::new();
        {
            let mut enc = png::Encoder::new(&mut png_bytes, w as u32, h_px as u32);
            enc.set_color(png::ColorType::Rgba);
            enc.set_depth(png::BitDepth::Eight);
            let mut writer = enc.write_header().map_err(|e| e.to_string())?;
            writer.write_image_data(&rgba).map_err(|e| e.to_string())?;
        }
        if png_bytes.len() > MAX_CLIPBOARD_PNG_BYTES {
            return Err("clipboard image exceeds 6MB limit".into());
        }
        Ok(B64.encode(&png_bytes))
    }
}

#[cfg(windows)]
pub fn set_clipboard_image_base64(b64: &str) -> Result<(), String> {
    let clean = b64.split(',').next_back().unwrap_or(b64);
    let raw = B64.decode(clean.trim()).map_err(|e| e.to_string())?;
    if raw.len() > MAX_CLIPBOARD_DECODE_RAW_BYTES {
        return Err("clipboard image exceeds 16MB raw limit".into());
    }
    let dec = png::Decoder::new(std::io::Cursor::new(raw));
    let mut reader = dec.read_info().map_err(|e| e.to_string())?;
    {
        let hdr_info = reader.info();
        let w0 = hdr_info.width as usize;
        let h0 = hdr_info.height as usize;
        if w0 == 0 || h0 == 0 || w0 > 4096 || h0 > 4096 {
            return Err("invalid clipboard image dimensions".into());
        }
    }
    let out_size = reader.output_buffer_size();
    if out_size == 0 || out_size > MAX_CLIPBOARD_DECODE_OUT_BYTES {
        return Err("clipboard image decoded buffer exceeds 64MB limit".into());
    }
    let mut buf = vec![0u8; out_size];
    let info = reader.next_frame(&mut buf).map_err(|e| e.to_string())?;
    let w = info.width as usize;
    let h = info.height as usize;
    if w == 0 || h == 0 || w > 4096 || h > 4096 {
        return Err("invalid clipboard image dimensions".into());
    }
    let src = &buf[..info.buffer_size()];
    let hdr_size = std::mem::size_of::<BITMAPINFOHEADER>();
    let total = hdr_size + w * h * 4;

    unsafe {
        let hmem = GlobalAlloc(GMEM_MOVEABLE, total);
        if hmem.is_null() {
            return Err("GlobalAlloc failed".into());
        }
        let ptr = GlobalLock(hmem) as *mut u8;
        if ptr.is_null() {
            GlobalFree(hmem);
            return Err("GlobalLock failed".into());
        }
        let hdr = BITMAPINFOHEADER {
            biSize: hdr_size as u32,
            biWidth: w as i32,
            biHeight: -(h as i32), // top-down
            biPlanes: 1,
            biBitCount: 32,
            biCompression: 0,
            biSizeImage: (w * h * 4) as u32,
            biXPelsPerMeter: 0,
            biYPelsPerMeter: 0,
            biClrUsed: 0,
            biClrImportant: 0,
        };
        std::ptr::copy_nonoverlapping(&hdr as *const _ as *const u8, ptr, hdr_size);
        let dst = std::slice::from_raw_parts_mut(ptr.add(hdr_size), w * h * 4);
        let step = match info.color_type {
            png::ColorType::Rgba => 4,
            png::ColorType::Rgb => 3,
            _ => {
                GlobalUnlock(hmem);
                GlobalFree(hmem);
                return Err("unsupported PNG color type".into());
            }
        };
        for i in 0..(w * h) {
            let si = i * step;
            let di = i * 4;
            dst[di] = src[si + 2];
            dst[di + 1] = src[si + 1];
            dst[di + 2] = src[si];
            dst[di + 3] = if step == 4 { src[si + 3] } else { 255 };
        }
        GlobalUnlock(hmem);
        if OpenClipboard(std::ptr::null_mut()) == 0 {
            GlobalFree(hmem);
            return Err("OpenClipboard failed".into());
        }
        EmptyClipboard();
        if SetClipboardData(CF_DIB, hmem).is_null() {
            GlobalFree(hmem);
            CloseClipboard();
            return Err("SetClipboardData failed".into());
        }
        CloseClipboard();
        LAST_SET_CLIP_SEQ.store(GetClipboardSequenceNumber(), Ordering::SeqCst);
    }
    Ok(())
}

pub fn get_clipboard_content() -> (String, String, String) {
    match get_clipboard_text() {
        Ok(t) if !t.is_empty() => (t, String::new(), String::new()),
        _ => match get_clipboard_png_base64() {
            Ok(img) => (String::new(), img, String::new()),
            Err(e) => (String::new(), String::new(), e),
        },
    }
}

pub fn set_clipboard_watch(enabled: bool) {
    if !enabled {
        CLIP_WATCHING.store(false, Ordering::SeqCst);
        CLIP_WATCH_GEN.fetch_add(1, Ordering::SeqCst);
        return;
    }
    if CLIP_WATCHING.swap(true, Ordering::SeqCst) {
        return;
    }
    let gen = CLIP_WATCH_GEN.fetch_add(1, Ordering::SeqCst) + 1;
    thread::spawn(move || {
        #[cfg(windows)]
        let mut last_seq = unsafe { GetClipboardSequenceNumber() };
        #[cfg(not(windows))]
        let last_seq = 0u32;
        while CLIP_WATCHING.load(Ordering::SeqCst) && CLIP_WATCH_GEN.load(Ordering::SeqCst) == gen {
            thread::sleep(Duration::from_millis(450));
            if !CLIP_WATCHING.load(Ordering::SeqCst) || CLIP_WATCH_GEN.load(Ordering::SeqCst) != gen {
                break;
            }
            #[cfg(windows)]
            {
                let seq = unsafe { GetClipboardSequenceNumber() };
                if seq != last_seq {
                    last_seq = seq;
                    if seq != 0 && seq == LAST_SET_CLIP_SEQ.load(Ordering::SeqCst) {
                        continue;
                    }
                    let (text, image_b64, err) = get_clipboard_content();
                    if err.is_empty() && (!text.is_empty() || !image_b64.is_empty()) {
                        emit_clipboard(&serde_json::json!({
                            "op": "changed",
                            "text": text,
                            "imageBase64": image_b64,
                        }));
                    }
                }
            }
        }
    });
}

#[cfg(not(windows))]
pub fn get_clipboard_text() -> Result<String, String> { Ok(String::new()) }
#[cfg(not(windows))]
pub fn set_clipboard_text(_text: &str) -> Result<(), String> { Ok(()) }
#[cfg(not(windows))]
pub fn get_clipboard_png_base64() -> Result<String, String> { Ok(String::new()) }
#[cfg(not(windows))]
pub fn set_clipboard_image_base64(_b64: &str) -> Result<(), String> { Ok(()) }
