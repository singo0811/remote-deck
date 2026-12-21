//! Windows SendInput mouse, keyboard, and full Unicode text injection.
//!
//! Full parity with `packages/host-agent/native/input_windows.go`:
//! - Never teleports cursor to (0, 0) when x/y are omitted (< 0)
//! - Horizontal wheel (`MOUSEEVENTF_HWHEEL`) + vertical wheel
//! - Hardware scan codes (`MapVirtualKeyW` + fallback table) & extended flags
//! - Right/left modifier canonicalization (`ShiftRight`, `ControlRight`, `AltRight`)
//! - Held-modifier guard on `tap`, `VK_PROCESSKEY`/`VK_PACKET` filter
//! - Nested remote target detection (RDP/ToDesk/Sunlogin/VMware/RustDesk/RemoteDeck)
//!   with `VkKeyScanExW` hardware keystroke translation for ASCII text
//! - `\r\n`, standalone `\r`, `\n`, `\t`, and full UTF-16 Unicode injection
//! - Retry with `attach_input_desktop` only on `SendInput` failure (zero overhead on normal desktop)

use crate::screen::{get_window_rect, list_displays_cached};
use remotedeck_protocol::{DisplayInfo, KeyReq, MouseReq};

#[cfg(windows)]
use std::ffi::c_void;
#[cfg(windows)]
use windows_sys::Win32::Foundation::{CloseHandle, HWND};
#[cfg(windows)]
use windows_sys::Win32::System::Threading::{
    OpenProcess, QueryFullProcessImageNameW, PROCESS_QUERY_LIMITED_INFORMATION,
};
#[cfg(windows)]
use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
    SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, INPUT_MOUSE, KEYBDINPUT, KEYEVENTF_EXTENDEDKEY,
    KEYEVENTF_KEYUP, KEYEVENTF_UNICODE, MOUSEEVENTF_ABSOLUTE, MOUSEEVENTF_LEFTDOWN,
    MOUSEEVENTF_LEFTUP, MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP, MOUSEEVENTF_MOVE,
    MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP, MOUSEEVENTF_VIRTUALDESK, MOUSEEVENTF_WHEEL,
    MOUSEINPUT,
};
#[cfg(windows)]
use windows_sys::Win32::UI::WindowsAndMessaging::{
    GetSystemMetrics, GetWindowThreadProcessId, SM_CXVIRTUALSCREEN, SM_CYVIRTUALSCREEN,
    SM_XVIRTUALSCREEN, SM_YVIRTUALSCREEN,
};

#[cfg(windows)]
const MOUSEEVENTF_HWHEEL: u32 = 0x01000;
#[cfg(windows)]
const MAPVK_VK_TO_VSC_EX: u32 = 4;
#[cfg(windows)]
const GENERIC_ALL_DESKTOP: u32 = 0x000F_01FF;

#[cfg(windows)]
const VK_TAB: u16 = 0x09;
#[cfg(windows)]
const VK_RETURN: u16 = 0x0D;
#[cfg(windows)]
const VK_SHIFT: u16 = 0x10;
#[cfg(windows)]
const VK_CONTROL: u16 = 0x11;
#[cfg(windows)]
const VK_MENU: u16 = 0x12;
#[cfg(windows)]
const VK_CAPITAL: u16 = 0x14;
#[cfg(windows)]
const VK_LWIN: u16 = 0x5B;
#[cfg(windows)]
const VK_RWIN: u16 = 0x5C;
#[cfg(windows)]
const VK_LSHIFT: u16 = 0xA0;
#[cfg(windows)]
const VK_RSHIFT: u16 = 0xA1;
#[cfg(windows)]
const VK_LCONTROL: u16 = 0xA2;
#[cfg(windows)]
const VK_RCONTROL: u16 = 0xA3;
#[cfg(windows)]
const VK_LMENU: u16 = 0xA4;
#[cfg(windows)]
const VK_RMENU: u16 = 0xA5;
#[cfg(windows)]
const VK_PROCESSKEY: u16 = 0xE5;
#[cfg(windows)]
const VK_PACKET: u16 = 0xE7;

