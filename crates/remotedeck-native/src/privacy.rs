//! Process elevation detection & Windows privacy black-screen overlay.

#[cfg(windows)]
use std::sync::atomic::{AtomicBool, AtomicIsize, Ordering};
#[cfg(windows)]
use std::sync::{mpsc, Mutex, OnceLock};
#[cfg(windows)]
use std::thread;
#[cfg(windows)]
use std::time::Duration;
#[cfg(windows)]
use windows_sys::Win32::Foundation::{CloseHandle, COLORREF, HWND, LPARAM, LRESULT, WPARAM};
#[cfg(windows)]
use windows_sys::Win32::Graphics::Gdi::{CreateSolidBrush, HBRUSH};
#[cfg(windows)]
use windows_sys::Win32::Security::{
    GetTokenInformation, TokenElevation, TOKEN_ELEVATION, TOKEN_QUERY,
};
#[cfg(windows)]
use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
#[cfg(windows)]
use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};
#[cfg(windows)]
use windows_sys::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DefWindowProcW, DestroyWindow, DispatchMessageW, GetMessageW,
    GetSystemMetrics, PostMessageW, PostQuitMessage, RegisterClassExW,
    SetLayeredWindowAttributes, SetWindowDisplayAffinity, ShowWindow, TranslateMessage,
    HTTRANSPARENT, LWA_ALPHA, MSG, SM_CXVIRTUALSCREEN, SM_CYVIRTUALSCREEN, SM_XVIRTUALSCREEN,
    SM_YVIRTUALSCREEN, SW_SHOWNOACTIVATE, WDA_EXCLUDEFROMCAPTURE, WM_CLOSE, WM_DESTROY,
    WM_NCHITTEST, WNDCLASSEXW, WS_EX_LAYERED, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW, WS_EX_TOPMOST,
    WS_EX_TRANSPARENT, WS_POPUP,
};

#[cfg(windows)]
static PRIVACY_ACTIVE: AtomicBool = AtomicBool::new(false);
#[cfg(windows)]
static PRIVACY_HWND: AtomicIsize = AtomicIsize::new(0);

#[cfg(windows)]
fn privacy_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

#[cfg(windows)]
fn privacy_class_name() -> &'static [u16] {
    static CLASS_NAME: OnceLock<Vec<u16>> = OnceLock::new();
    CLASS_NAME.get_or_init(|| "RemoteDeckPrivacyRs\0".encode_utf16().collect())
}

#[cfg(windows)]
fn ensure_privacy_class_registered() {
    static REGISTERED: OnceLock<isize> = OnceLock::new();
    REGISTERED.get_or_init(|| unsafe {
        let hinst = GetModuleHandleW(std::ptr::null());
        let black: COLORREF = 0;
        let brush: HBRUSH = CreateSolidBrush(black);
        let wc = WNDCLASSEXW {
            cbSize: std::mem::size_of::<WNDCLASSEXW>() as u32,
            style: 0,
            lpfnWndProc: Some(privacy_wnd_proc),
            cbClsExtra: 0,
            cbWndExtra: 0,
            hInstance: hinst,
            hIcon: std::ptr::null_mut(),
            hCursor: std::ptr::null_mut(),
            hbrBackground: brush,
            lpszMenuName: std::ptr::null(),
            lpszClassName: privacy_class_name().as_ptr(),
            hIconSm: std::ptr::null_mut(),
        };
        RegisterClassExW(&wc);
        brush as isize
    });
}

#[cfg(windows)]
pub fn is_process_elevated() -> bool {
    unsafe {
        let mut token = std::ptr::null_mut();
        if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) == 0 || token.is_null() {
            return false;
        }
        let mut elev = TOKEN_ELEVATION { TokenIsElevated: 0 };
        let mut ret_len: u32 = 0;
        let ok = GetTokenInformation(
            token,
            TokenElevation,
            &mut elev as *mut _ as *mut _,
            std::mem::size_of::<TOKEN_ELEVATION>() as u32,
            &mut ret_len,
        );
        CloseHandle(token);
        ok != 0 && elev.TokenIsElevated != 0
    }
}

#[cfg(windows)]
unsafe extern "system" fn privacy_wnd_proc(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    match msg {
        WM_NCHITTEST => HTTRANSPARENT as LRESULT,
        WM_CLOSE => {
            DestroyWindow(hwnd);
            0
        }
        WM_DESTROY => {
            PostQuitMessage(0);
            0
        }
        _ => DefWindowProcW(hwnd, msg, wparam, lparam),
    }
}

