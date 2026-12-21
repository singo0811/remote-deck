//! Windows DPI-aware screen & single-window capture, display mode management,
//! cursor position tracking, and fast pure-Rust JPEG encoding.

use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use jpeg_encoder::{ColorType, Encoder};
use remotedeck_protocol::{
    fast_frame_hash_hex, fnv1a64, CaptureReq, DisplayInfo, DisplayModeOption, WindowInfo,
};
use std::collections::{BTreeMap, HashMap};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

#[cfg(windows)]
use windows_sys::Win32::Foundation::{BOOL, HWND, LPARAM, RECT};
#[cfg(windows)]
use windows_sys::Win32::Graphics::Gdi::{
    BitBlt, ChangeDisplaySettingsExW, CreateCompatibleBitmap, CreateCompatibleDC, DeleteDC,
    DeleteObject, EnumDisplayMonitors, EnumDisplaySettingsW, GetDC, GetDIBits, GetMonitorInfoW,
    ReleaseDC, SelectObject, StretchBlt, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, CDS_FULLSCREEN,
    DEVMODEW, DIB_RGB_COLORS, DM_BITSPERPEL, DM_DISPLAYFREQUENCY, DM_PELSHEIGHT,
    DM_PELSWIDTH, ENUM_CURRENT_SETTINGS, HDC, HMONITOR, MONITORINFOEXW, SetStretchBltMode,
    SRCCOPY,
};
#[cfg(windows)]
const HALFTONE: i32 = 4;
#[cfg(windows)]
#[link(name = "gdi32")]
extern "system" {
    fn SetBrushOrgEx(hdc: HDC, x: i32, y: i32, lppt: *mut std::ffi::c_void) -> BOOL;
    fn CreateDIBSection(
        hdc: HDC,
        pbmi: *const BITMAPINFO,
        usage: u32,
        ppv_bits: *mut *mut std::ffi::c_void,
        h_section: *mut std::ffi::c_void,
        offset: u32,
    ) -> *mut std::ffi::c_void;
    fn GetObjectW(h: *mut std::ffi::c_void, c: i32, pv: *mut std::ffi::c_void) -> i32;
    fn GdiFlush() -> BOOL;
}
#[cfg(windows)]
#[repr(C)]
struct WinBitmap {
    bm_type: i32,
    bm_width: i32,
    bm_height: i32,
    bm_width_bytes: i32,
    bm_planes: u16,
    bm_bits_pixel: u16,
    bm_bits: *mut std::ffi::c_void,
}
#[cfg(windows)]
#[repr(C)]
struct IconInfo {
    f_icon: BOOL,
    x_hotspot: u32,
    y_hotspot: u32,
    hbm_mask: *mut std::ffi::c_void,
    hbm_color: *mut std::ffi::c_void,
}
#[cfg(windows)]
use windows_sys::Win32::System::Threading::{
    OpenProcess, QueryFullProcessImageNameW, PROCESS_QUERY_LIMITED_INFORMATION,
};
#[cfg(windows)]
use windows_sys::Win32::UI::HiDpi::{
    SetProcessDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
};
#[cfg(windows)]
use windows_sys::Win32::UI::WindowsAndMessaging::{
    EnumWindows, GetCursorInfo, GetCursorPos, GetWindowRect, GetWindowTextLengthW, GetWindowTextW,
    GetWindowThreadProcessId, IsIconic, IsWindowVisible, CURSORINFO, CURSOR_SHOWING,
};

#[cfg(windows)]
#[link(name = "user32")]
extern "system" {
    fn PrintWindow(hwnd: HWND, hdc_blt: HDC, n_flags: u32) -> BOOL;
    fn GetIconInfo(hicon: *mut std::ffi::c_void, piconinfo: *mut IconInfo) -> BOOL;
    fn DrawIconEx(
        hdc: HDC,
        x_left: i32,
        y_top: i32,
        hicon: *mut std::ffi::c_void,
        cx_width: i32,
        cy_width: i32,
        istep_if_ani_cur: u32,
        hbr_flicker_free_draw: *mut std::ffi::c_void,
        di_flags: u32,
    ) -> BOOL;
    fn LoadCursorW(hinstance: *mut std::ffi::c_void, lp_cursor_name: *const u16) -> *mut std::ffi::c_void;
    fn OpenInputDesktop(dw_flags: u32, f_inherit: i32, dw_desired_access: u32) -> *mut std::ffi::c_void;
    fn GetThreadDesktop(dw_thread_id: u32) -> *mut std::ffi::c_void;
    fn SetThreadDesktop(h_desktop: *mut std::ffi::c_void) -> BOOL;
    fn CloseDesktop(h_desktop: *mut std::ffi::c_void) -> BOOL;
    fn GetUserObjectInformationW(
        h_obj: *mut std::ffi::c_void,
        n_index: i32,
        pv_info: *mut std::ffi::c_void,
        n_length: u32,
        lpn_length_needed: *mut u32,
    ) -> BOOL;
}

#[cfg(windows)]
#[link(name = "kernel32")]
extern "system" {
    fn GetCurrentProcess() -> isize;
    fn GetCurrentThreadId() -> u32;
    fn SetPriorityClass(h_process: isize, dw_priority_class: u32) -> BOOL;
}

#[cfg(windows)]
#[link(name = "winmm")]
extern "system" {
    fn timeBeginPeriod(u_period: u32) -> u32;
}

#[cfg(windows)]
const HIGH_PRIORITY_CLASS: u32 = 0x0000_0080;
#[cfg(windows)]
const DI_NORMAL: u32 = 0x0003;
#[cfg(windows)]
const DESKTOP_ALL_ACCESS: u32 = 0x01FF;
#[cfg(windows)]
const UOI_NAME: i32 = 2;

#[cfg(windows)]
const CAPTUREBLT: u32 = 0x4000_0000;
#[cfg(windows)]
const PW_RENDERFULLCONTENT: u32 = 0x0000_0002;
#[cfg(windows)]
const MONITORINFOF_PRIMARY: u32 = 1;

type DisplaysCacheEntry = (Vec<DisplayInfo>, Option<Instant>);
type SavedModeEntry = (String, i32, i32, i32);

fn displays_cache() -> &'static Mutex<DisplaysCacheEntry> {
    static CACHE: OnceLock<Mutex<DisplaysCacheEntry>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new((Vec::new(), None)))
}

fn saved_modes() -> &'static Mutex<Vec<SavedModeEntry>> {
    static SAVED: OnceLock<Mutex<Vec<SavedModeEntry>>> = OnceLock::new();
    SAVED.get_or_init(|| Mutex::new(Vec::new()))
}

