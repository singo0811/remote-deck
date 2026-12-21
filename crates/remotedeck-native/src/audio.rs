//! Windows WASAPI Loopback system audio capture (PCM16 + low-bandwidth IMA ADPCM)
//! with automatic default-endpoint rebinding.

use crate::ipc::emit_json;
use remotedeck_protocol::EVT_AUDIO_FRAME;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::thread;

static AUDIO_RUNNING: AtomicBool = AtomicBool::new(false);
static AUDIO_LOW_BW: AtomicBool = AtomicBool::new(false);
static AUDIO_GEN: AtomicU64 = AtomicU64::new(0);

pub fn start_audio_capture(low_bandwidth: bool) {
    AUDIO_LOW_BW.store(low_bandwidth, Ordering::SeqCst);
    if AUDIO_RUNNING.swap(true, Ordering::SeqCst) {
        return;
    }
    let gen = AUDIO_GEN.fetch_add(1, Ordering::SeqCst) + 1;
    #[cfg(windows)]
    thread::spawn(move || {
        let mut backoff_ms = 300u64;
        while AUDIO_RUNNING.load(Ordering::SeqCst) && AUDIO_GEN.load(Ordering::SeqCst) == gen {
            match run_wasapi_loop(gen) {
                Ok(true) => {
                    backoff_ms = 300;
                    thread::sleep(std::time::Duration::from_millis(backoff_ms));
                }
                Ok(false) => break,
                Err(err) => {
                    emit_json(&serde_json::json!({
                        "op": "audio_error",
                        "error": err,
                    }));
                    thread::sleep(std::time::Duration::from_millis(backoff_ms));
                    backoff_ms = (backoff_ms * 2).min(2000);
                }
            }
        }
        if AUDIO_GEN.load(Ordering::SeqCst) == gen {
            AUDIO_RUNNING.store(false, Ordering::SeqCst);
        }
    });
}

pub fn stop_audio_capture() {
    AUDIO_RUNNING.store(false, Ordering::SeqCst);
    AUDIO_GEN.fetch_add(1, Ordering::SeqCst);
}

const STEP_TABLE: [i32; 89] = [
    7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 21, 23, 25, 28, 31, 34, 37, 41, 45, 50, 55, 60, 66,
    73, 80, 88, 97, 107, 118, 130, 143, 157, 173, 190, 209, 230, 253, 279, 307, 337, 371, 408, 449,
    494, 544, 598, 658, 724, 796, 876, 963, 1060, 1166, 1282, 1411, 1552, 1707, 1878, 2066, 2272,
    2499, 2749, 3024, 3327, 3660, 4026, 4428, 4871, 5358, 5894, 6484, 7132, 7845, 8630, 9493,
    10442, 11487, 12635, 13899, 15289, 16818, 18500, 20350, 22385, 24623, 27086, 29794, 32767,
];
const INDEX_TABLE: [i32; 16] = [-1, -1, -1, -1, 2, 4, 6, 8, -1, -1, -1, -1, 2, 4, 6, 8];

fn encode_ima_adpcm(pcm: &[u8], channels: usize) -> (Vec<u8>, usize) {
    let frame_bytes = channels * 2;
    let frames = pcm.len() / frame_bytes;
    if frames == 0 {
        return (Vec::new(), 0);
    }
    let mut predictor = vec![0i32; channels];
    let mut step_idx = vec![0i32; channels];
    let mut out = Vec::with_capacity(channels * 4 + (frames * channels) / 2 + 4);
    for ch in 0..channels {
        let s = i16::from_le_bytes([pcm[ch * 2], pcm[ch * 2 + 1]]) as i32;
        predictor[ch] = s;
        out.extend_from_slice(&(s as i16).to_le_bytes());
        out.push(0);
        out.push(0);
    }
    let mut pending_nibble = 0u8;
    let mut have_high = false;
    for f in 1..frames {
        for ch in 0..channels {
            let off = f * frame_bytes + ch * 2;
            let sample = i16::from_le_bytes([pcm[off], pcm[off + 1]]) as i32;
            let step = STEP_TABLE[step_idx[ch] as usize];
            let mut diff = sample - predictor[ch];
            let mut code = 0u8;
            if diff < 0 {
                code = 8;
                diff = -diff;
            }
            let mut vpdiff = step >> 3;
            if diff >= step { code |= 4; diff -= step; vpdiff += step; }
            if diff >= (step >> 1) { code |= 2; diff -= step >> 1; vpdiff += step >> 1; }
            if diff >= (step >> 2) { code |= 1; vpdiff += step >> 2; }
            if (code & 8) != 0 { predictor[ch] -= vpdiff; } else { predictor[ch] += vpdiff; }
            predictor[ch] = predictor[ch].clamp(-32768, 32767);
            step_idx[ch] = (step_idx[ch] + INDEX_TABLE[code as usize]).clamp(0, 88);
            if !have_high {
                pending_nibble = code & 0x0F;
                have_high = true;
            } else {
                out.push(pending_nibble | ((code & 0x0F) << 4));
                have_high = false;
            }
        }
    }
    if have_high {
        out.push(pending_nibble);
    }
    (out, frames)
}

