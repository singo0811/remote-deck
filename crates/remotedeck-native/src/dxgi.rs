//! Zero-overhead Windows DXGI Desktop Duplication capturer using direct COM
//! vtable calls with a cached D3D11 staging texture and downscaled BGRA buffer.

#![cfg(windows)]

use remotedeck_protocol::DisplayInfo;
use std::ffi::c_void;
use std::ptr;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

#[repr(C)]
#[derive(Clone, Copy)]
struct Guid {
    data1: u32,
    data2: u16,
    data3: u16,
    data4: [u8; 8],
}

#[repr(C)]
#[derive(Clone, Copy, Default)]
struct Rect {
    left: i32,
    top: i32,
    right: i32,
    bottom: i32,
}

#[repr(C)]
struct DxgiOutputDesc {
    device_name: [u16; 32],
    desktop_coordinates: Rect,
    attached_to_desktop: i32,
    rotation: u32,
    monitor: usize,
}

#[repr(C)]
#[derive(Clone, Copy)]
struct DxgiSampleDesc {
    count: u32,
    quality: u32,
}

#[repr(C)]
#[derive(Clone, Copy)]
struct D3d11Texture2dDesc {
    width: u32,
    height: u32,
    mip_levels: u32,
    array_size: u32,
    format: u32,
    sample_desc: DxgiSampleDesc,
    usage: u32,
    bind_flags: u32,
    cpu_access_flags: u32,
    misc_flags: u32,
}

#[repr(C)]
struct D3d11MappedSubresource {
    p_data: *const u8,
    row_pitch: u32,
    depth_pitch: u32,
}

const IID_IDXGI_FACTORY1: Guid = Guid {
    data1: 0x770aae78,
    data2: 0xf26f,
    data3: 0x4dba,
    data4: [0xa8, 0x29, 0x25, 0x3c, 0x83, 0xd1, 0xb3, 0x87],
};
const IID_IDXGI_OUTPUT1: Guid = Guid {
    data1: 0x00cddea8,
    data2: 0x939b,
    data3: 0x4b83,
    data4: [0xa3, 0x40, 0xa6, 0x85, 0x22, 0x66, 0x66, 0xcc],
};
const IID_ID3D11_TEXTURE2D: Guid = Guid {
    data1: 0x6f15aaf2,
    data2: 0xd208,
    data3: 0x4e89,
    data4: [0x9a, 0xb4, 0x48, 0x95, 0x35, 0xd3, 0x4f, 0x9c],
};

const D3D_DRIVER_TYPE_UNKNOWN: u32 = 0;
const D3D_DRIVER_TYPE_HARDWARE: u32 = 1;
const D3D11_CREATE_DEVICE_BGRA_SUPPORT: u32 = 0x20;
const D3D11_SDK_VERSION: u32 = 7;
const D3D11_USAGE_STAGING: u32 = 3;
const D3D11_CPU_ACCESS_READ: u32 = 0x20000;
const DXGI_FORMAT_B8G8R8A8_UNORM: u32 = 87;
const DXGI_FORMAT_B8G8R8A8_UNORM_SRGB: u32 = 91;
const D3D11_MAP_READ: u32 = 1;
const DXGI_ERROR_WAIT_TIMEOUT: u32 = 0x887A_0027;
const DXGI_ERROR_ACCESS_LOST: u32 = 0x887A_0026;
const DXGI_ERROR_SESSION_DISCONNECTED: u32 = 0x887A_0028;

#[link(name = "d3d11")]
extern "system" {
    fn D3D11CreateDevice(
        p_adapter: *mut c_void,
        driver_type: u32,
        software: *mut c_void,
        flags: u32,
        p_feature_levels: *const u32,
        feature_levels: u32,
        sdk_version: u32,
        pp_device: *mut *mut c_void,
        p_feature_level: *mut u32,
        pp_immediate_context: *mut *mut c_void,
    ) -> i32;
}

#[link(name = "dxgi")]
extern "system" {
    fn CreateDXGIFactory1(riid: *const Guid, pp_factory: *mut *mut c_void) -> i32;
}