#[cfg(windows)]
fn secure_desktop_requested() -> bool {
    std::env::var("REMOTEDECK_SECURE_DESKTOP")
        .map(|v| matches!(v.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes" | "on"))
        .unwrap_or(false)
}

#[cfg(windows)]
unsafe fn desktop_name(h_desk: *mut std::ffi::c_void) -> String {
    if h_desk.is_null() {
        return String::new();
    }
    let mut buf = [0u16; 128];
    let mut needed: u32 = 0;
    let ok = GetUserObjectInformationW(
        h_desk,
        UOI_NAME,
        buf.as_mut_ptr() as *mut std::ffi::c_void,
        (buf.len() * 2) as u32,
        &mut needed,
    );
    if ok == 0 {
        return String::new();
    }
    wide_to_string(&buf)
}

#[cfg(windows)]
fn sync_capture_input_desktop() {
    if !secure_desktop_requested() || !crate::privacy::is_process_elevated() {
        return;
    }
    static ATTACHED_HANDLE: OnceLock<Mutex<usize>> = OnceLock::new();
    let slot = ATTACHED_HANDLE.get_or_init(|| Mutex::new(0));
    unsafe {
        let h_desk = OpenInputDesktop(0, 0, DESKTOP_ALL_ACCESS);
        if h_desk.is_null() {
            return;
        }
        let cur_name = desktop_name(h_desk);
        let prev_desk = GetThreadDesktop(GetCurrentThreadId());
        let prev_name = desktop_name(prev_desk);
        if !prev_name.is_empty() && !cur_name.is_empty() && prev_name.eq_ignore_ascii_case(&cur_name) {
            CloseDesktop(h_desk);
            return;
        }
        crate::dxgi::release_dxgi();
        if SetThreadDesktop(h_desk) == 0 {
            CloseDesktop(h_desk);
            return;
        }
        if let Ok(mut prev_stored) = slot.lock() {
            let old = *prev_stored;
            *prev_stored = h_desk as usize;
            if old != 0 && old != h_desk as usize {
                CloseDesktop(old as *mut std::ffi::c_void);
            }
        }
    }
}

#[cfg(windows)]
#[derive(Clone)]
struct CachedCursorShape {
    id: u64,
    handle: usize,
    w: usize,
    h: usize,
    hot_x: i32,
    hot_y: i32,
    src_w: usize,
    src_h: usize,
    css: String,
    png_b64: String,
    rgba: Vec<u8>,
    png_hash: u64,
    captured_at: Instant,
    is_standard: bool,
}

#[cfg(windows)]
struct CursorCacheState {
    seq: u64,
    cached: Option<CachedCursorShape>,
}

#[cfg(windows)]
fn cursor_cache() -> &'static Mutex<CursorCacheState> {
    static CACHE: OnceLock<Mutex<CursorCacheState>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(CursorCacheState { seq: 0, cached: None }))
}

#[cfg(windows)]
fn standard_cursor_css(h_cursor: usize) -> String {
    if h_cursor == 0 {
        return String::new();
    }
    static STD_MAP: OnceLock<HashMap<usize, &'static str>> = OnceLock::new();
    let map = STD_MAP.get_or_init(|| {
        let defs: &[(usize, &str)] = &[
            (32512, "default"),
            (32513, "text"),
            (32514, "wait"),
            (32515, "crosshair"),
            (32642, "nwse-resize"),
            (32643, "nesw-resize"),
            (32644, "ew-resize"),
            (32645, "ns-resize"),
            (32646, "move"),
            (32648, "not-allowed"),
            (32649, "pointer"),
            (32650, "progress"),
            (32651, "help"),
        ];
        let mut m = HashMap::with_capacity(defs.len());
        for &(id, css) in defs {
            let h = unsafe { LoadCursorW(std::ptr::null_mut(), id as *const u16) };
            if !h.is_null() {
                m.insert(h as usize, css);
            }
        }
        m
    });
    map.get(&h_cursor).copied().unwrap_or("").to_string()
}

#[cfg(windows)]
unsafe fn cursor_bitmap_size(ii: &IconInfo) -> (usize, usize) {
    let mut bm: WinBitmap = std::mem::zeroed();
    if !ii.hbm_color.is_null()
        && GetObjectW(
            ii.hbm_color,
            std::mem::size_of::<WinBitmap>() as i32,
            &mut bm as *mut _ as *mut std::ffi::c_void,
        ) > 0
        && bm.bm_width > 0
        && bm.bm_height > 0
    {
        return (bm.bm_width as usize, bm.bm_height as usize);
    }
    if !ii.hbm_mask.is_null()
        && GetObjectW(
            ii.hbm_mask,
            std::mem::size_of::<WinBitmap>() as i32,
            &mut bm as *mut _ as *mut std::ffi::c_void,
        ) > 0
        && bm.bm_width > 0
        && bm.bm_height > 0
    {
        let mut h = bm.bm_height as usize;
        if h > 1 && h.is_multiple_of(2) {
            h /= 2;
        }
        return (bm.bm_width as usize, h);
    }
    (32, 32)
}

#[cfg(windows)]
fn scale_cursor_dims(src_w: usize, src_h: usize, hot_x: i32, hot_y: i32) -> (usize, usize, i32, i32) {
    let sw = src_w.max(1);
    let sh = src_h.max(1);
    let mut cw = sw;
    let mut ch = sh;
    let max_dim = cw.max(ch);
    if max_dim > 64 {
        cw = ((cw * 64 + max_dim / 2) / max_dim).max(1);
        ch = ((ch * 64 + max_dim / 2) / max_dim).max(1);
    } else if max_dim < 16 {
        cw = ((cw * 16 + max_dim / 2) / max_dim).max(1);
        ch = ((ch * 16 + max_dim / 2) / max_dim).max(1);
    }
    let hx = ((hot_x * cw as i32 + (sw as i32) / 2) / sw as i32).clamp(0, cw as i32 - 1);
    let hy = ((hot_y * ch as i32 + (sh as i32) / 2) / sh as i32).clamp(0, ch as i32 - 1);
    (cw, ch, hx, hy)
}

#[cfg(windows)]
unsafe fn render_icon_dib(hdc_ref: HDC, h_cursor: *mut std::ffi::c_void, w: usize, h: usize, fill: u8) -> Option<Vec<u8>> {
    let hdc_mem = CreateCompatibleDC(hdc_ref);
    if hdc_mem.is_null() {
        return None;
    }
    let mut bi: BITMAPINFO = std::mem::zeroed();
    bi.bmiHeader = BITMAPINFOHEADER {
        biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
        biWidth: w as i32,
        biHeight: -(h as i32),
        biPlanes: 1,
        biBitCount: 32,
        biCompression: BI_RGB,
        biSizeImage: 0,
        biXPelsPerMeter: 0,
        biYPelsPerMeter: 0,
        biClrUsed: 0,
        biClrImportant: 0,
    };
    let mut bits_ptr: *mut std::ffi::c_void = std::ptr::null_mut();
    let h_bmp = CreateDIBSection(hdc_mem, &bi, DIB_RGB_COLORS, &mut bits_ptr, std::ptr::null_mut(), 0);
    if h_bmp.is_null() || bits_ptr.is_null() {
        DeleteDC(hdc_mem);
        return None;
    }
    let old = SelectObject(hdc_mem, h_bmp as _);
    let pix = std::slice::from_raw_parts_mut(bits_ptr as *mut u8, w * h * 4);
    pix.fill(fill);
    let ok = DrawIconEx(hdc_mem, 0, 0, h_cursor, w as i32, h as i32, 0, std::ptr::null_mut(), DI_NORMAL);
    let out = if ok != 0 {
        GdiFlush();
        Some(pix.to_vec())
    } else {
        None
    };
    SelectObject(hdc_mem, old);
    DeleteObject(h_bmp as _);
    DeleteDC(hdc_mem);
    out
}