#[cfg(windows)]
pub fn set_privacy_screen(enabled: bool) -> Result<(), String> {
    let _guard = privacy_lock().lock().unwrap_or_else(|e| e.into_inner());
    if !enabled {
        let hwnd = PRIVACY_HWND.swap(0, Ordering::SeqCst);
        PRIVACY_ACTIVE.store(false, Ordering::SeqCst);
        if hwnd != 0 {
            unsafe {
                PostMessageW(hwnd as HWND, WM_CLOSE, 0, 0);
            }
        }
        return Ok(());
    }
    if PRIVACY_ACTIVE.load(Ordering::SeqCst) && PRIVACY_HWND.load(Ordering::SeqCst) != 0 {
        return Ok(());
    }
    ensure_privacy_class_registered();

    let (ready_tx, ready_rx) = mpsc::channel::<Result<(), String>>();
    thread::spawn(move || unsafe {
        let hinst = GetModuleHandleW(std::ptr::null());
        let vx = GetSystemMetrics(SM_XVIRTUALSCREEN);
        let vy = GetSystemMetrics(SM_YVIRTUALSCREEN);
        let vw = GetSystemMetrics(SM_CXVIRTUALSCREEN).max(1);
        let vh = GetSystemMetrics(SM_CYVIRTUALSCREEN).max(1);
        let ex = WS_EX_TOPMOST
            | WS_EX_TRANSPARENT
            | WS_EX_TOOLWINDOW
            | WS_EX_LAYERED
            | WS_EX_NOACTIVATE;
        let hwnd = CreateWindowExW(
            ex,
            privacy_class_name().as_ptr(),
            privacy_class_name().as_ptr(),
            WS_POPUP,
            vx,
            vy,
            vw,
            vh,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            hinst,
            std::ptr::null(),
        );
        if hwnd.is_null() {
            PRIVACY_ACTIVE.store(false, Ordering::SeqCst);
            let _ = ready_tx.send(Err("CreateWindowExW failed for privacy overlay".to_string()));
            return;
        }
        // Layered windows start at 0% opacity on Windows; set full 255 alpha so the
        // black overlay actually shields the host monitor from bystanders.
        if SetLayeredWindowAttributes(hwnd, 0, 255, LWA_ALPHA) == 0 {
            DestroyWindow(hwnd);
            PRIVACY_ACTIVE.store(false, Ordering::SeqCst);
            let _ = ready_tx.send(Err("SetLayeredWindowAttributes failed".to_string()));
            return;
        }
        // Require WDA_EXCLUDEFROMCAPTURE so remote viewers still see the real desktop.
        if SetWindowDisplayAffinity(hwnd, WDA_EXCLUDEFROMCAPTURE) == 0 {
            DestroyWindow(hwnd);
            PRIVACY_ACTIVE.store(false, Ordering::SeqCst);
            let _ = ready_tx.send(Err(
                "当前 Windows 版本不支持隐私黑屏捕获排除 (WDA_EXCLUDEFROMCAPTURE)".to_string(),
            ));
            return;
        }
        PRIVACY_HWND.store(hwnd as isize, Ordering::SeqCst);
        PRIVACY_ACTIVE.store(true, Ordering::SeqCst);
        ShowWindow(hwnd, SW_SHOWNOACTIVATE);
        let _ = ready_tx.send(Ok(()));

        let mut msg: MSG = std::mem::zeroed();
        while GetMessageW(&mut msg, std::ptr::null_mut(), 0, 0) > 0 {
            TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
        PRIVACY_HWND.store(0, Ordering::SeqCst);
        PRIVACY_ACTIVE.store(false, Ordering::SeqCst);
    });

    match ready_rx.recv_timeout(Duration::from_secs(3)) {
        Ok(res) => res,
        Err(_) => {
            PRIVACY_ACTIVE.store(false, Ordering::SeqCst);
            Err("隐私黑屏初始化超时".to_string())
        }
    }
}

#[cfg(not(windows))]
pub fn is_process_elevated() -> bool {
    false
}
#[cfg(not(windows))]
pub fn set_privacy_screen(_enabled: bool) -> Result<(), String> {
    Ok(())
}