#[inline]
unsafe fn com_method(obj: *mut c_void, index: usize) -> usize {
    let vtbl = *(obj as *const *const usize);
    *vtbl.add(index)
}

#[inline]
unsafe fn com_release(obj: *mut c_void) {
    if !obj.is_null() {
        let f: extern "system" fn(*mut c_void) -> u32 = std::mem::transmute(com_method(obj, 2));
        let _ = f(obj);
    }
}

struct DxgiCapturer {
    device: *mut c_void,
    context: *mut c_void,
    dupl: *mut c_void,
    staging: *mut c_void,
    disp_id: i32,
    src_w: i32,
    src_h: i32,
    cached_w: i32,
    cached_h: i32,
    cached_bgra: Vec<u8>,
    x_map: Vec<(usize, usize, u32)>,
    x_map_key: (usize, usize),
    disabled_until: Option<Instant>,
}

unsafe impl Send for DxgiCapturer {}

impl DxgiCapturer {
    const fn new() -> Self {
        Self {
            device: ptr::null_mut(),
            context: ptr::null_mut(),
            dupl: ptr::null_mut(),
            staging: ptr::null_mut(),
            disp_id: -1,
            src_w: 0,
            src_h: 0,
            cached_w: 0,
            cached_h: 0,
            cached_bgra: Vec::new(),
            x_map: Vec::new(),
            x_map_key: (0, 0),
            disabled_until: None,
        }
    }

    fn release(&mut self) {
        unsafe {
            if !self.staging.is_null() {
                com_release(self.staging);
                self.staging = ptr::null_mut();
            }
            if !self.dupl.is_null() {
                com_release(self.dupl);
                self.dupl = ptr::null_mut();
            }
            if !self.context.is_null() {
                com_release(self.context);
                self.context = ptr::null_mut();
            }
            if !self.device.is_null() {
                com_release(self.device);
                self.device = ptr::null_mut();
            }
        }
        self.src_w = 0;
        self.src_h = 0;
        self.cached_w = 0;
        self.cached_h = 0;
    }