#[cfg(windows)]
fn build_cursor_rgba(black: &[u8], white: &[u8], w: usize, h: usize) -> Option<Vec<u8>> {
    let n = w * h;
    if black.len() < n * 4 || white.len() < n * 4 {
        return None;
    }
    let mut rgba = vec![0u8; n * 4];
    let mut xor_mask = vec![false; n];
    let mut dark_mask = vec![false; n];
    let mut bright_mask = vec![false; n];
    let mut has_visible = false;
    let mut had_xor = false;
    let mut opaque_cnt = 0usize;
    let mut dark_cnt = 0usize;
    let mut bright_cnt = 0usize;

    for idx in 0..n {
        let off = idx * 4;
        let (bb, gb, rb) = (black[off] as i32, black[off + 1] as i32, black[off + 2] as i32);
        let (bw, gw, rw) = (white[off] as i32, white[off + 1] as i32, white[off + 2] as i32);
        if (rb - rw) > 16 || (gb - gw) > 16 || (bb - bw) > 16 {
            xor_mask[idx] = true;
            had_xor = true;
            has_visible = true;
            rgba[off] = 18;
            rgba[off + 1] = 22;
            rgba[off + 2] = 30;
            rgba[off + 3] = 255;
            continue;
        }
        let a = ((255 - (rw - rb)) + (255 - (gw - gb)) + (255 - (bw - bb))) / 3;
        if a <= 4 {
            continue;
        }
        let a = a.min(255);
        let rr = ((rb * 255) / a).clamp(0, 255);
        let gg = ((gb * 255) / a).clamp(0, 255);
        let bb2 = ((bb * 255) / a).clamp(0, 255);
        rgba[off] = rr as u8;
        rgba[off + 1] = gg as u8;
        rgba[off + 2] = bb2 as u8;
        rgba[off + 3] = a as u8;
        has_visible = true;
        if a >= 160 {
            opaque_cnt += 1;
            let luma = (299 * rr + 587 * gg + 114 * bb2) / 1000;
            if luma < 80 {
                dark_cnt += 1;
                dark_mask[idx] = true;
            } else if luma >= 180 {
                bright_cnt += 1;
                bright_mask[idx] = true;
            }
        }
    }
    if !has_visible {
        return None;
    }

    let (outline_src, halo_card, halo_diag): (Option<&[bool]>, [u8; 4], [u8; 4]) = if had_xor {
        (Some(&xor_mask), [255, 255, 255, 245], [255, 255, 255, 195])
    } else if opaque_cnt > 0 && dark_cnt * 10 >= opaque_cnt * 7 && bright_cnt * 10 < opaque_cnt {
        (Some(&dark_mask), [255, 255, 255, 245], [255, 255, 255, 195])
    } else if opaque_cnt > 0 && bright_cnt * 10 >= opaque_cnt * 8 && dark_cnt * 10 < opaque_cnt {
        (Some(&bright_mask), [18, 22, 30, 225], [18, 22, 30, 170])
    } else {
        (None, [0, 0, 0, 0], [0, 0, 0, 0])
    };

    if let Some(src_mask) = outline_src {
        let has_src = |px: isize, py: isize| -> bool {
            if px < 0 || py < 0 || px >= w as isize || py >= h as isize {
                return false;
            }
            src_mask[(py as usize) * w + (px as usize)]
        };
        for y in 0..h {
            for x in 0..w {
                let off = (y * w + x) * 4;
                if rgba[off + 3] >= 200 {
                    continue;
                }
                let (xi, yi) = (x as isize, y as isize);
                if has_src(xi - 1, yi) || has_src(xi + 1, yi) || has_src(xi, yi - 1) || has_src(xi, yi + 1) {
                    rgba[off..off + 4].copy_from_slice(&halo_card);
                } else if has_src(xi - 1, yi - 1) || has_src(xi + 1, yi - 1) || has_src(xi - 1, yi + 1) || has_src(xi + 1, yi + 1) {
                    rgba[off..off + 4].copy_from_slice(&halo_diag);
                }
            }
        }
    }
    Some(rgba)
}

#[cfg(windows)]
fn capture_cursor_shape() -> Option<CachedCursorShape> {
    unsafe {
        let mut ci: CURSORINFO = std::mem::zeroed();
        ci.cbSize = std::mem::size_of::<CURSORINFO>() as u32;
        if GetCursorInfo(&mut ci) == 0 || (ci.flags & CURSOR_SHOWING) == 0 || ci.hCursor.is_null() {
            return None;
        }
        let handle = ci.hCursor as usize;
        let mut state = cursor_cache().lock().ok()?;
        let css = standard_cursor_css(handle);
        let is_std = !css.is_empty();
        if let Some(ref c) = state.cached {
            if c.handle == handle && (c.is_standard || c.captured_at.elapsed() < Duration::from_millis(250)) {
                return Some(c.clone());
            }
        }
        let mut ii: IconInfo = std::mem::zeroed();
        let mut hot_x = 0i32;
        let mut hot_y = 0i32;
        let mut src_w = 32usize;
        let mut src_h = 32usize;
        if GetIconInfo(ci.hCursor, &mut ii) != 0 {
            hot_x = ii.x_hotspot as i32;
            hot_y = ii.y_hotspot as i32;
            (src_w, src_h) = cursor_bitmap_size(&ii);
            if !ii.hbm_mask.is_null() {
                DeleteObject(ii.hbm_mask as _);
            }
            if !ii.hbm_color.is_null() {
                DeleteObject(ii.hbm_color as _);
            }
        }
        let (cw, ch, hx, hy) = scale_cursor_dims(src_w, src_h, hot_x, hot_y);
        let hdc = GetDC(std::ptr::null_mut());
        if hdc.is_null() {
            return None;
        }
        let black = render_icon_dib(hdc, ci.hCursor, cw, ch, 0x00);
        let white = render_icon_dib(hdc, ci.hCursor, cw, ch, 0xFF);
        ReleaseDC(std::ptr::null_mut(), hdc);
        let (black, white) = (black?, white?);
        let rgba = build_cursor_rgba(&black, &white, cw, ch)?;

        let mut png_bytes = Vec::new();
        {
            let mut enc = png::Encoder::new(&mut png_bytes, cw as u32, ch as u32);
            enc.set_color(png::ColorType::Rgba);
            enc.set_depth(png::BitDepth::Eight);
            enc.set_compression(png::Compression::Fast);
            let mut wtr = enc.write_header().ok()?;
            wtr.write_image_data(&rgba).ok()?;
        }
        let png_hash = fnv1a64(&png_bytes);
        let now = Instant::now();
        if let Some(ref mut c) = state.cached {
            if c.handle == handle && c.png_hash == png_hash && c.w == cw && c.h == ch && c.hot_x == hx && c.hot_y == hy {
                c.captured_at = now;
                return Some(c.clone());
            }
        }
        state.seq = state.seq.wrapping_add(1).max(1);
        let shape = CachedCursorShape {
            id: state.seq,
            handle,
            w: cw,
            h: ch,
            hot_x: hx,
            hot_y: hy,
            src_w,
            src_h,
            css,
            png_b64: B64.encode(&png_bytes),
            rgba,
            png_hash,
            captured_at: now,
            is_standard: is_std,
        };
        state.cached = Some(shape.clone());
        Some(shape)
    }
}

