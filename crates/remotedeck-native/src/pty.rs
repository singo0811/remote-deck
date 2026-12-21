//! Windows ConPTY pseudo-console sessions (with pipe fallback) and a 64 KiB
//! rolling ring buffer for PiuLink-style reconnectable output replay.

use crate::ipc::{emit_json, emit_pty_opened, emit_pty_output};
use remotedeck_protocol::{PtyOpenReq, EVT_PTY_EXIT};
use std::collections::{HashMap, VecDeque};
use std::io::{Read, Write};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, SyncSender};
use std::sync::{Arc, Mutex, OnceLock};
use std::thread::{self, JoinHandle};

#[cfg(windows)]
use std::os::windows::io::FromRawHandle;
#[cfg(windows)]
use std::os::windows::process::CommandExt;
#[cfg(windows)]
use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
#[cfg(windows)]
use windows_sys::Win32::System::Console::{
    ClosePseudoConsole, CreatePseudoConsole, ResizePseudoConsole, COORD, HPCON,
};
#[cfg(windows)]
use windows_sys::Win32::System::Pipes::CreatePipe;
#[cfg(windows)]
use windows_sys::Win32::System::Threading::{
    CreateProcessW, DeleteProcThreadAttributeList, GetExitCodeProcess,
    InitializeProcThreadAttributeList, OpenProcess, TerminateProcess, UpdateProcThreadAttribute,
    WaitForSingleObject, EXTENDED_STARTUPINFO_PRESENT, INFINITE, PROCESS_INFORMATION,
    PROCESS_TERMINATE, PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE, STARTF_USESTDHANDLES, STARTUPINFOEXW,
};

const RING_CAP: usize = 64 * 1024;
const STDIN_QUEUE_CAP: usize = 128;

struct PtyEntry {
    stdin_tx: Option<SyncSender<Vec<u8>>>,
    pid: u32,
    #[cfg(windows)]
    hpc: Arc<Mutex<isize>>,
    replay: Arc<Mutex<VecDeque<u8>>>,
    exited: Arc<AtomicBool>,
}

fn pty_map() -> &'static Mutex<HashMap<String, PtyEntry>> {
    static MAP: OnceLock<Mutex<HashMap<String, PtyEntry>>> = OnceLock::new();
    MAP.get_or_init(|| Mutex::new(HashMap::new()))
}

fn resolve_shell(shell: &str) -> String {
    match shell {
        "cmd" | "cmd.exe" => "cmd.exe".into(),
        "pwsh" => "pwsh.exe".into(),
        _ => "powershell.exe".into(),
    }
}

fn push_replay(ring: &Arc<Mutex<VecDeque<u8>>>, data: &[u8]) {
    if let Ok(mut g) = ring.lock() {
        for &b in data {
            if g.len() >= RING_CAP {
                g.pop_front();
            }
            g.push_back(b);
        }
    }
}

fn emit_pty_exit_once(id: &str, code: i32, exited: &AtomicBool) {
    if !exited.swap(true, Ordering::SeqCst) {
        let payload = serde_json::to_vec(&serde_json::json!({ "id": id, "code": code }))
            .unwrap_or_default();
        crate::ipc::write_frame(EVT_PTY_EXIT, &payload);
    }
}

fn spawn_stdin_writer(mut writer: Box<dyn Write + Send>) -> SyncSender<Vec<u8>> {
    let (tx, rx) = mpsc::sync_channel::<Vec<u8>>(STDIN_QUEUE_CAP);
    thread::spawn(move || {
        while let Ok(chunk) = rx.recv() {
            if writer.write_all(&chunk).is_err() {
                break;
            }
            let _ = writer.flush();
        }
    });
    tx
}

fn spawn_reader(mut r: Box<dyn Read + Send>, id: String, ring: Arc<Mutex<VecDeque<u8>>>) -> JoinHandle<()> {
    thread::spawn(move || {
        let mut buf = [0u8; 4096];
        loop {
            match r.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    push_replay(&ring, &buf[..n]);
                    emit_pty_output(&id, &buf[..n]);
                }
            }
        }
    })
}

#[cfg(windows)]
fn close_hpc_shared(hpc_slot: &Arc<Mutex<isize>>) {
    let h = hpc_slot
        .lock()
        .ok()
        .map(|mut g| std::mem::replace(&mut *g, 0))
        .unwrap_or(0);
    if h != 0 {
        unsafe {
            ClosePseudoConsole(h as HPCON);
        }
    }
}

fn terminate_pid(pid: u32) {
    if pid == 0 {
        return;
    }
    #[cfg(windows)]
    unsafe {
        let h = OpenProcess(PROCESS_TERMINATE, 0, pid);
        if !h.is_null() {
            TerminateProcess(h, 1);
            CloseHandle(h);
        }
    }
    #[cfg(not(windows))]
    {
        let _ = Command::new("kill").args(["-9", &pid.to_string()]).status();
    }
}