    fn ensure_init(&mut self, disp: &DisplayInfo) -> Result<(), String> {
        if let Some(until) = self.disabled_until {
            if Instant::now() < until {
                return Err("dxgi cooldown".into());
            }
        }
        if !self.dupl.is_null()
            && self.disp_id == disp.id
            && self.src_w == disp.width
            && self.src_h == disp.height
        {
            return Ok(());
        }
        self.release();

        unsafe {
            let mut factory: *mut c_void = ptr::null_mut();
            let mut matched_adapter: *mut c_void = ptr::null_mut();
            let mut matched_out1: *mut c_void = ptr::null_mut();

            if CreateDXGIFactory1(&IID_IDXGI_FACTORY1, &mut factory) >= 0 && !factory.is_null() {
                let enum_adapters1: extern "system" fn(*mut c_void, u32, *mut *mut c_void) -> i32 =
                    std::mem::transmute(com_method(factory, 12));
                for a_idx in 0..16u32 {
                    if !matched_out1.is_null() {
                        break;
                    }
                    let mut adapter: *mut c_void = ptr::null_mut();
                    if enum_adapters1(factory, a_idx, &mut adapter) < 0 || adapter.is_null() {
                        break;
                    }
                    let enum_outputs: extern "system" fn(*mut c_void, u32, *mut *mut c_void) -> i32 =
                        std::mem::transmute(com_method(adapter, 7));
                    for o_idx in 0..16u32 {
                        let mut out_ptr: *mut c_void = ptr::null_mut();
                        if enum_outputs(adapter, o_idx, &mut out_ptr) < 0 || out_ptr.is_null() {
                            break;
                        }
                        let get_desc: extern "system" fn(*mut c_void, *mut DxgiOutputDesc) -> i32 =
                            std::mem::transmute(com_method(out_ptr, 7));
                        let mut desc: DxgiOutputDesc = std::mem::zeroed();
                        if get_desc(out_ptr, &mut desc) >= 0
                            && desc.attached_to_desktop != 0
                            && desc.desktop_coordinates.left == disp.left
                            && desc.desktop_coordinates.top == disp.top
                            && (desc.desktop_coordinates.right - desc.desktop_coordinates.left) == disp.width
                            && (desc.desktop_coordinates.bottom - desc.desktop_coordinates.top) == disp.height
                        {
                            let qi: extern "system" fn(*mut c_void, *const Guid, *mut *mut c_void) -> i32 =
                                std::mem::transmute(com_method(out_ptr, 0));
                            let mut out1: *mut c_void = ptr::null_mut();
                            let hr = qi(out_ptr, &IID_IDXGI_OUTPUT1, &mut out1);
                            com_release(out_ptr);
                            if hr >= 0 && !out1.is_null() {
                                matched_out1 = out1;
                                matched_adapter = adapter;
                            }
                            break;
                        }
                        com_release(out_ptr);
                    }
                    if matched_adapter.is_null() {
                        com_release(adapter);
                    }
                }
                com_release(factory);
            }

            if matched_out1.is_null() {
                if !matched_adapter.is_null() {
                    com_release(matched_adapter);
                }
                self.disabled_until = Some(Instant::now() + Duration::from_secs(5));
                return Err("no matching DXGI output".into());
            }

            let mut dev: *mut c_void = ptr::null_mut();
            let mut ctx: *mut c_void = ptr::null_mut();
            let mut feat: u32 = 0;
            let hr = D3D11CreateDevice(
                matched_adapter,
                if matched_adapter.is_null() {
                    D3D_DRIVER_TYPE_HARDWARE
                } else {
                    D3D_DRIVER_TYPE_UNKNOWN
                },
                ptr::null_mut(),
                D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                ptr::null(),
                0,
                D3D11_SDK_VERSION,
                &mut dev,
                &mut feat,
                &mut ctx,
            );
            com_release(matched_adapter);
            if hr < 0 || dev.is_null() || ctx.is_null() {
                com_release(matched_out1);
                if !ctx.is_null() {
                    com_release(ctx);
                }
                if !dev.is_null() {
                    com_release(dev);
                }
                self.disabled_until = Some(Instant::now() + Duration::from_secs(10));
                return Err(format!("D3D11CreateDevice failed: 0x{:08x}", hr as u32));
            }

            let dup_out: extern "system" fn(*mut c_void, *mut c_void, *mut *mut c_void) -> i32 =
                std::mem::transmute(com_method(matched_out1, 22));
            let mut dupl: *mut c_void = ptr::null_mut();
            let hr_d = dup_out(matched_out1, dev, &mut dupl);
            com_release(matched_out1);
            if hr_d < 0 || dupl.is_null() {
                com_release(ctx);
                com_release(dev);
                self.disabled_until = Some(Instant::now() + Duration::from_secs(5));
                return Err(format!("DuplicateOutput failed: 0x{:08x}", hr_d as u32));
            }

            self.device = dev;
            self.context = ctx;
            self.dupl = dupl;
            self.disp_id = disp.id;
            self.src_w = disp.width;
            self.src_h = disp.height;
            Ok(())
        }
    }

    fn ensure_staging(&mut self, src_tex: *mut c_void) -> Result<(), String> {
        if !self.staging.is_null() {
            return Ok(());
        }
        unsafe {
            let get_desc: extern "system" fn(*mut c_void, *mut D3d11Texture2dDesc) =
                std::mem::transmute(com_method(src_tex, 10));
            let mut desc: D3d11Texture2dDesc = std::mem::zeroed();
            get_desc(src_tex, &mut desc);
            if desc.format != DXGI_FORMAT_B8G8R8A8_UNORM
                && desc.format != DXGI_FORMAT_B8G8R8A8_UNORM_SRGB
            {
                return Err(format!("unsupported DXGI format: {}", desc.format));
            }
            if desc.width as i32 != self.src_w || desc.height as i32 != self.src_h {
                return Err(format!(
                    "DXGI surface dimension mismatch: {}x{} != {}x{}",
                    desc.width, desc.height, self.src_w, self.src_h
                ));
            }
            desc.usage = D3D11_USAGE_STAGING;
            desc.bind_flags = 0;
            desc.cpu_access_flags = D3D11_CPU_ACCESS_READ;
            desc.misc_flags = 0;
            desc.mip_levels = 1;
            desc.array_size = 1;
            desc.sample_desc = DxgiSampleDesc { count: 1, quality: 0 };

            let create_tex: extern "system" fn(
                *mut c_void,
                *const D3d11Texture2dDesc,
                *const c_void,
                *mut *mut c_void,
            ) -> i32 = std::mem::transmute(com_method(self.device, 5));
            let mut staging: *mut c_void = ptr::null_mut();
            let hr = create_tex(self.device, &desc, ptr::null(), &mut staging);
            if hr < 0 || staging.is_null() {
                return Err(format!("CreateTexture2D staging failed: 0x{:08x}", hr as u32));
            }
            self.staging = staging;
            Ok(())
        }
    }