#[cfg(windows)]
#[link(name = "user32")]
extern "system" {
    fn MapVirtualKeyExW(u_code: u32, u_map_type: u32, dwhkl: *mut c_void) -> u32;
    fn GetAsyncKeyState(v_key: i32) -> i16;
    fn GetKeyState(n_virt_key: i32) -> i16;
    fn GetForegroundWindow() -> HWND;
    fn GetClassNameW(hwnd: HWND, lp_class_name: *mut u16, n_max_count: i32) -> i32;
    fn GetKeyboardLayout(id_thread: u32) -> *mut c_void;
    fn VkKeyScanExW(ch: u16, dwhkl: *mut c_void) -> i16;
    fn OpenInputDesktop(dw_flags: u32, f_inherit: i32, dw_desired_access: u32) -> *mut c_void;
    fn GetThreadDesktop(dw_thread_id: u32) -> *mut c_void;
    fn SetThreadDesktop(h_desktop: *mut c_void) -> i32;
    fn CloseDesktop(h_desktop: *mut c_void) -> i32;
}

#[cfg(windows)]
#[link(name = "kernel32")]
extern "system" {
    fn GetCurrentThreadId() -> u32;
}

#[cfg(windows)]
struct DesktopGuard {
    prev: *mut c_void,
    opened: *mut c_void,
}

#[cfg(windows)]
impl Drop for DesktopGuard {
    fn drop(&mut self) {
        unsafe {
            if !self.prev.is_null() {
                SetThreadDesktop(self.prev);
            }
            if !self.opened.is_null() {
                CloseDesktop(self.opened);
            }
        }
    }
}

#[cfg(windows)]
fn attach_input_desktop() -> Option<DesktopGuard> {
    unsafe {
        let opened = OpenInputDesktop(0, 0, GENERIC_ALL_DESKTOP);
        if opened.is_null() {
            return None;
        }
        let prev = GetThreadDesktop(GetCurrentThreadId());
        if SetThreadDesktop(opened) == 0 {
            CloseDesktop(opened);
            return None;
        }
        Some(DesktopGuard { prev, opened })
    }
}

#[cfg(windows)]
fn is_async_key_down(vk: u16) -> bool {
    unsafe { (GetAsyncKeyState(vk as i32) as u16 & 0x8000) != 0 }
}

#[cfg(windows)]
fn is_key_toggled(vk: u16) -> bool {
    unsafe { (GetKeyState(vk as i32) as u16 & 0x0001) != 0 }
}

#[cfg(windows)]
fn foreground_env() -> (*mut c_void, bool) {
    unsafe {
        let hwnd = GetForegroundWindow();
        if hwnd.is_null() {
            return (GetKeyboardLayout(0), false);
        }
        let mut pid: u32 = 0;
        let tid = GetWindowThreadProcessId(hwnd, &mut pid);
        let hkl = GetKeyboardLayout(tid);

        let mut cls_buf = [0u16; 128];
        let cls_len = GetClassNameW(hwnd, cls_buf.as_mut_ptr(), cls_buf.len() as i32);
        let cls = if cls_len > 0 {
            String::from_utf16_lossy(&cls_buf[..cls_len as usize]).to_ascii_lowercase()
        } else {
            String::new()
        };

        let mut exe = String::new();
        if pid != 0 {
            let hp = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
            if !hp.is_null() {
                let mut path_buf = [0u16; 512];
                let mut path_len = path_buf.len() as u32;
                if QueryFullProcessImageNameW(hp, 0, path_buf.as_mut_ptr(), &mut path_len) != 0 {
                    let full = String::from_utf16_lossy(&path_buf[..path_len as usize]);
                    if let Some(name) = full.rsplit(['\\', '/']).next() {
                        exe = name.to_ascii_lowercase();
                    }
                }
                CloseHandle(hp);
            }
        }

        let nested = is_nested_remote_target(&cls, &exe);
        (hkl, nested)
    }
}