#[cfg(windows)]
fn start_conpty(id: &str, shell: &str, cwd: &str, cols: i32, rows: i32) -> Result<PtyEntry, String> {
    unsafe {
        let mut in_read: HANDLE = std::ptr::null_mut();
        let mut in_write: HANDLE = std::ptr::null_mut();
        let mut out_read: HANDLE = std::ptr::null_mut();
        let mut out_write: HANDLE = std::ptr::null_mut();
        if CreatePipe(&mut in_read, &mut in_write, std::ptr::null(), 0) == 0 {
            return Err("CreatePipe stdin failed".into());
        }
        if CreatePipe(&mut out_read, &mut out_write, std::ptr::null(), 0) == 0 {
            CloseHandle(in_read);
            CloseHandle(in_write);
            return Err("CreatePipe stdout failed".into());
        }
        let coord = COORD {
            X: cols.clamp(20, 400) as i16,
            Y: rows.clamp(5, 200) as i16,
        };
        let mut hpc: HPCON = 0;
        let hr = CreatePseudoConsole(coord, in_read, out_write, 0, &mut hpc);
        CloseHandle(in_read);
        CloseHandle(out_write);
        if hr != 0 || hpc == 0 {
            CloseHandle(in_write);
            CloseHandle(out_read);
            return Err(format!("CreatePseudoConsole failed: 0x{:08x}", hr as u32));
        }

        let mut attr_size: usize = 0;
        InitializeProcThreadAttributeList(std::ptr::null_mut(), 1, 0, &mut attr_size);
        let mut attr_buf = vec![0u64; attr_size.max(64).div_ceil(8)];
        let attr_list = attr_buf.as_mut_ptr() as *mut _;
        if InitializeProcThreadAttributeList(attr_list, 1, 0, &mut attr_size) == 0 {
            ClosePseudoConsole(hpc);
            CloseHandle(in_write);
            CloseHandle(out_read);
            return Err("InitializeProcThreadAttributeList failed".into());
        }
        if UpdateProcThreadAttribute(
            attr_list,
            0,
            PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE as usize,
            hpc as *const _,
            std::mem::size_of::<HPCON>(),
            std::ptr::null_mut(),
            std::ptr::null(),
        ) == 0
        {
            DeleteProcThreadAttributeList(attr_list);
            ClosePseudoConsole(hpc);
            CloseHandle(in_write);
            CloseHandle(out_read);
            return Err("UpdateProcThreadAttribute failed".into());
        }

        let mut si: STARTUPINFOEXW = std::mem::zeroed();
        si.StartupInfo.cb = std::mem::size_of::<STARTUPINFOEXW>() as u32;
        si.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
        si.lpAttributeList = attr_list;
        let mut pi: PROCESS_INFORMATION = std::mem::zeroed();
        let mut cmd_w: Vec<u16> = shell.encode_utf16().chain(std::iter::once(0)).collect();
        let cwd_w: Option<Vec<u16>> = if cwd.is_empty() {
            None
        } else {
            Some(cwd.encode_utf16().chain(std::iter::once(0)).collect())
        };
        let ok = CreateProcessW(
            std::ptr::null(),
            cmd_w.as_mut_ptr(),
            std::ptr::null(),
            std::ptr::null(),
            0,
            EXTENDED_STARTUPINFO_PRESENT,
            std::ptr::null(),
            cwd_w.as_ref().map_or(std::ptr::null(), |v| v.as_ptr()),
            &si.StartupInfo,
            &mut pi,
        );
        DeleteProcThreadAttributeList(attr_list);
        if ok == 0 {
            ClosePseudoConsole(hpc);
            CloseHandle(in_write);
            CloseHandle(out_read);
            return Err("CreateProcessW under ConPTY failed".into());
        }
        CloseHandle(pi.hThread);

        let writer = std::fs::File::from_raw_handle(in_write as _);
        let reader = std::fs::File::from_raw_handle(out_read as _);
        let replay = Arc::new(Mutex::new(VecDeque::with_capacity(RING_CAP)));
        let hpc_shared = Arc::new(Mutex::new(hpc as isize));
        let exited = Arc::new(AtomicBool::new(false));
        let reader_handle = spawn_reader(Box::new(reader), id.to_string(), replay.clone());

        let wait_id = id.to_string();
        let wait_hpc = hpc_shared.clone();
        let wait_exited = exited.clone();
        let proc_raw = pi.hProcess as isize;
        thread::spawn(move || {
            let mut exit_code: u32 = 0;
            WaitForSingleObject(proc_raw as HANDLE, INFINITE);
            let got = GetExitCodeProcess(proc_raw as HANDLE, &mut exit_code);
            CloseHandle(proc_raw as HANDLE);
            // Close the pseudo console so out_read reaches EOF and reader flushes tail bytes.
            close_hpc_shared(&wait_hpc);
            let _ = reader_handle.join();
            if let Ok(mut map) = pty_map().lock() {
                map.remove(&wait_id);
            }
            let code = if got != 0 { exit_code as i32 } else { -1 };
            emit_pty_exit_once(&wait_id, code, &wait_exited);
        });

        Ok(PtyEntry {
            stdin_tx: Some(spawn_stdin_writer(Box::new(writer))),
            pid: pi.dwProcessId,
            hpc: hpc_shared,
            replay,
            exited,
        })
    }
}