#[cfg(windows)]
fn blend_cursor_onto_bgra(
    bgra: &mut [u8],
    out_w: usize,
    out_h: usize,
    src_left: i32,
    src_top: i32,
    src_w: i32,
    src_h: i32,
) {
    unsafe {
        let mut ci: CURSORINFO = std::mem::zeroed();
        ci.cbSize = std::mem::size_of::<CURSORINFO>() as u32;
        if GetCursorInfo(&mut ci) == 0 || (ci.flags & CURSOR_SHOWING) == 0 || ci.hCursor.is_null() {
            return;
        }
        let px = ci.ptScreenPos.x;
        let py = ci.ptScreenPos.y;
        if px < src_left - 64 || px > src_left + src_w + 64 || py < src_top - 64 || py > src_top + src_h + 64 {
            return;
        }
        let Some(shape) = capture_cursor_shape() else {
            return;
        };
        if shape.w == 0 || shape.h == 0 || bgra.len() < out_w * out_h * 4 {
            return;
        }
        let scale_x = out_w as f64 / src_w.max(1) as f64;
        let scale_y = out_h as f64 / src_h.max(1) as f64;
        let cw = ((shape.src_w.max(shape.w) as f64 * scale_x).round() as usize).max(16);
        let ch = ((shape.src_h.max(shape.h) as f64 * scale_y).round() as usize).max(16);
        let hx_scaled = (shape.hot_x * cw as i32 + (shape.w as i32) / 2) / shape.w as i32;
        let hy_scaled = (shape.hot_y * ch as i32 + (shape.h as i32) / 2) / shape.h as i32;
        let draw_x = ((px - src_left) as f64 * scale_x).round() as i32 - hx_scaled;
        let draw_y = ((py - src_top) as f64 * scale_y).round() as i32 - hy_scaled;

        for dy in 0..ch {
            let ty = draw_y + dy as i32;
            if ty < 0 || ty >= out_h as i32 {
                continue;
            }
            let sy = (dy * shape.h) / ch;
            let row_off = (ty as usize) * out_w * 4;
            for dx in 0..cw {
                let tx = draw_x + dx as i32;
                if tx < 0 || tx >= out_w as i32 {
                    continue;
                }
                let sx = (dx * shape.w) / cw;
                let s_off = (sy * shape.w + sx) * 4;
                let a = shape.rgba[s_off + 3] as u32;
                if a == 0 {
                    continue;
                }
                let d_off = row_off + (tx as usize) * 4;
                let (sr, sg, sb) = (shape.rgba[s_off] as u32, shape.rgba[s_off + 1] as u32, shape.rgba[s_off + 2] as u32);
                if a == 255 {
                    bgra[d_off] = sb as u8;
                    bgra[d_off + 1] = sg as u8;
                    bgra[d_off + 2] = sr as u8;
                    bgra[d_off + 3] = 255;
                } else {
                    let inv = 255 - a;
                    bgra[d_off] = ((bgra[d_off] as u32 * inv + sb * a + 127) / 255) as u8;
                    bgra[d_off + 1] = ((bgra[d_off + 1] as u32 * inv + sg * a + 127) / 255) as u8;
                    bgra[d_off + 2] = ((bgra[d_off + 2] as u32 * inv + sr * a + 127) / 255) as u8;
                    bgra[d_off + 3] = 255;
                }
            }
        }
    }
}

#[cfg(windows)]
pub fn init_platform() {
    unsafe {
        let _ = SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
        // Request 1ms Windows multimedia timer resolution + high process priority so
        // 60fps DXGI frame pacing and mouse/keyboard injection are never starved.
        let _ = timeBeginPeriod(1);
        let _ = SetPriorityClass(GetCurrentProcess(), HIGH_PRIORITY_CLASS);
    }
    let _ = list_displays_fresh();
}

#[cfg(not(windows))]
pub fn init_platform() {}

#[cfg(windows)]
fn wide_to_string(buf: &[u16]) -> String {
    let end = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
    String::from_utf16_lossy(&buf[..end])
}

#[cfg(windows)]
fn enumerate_display_modes(dev_name: &str) -> Vec<DisplayModeOption> {
    let wide: Vec<u16> = dev_name.encode_utf16().chain(std::iter::once(0)).collect();
    let mut best: BTreeMap<(i32, i32), i32> = BTreeMap::new();
    unsafe {
        for idx in 0..512u32 {
            let mut dm: DEVMODEW = std::mem::zeroed();
            dm.dmSize = std::mem::size_of::<DEVMODEW>() as u16;
            if EnumDisplaySettingsW(wide.as_ptr(), idx, &mut dm) == 0 {
                break;
            }
            if dm.dmBitsPerPel != 0 && dm.dmBitsPerPel < 32 {
                continue;
            }
            if dm.dmPelsWidth < 1024 || dm.dmPelsHeight < 720 {
                continue;
            }
            let key = (dm.dmPelsWidth as i32, dm.dmPelsHeight as i32);
            let freq = dm.dmDisplayFrequency as i32;
            best.entry(key)
                .and_modify(|f| {
                    if freq > *f {
                        *f = freq;
                    }
                })
                .or_insert(freq);
        }
    }
    let mut out: Vec<DisplayModeOption> = best
        .into_iter()
        .map(|((width, height), freq)| DisplayModeOption { width, height, freq })
        .collect();
    out.sort_by(|a, b| {
        let area_a = (a.width as i64) * (a.height as i64);
        let area_b = (b.width as i64) * (b.height as i64);
        area_b
            .cmp(&area_a)
            .then_with(|| b.width.cmp(&a.width))
            .then_with(|| b.freq.cmp(&a.freq))
    });
    out.truncate(16);
    out
}

#[cfg(windows)]
unsafe extern "system" fn monitor_enum_cb(
    hmon: HMONITOR,
    _hdc: HDC,
    _rect: *mut RECT,
    lparam: LPARAM,
) -> BOOL {
    let list = &mut *(lparam as *mut Vec<DisplayInfo>);
    let mut info: MONITORINFOEXW = std::mem::zeroed();
    info.monitorInfo.cbSize = std::mem::size_of::<MONITORINFOEXW>() as u32;
    if GetMonitorInfoW(hmon, &mut info.monitorInfo) != 0 {
        let name = wide_to_string(&info.szDevice);
        let r = info.monitorInfo.rcMonitor;
        let primary = (info.monitorInfo.dwFlags & MONITORINFOF_PRIMARY) != 0;
        let modes = enumerate_display_modes(&name);
        list.push(DisplayInfo {
            id: list.len() as i32,
            name,
            left: r.left,
            top: r.top,
            width: (r.right - r.left).max(1),
            height: (r.bottom - r.top).max(1),
            primary,
            modes,
        });
    }
    1
}