#[cfg(windows)]
fn is_nested_remote_target(cls: &str, exe: &str) -> bool {
    if matches!(
        cls,
        "tscshellcontainerclass"
            | "ihwindowclass"
            | "opwindowclass"
            | "uimainclass"
            | "railwindowclass"
            | "mksembedded"
            | "vmuiframe"
            | "vmplayerframe"
            | "vmconnect"
            | "transparent windows client"
            | "vncviewer"
    ) || cls.starts_with("msrdc")
    {
        return true;
    }
    if matches!(
        exe,
        "mstsc.exe"
            | "msrdc.exe"
            | "windowsapp.exe"
            | "remotedeck.exe"
            | "todesk.exe"
            | "todesk_desktop.exe"
            | "todesk_client.exe"
            | "sunloginclient.exe"
            | "aweray.exe"
            | "awesun.exe"
            | "rustdesk.exe"
            | "anydesk.exe"
            | "teamviewer.exe"
            | "parsecd.exe"
            | "parsec.exe"
            | "moonlight.exe"
            | "raylink.exe"
            | "gameviewer.exe"
            | "deskgo.exe"
            | "splashtop.exe"
            | "strwinclt.exe"
            | "gotomypc.exe"
            | "nomachine.exe"
            | "nxplayer.exe"
            | "nxclient.exe"
            | "radmin.exe"
            | "vncviewer.exe"
            | "tvnviewer.exe"
            | "winvnc.exe"
            | "remmina.exe"
            | "mremoteng.exe"
            | "mobaxterm.exe"
            | "royalts.exe"
            | "vmware.exe"
            | "vmware-vmrc.exe"
            | "vmware-remotemks.exe"
            | "vmplayer.exe"
            | "vmconnect.exe"
            | "virtualboxvm.exe"
            | "vboxheadless.exe"
            | "wfica32.exe"
            | "cdviewer.exe"
            | "scrcpy.exe"
            | "qtscrcpy.exe"
    ) {
        return true;
    }
    exe.starts_with("qemu-system-")
        || exe.starts_with("oray")
        || exe.starts_with("sunlogin")
        || exe.starts_with("todesk")
}

#[cfg(windows)]
fn normalized_to_virtual(left: i32, top: i32, width: i32, height: i32, nx: f64, ny: f64) -> (i32, i32) {
    let nx = nx.clamp(0.0, 1.0);
    let ny = ny.clamp(0.0, 1.0);
    let v_left = unsafe { GetSystemMetrics(SM_XVIRTUALSCREEN) };
    let v_top = unsafe { GetSystemMetrics(SM_YVIRTUALSCREEN) };
    let v_width = unsafe { GetSystemMetrics(SM_CXVIRTUALSCREEN) }.max(width.max(2));
    let v_height = unsafe { GetSystemMetrics(SM_CYVIRTUALSCREEN) }.max(height.max(2));

    let abs_x = left + (nx * (width - 1).max(1) as f64).round() as i32;
    let abs_y = top + (ny * (height - 1).max(1) as f64).round() as i32;
    let dx = (((abs_x - v_left) as f64 * 65535.0) / (v_width - 1) as f64).round() as i32;
    let dy = (((abs_y - v_top) as f64 * 65535.0) / (v_height - 1) as f64).round() as i32;
    (dx.clamp(0, 65535), dy.clamp(0, 65535))
}

#[cfg(windows)]
fn make_mouse(dx: i32, dy: i32, data: u32, flags: u32) -> INPUT {
    INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 {
            mi: MOUSEINPUT {
                dx,
                dy,
                mouseData: data,
                dwFlags: flags,
                time: 0,
                dwExtraInfo: 0,
            },
        },
    }
}

#[cfg(windows)]
fn make_key(vk: u16, scan: u16, flags: u32) -> INPUT {
    INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: vk,
                wScan: scan,
                dwFlags: flags,
                time: 0,
                dwExtraInfo: 0,
            },
        },
    }
}