pub fn open_pty(req: PtyOpenReq) {
    if req.id.is_empty() {
        return;
    }
    if let Ok(map) = pty_map().lock() {
        if let Some(existing) = map.get(&req.id) {
            emit_pty_opened(&req.id, "conpty-reattached");
            if let Ok(buf) = existing.replay.lock() {
                if !buf.is_empty() {
                    let data: Vec<u8> = buf.iter().copied().collect();
                    emit_pty_output(&req.id, &data);
                }
            }
            return;
        }
    }

    let shell = resolve_shell(&req.shell);
    #[cfg(windows)]
    if let Ok(entry) = start_conpty(&req.id, &shell, &req.cwd, req.cols, req.rows) {
        if let Ok(mut map) = pty_map().lock() {
            map.insert(req.id.clone(), entry);
        }
        emit_pty_opened(&req.id, "conpty");
        return;
    }

    let mut cmd = Command::new(&shell);
    if shell.to_lowercase().contains("powershell") || shell.to_lowercase().contains("pwsh") {
        cmd.args(["-NoLogo"]);
    }
    if !req.cwd.is_empty() {
        cmd.current_dir(&req.cwd);
    }
    #[cfg(windows)]
    cmd.creation_flags(0x0800_0000);
    cmd.stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            emit_json(&serde_json::json!({
                "op": "pty_error",
                "id": req.id,
                "error": format!("spawn {shell} failed: {e}"),
            }));
            return;
        }
    };

    let pid = child.id();
    let stdin_tx = child
        .stdin
        .take()
        .map(|s| spawn_stdin_writer(Box::new(s)));
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    let replay = Arc::new(Mutex::new(VecDeque::with_capacity(RING_CAP)));
    let exited = Arc::new(AtomicBool::new(false));

    if let Ok(mut map) = pty_map().lock() {
        map.insert(
            req.id.clone(),
            PtyEntry {
                stdin_tx,
                pid,
                #[cfg(windows)]
                hpc: Arc::new(Mutex::new(0)),
                replay: replay.clone(),
                exited: exited.clone(),
            },
        );
    }

    emit_pty_opened(&req.id, "pipe");
    let out_handle = stdout.map(|out| spawn_reader(Box::new(out), req.id.clone(), replay.clone()));
    let err_handle = stderr.map(|err| spawn_reader(Box::new(err), req.id.clone(), replay));

    let wait_id = req.id.clone();
    thread::spawn(move || {
        let code = child.wait().ok().and_then(|s| s.code()).unwrap_or(-1);
        if let Some(h) = out_handle {
            let _ = h.join();
        }
        if let Some(h) = err_handle {
            let _ = h.join();
        }
        if let Ok(mut map) = pty_map().lock() {
            map.remove(&wait_id);
        }
        emit_pty_exit_once(&wait_id, code, &exited);
    });
}

pub fn write_pty(id: &str, data: &[u8]) {
    if data.is_empty() {
        return;
    }
    let tx = pty_map()
        .lock()
        .ok()
        .and_then(|m| m.get(id).and_then(|e| e.stdin_tx.clone()));
    if let Some(tx) = tx {
        let _ = tx.try_send(data.to_vec());
    }
}

pub fn resize_pty(id: &str, cols: i32, rows: i32) {
    #[cfg(windows)]
    if let Ok(map) = pty_map().lock() {
        if let Some(entry) = map.get(id) {
            if let Ok(h) = entry.hpc.lock() {
                if *h != 0 {
                    let coord = COORD {
                        X: cols.clamp(20, 400) as i16,
                        Y: rows.clamp(5, 200) as i16,
                    };
                    unsafe {
                        let _ = ResizePseudoConsole(*h as HPCON, coord);
                    }
                }
            }
        }
    }
    #[cfg(not(windows))]
    let _ = (id, cols, rows);
}

pub fn close_pty(id: &str) {
    let removed = pty_map().lock().ok().and_then(|mut m| m.remove(id));
    if let Some(entry) = removed {
        drop(entry.stdin_tx);
        #[cfg(windows)]
        close_hpc_shared(&entry.hpc);
        terminate_pid(entry.pid);
        emit_pty_exit_once(id, -1, &entry.exited);
    }
}

pub fn close_all_ptys() {
    let ids: Vec<String> = pty_map()
        .lock()
        .map(|m| m.keys().cloned().collect())
        .unwrap_or_default();
    for id in ids {
        close_pty(&id);
    }
}