#[cfg(windows)]
pub fn list_displays_fresh() -> Result<Vec<DisplayInfo>, String> {
    let mut list: Vec<DisplayInfo> = Vec::new();
    unsafe {
        EnumDisplayMonitors(
            std::ptr::null_mut(),
            std::ptr::null(),
            Some(monitor_enum_cb),
            &mut list as *mut _ as LPARAM,
        );
    }
    if list.is_empty() {
        return Err("no active displays found".into());
    }
    if let Ok(mut guard) = displays_cache().lock() {
        *guard = (list.clone(), Some(std::time::Instant::now()));
    }
    Ok(list)
}

#[cfg(not(windows))]
pub fn list_displays_fresh() -> Result<Vec<DisplayInfo>, String> {
    Ok(Vec::new())
}

pub fn list_displays_cached() -> Vec<DisplayInfo> {
    if let Ok(guard) = displays_cache().lock() {
        if !guard.0.is_empty()
            && guard.1.map(|t| t.elapsed() < std::time::Duration::from_secs(2)).unwrap_or(false)
        {
            return guard.0.clone();
        }
    }
    list_displays_fresh().unwrap_or_default()
}

#[cfg(windows)]
pub fn set_display_mode(display_id: i32, width: i32, height: i32) -> Result<DisplayInfo, String> {
    let displays = list_displays_fresh()?;
    let disp = displays
        .iter()
        .find(|d| d.id == display_id)
        .or_else(|| displays.first())
        .ok_or("display not found")?;
    let wide: Vec<u16> = disp.name.encode_utf16().chain(std::iter::once(0)).collect();

    unsafe {
        let mut cur: DEVMODEW = std::mem::zeroed();
        cur.dmSize = std::mem::size_of::<DEVMODEW>() as u16;
        if EnumDisplaySettingsW(wide.as_ptr(), ENUM_CURRENT_SETTINGS, &mut cur) != 0 {
            if let Ok(mut s) = saved_modes().lock() {
                if !s.iter().any(|(name, ..)| name == &disp.name) {
                    s.push((
                        disp.name.clone(),
                        cur.dmPelsWidth as i32,
                        cur.dmPelsHeight as i32,
                        cur.dmDisplayFrequency as i32,
                    ));
                }
            }
        }
        let mut target: DEVMODEW = std::mem::zeroed();
        target.dmSize = std::mem::size_of::<DEVMODEW>() as u16;
        target.dmPelsWidth = width as u32;
        target.dmPelsHeight = height as u32;
        target.dmBitsPerPel = 32;
        target.dmFields = DM_PELSWIDTH | DM_PELSHEIGHT | DM_BITSPERPEL;
        if let Some(best_mode) = disp.modes.iter().find(|m| m.width == width && m.height == height) {
            if best_mode.freq > 0 {
                target.dmDisplayFrequency = best_mode.freq as u32;
                target.dmFields |= DM_DISPLAYFREQUENCY;
            }
        }
        let rc = ChangeDisplaySettingsExW(
            wide.as_ptr(),
            &target,
            std::ptr::null_mut(),
            CDS_FULLSCREEN,
            std::ptr::null(),
        );
        if rc != 0 {
            return Err(format!("ChangeDisplaySettingsExW failed (code {rc})"));
        }
    }
    let updated = list_displays_fresh()?;
    updated
        .into_iter()
        .find(|d| d.id == display_id)
        .ok_or_else(|| "display missing after mode change".into())
}

#[cfg(windows)]
pub fn restore_all_display_modes() {
    let entries: Vec<(String, i32, i32, i32)> = saved_modes()
        .lock()
        .map(|mut g| g.drain(..).collect())
        .unwrap_or_default();
    for (name, w, h, freq) in entries {
        let wide: Vec<u16> = name.encode_utf16().chain(std::iter::once(0)).collect();
        unsafe {
            let mut dm: DEVMODEW = std::mem::zeroed();
            dm.dmSize = std::mem::size_of::<DEVMODEW>() as u16;
            dm.dmPelsWidth = w as u32;
            dm.dmPelsHeight = h as u32;
            dm.dmBitsPerPel = 32;
            dm.dmFields = DM_PELSWIDTH | DM_PELSHEIGHT | DM_BITSPERPEL;
            if freq > 0 {
                dm.dmDisplayFrequency = freq as u32;
                dm.dmFields |= DM_DISPLAYFREQUENCY;
            }
            ChangeDisplaySettingsExW(
                wide.as_ptr(),
                &dm,
                std::ptr::null_mut(),
                CDS_FULLSCREEN,
                std::ptr::null(),
            );
        }
    }
}

#[cfg(not(windows))]
pub fn set_display_mode(_id: i32, _w: i32, _h: i32) -> Result<DisplayInfo, String> {
    Err("unsupported platform".into())
}
#[cfg(not(windows))]
pub fn restore_all_display_modes() {}

// --- Single-window enumeration (OpenUU-style remote window picker) ---

#[cfg(windows)]
fn process_basename(pid: u32) -> String {
    if pid == 0 {
        return String::new();
    }
    unsafe {
        let h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if h.is_null() {
            return String::new();
        }
        let mut buf = [0u16; 260];
        let mut len = buf.len() as u32;
        let ok = QueryFullProcessImageNameW(h, 0, buf.as_mut_ptr(), &mut len);
        windows_sys::Win32::Foundation::CloseHandle(h);
        if ok == 0 || len == 0 {
            return String::new();
        }
        let full = String::from_utf16_lossy(&buf[..len as usize]);
        full.rsplit('\\').next().unwrap_or(&full).to_string()
    }
}

#[cfg(windows)]
unsafe extern "system" fn enum_windows_cb(hwnd: HWND, lparam: LPARAM) -> BOOL {
    if IsWindowVisible(hwnd) == 0 || IsIconic(hwnd) != 0 {
        return 1;
    }
    let title_len = GetWindowTextLengthW(hwnd);
    if title_len <= 0 {
        return 1;
    }
    let mut r: RECT = std::mem::zeroed();
    if GetWindowRect(hwnd, &mut r) == 0 {
        return 1;
    }
    let w = r.right - r.left;
    let h = r.bottom - r.top;
    if w < 120 || h < 80 {
        return 1;
    }
    let mut tbuf = vec![0u16; (title_len + 1) as usize];
    let copied = GetWindowTextW(hwnd, tbuf.as_mut_ptr(), title_len + 1);
    if copied <= 0 {
        return 1;
    }
    let title = String::from_utf16_lossy(&tbuf[..copied as usize]).trim().to_string();
    if title.is_empty() || title == "Program Manager" {
        return 1;
    }
    let mut pid: u32 = 0;
    GetWindowThreadProcessId(hwnd, &mut pid);
    let process_name = process_basename(pid);
    let list = &mut *(lparam as *mut Vec<WindowInfo>);
    list.push(WindowInfo {
        id: hwnd as usize as u64,
        title,
        process_name,
        pid,
        left: r.left,
        top: r.top,
        width: w,
        height: h,
    });
    1
}

#[cfg(windows)]
pub fn list_windows() -> Vec<WindowInfo> {
    let mut list: Vec<WindowInfo> = Vec::new();
    unsafe {
        EnumWindows(Some(enum_windows_cb), &mut list as *mut _ as LPARAM);
    }
    list
}

#[cfg(not(windows))]
pub fn list_windows() -> Vec<WindowInfo> {
    Vec::new()
}