    fn copy_scaled(&mut self, src: *const u8, row_pitch: usize, out_w: usize, out_h: usize) {
        let src_w = self.src_w as usize;
        let src_h = self.src_h as usize;
        let dst = &mut self.cached_bgra;
        let x_map = &mut self.x_map;
        let x_map_key = &mut self.x_map_key;
        let need = out_w * out_h * 4;
        if dst.len() != need {
            dst.resize(need, 0);
        }
        unsafe {
            if out_w == src_w && out_h == src_h {
                let row_bytes = src_w * 4;
                for y in 0..src_h {
                    ptr::copy_nonoverlapping(
                        src.add(y * row_pitch),
                        dst.as_mut_ptr().add(y * row_bytes),
                        row_bytes,
                    );
                }
            } else if src_w * 2 >= out_w * 3 || src_h * 2 >= out_h * 3 {
                // Area-average (box) downscaling for >= 1.5x reduction so 3440->1920/1280
                // and 3840->1280 never drop 1px text strokes or shimmer.
                let mut x_bounds = Vec::with_capacity(out_w);
                for x in 0..out_w {
                    let x0 = (((x as u64) * (src_w as u64)) / (out_w as u64)) as usize;
                    let mut x1 = ((((x + 1) as u64) * (src_w as u64)) / (out_w as u64)) as usize;
                    if x1 <= x0 {
                        x1 = x0 + 1;
                    }
                    let x0 = x0.min(src_w - 1);
                    let x1 = x1.min(src_w);
                    x_bounds.push((x0, x1));
                }
                let dst_ptr = dst.as_mut_ptr();
                for y in 0..out_h {
                    let sy0 = (((y as u64) * (src_h as u64)) / (out_h as u64)) as usize;
                    let mut sy1 = ((((y + 1) as u64) * (src_h as u64)) / (out_h as u64)) as usize;
                    if sy1 <= sy0 {
                        sy1 = sy0 + 1;
                    }
                    let sy0 = sy0.min(src_h - 1);
                    let sy1 = sy1.min(src_h);
                    let ny = sy1 - sy0;
                    let mut d = dst_ptr.add(y * out_w * 4);
                    for &(sx0, sx1) in &x_bounds {
                        let count = (ny * (sx1 - sx0)) as u32;
                        let mut sum_b: u32 = 0;
                        let mut sum_g: u32 = 0;
                        let mut sum_r: u32 = 0;
                        for sy in sy0..sy1 {
                            let srow = src.add(sy * row_pitch);
                            for sx in sx0..sx1 {
                                let p = srow.add(sx * 4);
                                sum_b += *p as u32;
                                sum_g += *p.add(1) as u32;
                                sum_r += *p.add(2) as u32;
                            }
                        }
                        let half = count >> 1;
                        *d = ((sum_b + half) / count) as u8;
                        *d.add(1) = ((sum_g + half) / count) as u8;
                        *d.add(2) = ((sum_r + half) / count) as u8;
                        *d.add(3) = 255;
                        d = d.add(4);
                    }
                }
            } else {
                // Center-aligned 8-bit fixed-point bilinear interpolation for < 1.5x downscale or upscale.
                if *x_map_key != (src_w, out_w) {
                    x_map.clear();
                    x_map.reserve(out_w);
                    let max_sx = (src_w - 1) as f64;
                    let ratio_x = src_w as f64 / out_w as f64;
                    for x in 0..out_w {
                        let f = (((x as f64) + 0.5) * ratio_x - 0.5).clamp(0.0, max_sx);
                        let sx0 = f.floor() as usize;
                        let sx1 = (sx0 + 1).min(src_w - 1);
                        let wx = ((f - sx0 as f64) * 256.0).round() as u32;
                        x_map.push((sx0 * 4, sx1 * 4, wx.min(256)));
                    }
                    *x_map_key = (src_w, out_w);
                }
                let max_sy = (src_h - 1) as f64;
                let ratio_y = src_h as f64 / out_h as f64;
                let dst_ptr = dst.as_mut_ptr();
                for y in 0..out_h {
                    let f = (((y as f64) + 0.5) * ratio_y - 0.5).clamp(0.0, max_sy);
                    let sy0 = f.floor() as usize;
                    let sy1 = (sy0 + 1).min(src_h - 1);
                    let wy = (((f - sy0 as f64) * 256.0).round() as u32).min(256);
                    let iwy = 256 - wy;
                    let row0 = src.add(sy0 * row_pitch);
                    let row1 = src.add(sy1 * row_pitch);
                    let mut d = dst_ptr.add(y * out_w * 4);
                    for &(ox0, ox1, wx) in x_map.iter() {
                        let iwx = 256 - wx;
                        let w00 = iwx * iwy;
                        let w10 = wx * iwy;
                        let w01 = iwx * wy;
                        let w11 = wx * wy;
                        let p00 = row0.add(ox0);
                        let p10 = row0.add(ox1);
                        let p01 = row1.add(ox0);
                        let p11 = row1.add(ox1);
                        *d = (((*p00 as u32) * w00 + (*p10 as u32) * w10 + (*p01 as u32) * w01 + (*p11 as u32) * w11 + 32768) >> 16) as u8;
                        *d.add(1) = (((*p00.add(1) as u32) * w00 + (*p10.add(1) as u32) * w10 + (*p01.add(1) as u32) * w01 + (*p11.add(1) as u32) * w11 + 32768) >> 16) as u8;
                        *d.add(2) = (((*p00.add(2) as u32) * w00 + (*p10.add(2) as u32) * w10 + (*p01.add(2) as u32) * w01 + (*p11.add(2) as u32) * w11 + 32768) >> 16) as u8;
                        *d.add(3) = 255;
                        d = d.add(4);
                    }
                }
            }
        }
    }

