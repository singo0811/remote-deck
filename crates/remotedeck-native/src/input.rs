//! Windows SendInput mouse, keyboard, and full Unicode text injection.

use crate::screen::{get_window_rect, list_displays_cached};
use remotedeck_protocol::{DisplayInfo, KeyReq, MouseReq};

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
    GetSystemMetrics, SM_CXVIRTUALSCREEN, SM_CYVIRTUALSCREEN, SM_XVIRTUALSCREEN, SM_YVIRTUALSCREEN,
};

#[cfg(windows)]
fn normalized_to_virtual(left: i32, top: i32, width: i32, height: i32, nx: f64, ny: f64) -> (i32, i32) {
    let nx = nx.clamp(0.0, 1.0);
    let ny = ny.clamp(0.0, 1.0);
    let v_left = unsafe { GetSystemMetrics(SM_XVIRTUALSCREEN) };
    let v_top = unsafe { GetSystemMetrics(SM_YVIRTUALSCREEN) };
    let v_width = unsafe { GetSystemMetrics(SM_CXVIRTUALSCREEN) }.max(width.max(2));
    let v_height = unsafe { GetSystemMetrics(SM_CYVIRTUALSCREEN) }.max(height.max(2));

    let abs_x = left + (nx * width as f64) as i32;
    let abs_y = top + (ny * height as f64) as i32;
    let dx = (((abs_x - v_left) as f64 * 65535.0) / (v_width - 1) as f64) as i32;
    let dy = (((abs_y - v_top) as f64 * 65535.0) / (v_height - 1) as f64) as i32;
    (dx, dy)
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
    let sent = unsafe {
        SendInput(
            inputs.len() as u32,
            inputs.as_ptr(),
            std::mem::size_of::<INPUT>() as i32,
        )
    };
    if sent == 0 {
        return Err("SendInput failed (possible UIPI elevation mismatch)".into());
    }
    Ok(())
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
    let mut inputs = Vec::with_capacity(4);
    if req.action == "move_rel" {
        let dx = req.dx.round() as i32;
        let dy = req.dy.round() as i32;
        if dx != 0 || dy != 0 {
            inputs.push(make_mouse(dx, dy, 0, MOUSEEVENTF_MOVE));
        }
        return send_inputs(&inputs);
    }

    let (left, top, width, height) = target_rect_for_mouse(req);
    let (dx, dy) = normalized_to_virtual(left, top, width, height, req.x, req.y);
    let move_abs = MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK;

    let (down_flag, up_flag) = match req.button.as_str() {
        "right" => (MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP),
        "middle" => (MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP),
        _ => (MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP),
    };

    match req.action.as_str() {
        "move" => {
            inputs.push(make_mouse(dx, dy, 0, move_abs));
        }
        "down" => {
            inputs.push(make_mouse(dx, dy, 0, move_abs));
            inputs.push(make_mouse(dx, dy, 0, down_flag | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK));
        }
        "up" => {
            inputs.push(make_mouse(dx, dy, 0, move_abs));
            inputs.push(make_mouse(dx, dy, 0, up_flag | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK));
        }
        "click" => {
            inputs.push(make_mouse(dx, dy, 0, move_abs));
            inputs.push(make_mouse(dx, dy, 0, down_flag));
            inputs.push(make_mouse(dx, dy, 0, up_flag));
        }
        "dblclick" => {
            inputs.push(make_mouse(dx, dy, 0, move_abs));
            inputs.push(make_mouse(dx, dy, 0, down_flag));
            inputs.push(make_mouse(dx, dy, 0, up_flag));
            inputs.push(make_mouse(dx, dy, 0, down_flag));
            inputs.push(make_mouse(dx, dy, 0, up_flag));
        }
        "wheel" => {
            inputs.push(make_mouse(dx, dy, 0, move_abs));
            let delta = req.delta_y.clamp(-1200, 1200) as u32;
            inputs.push(make_mouse(0, 0, delta, MOUSEEVENTF_WHEEL));
        }
        _ => {}
    }
    send_inputs(&inputs)
}

#[cfg(windows)]
fn is_extended_vk(vk: u16) -> bool {
    matches!(
        vk,
        0x21..=0x28 | 0x2D | 0x2E | 0x5B | 0x5C | 0x5D | 0x6F | 0xA3 | 0xA5
    )
}

#[cfg(windows)]
pub fn inject_key(req: &KeyReq) -> Result<(), String> {
    if req.vk <= 0 || req.vk > 254 {
        return Ok(());
    }
    let vk = req.vk as u16;
    let ext = if is_extended_vk(vk) { KEYEVENTF_EXTENDEDKEY } else { 0 };
    let mut inputs = Vec::with_capacity(8);

    match req.action.as_str() {
        "down" => {
            inputs.push(make_key(vk, 0, ext));
        }
        "up" => {
            inputs.push(make_key(vk, 0, ext | KEYEVENTF_KEYUP));
        }
        _ => {
            if req.mods.ctrl { inputs.push(make_key(0x11, 0, 0)); }
            if req.mods.alt { inputs.push(make_key(0x12, 0, 0)); }
            if req.mods.shift { inputs.push(make_key(0x10, 0, 0)); }
            if req.mods.meta { inputs.push(make_key(0x5B, 0, KEYEVENTF_EXTENDEDKEY)); }
            inputs.push(make_key(vk, 0, ext));
            inputs.push(make_key(vk, 0, ext | KEYEVENTF_KEYUP));
            if req.mods.meta { inputs.push(make_key(0x5B, 0, KEYEVENTF_EXTENDEDKEY | KEYEVENTF_KEYUP)); }
            if req.mods.shift { inputs.push(make_key(0x10, 0, KEYEVENTF_KEYUP)); }
            if req.mods.alt { inputs.push(make_key(0x12, 0, KEYEVENTF_KEYUP)); }
            if req.mods.ctrl { inputs.push(make_key(0x11, 0, KEYEVENTF_KEYUP)); }
        }
    }
    send_inputs(&inputs)
}

#[cfg(windows)]
pub fn inject_text(text: &str) -> Result<(), String> {
    if text.is_empty() {
        return Ok(());
    }
    let utf16: Vec<u16> = text.encode_utf16().collect();
    let mut inputs = Vec::with_capacity(utf16.len() * 2);
    for unit in utf16 {
        if unit == 0x000A {
            inputs.push(make_key(0x0D, 0, 0));
            inputs.push(make_key(0x0D, 0, KEYEVENTF_KEYUP));
            continue;
        }
        if unit == 0x000D {
            continue;
        }
        inputs.push(make_key(0, unit, KEYEVENTF_UNICODE));
        inputs.push(make_key(0, unit, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP));
    }
    send_inputs(&inputs)
}

#[cfg(not(windows))]
pub fn inject_mouse(_req: &MouseReq) -> Result<(), String> { Ok(()) }
#[cfg(not(windows))]
pub fn inject_key(_req: &KeyReq) -> Result<(), String> { Ok(()) }
#[cfg(not(windows))]
pub fn inject_text(_text: &str) -> Result<(), String> { Ok(()) }