fn decimate_2x(pcm: &[u8], channels: usize) -> Vec<u8> {
    let fb = channels * 2;
    let frames = pcm.len() / fb;
    if frames < 2 {
        return pcm.to_vec();
    }
    let out_frames = frames / 2;
    let mut out = Vec::with_capacity(out_frames * fb);
    for f in 0..out_frames {
        for ch in 0..channels {
            let a_off = (f * 2 * fb) + ch * 2;
            let b_off = a_off + fb;
            let a = i16::from_le_bytes([pcm[a_off], pcm[a_off + 1]]) as i32;
            let b = i16::from_le_bytes([pcm[b_off], pcm[b_off + 1]]) as i32;
            out.extend_from_slice(&(((a + b) / 2) as i16).to_le_bytes());
        }
    }
    out
}

fn emit_audio(codec: &str, sample_rate: u32, channels: usize, frames: usize, payload: &[u8]) {
    let meta = serde_json::to_vec(&serde_json::json!({
        "codec": codec,
        "sampleRate": sample_rate,
        "channels": channels,
        "frames": frames,
    }))
    .unwrap_or_default();
    let mut out = Vec::with_capacity(4 + meta.len() + payload.len());
    out.extend_from_slice(&(meta.len() as u32).to_be_bytes());
    out.extend_from_slice(&meta);
    out.extend_from_slice(payload);
    crate::ipc::write_frame(EVT_AUDIO_FRAME, &out);
}

#[cfg(windows)]
#[repr(C)]
#[derive(Clone, Copy, PartialEq, Eq)]
struct Guid {
    data1: u32,
    data2: u16,
    data3: u16,
    data4: [u8; 8],
}

#[cfg(windows)]
#[repr(C)]
struct WaveFormatEx {
    w_format_tag: u16,
    n_channels: u16,
    n_samples_per_sec: u32,
    n_avg_bytes_per_sec: u32,
    n_block_align: u16,
    w_bits_per_sample: u16,
    cb_size: u16,
}

#[cfg(windows)]
const CLSID_MM_DEVICE_ENUMERATOR: Guid = Guid {
    data1: 0xBCDE0395, data2: 0xE52F, data3: 0x467C,
    data4: [0x8E, 0x3D, 0xC4, 0x57, 0x92, 0x91, 0x69, 0x2E],
};
#[cfg(windows)]
const IID_IMM_DEVICE_ENUMERATOR: Guid = Guid {
    data1: 0xA95664D2, data2: 0x9614, data3: 0x4F35,
    data4: [0xA7, 0x46, 0xDE, 0x8D, 0xB6, 0x36, 0x17, 0xE6],
};
#[cfg(windows)]
const IID_IAUDIO_CLIENT: Guid = Guid {
    data1: 0x1CB9AD4C, data2: 0xDBFA, data3: 0x4C32,
    data4: [0xB1, 0x78, 0xC2, 0xF5, 0x68, 0xA7, 0x03, 0xB2],
};
#[cfg(windows)]
const IID_IAUDIO_CAPTURE_CLIENT: Guid = Guid {
    data1: 0xC8ADBD64, data2: 0xE71E, data3: 0x48A0,
    data4: [0xA4, 0xDE, 0x18, 0x5C, 0x39, 0x5C, 0xD3, 0x17],
};
#[cfg(windows)]
const SUBTYPE_IEEE_FLOAT: Guid = Guid {
    data1: 0x00000003, data2: 0x0000, data3: 0x0010,
    data4: [0x80, 0x00, 0x00, 0xAA, 0x00, 0x38, 0x9B, 0x71],
};

