// ---- Display ----

#[unsafe(no_mangle)]
pub unsafe extern "C" fn mt_display_settings_default(output: *mut MtDisplaySettings) -> i32 {
    if output.is_null() {
        return Status::InvalidArgument as i32;
    }
    unsafe { output.write(display_record(&DisplaySettings::default())) };
    0
}
#[repr(C)]
#[derive(Clone, Copy)]
pub struct MtUpscaleOptions {
    struct_size: u32,
    albedo_detail: u32,
    ratio_range: [f32; 2],
    depth_threshold: f32,
    coverage_threshold: f32,
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn mt_upscale_options_default(output: *mut MtUpscaleOptions) -> i32 {
    if output.is_null() {
        return Status::InvalidArgument as i32;
    }
    let defaults = EasuOptions::default();
    unsafe {
        output.write(MtUpscaleOptions {
            struct_size: std::mem::size_of::<MtUpscaleOptions>() as u32,
            albedo_detail: u32::from(defaults.albedo_detail),
            ratio_range: defaults.ratio_range,
            depth_threshold: defaults.depth_threshold,
            coverage_threshold: defaults.coverage_threshold,
        })
    };
    0
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn mt_display_add_upscale(
    handle: u64,
    options: *const MtUpscaleOptions,
    output: *mut u64,
    error_out: *mut c_char,
    capacity: usize,
) -> i32 {
    call(error_out, capacity, || {
        let options = unsafe { record(options)? };
        if output.is_null() {
            return Err(invalid("Null output"));
        }
        if options.albedo_detail > 1 {
            return Err(invalid("albedo_detail must be 0 or 1"));
        }
        let display = display_of(handle)?;
        let engine = display_engine(handle)?;
        let subscription = display.add_upscale(EasuOptions {
            albedo_detail: options.albedo_detail != 0,
            ratio_range: options.ratio_range,
            depth_threshold: options.depth_threshold,
            coverage_threshold: options.coverage_threshold,
        })?;
        let id = insert(Object::Upscale {
            engine,
            _subscription: subscription,
        })?;
        unsafe { output.write(id) };
        Ok(())
    })
}
#[unsafe(no_mangle)]
pub extern "C" fn mt_upscale_destroy(handle: u64, error_out: *mut c_char, capacity: usize) -> i32 {
    call(error_out, capacity, || {
        let removed = registry(|r| {
            let Some(Object::Upscale { engine, .. }) = r.objects.get(&handle) else {
                return Err(invalid_handle());
            };
            check_owner_thread(r, *engine)?;
            Ok(r.objects.remove(&handle))
        })?;
        // The subscription removes the pass outside the registry lock.
        drop(removed);
        Ok(())
    })
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn mt_display_aov_options_default(output: *mut MtAovDisplayOptions) -> i32 {
    if output.is_null() {
        return Status::InvalidArgument as i32;
    }
    unsafe { output.write(aov_display_record(AovDisplayOptions::default())) };
    0
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn mt_display_set_aov_options(
    handle: u64,
    options: *const MtAovDisplayOptions,
    error_out: *mut c_char,
    capacity: usize,
) -> i32 {
    call(error_out, capacity, || {
        let options = unsafe { record(options)? };
        let aov = AovDisplayOptions {
            depth_range: options.depth_range,
            position_scale: options.position_scale,
            motion_scale: options.motion_scale,
            id_component: match options.id_component {
                0 => AovIdComponent::Object,
                1 => AovIdComponent::Instance,
                2 => AovIdComponent::Material,
                3 => AovIdComponent::Primitive,
                _ => return Err(invalid("Unknown AOV ID component")),
            },
        };
        display_of(handle)?.update_settings(|current| current.aov = aov)
    })
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn mt_display_get_aov_options(
    handle: u64,
    output: *mut MtAovDisplayOptions,
    error_out: *mut c_char,
    capacity: usize,
) -> i32 {
    call(error_out, capacity, || unsafe {
        write_record(
            output,
            aov_display_record(display_of(handle)?.settings().aov),
        )
    })
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn mt_display_set_size(
    handle: u64,
    width: u32,
    height: u32,
    error_out: *mut c_char,
    capacity: usize,
) -> i32 {
    call(error_out, capacity, || {
        display_of(handle)?.set_size(width, height)
    })
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn mt_display_set_settings(
    handle: u64,
    settings: *const MtDisplaySettings,
    error_out: *mut c_char,
    capacity: usize,
) -> i32 {
    call(error_out, capacity, || {
        let mut settings = display_settings(unsafe { record(settings)? })?;
        display_of(handle)?.update_settings(|current| {
            settings.aov = current.aov;
            settings.agx_contrast = current.agx_contrast;
            settings.auto_exposure = current.auto_exposure;
            *current = settings;
        })
    })
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn mt_display_reset_settings(
    handle: u64,
    error_out: *mut c_char,
    capacity: usize,
) -> i32 {
    call(error_out, capacity, || {
        display_of(handle)?.set_settings(DisplaySettings::default())
    })
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn mt_display_get_settings(
    handle: u64,
    output: *mut MtDisplaySettings,
    error_out: *mut c_char,
    capacity: usize,
) -> i32 {
    call(error_out, capacity, || {
        let settings = display_of(handle)?.settings();
        unsafe { write_record(output, display_record(&settings)) }
    })
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn mt_display_present(
    handle: u64,
    render: u64,
    shown: *mut u32,
    presented: *mut MtPresented,
    error_out: *mut c_char,
    capacity: usize,
) -> i32 {
    call(error_out, capacity, || {
        if !presented.is_null() {
            unsafe { record(presented as *const MtPresented)? };
        }
        let display = display_of(handle)?;
        let result = display.present(&*render_of(render)?)?;
        unsafe {
            write_optional(shown, result.is_some() as u32);
            write_optional(presented, presented_record(result));
        }
        Ok(())
    })
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn mt_display_read_pixels(
    handle: u64,
    render: u64,
    format: u32,
    pixels: *mut c_void,
    size: usize,
    written: *mut usize,
    width: *mut u32,
    height: *mut u32,
    error_out: *mut c_char,
    capacity: usize,
) -> i32 {
    call(error_out, capacity, || {
        if format > 2 {
            return Err(invalid("Unknown display format"));
        }
        if written.is_null() {
            return Err(invalid("Null written"));
        }
        let display = display_of(handle)?;
        let render = render_of(render)?;
        let (w, h, rgba) = if format == 2 {
            display.read_rgba16f(&render)?
        } else {
            display.read_rgba8(&render)?
        };
        let bytes = if format == 1 {
            let mut bytes = Vec::new();
            let mut encoder = png::Encoder::new(&mut bytes, w, h);
            encoder.set_color(png::ColorType::Rgba);
            encoder.set_depth(png::BitDepth::Eight);
            encoder
                .write_header()
                .and_then(|mut writer| writer.write_image_data(&rgba))
                .map_err(|e| error(Status::Error, format!("PNG encoding failed: {e}")))?;
            bytes
        } else {
            rgba
        };
        unsafe {
            write_optional(width, w);
            write_optional(height, h);
            copy_out(&bytes, pixels, size, written)
        }
    })
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn mt_display_set_agx_contrast(
    handle: u64,
    contrast: f32,
    error_out: *mut c_char,
    capacity: usize,
) -> i32 {
    call(error_out, capacity, || {
        display_of(handle)?.update_settings(|current| current.agx_contrast = contrast)
    })
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn mt_display_get_agx_contrast(
    handle: u64,
    output: *mut f32,
    error_out: *mut c_char,
    capacity: usize,
) -> i32 {
    call(error_out, capacity, || unsafe {
        write_required(output, display_of(handle)?.settings().agx_contrast)
    })
}

#[test]
#[ignore = "requires a real GPU"]
fn concurrent_display_settings_preserve_independent_fields() {
    use std::ptr::null_mut;
    let _lock = crate::abi_test_lock();
    let engine = register_engine(
        Engine::new(EngineOptions {
            backend: Backend::Software,
        })
        .unwrap(),
        None,
    )
    .unwrap();
    let mut display = 0;
    assert_eq!(
        unsafe { mt_engine_display(engine, &mut display, null_mut(), 0) },
        0
    );
    assert_eq!(
        unsafe { mt_display_set_size(display, 64, 48, null_mut(), 0) },
        0
    );
    for i in 1..=64 {
        let value = 1. + i as f32 / 128.;
        let expected = DisplaySettings {
            tone_mapping_exposure: value,
            agx_contrast: value,
            aov: AovDisplayOptions {
                position_scale: value,
                ..Default::default()
            },
            ..Default::default()
        };
        let start = std::sync::Barrier::new(3);
        std::thread::scope(|scope| {
            scope.spawn(|| {
                let record = display_record(&expected);
                start.wait();
                assert_eq!(
                    unsafe { mt_display_set_settings(display, &record, null_mut(), 0) },
                    0
                );
            });
            scope.spawn(|| {
                let record = aov_display_record(expected.aov);
                start.wait();
                assert_eq!(
                    unsafe { mt_display_set_aov_options(display, &record, null_mut(), 0) },
                    0
                );
            });
            start.wait();
            assert_eq!(
                unsafe { mt_display_set_agx_contrast(display, value, null_mut(), 0) },
                0
            );
        });
        assert_eq!(display_of(display).unwrap().settings(), expected);
    }
    let size = display_of(display).unwrap().size();
    assert_eq!(
        unsafe { mt_display_reset_settings(display, null_mut(), 0) },
        0
    );
    assert_eq!(
        display_of(display).unwrap().settings(),
        DisplaySettings::default()
    );
    assert_eq!(display_of(display).unwrap().size(), size);
    assert_eq!(unsafe { mt_engine_destroy(engine, null_mut(), 0) }, 0);
}
#[repr(C)]
#[derive(Clone, Copy)]
pub struct MtAutoExposure {
    struct_size: u32,
    metering: u32,
    focus_point: [f32; 2],
    compensation: f32,
    min_ev: f32,
    max_ev: f32,
    speed_up: f32,
    speed_down: f32,
    highlight_protection: f32,
    locked: u32,
    timeline: u32,
    time: f64,
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn mt_auto_exposure_default(output: *mut MtAutoExposure) -> i32 {
    if output.is_null() {
        return Status::InvalidArgument as i32;
    }
    let o = AutoExposure::default();
    unsafe {
        output.write(MtAutoExposure {
            struct_size: std::mem::size_of::<MtAutoExposure>() as u32,
            metering: o.metering as u32,
            focus_point: o.focus_point,
            compensation: o.compensation,
            min_ev: o.min_ev,
            max_ev: o.max_ev,
            speed_up: o.speed_up,
            speed_down: o.speed_down,
            highlight_protection: o.highlight_protection,
            locked: o.locked as u32,
            timeline: 0,
            time: 0.,
        })
    };
    0
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn mt_display_set_auto_exposure(
    handle: u64,
    options: *const MtAutoExposure,
    error_out: *mut c_char,
    capacity: usize,
) -> i32 {
    call(error_out, capacity, || {
        let value = if options.is_null() {
            None
        } else {
            let o = unsafe { record(options)? };
            if o.timeline > 1 || o.locked > 1 {
                return Err(invalid("Invalid automatic exposure flags"));
            }
            Some(AutoExposure {
                metering: match o.metering {
                    0 => Metering::Average,
                    1 => Metering::CenterWeighted,
                    2 => Metering::Focus,
                    _ => return Err(invalid("Unknown metering mode")),
                },
                focus_point: o.focus_point,
                compensation: o.compensation,
                min_ev: o.min_ev,
                max_ev: o.max_ev,
                speed_up: o.speed_up,
                speed_down: o.speed_down,
                highlight_protection: o.highlight_protection,
                locked: o.locked != 0,
                time: (o.timeline != 0).then_some(o.time),
            })
        };
        display_of(handle)?.update_settings(|current| current.auto_exposure = value)
    })
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn mt_display_get_actual_exposure(
    handle: u64,
    output: *mut f32,
    error_out: *mut c_char,
    capacity: usize,
) -> i32 {
    call(error_out, capacity, || unsafe {
        write_required(output, display_of(handle)?.actual_exposure())
    })
}
#[unsafe(no_mangle)]
pub extern "C" fn mt_display_reset_exposure(
    handle: u64,
    error_out: *mut c_char,
    capacity: usize,
) -> i32 {
    call(error_out, capacity, || {
        display_of(handle)?.reset_exposure();
        Ok(())
    })
}
