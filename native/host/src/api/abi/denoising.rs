use super::*;

#[unsafe(no_mangle)]
pub unsafe extern "C" fn mt_render_set_denoiser(
    handle: u64,
    denoiser: *const MtRenderDenoiser,
    error_out: *mut c_char,
    capacity: usize,
) -> i32 {
    call(error_out, capacity, || {
        let options = if denoiser.is_null() {
            None
        } else {
            let d = unsafe { record(denoiser)? };
            if d.reserved != 0 {
                return Err(invalid("Reserved fields must be 0"));
            }
            let library = if d.library.is_null() {
                None
            } else {
                let text = unsafe { CStr::from_ptr(d.library) }
                    .to_str()
                    .map_err(|_| invalid("Library path must be UTF-8"))?;
                Some(std::path::PathBuf::from(text))
            };
            Some(DenoiserOptions {
                backend: d.backend,
                library,
                max_tile_size: 0,
                schedule: match d.schedule {
                    0 => DenoiseSchedule::Converged,
                    1 => DenoiseSchedule::Progressive,
                    2 => DenoiseSchedule::EverySample,
                    _ => return Err(invalid("Unknown denoise schedule")),
                },
            })
        };
        render_of(handle)?.set_denoiser(options)
    })
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn mt_render_set_oidn3_temporal(
    handle: u64,
    weights: *const c_char,
    width: u32,
    height: u32,
    schedule: u32,
    error_out: *mut c_char,
    capacity: usize,
) -> i32 {
    call(error_out, capacity, || {
        let options = unsafe { oidn3_options(weights, width, height)? };
        let schedule = match schedule {
            0 => DenoiseSchedule::Converged,
            1 => DenoiseSchedule::Progressive,
            2 => DenoiseSchedule::EverySample,
            _ => return Err(invalid("Unknown denoise schedule")),
        };
        render_of(handle)?.set_oidn3_temporal(Some(options), schedule)
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn mt_render_reset_temporal_history(
    handle: u64,
    error_out: *mut c_char,
    capacity: usize,
) -> i32 {
    call(error_out, capacity, || {
        render_of(handle)?.reset_temporal_history()
    })
}

unsafe fn oidn3_options(
    weights: *const c_char,
    width: u32,
    height: u32,
) -> Result<Oidn3TemporalOptions> {
    let weights = if weights.is_null() {
        None
    } else {
        Some(std::path::PathBuf::from(
            unsafe { CStr::from_ptr(weights) }
                .to_str()
                .map_err(|_| invalid("Weights path must be UTF-8"))?,
        ))
    };
    let upscale = match (width, height) {
        (0, 0) => Oidn3Upscale::Input,
        (0, _) | (_, 0) => return Err(invalid("Both reconstruction dimensions are required")),
        _ => Oidn3Upscale::Size([width, height]),
    };
    Ok(Oidn3TemporalOptions { weights, upscale })
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn mt_render_begin_oidn3_temporal(
    handle: u64,
    weights: *const c_char,
    width: u32,
    height: u32,
    error_out: *mut c_char,
    capacity: usize,
) -> i32 {
    unsafe {
        mt_render_begin_oidn3_temporal_with_warmup(
            handle,
            weights,
            width,
            height,
            DEFAULT_OIDN3_WARMUP_FRAMES,
            error_out,
            capacity,
        )
    }
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn mt_render_begin_oidn3_temporal_with_warmup(
    handle: u64,
    weights: *const c_char,
    width: u32,
    height: u32,
    warmup_frames: u32,
    error_out: *mut c_char,
    capacity: usize,
) -> i32 {
    call(error_out, capacity, || {
        render_of(handle)?.start_oidn3(
            unsafe { oidn3_options(weights, width, height)? },
            warmup_frames,
        )
    })
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn mt_render_push_oidn3_temporal(
    handle: u64,
    index: *mut u32,
    error_out: *mut c_char,
    capacity: usize,
) -> i32 {
    call(error_out, capacity, || {
        let frame = render_of(handle)?.push_oidn3()?;
        unsafe {
            write_optional(index, frame);
        }
        Ok(())
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn mt_render_end_oidn3_temporal(
    handle: u64,
    error_out: *mut c_char,
    capacity: usize,
) -> i32 {
    call(error_out, capacity, || render_of(handle)?.end_oidn3())
}