#[cfg(windows)]
fn send_inputs(inputs: &[INPUT]) -> Result<(), String> {
    if inputs.is_empty() {
        return Ok(());
    }
    let expected = inputs.len() as u32;
    let sent = unsafe {
        SendInput(expected, inputs.as_ptr(), std::mem::size_of::<INPUT>() as i32)
    };
    if sent == expected {
        return Ok(());
    }
    // Only touch desktop attachment as a fallback for UAC / secure desktops.
    if let Some(_desk) = attach_input_desktop() {
        let retry = unsafe {
            SendInput(expected, inputs.as_ptr(), std::mem::size_of::<INPUT>() as i32)
        };
        if retry == expected {
            return Ok(());
        }
        return Err(format!(
            "SendInput partial/failed ({retry}/{expected} events; possible UIPI elevation mismatch)"
        ));
    }
    Err(format!(
        "SendInput partial/failed ({sent}/{expected} events; possible UIPI elevation mismatch)"
    ))
}

#[cfg(windows)]
fn target_rect_for_mouse(req: &MouseReq) -> (i32, i32, i32, i32) {
    if req.window_id != 0 {
        if let Some((l, t, w, h)) = get_window_rect(req.window_id) {
            if w > 0 && h > 0 {
                return (l, t, w, h);
            }
        }
    }
    let displays = list_displays_cached();
    let d: DisplayInfo = displays
        .iter()
        .find(|x| x.id == req.display_id)
        .cloned()
        .or_else(|| displays.into_iter().next())
        .unwrap_or(DisplayInfo {
            width: 1920,
            height: 1080,
            ..Default::default()
        });
    (d.left, d.top, d.width, d.height)
}

#[cfg(windows)]
pub fn inject_mouse(req: &MouseReq) -> Result<(), String> {
    let mut inputs = Vec::with_capacity(6);
    if req.action == "move_rel" {
        let dx = req.dx.round() as i32;
        let dy = req.dy.round() as i32;
        if dx != 0 || dy != 0 {
            inputs.push(make_mouse(dx, dy, 0, MOUSEEVENTF_MOVE));
        }
        return send_inputs(&inputs);
    }

    let has_pos = req.x >= 0.0 && req.y >= 0.0;
    let move_abs = MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK;
    let (dx, dy) = if has_pos {
        let (left, top, width, height) = target_rect_for_mouse(req);
        normalized_to_virtual(left, top, width, height, req.x, req.y)
    } else {
        (0, 0)
    };

    let (down_flag, up_flag) = match req.button.as_str() {
        "right" => (MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP),
        "middle" => (MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP),
        _ => (MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP),
    };

    match req.action.as_str() {
        "move" => {
            if has_pos {
                inputs.push(make_mouse(dx, dy, 0, move_abs));
            }
        }
        "down" => {
            if has_pos {
                inputs.push(make_mouse(dx, dy, 0, move_abs));
            }
            inputs.push(make_mouse(0, 0, 0, down_flag));
        }
        "up" => {
            if has_pos {
                inputs.push(make_mouse(dx, dy, 0, move_abs));
            }
            inputs.push(make_mouse(0, 0, 0, up_flag));
        }
        "click" => {
            if has_pos {
                inputs.push(make_mouse(dx, dy, 0, move_abs));
            }
            inputs.push(make_mouse(0, 0, 0, down_flag));
            inputs.push(make_mouse(0, 0, 0, up_flag));
        }
        "dblclick" => {
            if has_pos {
                inputs.push(make_mouse(dx, dy, 0, move_abs));
            }
            inputs.push(make_mouse(0, 0, 0, down_flag));
            inputs.push(make_mouse(0, 0, 0, up_flag));
            inputs.push(make_mouse(0, 0, 0, down_flag));
            inputs.push(make_mouse(0, 0, 0, up_flag));
        }
        "wheel" => {
            if has_pos {
                inputs.push(make_mouse(dx, dy, 0, move_abs));
            }
            if req.delta_y != 0 {
                let delta = req.delta_y.clamp(-1200, 1200) as u32;
                inputs.push(make_mouse(0, 0, delta, MOUSEEVENTF_WHEEL));
            }
            if req.delta_x != 0 {
                let delta_x = req.delta_x.clamp(-1200, 1200) as u32;
                inputs.push(make_mouse(0, 0, delta_x, MOUSEEVENTF_HWHEEL));
            }
        }
        _ => {}
    }
    send_inputs(&inputs)
}

