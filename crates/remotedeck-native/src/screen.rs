//! Windows DPI-aware screen & single-window capture, display mode management,
//! cursor position tracking, and fast pure-Rust JPEG encoding.

use jpeg_encoder::{ColorType, Encoder};
use remotedeck_protocol::{
    fast_frame_hash_hex, CaptureReq, DisplayInfo, DisplayModeOption, WindowInfo,
};
use std::collections::BTreeMap;
use std::sync::{Mutex, OnceLock};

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
}

#[cfg(windows)]
#[link(name = "winmm")]
extern "system" {
    fn timeBeginPeriod(u_period: u32) -> u32;
}

#[cfg(windows)]
#[link(name = "kernel32")]
extern "system" {
    fn GetCurrentProcess() -> isize;
    fn SetPriorityClass(h_process: isize, dw_priority_class: u32) -> BOOL;
}

#[cfg(windows)]
const HIGH_PRIORITY_CLASS: u32 = 0x0000_0080;

#[cfg(windows)]
const CAPTUREBLT: u32 = 0x4000_0000;
#[cfg(windows)]
const PW_RENDERFULLCONTENT: u32 = 0x0000_0002;
#[cfg(windows)]
const MONITORINFOF_PRIMARY: u32 = 1;

fn displays_cache() -> &'static Mutex<(Vec<DisplayInfo>, Option<std::time::Instant>)> {
    static CACHE: OnceLock<Mutex<(Vec<DisplayInfo>, Option<std::time::Instant>)>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new((Vec::new(), None)))
}

fn saved_modes() -> &'static Mutex<Vec<(String, i32, i32, i32)>> {
    static SAVED: OnceLock<Mutex<Vec<(String, i32, i32, i32)>>> = OnceLock::new();
    SAVED.get_or_init(|| Mutex::new(Vec::new()))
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
    for chunk in bgra.chunks_exact(4).take(px_count) {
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

    let process_bgra = |bgra: &[u8], capture_backend: &str, dxgi_changed: bool| -> Result<CaptureOutput, String> {
        let hash = fast_frame_hash_hex(bgra, out_w as usize, out_h as usize);
        let (cursor_x, cursor_y, cursor_visible) = read_cursor(src_left, src_top, src_w, src_h);

        // Idle static sharpness refinement: emit one lossless PNG (full 4:4:4 RGB)
        // when the desktop rests without disturbing the active video encoder.
        if req.refine_lossless {
            let cropped = crop_bgra_roi(bgra, out_w, out_h, req.roi_x, req.roi_y, req.roi_w, req.roi_h);
            let (enc_buf, enc_w, enc_h, roi_meta) = match cropped.as_ref() {
                Some((buf, cw, ch, roi_json)) => (buf.as_slice(), *cw, *ch, Some(roi_json.clone())),
                None => (bgra, out_w, out_h, None),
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
                None => (bgra, out_w, out_h, None),
            };
            if crate::video::start_video_encoder_if_needed(
                vid_w as usize,
                vid_h as usize,
                fps,
                q,
                codec,
                req.target_kbps,
                req.chroma444,
                req.force_key,
            )
            .is_ok()
            {
                let unchanged = !req.force_key && !dxgi_changed && !req.last_hash.is_empty() && hash == req.last_hash;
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
            return Ok(CaptureOutput {
                meta: serde_json::json!({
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
                }),
                jpeg: Vec::new(),
            });
        }

        let q = req.quality.clamp(30, 98) as u8;
        let jpeg = encode_jpeg(bgra, out_w as u16, out_h as u16, q)?;
        Ok(CaptureOutput {
            meta: serde_json::json!({
                "reqId": req.req_id,
                "sessionId": req.session_id,
                "displayId": disp_id,
                "windowId": req.window_id,
                "width": out_w,
                "height": out_h,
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
            }),
            jpeg,
        })
    };

    if req.window_id == 0 {
        let displays = list_displays_cached();
        if let Some(disp) = displays.iter().find(|d| d.id == disp_id).or_else(|| displays.first()) {
            static DXGI_SCRATCH: OnceLock<Mutex<Vec<u8>>> = OnceLock::new();
            let scratch_lock = DXGI_SCRATCH.get_or_init(|| Mutex::new(Vec::new()));
            if let Ok(mut scratch) = scratch_lock.lock() {
                if let Ok(changed) = crate::dxgi::capture_dxgi_into(disp, out_w, out_h, &mut scratch) {
                    return process_bgra(&scratch, "dxgi", changed);
                }
            }
        }
        let bgra = capture_bgra(src_left, src_top, src_w, src_h, out_w, out_h, 0)?;
        return process_bgra(&bgra, "gdi", false);
    }

    let bgra = capture_bgra(src_left, src_top, src_w, src_h, out_w, out_h, req.window_id)?;
    process_bgra(&bgra, "window", false)
}

#[cfg(not(windows))]
pub fn capture_display(_req: &CaptureReq) -> Result<CaptureOutput, String> {
    Err("unsupported platform".into())
}