#[cfg(windows)]
#[link(name = "ole32")]
extern "system" {
    fn CoInitializeEx(pv_reserved: *mut std::ffi::c_void, dw_co_init: u32) -> i32;
    fn CoUninitialize();
    fn CoCreateInstance(
        rclsid: *const Guid,
        p_unk_outer: *mut std::ffi::c_void,
        dw_cls_context: u32,
        riid: *const Guid,
        ppv: *mut *mut std::ffi::c_void,
    ) -> i32;
    fn CoTaskMemFree(pv: *mut std::ffi::c_void);
}

#[cfg(windows)]
#[inline]
unsafe fn com_method(obj: *mut std::ffi::c_void, idx: usize) -> usize {
    let vtbl = *(obj as *const *const usize);
    *vtbl.add(idx)
}

#[cfg(windows)]
#[inline]
unsafe fn com_release(obj: *mut std::ffi::c_void) {
    if !obj.is_null() {
        let f: extern "system" fn(*mut std::ffi::c_void) -> u32 = std::mem::transmute(com_method(obj, 2));
        let _ = f(obj);
    }
}

#[cfg(windows)]
unsafe fn get_device_id(device: *mut std::ffi::c_void) -> Option<String> {
    let get_id: extern "system" fn(*mut std::ffi::c_void, *mut *mut u16) -> i32 =
        std::mem::transmute(com_method(device, 5));
    let mut wide_ptr: *mut u16 = std::ptr::null_mut();
    if get_id(device, &mut wide_ptr) < 0 || wide_ptr.is_null() {
        return None;
    }
    let mut len = 0usize;
    while len < 512 && *wide_ptr.add(len) != 0 {
        len += 1;
    }
    let id = String::from_utf16_lossy(std::slice::from_raw_parts(wide_ptr, len));
    CoTaskMemFree(wide_ptr as *mut std::ffi::c_void);
    Some(id)
}

