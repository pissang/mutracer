use super::*;

#[unsafe(no_mangle)]
pub unsafe extern "C" fn mt_render_refine(
    handle: u64,
    status_out: *mut u32,
    error_out: *mut c_char,
    capacity: usize,
) -> i32 {
    call(error_out, capacity, || {
        let status = render_of(handle)?.refine()?;
        unsafe { write_optional(status_out, render_status(status)) };
        Ok(())
    })
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn mt_render_refine_preview(
    handle: u64,
    status_out: *mut u32,
    error_out: *mut c_char,
    capacity: usize,
) -> i32 {
    call(error_out, capacity, || {
        let status = render_of(handle)?.refine_preview()?;
        unsafe { write_optional(status_out, render_status(status)) };
        Ok(())
    })
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn mt_render_refine_until(
    handle: u64,
    budget_ms: f64,
    status_out: *mut u32,
    error_out: *mut c_char,
    capacity: usize,
) -> i32 {
    call(error_out, capacity, || {
        if !budget_ms.is_finite() || budget_ms < 0. {
            return Err(invalid("Invalid refill budget"));
        }
        let duration = Duration::try_from_secs_f64(budget_ms / 1000.)
            .map_err(|_| invalid("Invalid refill budget"))?;
        let deadline = Instant::now()
            .checked_add(duration)
            .ok_or_else(|| invalid("Invalid refill budget"))?;
        let render = render_of(handle)?;
        let cancel = arm_cancel(handle)?;
        let status = render.refine_until(deadline, Some(&cancel))?;
        unsafe { write_optional(status_out, render_status(status)) };
        Ok(())
    })
}
#[repr(C)]
#[derive(Clone, Copy)]
pub struct MtRefineOptions {
    struct_size: u32,
    batch_samples: u32,
    defer_resolve: u32,
    reserved: u32,
    target_batch_time_ms: f64,
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn mt_refine_options_default(output: *mut MtRefineOptions) -> i32 {
    if output.is_null() {
        return Status::InvalidArgument as i32;
    }
    unsafe {
        output.write(MtRefineOptions {
            struct_size: 24,
            batch_samples: u32::MAX,
            defer_resolve: 0,
            reserved: 0,
            target_batch_time_ms: 0.,
        })
    };
    0
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn mt_render_refine_with_options(
    handle: u64,
    options: *const MtRefineOptions,
    status_out: *mut u32,
    error_out: *mut c_char,
    capacity: usize,
) -> i32 {
    call(error_out, capacity, || {
        let options = unsafe { record(options)? };
        if options.reserved != 0 || options.defer_resolve > 1 {
            return Err(invalid("Invalid refine flags"));
        }
        let batch_samples = match options.batch_samples {
            u32::MAX => None,
            0 => Some(false),
            1 => Some(true),
            _ => return Err(invalid("Invalid batch_samples")),
        };
        let status = render_of(handle)?.refine_with_options(RefineOptions {
            batch_samples,
            target_batch_time_ms: (options.target_batch_time_ms != 0.)
                .then_some(options.target_batch_time_ms),
            defer_resolve: options.defer_resolve != 0,
        })?;
        unsafe { write_optional(status_out, render_status(status)) };
        Ok(())
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::ptr::{null, null_mut};

    #[test]
    #[ignore = "requires OIDN 3 weights and a real GPU"]
    fn sdk_oidn3_c_preview_reuses_hdr_and_restores_ordinary_refinement() {
        let _guard = crate::abi_test_lock();
        let engine = crate::api::tests::software_engine(Backend::Software).expect("GPU");
        engine.set_scene(&crate::api::tests::lit_scene()).unwrap();
        let owner = register_engine(engine.clone(), None).unwrap();
        let settings = RenderSettings {
            max_samples: 1,
            ..RenderSettings::fixed(32, 24)
        };
        let reference = Render::new(&engine, settings.clone()).unwrap();
        let mut handle = 0;
        let options = render_options(&settings);
        assert_eq!(
            unsafe { mt_render_create(owner, &options, &mut handle, null_mut(), 0) },
            0
        );
        assert_eq!(
            unsafe { mt_render_set_oidn3_temporal(handle, null(), 64, 48, 2, null_mut(), 0) },
            0
        );
        let mut camera = Camera::default();
        camera.world_matrix[14] = 4.;
        let deadline = Instant::now() + Duration::from_secs(45);
        let finish = |preview: bool| {
            let mut status = 0;
            let refine = if preview {
                mt_render_refine_preview
            } else {
                mt_render_refine
            };
            loop {
                assert!(Instant::now() < deadline);
                assert_eq!(unsafe { refine(handle, &mut status, null_mut(), 0) }, 0);
                assert_ne!(
                    status,
                    render_status(RenderStatus::Error),
                    "{:?}",
                    engine.last_error()
                );
                if status == render_status(RenderStatus::Finished) {
                    break;
                }
                std::thread::sleep(Duration::from_millis(1));
            }
            let mut info: MtRenderSnapshot = unsafe { std::mem::zeroed() };
            info.struct_size = std::mem::size_of::<MtRenderSnapshot>() as u32;
            assert_eq!(
                unsafe { mt_render_info(handle, &mut info, null_mut(), 0) },
                0
            );
            assert_eq!(info.samples, 1);
            assert_eq!(info.denoising, 0);
            info.denoised_samples
        };
        let read = |kind, len| {
            let mut pixels = vec![0f32; len];
            let mut written = 0;
            let bytes = std::mem::size_of_val(pixels.as_slice());
            assert_eq!(
                unsafe {
                    mt_render_read_pixels(
                        handle,
                        kind,
                        pixels.as_mut_ptr().cast(),
                        bytes,
                        &mut written,
                        null_mut(),
                        0,
                    )
                },
                0
            );
            assert_eq!(written, bytes);
            pixels
        };
        loop {
            camera.world_matrix[12] += 0.01;
            engine.set_camera(Some(camera)).unwrap();
            engine.update().unwrap();
            if finish(true) == 1 {
                break;
            }
        }
        let shared = read(0, 32 * 24 * 4);
        let image = read(3, 64 * 48 * 4);
        let oidn = Oidn3TemporalOptions {
            upscale: Oidn3Upscale::Size([64, 48]),
            ..Default::default()
        };
        let mut sequence = oidn.begin_with_warmup(&reference, 0).unwrap();
        sequence.render_frame(ConvergeOptions::new(1)).unwrap();
        assert!(shared == reference.read_pixels(PixelKind::Hdr).unwrap().data);
        assert!(image == reference.read_pixels(PixelKind::Denoised).unwrap().data);
        drop(sequence);
        assert_eq!(finish(false), 1);
        reference.converge(ConvergeOptions::new(1)).unwrap();
        assert!(read(0, 32 * 24 * 4) == reference.read_pixels(PixelKind::Hdr).unwrap().data);
        assert_eq!(unsafe { mt_render_destroy(handle, null_mut(), 0) }, 0);
        assert_eq!(unsafe { mt_engine_destroy(owner, null_mut(), 0) }, 0);
    }
}