    fn capture_ref<'a>(&'a mut self, disp: &DisplayInfo, out_w: i32, out_h: i32) -> Result<(&'a [u8], bool), String> {
        self.ensure_init(disp)?;
        unsafe {
            let acquire: extern "system" fn(*mut c_void, u32, *mut u8, *mut *mut c_void) -> i32 =
                std::mem::transmute(com_method(self.dupl, 8));
            let release_frame: extern "system" fn(*mut c_void) -> i32 =
                std::mem::transmute(com_method(self.dupl, 14));

            let mut frame_info = [0u8; 128];
            let mut res: *mut c_void = ptr::null_mut();
            let hr = acquire(self.dupl, 8, frame_info.as_mut_ptr(), &mut res);
            let hr_u = hr as u32;

            if hr_u == DXGI_ERROR_WAIT_TIMEOUT {
                if self.cached_w == out_w && self.cached_h == out_h && !self.cached_bgra.is_empty() {
                    return Ok((&self.cached_bgra, false));
                }
                return Err("dxgi wait timeout before first frame".into());
            }
            if hr < 0 || res.is_null() {
                let cd = if hr_u == DXGI_ERROR_ACCESS_LOST || hr_u == DXGI_ERROR_SESSION_DISCONNECTED {
                    Duration::from_secs(2)
                } else {
                    Duration::from_secs(5)
                };
                self.release();
                self.disabled_until = Some(Instant::now() + cd);
                return Err(format!("AcquireNextFrame failed: 0x{hr_u:08x}"));
            }

            let last_present = u64::from_le_bytes(frame_info[0..8].try_into().unwrap());
            let accum_frames = u32::from_le_bytes(frame_info[16..20].try_into().unwrap());
            if last_present == 0 && accum_frames == 0 {
                com_release(res);
                let _ = release_frame(self.dupl);
                if self.cached_w == out_w && self.cached_h == out_h && !self.cached_bgra.is_empty() {
                    return Ok((&self.cached_bgra, false));
                }
                // Very first DXGI AcquireNextFrame has no desktop present yet (black texture);
                // let caller fall back to GDI for frame 0 while keeping DXGI warm for frame 1+.
                return Err("dxgi initial blank frame".into());
            }

            let qi: extern "system" fn(*mut c_void, *const Guid, *mut *mut c_void) -> i32 =
                std::mem::transmute(com_method(res, 0));
            let mut tex: *mut c_void = ptr::null_mut();
            let hr_q = qi(res, &IID_ID3D11_TEXTURE2D, &mut tex);
            com_release(res);
            if hr_q < 0 || tex.is_null() {
                let _ = release_frame(self.dupl);
                return Err(format!("QI ID3D11Texture2D failed: 0x{:08x}", hr_q as u32));
            }

            if let Err(e) = self.ensure_staging(tex) {
                com_release(tex);
                let _ = release_frame(self.dupl);
                self.release();
                self.disabled_until = Some(Instant::now() + Duration::from_secs(2));
                return Err(e);
            }

            let copy_res: extern "system" fn(*mut c_void, *mut c_void, *mut c_void) =
                std::mem::transmute(com_method(self.context, 47));
            copy_res(self.context, self.staging, tex);
            com_release(tex);
            let _ = release_frame(self.dupl);

            let map_fn: extern "system" fn(
                *mut c_void,
                *mut c_void,
                u32,
                u32,
                u32,
                *mut D3d11MappedSubresource,
            ) -> i32 = std::mem::transmute(com_method(self.context, 14));
            let unmap_fn: extern "system" fn(*mut c_void, *mut c_void, u32) =
                std::mem::transmute(com_method(self.context, 15));

            let mut mapped: D3d11MappedSubresource = std::mem::zeroed();
            let hr_m = map_fn(self.context, self.staging, 0, D3D11_MAP_READ, 0, &mut mapped);
            if hr_m < 0 || mapped.p_data.is_null() {
                self.release();
                self.disabled_until = Some(Instant::now() + Duration::from_secs(2));
                return Err(format!("staging Map failed: 0x{:08x}", hr_m as u32));
            }
            let min_pitch = (self.src_w as usize).saturating_mul(4);
            if (mapped.row_pitch as usize) < min_pitch {
                unmap_fn(self.context, self.staging, 0);
                self.release();
                self.disabled_until = Some(Instant::now() + Duration::from_secs(5));
                return Err(format!(
                    "invalid DXGI row_pitch {} < {}",
                    mapped.row_pitch, min_pitch
                ));
            }

            self.copy_scaled(
                mapped.p_data,
                mapped.row_pitch as usize,
                out_w as usize,
                out_h as usize,
            );
            unmap_fn(self.context, self.staging, 0);
            self.cached_w = out_w;
            self.cached_h = out_h;
            Ok((&self.cached_bgra, true))
        }
    }
}

fn state() -> &'static Mutex<DxgiCapturer> {
    static STATE: OnceLock<Mutex<DxgiCapturer>> = OnceLock::new();
    STATE.get_or_init(|| Mutex::new(DxgiCapturer::new()))
}

/// Captures a DXGI frame into a reusable caller buffer and releases the DXGI
/// mutex immediately before any ffmpeg / PNG / JPEG I/O runs.
pub fn capture_dxgi_into(
    disp: &DisplayInfo,
    out_w: i32,
    out_h: i32,
    dst: &mut Vec<u8>,
) -> Result<bool, String> {
    let mut g = state().lock().map_err(|_| "dxgi lock poisoned".to_string())?;
    let (buf, changed) = g.capture_ref(disp, out_w, out_h)?;
    if dst.len() != buf.len() {
        dst.resize(buf.len(), 0);
    }
    dst.copy_from_slice(buf);
    Ok(changed)
}

pub fn release_dxgi() {
    if let Ok(mut g) = state().lock() {
        g.release();
    }
}