#[cfg(windows)]
fn canonicalize_vk(vk: u16, code: &str) -> u16 {
    match code {
        "ShiftLeft" => VK_LSHIFT,
        "ShiftRight" => VK_RSHIFT,
        "ControlLeft" => VK_LCONTROL,
        "ControlRight" => VK_RCONTROL,
        "AltLeft" => VK_LMENU,
        "AltRight" => VK_RMENU,
        "MetaLeft" => VK_LWIN,
        "MetaRight" => VK_RWIN,
        _ => match vk {
            VK_SHIFT => VK_LSHIFT,
            VK_CONTROL => VK_LCONTROL,
            VK_MENU => VK_LMENU,
            other => other,
        },
    }
}

#[cfg(windows)]
fn is_extended_vk(vk: u16) -> bool {
    matches!(
        vk,
        0x03 | 0x21..=0x28 | 0x2C | 0x2D | 0x2E | VK_LWIN | VK_RWIN | 0x5D | 0x6F | 0x90 | VK_RCONTROL | VK_RMENU
    )
}

#[cfg(windows)]
fn fallback_scan_code(vk: u16) -> u16 {
    match vk {
        0x08 => 0x0E,
        0x09 => 0x0F,
        0x0C => 0x4C,
        0x0D => 0x1C,
        VK_SHIFT | VK_LSHIFT => 0x2A,
        VK_RSHIFT => 0x36,
        VK_CONTROL | VK_LCONTROL | VK_RCONTROL => 0x1D,
        VK_MENU | VK_LMENU | VK_RMENU => 0x38,
        0x13 => 0x45,
        0x14 => 0x3A,
        0x1B => 0x01,
        0x20 => 0x39,
        0x21 => 0x49,
        0x22 => 0x51,
        0x23 => 0x4F,
        0x24 => 0x47,
        0x25 => 0x4B,
        0x26 => 0x48,
        0x27 => 0x4D,
        0x28 => 0x50,
        0x2C => 0x37,
        0x2D => 0x52,
        0x2E => 0x53,
        0x30 => 0x0B,
        0x31 => 0x02,
        0x32 => 0x03,
        0x33 => 0x04,
        0x34 => 0x05,
        0x35 => 0x06,
        0x36 => 0x07,
        0x37 => 0x08,
        0x38 => 0x09,
        0x39 => 0x0A,
        0x41 => 0x1E,
        0x42 => 0x30,
        0x43 => 0x2E,
        0x44 => 0x20,
        0x45 => 0x12,
        0x46 => 0x21,
        0x47 => 0x22,
        0x48 => 0x23,
        0x49 => 0x17,
        0x4A => 0x24,
        0x4B => 0x25,
        0x4C => 0x26,
        0x4D => 0x32,
        0x4E => 0x31,
        0x4F => 0x18,
        0x50 => 0x19,
        0x51 => 0x10,
        0x52 => 0x13,
        0x53 => 0x1F,
        0x54 => 0x14,
        0x55 => 0x16,
        0x56 => 0x2F,
        0x57 => 0x11,
        0x58 => 0x2D,
        0x59 => 0x15,
        0x5A => 0x2C,
        VK_LWIN => 0x5B,
        VK_RWIN => 0x5C,
        0x5D => 0x5D,
        0x60 => 0x52,
        0x61 => 0x4F,
        0x62 => 0x50,
        0x63 => 0x51,
        0x64 => 0x4B,
        0x65 => 0x4C,
        0x66 => 0x4D,
        0x67 => 0x47,
        0x68 => 0x48,
        0x69 => 0x49,
        0x6A => 0x37,
        0x6B => 0x4E,
        0x6D => 0x4A,
        0x6E => 0x53,
        0x6F => 0x35,
        0x70 => 0x3B,
        0x71 => 0x3C,
        0x72 => 0x3D,
        0x73 => 0x3E,
        0x74 => 0x3F,
        0x75 => 0x40,
        0x76 => 0x41,
        0x77 => 0x42,
        0x78 => 0x43,
        0x79 => 0x44,
        0x7A => 0x57,
        0x7B => 0x58,
        0x90 => 0x45,
        0x91 => 0x46,
        0xBA => 0x27,
        0xBB => 0x0D,
        0xBC => 0x33,
        0xBD => 0x0C,
        0xBE => 0x34,
        0xBF => 0x35,
        0xC0 => 0x29,
        0xDB => 0x1A,
        0xDC => 0x2B,
        0xDD => 0x1B,
        0xDE => 0x28,
        0xE2 => 0x56,
        _ => 0,
    }
}