#[cfg(windows)]
pub fn get_window_rect(window_id: u64) -> Option<(i32, i32, i32, i32)> {
    if window_id == 0 {
        return None;
    }
    let hwnd = window_id as usize as HWND;
    unsafe {
        let mut r: RECT = std::mem::zeroed();
        if GetWindowRect(hwnd, &mut r) == 0 {
            return None;
        }
        Some((r.left, r.top, (r.right - r.left).max(0), (r.bottom - r.top).max(0)))
    }
}

#[cfg(not(windows))]
pub fn get_window_rect(_window_id: u64) -> Option<(i32, i32, i32, i32)> {
    None
}

// --- Screen & Window Capture ---

pub struct CaptureOutput {
    pub meta: serde_json::Value,
    pub jpeg: Vec<u8>,
}

#[cfg(windows)]
fn read_cursor(left: i32, top: i32, width: i32, height: i32) -> (f64, f64, bool) {
    unsafe {
        let mut pt = std::mem::zeroed();
        let mut visible = true;
        let mut ci: CURSORINFO = std::mem::zeroed();
        ci.cbSize = std::mem::size_of::<CURSORINFO>() as u32;
        if GetCursorInfo(&mut ci) != 0 {
            visible = (ci.flags & CURSOR_SHOWING) != 0;
            pt = ci.ptScreenPos;
        } else {
            let _ = GetCursorPos(&mut pt);
        }
        let cx = ((pt.x - left) as f64 / width.max(1) as f64).clamp(0.0, 1.0);
        let cy = ((pt.y - top) as f64 / height.max(1) as f64).clamp(0.0, 1.0);
        (cx, cy, visible)
    }
}

#[cfg(windows)]
pub fn capture_bgra(
    src_left: i32,
    src_top: i32,
    src_w: i32,
    src_h: i32,
    out_w: i32,
    out_h: i32,
    window_id: u64,
) -> Result<Vec<u8>, String> {
    unsafe {
        let screen_dc = GetDC(std::ptr::null_mut());
        if screen_dc.is_null() {
            return Err("GetDC failed".into());
        }
        let mem_dc = CreateCompatibleDC(screen_dc);
        if mem_dc.is_null() {
            ReleaseDC(std::ptr::null_mut(), screen_dc);
            return Err("CreateCompatibleDC failed".into());
        }

        let mut captured_window = false;
        let (cap_dc, cap_bmp, cap_old, cap_w, cap_h) = if window_id != 0 {
            let hwnd = window_id as usize as HWND;
            let wdc = CreateCompatibleDC(screen_dc);
            if wdc.is_null() {
                (std::ptr::null_mut(), std::ptr::null_mut(), std::ptr::null_mut(), src_w, src_h)
            } else {
                let wbmp = CreateCompatibleBitmap(screen_dc, src_w, src_h);
                if wbmp.is_null() {
                    DeleteDC(wdc);
                    (std::ptr::null_mut(), std::ptr::null_mut(), std::ptr::null_mut(), src_w, src_h)
                } else {
                    let old = SelectObject(wdc, wbmp);
                    let ok = PrintWindow(hwnd, wdc, PW_RENDERFULLCONTENT);
                    if ok != 0 {
                        captured_window = true;
                        (wdc, wbmp, old, src_w, src_h)
                    } else {
                        SelectObject(wdc, old);
                        DeleteObject(wbmp);
                        DeleteDC(wdc);
                        (std::ptr::null_mut(), std::ptr::null_mut(), std::ptr::null_mut(), src_w, src_h)
                    }
                }
            }
        } else {
            (std::ptr::null_mut(), std::ptr::null_mut(), std::ptr::null_mut(), src_w, src_h)
        };

        let dst_bmp = CreateCompatibleBitmap(screen_dc, out_w, out_h);
        if dst_bmp.is_null() {
            if !cap_bmp.is_null() {
                SelectObject(cap_dc, cap_old);
                DeleteObject(cap_bmp);
                DeleteDC(cap_dc);
            }
            DeleteDC(mem_dc);
            ReleaseDC(std::ptr::null_mut(), screen_dc);
            return Err("CreateCompatibleBitmap failed".into());
        }
        let old_dst = SelectObject(mem_dc, dst_bmp);

        let src_dc_use = if captured_window { cap_dc } else { screen_dc };
        let (sx, sy) = if captured_window { (0, 0) } else { (src_left, src_top) };

        let ok = if out_w == cap_w && out_h == cap_h {
            BitBlt(mem_dc, 0, 0, out_w, out_h, src_dc_use, sx, sy, SRCCOPY | CAPTUREBLT)
        } else {
            SetStretchBltMode(mem_dc, HALFTONE);
            SetBrushOrgEx(mem_dc, 0, 0, std::ptr::null_mut());
            StretchBlt(
                mem_dc,
                0,
                0,
                out_w,
                out_h,
                src_dc_use,
                sx,
                sy,
                cap_w,
                cap_h,
                SRCCOPY | CAPTUREBLT,
            )
        };

        let mut bi: BITMAPINFO = std::mem::zeroed();
        bi.bmiHeader = BITMAPINFOHEADER {
            biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: out_w,
            biHeight: -out_h, // top-down
            biPlanes: 1,
            biBitCount: 32,
            biCompression: BI_RGB,
            biSizeImage: 0,
            biXPelsPerMeter: 0,
            biYPelsPerMeter: 0,
            biClrUsed: 0,
            biClrImportant: 0,
        };

        let mut bgra = vec![0u8; (out_w as usize) * (out_h as usize) * 4];
        let lines = if ok != 0 {
            GetDIBits(
                mem_dc,
                dst_bmp,
                0,
                out_h as u32,
                bgra.as_mut_ptr() as *mut _,
                &mut bi,
                DIB_RGB_COLORS,
            )
        } else {
            0
        };

        SelectObject(mem_dc, old_dst);
        DeleteObject(dst_bmp);
        if !cap_bmp.is_null() {
            SelectObject(cap_dc, cap_old);
            DeleteObject(cap_bmp);
            DeleteDC(cap_dc);
        }
        DeleteDC(mem_dc);
        ReleaseDC(std::ptr::null_mut(), screen_dc);

        if ok == 0 || lines == 0 {
            return Err("screen capture BitBlt/GetDIBits failed".into());
        }
        Ok(bgra)
    }
}

fn encode_jpeg(bgra: &[u8], w: u16, h: u16, quality: u8) -> Result<Vec<u8>, String> {
    let mut out = Vec::with_capacity((w as usize) * (h as usize) / 4);
    let enc = Encoder::new(&mut out, quality);
    // Zero-copy BGRA -> JPEG path (eliminates intermediate RGB buffer allocation).
    enc.encode(bgra, w, h, ColorType::Bgra)
        .map_err(|e| format!("jpeg encode failed: {e}"))?;
    Ok(out)
}

