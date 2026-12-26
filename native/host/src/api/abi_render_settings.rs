#[unsafe(no_mangle)]
pub unsafe extern "C" fn mt_render_set_options(
    handle: u64,
    options: *const MtRenderOptions,
    error_out: *mut c_char,
    capacity: usize,
) -> i32 {
    call(error_out, capacity, || {
        let mut settings = render_settings(&unsafe { read_render_options(options)? })?;
        render_of(handle)?.update_configuration(|current, _| {
            settings.region = current.region;
            *current = settings;
        })
    })
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn mt_render_set_region(
    handle: u64,
    x: u32,
    y: u32,
    width: u32,
    height: u32,
    error_out: *mut c_char,
    capacity: usize,
) -> i32 {
    call(error_out, capacity, || {
        render_of(handle)?.update_configuration(|settings, _| {
            settings.region = ([x, y, width, height] != [0; 4]).then_some(RenderRegion {
                x,
                y,
                width,
                height,
            });
        })
    })
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn mt_render_get_region(
    handle: u64,
    x: *mut u32,
    y: *mut u32,
    width: *mut u32,
    height: *mut u32,
    error_out: *mut c_char,
    capacity: usize,
) -> i32 {
    call(error_out, capacity, || {
        if [x, y, width, height].iter().any(|output| output.is_null()) {
            return Err(invalid("Missing render region output"));
        }
        let values = render_of(handle)?
            .settings()?
            .region
            .map_or([0; 4], |r| [r.x, r.y, r.width, r.height]);
        for (output, value) in [x, y, width, height].into_iter().zip(values) {
            unsafe { output.write(value) };
        }
        Ok(())
    })
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn mt_render_get_options(
    handle: u64,
    output: *mut MtRenderOptions,
    error_out: *mut c_char,
    capacity: usize,
) -> i32 {
    call(error_out, capacity, || {
        let settings = render_of(handle)?.settings()?;
        if output.is_null() {
            return Err(invalid("Null render options output"));
        }
        let size = unsafe { output.cast::<u32>().read() } as usize;
        unsafe { write_render_options(output, size, render_options(&settings)) }
    })
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn mt_render_set_auto_direct_light_candidates(
    handle: u64,
    enabled: u32,
    error_out: *mut c_char,
    capacity: usize,
) -> i32 {
    call(error_out, capacity, || {
        if enabled > 1 {
            return Err(invalid("auto direct-light candidates must be 0 or 1"));
        }
        render_of(handle)?.set_auto_direct_light_candidates(enabled != 0)
    })
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn mt_render_get_auto_direct_light_candidates(
    handle: u64,
    output: *mut u32,
    error_out: *mut c_char,
    capacity: usize,
) -> i32 {
    call(error_out, capacity, || {
        if output.is_null() {
            return Err(invalid("Missing auto direct-light candidates output"));
        }
        unsafe {
            *output = u32::from(render_of(handle)?.auto_direct_light_candidates()?);
        }
        Ok(())
    })
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn mt_render_set_volume_light_samples(
    handle: u64,
    samples: u32,
    error_out: *mut c_char,
    capacity: usize,
) -> i32 {
    call(error_out, capacity, || {
        render_of(handle)?.set_volume_light_samples(samples)
    })
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn mt_render_get_volume_light_samples(
    handle: u64,
    output: *mut u32,
    error_out: *mut c_char,
    capacity: usize,
) -> i32 {
    call(error_out, capacity, || {
        if output.is_null() {
            return Err(invalid("Missing volume light samples output"));
        }
        unsafe {
            *output = render_of(handle)?.volume_light_samples()?;
        }
        Ok(())
    })
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn mt_render_reset_options(
    handle: u64,
    error_out: *mut c_char,
    capacity: usize,
) -> i32 {
    call(error_out, capacity, || render_of(handle)?.reset_settings())
}

#[cfg(test)]
#[test]
#[ignore = "requires a real GPU"]
fn reset_render_options_clears_all_overrides() {
    let _guard = crate::abi_test_lock();
    let engine = register_engine(
        Engine::new(EngineOptions {
            backend: Backend::Software,
        })
        .unwrap(),
        None,
    )
    .unwrap();
    let settings = RenderSettings::fixed(64, 48);
    let mut options = render_options(&settings);
    let mut handle = 0;
    let err = std::ptr::null_mut();
    unsafe {
        assert_eq!(mt_render_create(engine, &options, &mut handle, err, 0), 0);
        assert_eq!(mt_render_set_region(handle, 1, 2, 12, 16, err, 0), 0);
        assert_eq!(
            mt_render_set_auto_direct_light_candidates(handle, 1, err, 0),
            0
        );
        let mut count = 0;
        assert_eq!(
            mt_render_get_volume_light_samples(handle, &mut count, err, 0),
            0
        );
        assert_eq!(count, 2);
        assert_eq!(mt_render_set_volume_light_samples(handle, 5, err, 0), 0);
        options.max_samples = 9;
        assert_eq!(mt_render_set_options(handle, &options, err, 0), 0);
        let render = render_of(handle).unwrap();
        assert!(render.auto_direct_light_candidates().unwrap());
        assert_eq!(render.volume_light_samples().unwrap(), 4);
        assert_eq!(mt_render_set_volume_light_samples(handle, 0, err, 0), 0);
        assert_eq!(render.volume_light_samples().unwrap(), 0);
        assert!(render.settings().unwrap().region.is_some());
        let previous = render.settings().unwrap();
        options.width = 8;
        assert_eq!(
            mt_render_set_options(handle, &options, err, 0),
            Status::InvalidArgument as i32
        );
        assert_eq!(render.settings().unwrap(), previous);
        assert!(render.auto_direct_light_candidates().unwrap());
        assert_eq!(mt_render_reset_options(handle, err, 0), 0);
        assert_eq!(render.settings().unwrap(), RenderSettings::default());
        assert!(!render.auto_direct_light_candidates().unwrap());
        assert_eq!(render.volume_light_samples().unwrap(), 2);
        drop(render);
        assert_eq!(mt_render_destroy(handle, err, 0), 0);
        assert_eq!(
            mt_render_reset_options(handle, err, 0),
            Status::InvalidHandle as i32
        );
        assert_eq!(mt_engine_destroy(engine, err, 0), 0);
    }
}