#[cfg(windows)]
fn foreground_hkl() -> *mut c_void {
    unsafe {
        let hwnd = GetForegroundWindow();
        if hwnd.is_null() {
            return GetKeyboardLayout(0);
        }
        let mut pid: u32 = 0;
        let tid = GetWindowThreadProcessId(hwnd, &mut pid);
        GetKeyboardLayout(tid)
    }
}

#[cfg(windows)]
fn resolve_key_spec(vk: u16, code: &str) -> (u16, u16, bool) {
    let resolved = canonicalize_vk(vk, code);
    if resolved == 0x2C {
        return (resolved, 0x37, true);
    }
    let hkl = foreground_hkl();
    let mut raw = unsafe { MapVirtualKeyExW(resolved as u32, MAPVK_VK_TO_VSC_EX, hkl) as u16 };
    if raw == 0 {
        raw = fallback_scan_code(resolved);
    }
    let mut extended = (raw & 0xFF00) == 0xE000
        || (raw & 0xFF00) == 0xE100
        || code == "NumpadEnter"
        || is_extended_vk(resolved);
    if resolved == VK_RSHIFT {
        extended = false;
    }
    (resolved, raw & 0xFF, extended)
}

#[cfg(windows)]
fn make_hw_key(vk: u16, code: &str, up: bool) -> INPUT {
    let (resolved, scan, extended) = resolve_key_spec(vk, code);
    let mut flags = 0u32;
    if extended {
        flags |= KEYEVENTF_EXTENDEDKEY;
    }
    if up {
        flags |= KEYEVENTF_KEYUP;
    }
    make_key(resolved, scan, flags)
}

#[cfg(windows)]
pub fn inject_key(req: &KeyReq) -> Result<(), String> {
    if req.vk <= 0 || req.vk > 254 {
        return Ok(());
    }
    let vk = req.vk as u16;
    if vk == VK_PROCESSKEY || vk == VK_PACKET {
        return Ok(());
    }
    let mut inputs = Vec::with_capacity(10);

    match req.action.as_str() {
        "down" => {
            inputs.push(make_hw_key(vk, &req.code, false));
        }
        "up" => {
            inputs.push(make_hw_key(vk, &req.code, true));
        }
        _ => {
            let mut synth_mods: Vec<u16> = Vec::with_capacity(4);
            let ctrl_down = is_async_key_down(VK_CONTROL)
                || is_async_key_down(VK_LCONTROL)
                || is_async_key_down(VK_RCONTROL);
            let alt_down = is_async_key_down(VK_MENU)
                || is_async_key_down(VK_LMENU)
                || is_async_key_down(VK_RMENU);
            let shift_down = is_async_key_down(VK_SHIFT)
                || is_async_key_down(VK_LSHIFT)
                || is_async_key_down(VK_RSHIFT);
            let win_down = is_async_key_down(VK_LWIN) || is_async_key_down(VK_RWIN);

            if req.mods.ctrl && !ctrl_down {
                synth_mods.push(VK_LCONTROL);
            }
            if req.mods.alt && !alt_down {
                synth_mods.push(VK_LMENU);
            }
            if req.mods.shift && !shift_down {
                synth_mods.push(VK_LSHIFT);
            }
            if req.mods.meta && !win_down {
                synth_mods.push(VK_LWIN);
            }
            for &m in &synth_mods {
                inputs.push(make_hw_key(m, "", false));
            }
            inputs.push(make_hw_key(vk, &req.code, false));
            inputs.push(make_hw_key(vk, &req.code, true));
            for &m in synth_mods.iter().rev() {
                inputs.push(make_hw_key(m, "", true));
            }
        }
    }
    send_inputs(&inputs)
}