fn encode_png_lossless(bgra: &[u8], w: u32, h: u32) -> Result<Vec<u8>, String> {
    let px_count = (w as usize) * (h as usize);
    let mut rgb = Vec::with_capacity(px_count * 3);
    for chunk in bgra.as_chunks::<4>().0.iter().take(px_count) {
        rgb.push(chunk[2]);
        rgb.push(chunk[1]);
        rgb.push(chunk[0]);
    }
    let mut out = Vec::with_capacity(px_count / 2);
    {
        let mut encoder = png::Encoder::new(&mut out, w, h);
        encoder.set_color(png::ColorType::Rgb);
        encoder.set_depth(png::BitDepth::Eight);
        encoder.set_compression(png::Compression::Fast);
        let mut writer = encoder
            .write_header()
            .map_err(|e| format!("png header failed: {e}"))?;
        writer
            .write_image_data(&rgb)
            .map_err(|e| format!("png encode failed: {e}"))?;
    }
    Ok(out)
}

fn crop_bgra_roi(
    bgra: &[u8],
    out_w: i32,
    out_h: i32,
    roi_x: f64,
    roi_y: f64,
    roi_w: f64,
    roi_h: f64,
) -> Option<(Vec<u8>, i32, i32, serde_json::Value)> {
    if roi_w <= 0.01 || roi_h <= 0.01 || out_w < 64 || out_h < 64 {
        return None;
    }
    let mut cx = (roi_x * out_w as f64).floor() as i32;
    let mut cy = (roi_y * out_h as f64).floor() as i32;
    let mut cw = ((roi_w * out_w as f64).round() as i32) & !1;
    let mut ch = ((roi_h * out_h as f64).round() as i32) & !1;
    if cx < 0 { cx = 0; }
    if cy < 0 { cy = 0; }
    if cw < 64 { cw = 64.min(out_w & !1); }
    if ch < 64 { ch = 64.min(out_h & !1); }
    if cx + cw > out_w { cx = (out_w - cw).max(0); }
    if cy + ch > out_h { cy = (out_h - ch).max(0); }
    if cw >= out_w && ch >= out_h {
        return None;
    }
    let row_bytes = (cw as usize) * 4;
    let src_stride = (out_w as usize) * 4;
    let mut cropped = vec![0u8; row_bytes * (ch as usize)];
    for y in 0..ch as usize {
        let s_off = (cy as usize + y) * src_stride + (cx as usize) * 4;
        let d_off = y * row_bytes;
        cropped[d_off..d_off + row_bytes].copy_from_slice(&bgra[s_off..s_off + row_bytes]);
    }
    let roi_json = serde_json::json!({
        "x": cx as f64 / out_w as f64,
        "y": cy as f64 / out_h as f64,
        "w": cw as f64 / out_w as f64,
        "h": ch as f64 / out_h as f64,
    });
    Some((cropped, cw, ch, roi_json))
}

fn pace_slot(pace_ms: i32) {
    static LAST_SLOT: OnceLock<Mutex<Option<std::time::Instant>>> = OnceLock::new();
    let slot_ms = pace_ms.clamp(0, 100) as u64;
    if slot_ms == 0 {
        return;
    }
    let lock = LAST_SLOT.get_or_init(|| Mutex::new(None));
    let sleep_dur = if let Ok(mut g) = lock.lock() {
        let now = std::time::Instant::now();
        let target = std::time::Duration::from_millis(slot_ms);
        match *g {
            Some(prev) => {
                let elapsed = now.saturating_duration_since(prev);
                if elapsed < target {
                    *g = Some(prev + target);
                    Some(target - elapsed)
                } else {
                    *g = Some(now);
                    None
                }
            }
            None => {
                *g = Some(now);
                None
            }
        }
    } else {
        None
    };
    if let Some(d) = sleep_dur {
        std::thread::sleep(d);
    }
}