#[cfg(windows)]
fn run_wasapi_loop(gen: u64) -> Result<bool, String> {
    use std::ffi::c_void;
    use std::ptr;
    unsafe {
        let _ = CoInitializeEx(ptr::null_mut(), 0); // COINIT_MULTITHREADED
        struct CoUninit;
        impl Drop for CoUninit { fn drop(&mut self) { unsafe { CoUninitialize(); } } }
        let _guard = CoUninit;

        let mut enumerator: *mut c_void = ptr::null_mut();
        let hr = CoCreateInstance(
            &CLSID_MM_DEVICE_ENUMERATOR,
            ptr::null_mut(),
            0x17, // CLSCTX_ALL
            &IID_IMM_DEVICE_ENUMERATOR,
            &mut enumerator,
        );
        if hr < 0 || enumerator.is_null() {
            return Err(format!("CoCreateInstance MMDeviceEnumerator failed: 0x{:08x}", hr as u32));
        }

        let get_default: extern "system" fn(*mut c_void, u32, u32, *mut *mut c_void) -> i32 =
            std::mem::transmute(com_method(enumerator, 4));
        let mut device: *mut c_void = ptr::null_mut();
        let hr_dev = get_default(enumerator, 0, 0, &mut device); // eRender, eConsole
        if hr_dev < 0 || device.is_null() {
            com_release(enumerator);
            return Err(format!("GetDefaultAudioEndpoint failed: 0x{:08x}", hr_dev as u32));
        }
        let init_dev_id = get_device_id(device);

        let activate: extern "system" fn(*mut c_void, *const Guid, u32, *mut c_void, *mut *mut c_void) -> i32 =
            std::mem::transmute(com_method(device, 3));
        let mut client: *mut c_void = ptr::null_mut();
        let hr_c = activate(device, &IID_IAUDIO_CLIENT, 0x17, ptr::null_mut(), &mut client);
        com_release(device);
        if hr_c < 0 || client.is_null() {
            com_release(enumerator);
            return Err(format!("Activate IAudioClient failed: 0x{:08x}", hr_c as u32));
        }

        let get_mix_fmt: extern "system" fn(*mut c_void, *mut *mut WaveFormatEx) -> i32 =
            std::mem::transmute(com_method(client, 8));
        let mut wfx_ptr: *mut WaveFormatEx = ptr::null_mut();
        let hr_f = get_mix_fmt(client, &mut wfx_ptr);
        if hr_f < 0 || wfx_ptr.is_null() {
            com_release(client);
            com_release(enumerator);
            return Err(format!("GetMixFormat failed: 0x{:08x}", hr_f as u32));
        }
        let wfx_ref = &*wfx_ptr;
        let src_rate = wfx_ref.n_samples_per_sec;
        let src_ch = wfx_ref.n_channels as usize;
        let bits = wfx_ref.w_bits_per_sample as usize;
        let block_align = wfx_ref.n_block_align as usize;
        if src_ch == 0 || src_rate == 0 || block_align == 0 {
            CoTaskMemFree(wfx_ptr as *mut c_void);
            com_release(client);
            com_release(enumerator);
            return Err(format!(
                "invalid WASAPI mix format: rate={} ch={} block_align={}",
                src_rate, src_ch, block_align
            ));
        }
        let is_float = if wfx_ref.w_format_tag == 3 {
            true
        } else if wfx_ref.w_format_tag == 0xFFFE && wfx_ref.cb_size >= 22 {
            let sub_ptr = (wfx_ptr as *const u8).add(24) as *const Guid;
            *sub_ptr == SUBTYPE_IEEE_FLOAT
        } else {
            false
        };

        let init_fn: extern "system" fn(*mut c_void, u32, u32, i64, i64, *const WaveFormatEx, *const Guid) -> i32 =
            std::mem::transmute(com_method(client, 3));
        let hr_i = init_fn(client, 0, 0x0002_0000, 1_000_000, 0, wfx_ptr, ptr::null()); // SHARED | LOOPBACK, 100ms
        CoTaskMemFree(wfx_ptr as *mut c_void);
        if hr_i < 0 {
            com_release(client);
            com_release(enumerator);
            return Err(format!("IAudioClient::Initialize failed: 0x{:08x}", hr_i as u32));
        }

        let get_svc: extern "system" fn(*mut c_void, *const Guid, *mut *mut c_void) -> i32 =
            std::mem::transmute(com_method(client, 14));
        let mut cap: *mut c_void = ptr::null_mut();
        let hr_s = get_svc(client, &IID_IAUDIO_CAPTURE_CLIENT, &mut cap);
        if hr_s < 0 || cap.is_null() {
            com_release(client);
            com_release(enumerator);
            return Err(format!("GetService IAudioCaptureClient failed: 0x{:08x}", hr_s as u32));
        }

        let start_fn: extern "system" fn(*mut c_void) -> i32 = std::mem::transmute(com_method(client, 10));
        let stop_fn: extern "system" fn(*mut c_void) -> i32 = std::mem::transmute(com_method(client, 11));
        let _ = start_fn(client);

        let out_ch = if src_ch == 1 { 1 } else { 2 };
        emit_json(&serde_json::json!({
            "op": "audio_info",
            "sampleRate": src_rate,
            "channels": src_ch,
            "bitsPerSmpl": bits,
            "float": is_float,
            "engine": "rust",
        }));

        let get_next: extern "system" fn(*mut c_void, *mut u32) -> i32 = std::mem::transmute(com_method(cap, 5));
        let get_buf: extern "system" fn(*mut c_void, *mut *const u8, *mut u32, *mut u32, *mut u64, *mut u64) -> i32 =
            std::mem::transmute(com_method(cap, 3));
        let rel_buf: extern "system" fn(*mut c_void, u32) -> i32 = std::mem::transmute(com_method(cap, 4));

        let mut pcm_buf: Vec<u8> = Vec::with_capacity((src_rate as usize / 20) * out_ch * 2);
        let mut rebound = false;
        let mut last_low = AUDIO_LOW_BW.load(Ordering::SeqCst);
        let mut endpoint_poll_ticks: u32 = 0;

        while AUDIO_RUNNING.load(Ordering::SeqCst) && AUDIO_GEN.load(Ordering::SeqCst) == gen {
            thread::sleep(std::time::Duration::from_millis(15));
            endpoint_poll_ticks += 1;
            if endpoint_poll_ticks >= 100 {
                endpoint_poll_ticks = 0;
                if let Some(ref orig_id) = init_dev_id {
                    let mut cur_dev: *mut c_void = ptr::null_mut();
                    if get_default(enumerator, 0, 0, &mut cur_dev) >= 0 && !cur_dev.is_null() {
                        let cur_id = get_device_id(cur_dev);
                        com_release(cur_dev);
                        if let Some(cid) = cur_id {
                            if &cid != orig_id {
                                rebound = true;
                                break;
                            }
                        }
                    }
                }
            }
            loop {
                let mut pkt_frames = 0u32;
                let r = get_next(cap, &mut pkt_frames) as u32;
                if r != 0 {
                    if matches!(r, 0x8889_0004 | 0x8889_000A | 0x8889_000F | 0x8889_0010 | 0x8889_0026 | 0x8007_0490) {
                        rebound = true;
                        break;
                    }
                    let _ = stop_fn(client);
                    com_release(cap);
                    com_release(client);
                    com_release(enumerator);
                    return Err(format!("GetNextPacketSize failed: 0x{r:08x}"));
                }
                if pkt_frames == 0 {
                    break;
                }
                let mut data_ptr: *const u8 = ptr::null();
                let mut num_frames = 0u32;
                let mut flags = 0u32;
                let mut dev_pos = 0u64;
                let mut qpc = 0u64;
                if get_buf(cap, &mut data_ptr, &mut num_frames, &mut flags, &mut dev_pos, &mut qpc) != 0 {
                    break;
                }
                if num_frames > 0 && !data_ptr.is_null() && (flags & 0x2) == 0 && block_align > 0 {
                    let raw = std::slice::from_raw_parts(data_ptr, num_frames as usize * block_align);
                    let mut non_zero = false;
                    let mut tmp = Vec::with_capacity(num_frames as usize * out_ch * 2);
                    let bytes_per_sample = (bits / 8).max(2);
                    for f in 0..num_frames as usize {
                        let f_off = f * block_align;
                        for c in 0..out_ch {
                            let s_off = f_off + c.min(src_ch - 1) * bytes_per_sample;
                            let sample_i16: i16 = if is_float && bytes_per_sample == 4 && s_off + 4 <= raw.len() {
                                let v = f32::from_le_bytes([raw[s_off], raw[s_off + 1], raw[s_off + 2], raw[s_off + 3]]);
                                (v.clamp(-1.0, 1.0) * 32767.0) as i16
                            } else if !is_float && bytes_per_sample == 4 && s_off + 4 <= raw.len() {
                                // 32-bit signed integer PCM: take upper 16 bits (MSB).
                                i16::from_le_bytes([raw[s_off + 2], raw[s_off + 3]])
                            } else if !is_float && bytes_per_sample == 3 && s_off + 3 <= raw.len() {
                                // 24-bit signed integer PCM: take upper 16 bits (MSB).
                                i16::from_le_bytes([raw[s_off + 1], raw[s_off + 2]])
                            } else if bytes_per_sample >= 2 && s_off + 2 <= raw.len() {
                                i16::from_le_bytes([raw[s_off], raw[s_off + 1]])
                            } else {
                                0
                            };
                            if sample_i16 != 0 {
                                non_zero = true;
                            }
                            tmp.extend_from_slice(&sample_i16.to_le_bytes());
                        }
                    }
                    if non_zero {
                        let low = AUDIO_LOW_BW.load(Ordering::SeqCst);
                        if low != last_low {
                            pcm_buf.clear();
                            last_low = low;
                        }
                        let (chunk, out_rate) = if low && src_rate >= 32000 {
                            (decimate_2x(&tmp, out_ch), src_rate / 2)
                        } else {
                            (tmp, src_rate)
                        };
                        pcm_buf.extend_from_slice(&chunk);
                        let target_frames = ((out_rate as usize) / 25).max(480);
                        if pcm_buf.len() >= target_frames * out_ch * 2 {
                            if !low {
                                let frames = pcm_buf.len() / (out_ch * 2);
                                emit_audio("pcm16", out_rate, out_ch, frames, &pcm_buf);
                            } else {
                                let (enc, frames) = encode_ima_adpcm(&pcm_buf, out_ch);
                                if !enc.is_empty() && frames > 0 {
                                    emit_audio("ima_adpcm", out_rate, out_ch, frames, &enc);
                                }
                            }
                            pcm_buf.clear();
                        }
                    }
                }
                let _ = rel_buf(cap, num_frames);
            }
            if rebound {
                break;
            }
        }

        let _ = stop_fn(client);
        com_release(cap);
        com_release(client);
        com_release(enumerator);
        Ok(rebound)
    }
}