#[cfg(windows)]
pub fn inject_text(text: &str) -> Result<(), String> {
    if text.is_empty() {
        return Ok(());
    }
    let (hkl, nested_remote) = foreground_env();
    let caps_lock = is_key_toggled(VK_CAPITAL);
    let mut l_shift = is_async_key_down(VK_LSHIFT);
    let r_shift = is_async_key_down(VK_RSHIFT);
    if !l_shift && !r_shift && is_async_key_down(VK_SHIFT) {
        l_shift = true;
    }

    let utf16: Vec<u16> = text.encode_utf16().collect();
    let mut inputs = Vec::with_capacity(utf16.len() * 2 + 8);
    let mut i = 0;
    while i < utf16.len() {
        let unit = utf16[i];
        if unit == 0x000D {
            inputs.push(make_hw_key(VK_RETURN, "Enter", false));
            inputs.push(make_hw_key(VK_RETURN, "Enter", true));
            if i + 1 < utf16.len() && utf16[i + 1] == 0x000A {
                i += 1;
            }
            i += 1;
            continue;
        }
        if unit == 0x000A {
            inputs.push(make_hw_key(VK_RETURN, "Enter", false));
            inputs.push(make_hw_key(VK_RETURN, "Enter", true));
            i += 1;
            continue;
        }
        if unit == 0x0009 {
            inputs.push(make_hw_key(VK_TAB, "Tab", false));
            inputs.push(make_hw_key(VK_TAB, "Tab", true));
            i += 1;
            continue;
        }
        if nested_remote && (0x20..=0x7E).contains(&unit) {
            let res = unsafe { VkKeyScanExW(unit, hkl) };
            let shift_state = ((res as u16) >> 8) & 0xFF;
            if res != -1 && (shift_state & !1) == 0 {
                let vk = (res as u16) & 0xFF;
                let mut want_shift = (shift_state & 1) != 0;
                if (0x41..=0x5A).contains(&vk) && caps_lock {
                    want_shift = !want_shift;
                }
                let shift_held = l_shift || r_shift;
                if want_shift && !shift_held {
                    inputs.push(make_hw_key(VK_LSHIFT, "ShiftLeft", false));
                    inputs.push(make_hw_key(vk, "", false));
                    inputs.push(make_hw_key(vk, "", true));
                    inputs.push(make_hw_key(VK_LSHIFT, "ShiftLeft", true));
                } else if !want_shift && shift_held {
                    let mut released = Vec::new();
                    if l_shift {
                        inputs.push(make_hw_key(VK_LSHIFT, "ShiftLeft", true));
                        released.push(VK_LSHIFT);
                    }
                    if r_shift {
                        inputs.push(make_hw_key(VK_RSHIFT, "ShiftRight", true));
                        released.push(VK_RSHIFT);
                    }
                    inputs.push(make_hw_key(vk, "", false));
                    inputs.push(make_hw_key(vk, "", true));
                    for &m in released.iter().rev() {
                        inputs.push(make_hw_key(m, "", false));
                    }
                } else {
                    inputs.push(make_hw_key(vk, "", false));
                    inputs.push(make_hw_key(vk, "", true));
                }
                i += 1;
                continue;
            }
        }
        inputs.push(make_key(0, unit, KEYEVENTF_UNICODE));
        inputs.push(make_key(0, unit, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP));
        i += 1;
    }
    send_inputs(&inputs)
}

#[cfg(not(windows))]
pub fn inject_mouse(_req: &MouseReq) -> Result<(), String> { Ok(()) }
#[cfg(not(windows))]
pub fn inject_key(_req: &KeyReq) -> Result<(), String> { Ok(()) }
#[cfg(not(windows))]
pub fn inject_text(_text: &str) -> Result<(), String> { Ok(()) }