#[cfg(windows)]
pub fn capture_display(req: &CaptureReq) -> Result<CaptureOutput, String> {
    sync_capture_input_desktop();
    if !req.single_frame && !req.force_key && !req.refine_lossless && req.pace_ms > 0 {
        pace_slot(req.pace_ms);
    }
    let (src_left, src_top, src_w, src_h, disp_id) = if req.window_id != 0 {
        let (l, t, w, h) = get_window_rect(req.window_id).ok_or("target window closed")?;
        if w < 16 || h < 16 {
            return Err("target window minimized".into());
        }
        (l, t, w, h, req.display_id)
    } else {
        let displays = list_displays_cached();
        let disp = displays
            .iter()
            .find(|d| d.id == req.display_id)
            .or_else(|| displays.first())
            .ok_or("no display available")?;
        (disp.left, disp.top, disp.width, disp.height, disp.id)
    };

    let scale = if req.scale > 0.05 && req.scale <= 1.0 {
        req.scale
    } else {
        1.0
    };
    let mut out_w = ((src_w as f64) * scale).round() as i32;
    let mut out_h = ((src_h as f64) * scale).round() as i32;
    if req.max_width > 0 && out_w > req.max_width {
        let ratio = req.max_width as f64 / out_w as f64;
        out_w = req.max_width;
        out_h = ((out_h as f64) * ratio).round() as i32;
    }
    out_w = (out_w.max(64)) & !1;
    out_h = (out_h.max(64)) & !1;

    let process_bgra = |bgra: &mut [u8], capture_backend: &str, dxgi_changed: bool| -> Result<CaptureOutput, String> {
        if !req.separate_cursor && req.window_id == 0 {
            blend_cursor_onto_bgra(bgra, out_w as usize, out_h as usize, src_left, src_top, src_w, src_h);
        }
        let hash = fast_frame_hash_hex(bgra, out_w as usize, out_h as usize);
        let (cursor_x, cursor_y, cursor_visible) = read_cursor(src_left, src_top, src_w, src_h);
        let cursor_shape_json = if req.separate_cursor {
            capture_cursor_shape().and_then(|shape| {
                if shape.id == req.cursor_shape_id {
                    None
                } else {
                    let mut obj = serde_json::json!({
                        "id": shape.id,
                        "w": shape.w,
                        "h": shape.h,
                        "hx": shape.hot_x,
                        "hy": shape.hot_y,
                        "png": shape.png_b64,
                    });
                    if !shape.css.is_empty() {
                        obj["css"] = serde_json::json!(shape.css);
                    }
                    Some(obj)
                }
            })
        } else {
            None
        };

        // Idle static sharpness refinement: emit one lossless PNG (full 4:4:4 RGB)
        // when the desktop rests without disturbing the active video encoder.
        if req.refine_lossless {
            let cropped = crop_bgra_roi(bgra, out_w, out_h, req.roi_x, req.roi_y, req.roi_w, req.roi_h);
            let (enc_buf, enc_w, enc_h, roi_meta) = match cropped.as_ref() {
                Some((buf, cw, ch, roi_json)) => (buf.as_slice(), *cw, *ch, Some(roi_json.clone())),
                None => (&*bgra, out_w, out_h, None),
            };
            let (bytes, fmt) = match encode_png_lossless(enc_buf, enc_w as u32, enc_h as u32) {
                Ok(png_bytes) if png_bytes.len() <= 900_000 => (png_bytes, "png"),
                _ => (encode_jpeg(enc_buf, enc_w as u16, enc_h as u16, 92)?, "jpeg"),
            };
            let mut meta = serde_json::json!({
                "reqId": req.req_id,
                "sessionId": req.session_id,
                "displayId": disp_id,
                "windowId": req.window_id,
                "width": enc_w,
                "height": enc_h,
                "nativeWidth": src_w,
                "nativeHeight": src_h,
                "hash": hash,
                "unchanged": false,
                "dirty": false,
                "refine": true,
                "format": fmt,
                "seq": req.seq,
                "cursorX": cursor_x,
                "cursorY": cursor_y,
                "cursorVisible": cursor_visible,
                "backend": capture_backend,
                "engine": "rust",
            });
            if let Some(cs) = cursor_shape_json {
                meta["cursorShape"] = cs;
            }
            if let Some(roi) = roi_meta {
                meta["roi"] = roi;
                meta["fullWidth"] = serde_json::json!(out_w);
                meta["fullHeight"] = serde_json::json!(out_h);
            }
            return Ok(CaptureOutput { meta, jpeg: bytes });
        }

        // If video streaming is active on this request, push raw BGRA into hardware encoder.
        if req.video {
            let codec = if req.video_codec.is_empty() { "h264" } else { req.video_codec.as_str() };
            let fps = if req.fps > 0 { req.fps } else { 30 };
            let q = if req.quality > 0 { req.quality } else { 80 };
            let cropped = crop_bgra_roi(bgra, out_w, out_h, req.roi_x, req.roi_y, req.roi_w, req.roi_h);
            let (vid_buf, vid_w, vid_h, roi_meta) = match cropped.as_ref() {
                Some((buf, cw, ch, roi_json)) => (buf.as_slice(), *cw, *ch, Some(roi_json.clone())),
                None => (&*bgra, out_w, out_h, None),
            };
            crate::video::set_video_roi(roi_meta.as_ref().map(|r| crate::video::VideoRoiMeta {
                roi: r.clone(),
                full_width: out_w,
                full_height: out_h,
            }));
            if let Ok((_enc_name, restarted)) = crate::video::start_video_encoder_if_needed(
                crate::video::VideoStartConfig {
                    width: vid_w as usize,
                    height: vid_h as usize,
                    fps,
                    quality: q,
                    codec,
                    target_kbps: req.target_kbps,
                    chroma444: req.chroma444,
                    force_key: req.force_key,
                },
            ) {
                let unchanged = !restarted
                    && !req.force_key
                    && !dxgi_changed
                    && !req.last_hash.is_empty()
                    && hash == req.last_hash;
                let push_ok = if !unchanged {
                    crate::video::push_video_bgra(vid_buf).is_ok()
                } else {
                    true
                };
                if push_ok {
                    let mut meta = serde_json::json!({
                        "reqId": req.req_id,
                        "sessionId": req.session_id,
                        "displayId": disp_id,
                        "windowId": req.window_id,
                        "width": vid_w,
                        "height": vid_h,
                        "nativeWidth": src_w,
                        "nativeHeight": src_h,
                        "codec": codec,
                        "hash": hash,
                        "unchanged": unchanged,
                        "seq": req.seq,
                        "cursorX": cursor_x,
                        "cursorY": cursor_y,
                        "cursorVisible": cursor_visible,
                        "backend": capture_backend,
                        "video": true,
                        "engine": "rust",
                    });
                    if let Some(cs) = cursor_shape_json {
                        meta["cursorShape"] = cs;
                    }
                    if let Some(roi) = roi_meta {
                        meta["roi"] = roi;
                        meta["fullWidth"] = serde_json::json!(out_w);
                        meta["fullHeight"] = serde_json::json!(out_h);
                    }
                    return Ok(CaptureOutput { meta, jpeg: Vec::new() });
                }
                // Dead encoder / BrokenPipe: fall through cleanly to JPEG frame so screen never stalls.
            }
        }

        // Static-frame zero-encode skip for JPEG mode.
        if !req.force_key && !dxgi_changed && !req.last_hash.is_empty() && hash == req.last_hash {
            let mut meta = serde_json::json!({
                "reqId": req.req_id,
                "sessionId": req.session_id,
                "displayId": disp_id,
                "windowId": req.window_id,
                "width": out_w,
                "height": out_h,
                "nativeWidth": src_w,
                "nativeHeight": src_h,
                "hash": hash,
                "unchanged": true,
                "seq": req.seq,
                "cursorX": cursor_x,
                "cursorY": cursor_y,
                "cursorVisible": cursor_visible,
                "backend": capture_backend,
                "engine": "rust",
            });
            if let Some(cs) = cursor_shape_json {
                meta["cursorShape"] = cs;
            }
            return Ok(CaptureOutput { meta, jpeg: Vec::new() });
        }

        let cropped = crop_bgra_roi(bgra, out_w, out_h, req.roi_x, req.roi_y, req.roi_w, req.roi_h);
        let (enc_buf, enc_w, enc_h, roi_meta) = match cropped.as_ref() {
            Some((buf, cw, ch, roi_json)) => (buf.as_slice(), *cw, *ch, Some(roi_json.clone())),
            None => (&*bgra, out_w, out_h, None),
        };
        let q = req.quality.clamp(30, 98) as u8;
        let jpeg = encode_jpeg(enc_buf, enc_w as u16, enc_h as u16, q)?;
        let mut meta = serde_json::json!({
            "reqId": req.req_id,
            "sessionId": req.session_id,
            "displayId": disp_id,
            "windowId": req.window_id,
            "width": enc_w,
            "height": enc_h,
            "nativeWidth": src_w,
            "nativeHeight": src_h,
            "hash": hash,
            "unchanged": false,
            "dirty": false,
            "format": "jpeg",
            "seq": req.seq,
            "cursorX": cursor_x,
            "cursorY": cursor_y,
            "cursorVisible": cursor_visible,
            "backend": capture_backend,
            "engine": "rust",
        });
        if let Some(cs) = cursor_shape_json {
            meta["cursorShape"] = cs;
        }
        if let Some(roi) = roi_meta {
            meta["roi"] = roi;
            meta["fullWidth"] = serde_json::json!(out_w);
            meta["fullHeight"] = serde_json::json!(out_h);
        }
        Ok(CaptureOutput { meta, jpeg })
    };

    if req.window_id == 0 {
        let displays = list_displays_cached();
        if let Some(disp) = displays.iter().find(|d| d.id == disp_id).or_else(|| displays.first()) {
            static DXGI_SCRATCH: OnceLock<Mutex<Vec<u8>>> = OnceLock::new();
            let scratch_lock = DXGI_SCRATCH.get_or_init(|| Mutex::new(Vec::new()));
            if let Ok(mut scratch) = scratch_lock.lock() {
                if let Ok(changed) = crate::dxgi::capture_dxgi_into(disp, out_w, out_h, &mut scratch) {
                    return process_bgra(&mut scratch, "dxgi", changed);
                }
            }
        }
        let mut bgra = capture_bgra(src_left, src_top, src_w, src_h, out_w, out_h, 0)?;
        return process_bgra(&mut bgra, "gdi", false);
    }

    let mut bgra = capture_bgra(src_left, src_top, src_w, src_h, out_w, out_h, req.window_id)?;
    process_bgra(&mut bgra, "window", false)
}

#[cfg(not(windows))]
pub fn capture_display(_req: &CaptureReq) -> Result<CaptureOutput, String> {
    Err("unsupported platform".into())
}
