use super::*;
#[cfg(target_os = "macos")]
#[test]
#[ignore = "requires a real Metal GPU"]
fn temporal_admission_times_out_before_encoding_and_can_resume() {
    use objc2_metal::{MTLDevice, MTLSharedEvent};
    use std::time::Duration;
    use wgpu::hal::api::Metal;

    let gpu = GpuDevice::with_backend(0).unwrap();
    let event = unsafe { gpu.device.as_hal::<Metal>() }
        .unwrap()
        .raw_device()
        .newSharedEvent()
        .unwrap();
    unsafe { gpu.queue.as_hal::<Metal>() }
        .unwrap()
        .enable_strict_event_sync()
        .unwrap();
    let target = gpu.device.create_buffer(&wgpu::BufferDescriptor {
        label: None,
        size: 4,
        usage: wgpu::BufferUsages::COPY_DST,
        mapped_at_creation: false,
    });
    let mut encoder = gpu.device.create_command_encoder(&Default::default());
    encoder.clear_buffer(&target, 0, None);
    let command = encoder.finish();
    let signal = event.clone();
    // Release even if a future implementation accidentally ignores its deadline.
    let (done, release) = std::sync::mpsc::channel::<()>();
    std::thread::scope(|scope| {
        scope.spawn(move || {
            let _ = release.recv_timeout(Duration::from_secs(2));
            signal.setSignaledValue(1);
        });
        gpu.queue.exclusive_submit(|queue| {
            unsafe { queue.as_hal::<Metal>() }
                .unwrap()
                .add_wait_event(event, 1);
            queue.submit([command]);
        });
        let result = wait_for_temporal_inputs(&gpu, Duration::from_millis(20));
        drop(done);
        let error = result.unwrap_err();
        assert_eq!(
            crate::status::classify(error.as_ref(), crate::Status::Error),
            crate::Status::ContextFailed
        );
    });
    wait_for_temporal_inputs(&gpu, Duration::from_secs(5)).unwrap();
}

#[cfg(target_os = "macos")]
#[test]
#[ignore = "requires a real Metal GPU"]
fn tiled_clean_aux_matches_the_same_input_after_queue_renewal() {
    // Keep the test runner responsive if finish() ever blocks in Metal again.
    let (send, result) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let gpu = GpuDevice::with_backend(0).unwrap();
        let size = [1280, 720];
        let weights = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../oidn/weights/rt_hdr_calb_cnrm_large.tza");
        let mut filter = Denoiser::with_options(
            &gpu,
            size,
            Some(&weights),
            offline_options(REDUCED_WORKSPACE_MIB),
        )
        .unwrap();
        assert!(filter.prepared.info().parts > 1);
        let values: Vec<[f32; 4]> = (0..size[0] * size[1])
            .map(|i| [0.25 + (i % 11) as f32 / 32., 0.5, 1., 1.])
            .collect();
        let input = gpu
            .device
            .create_buffer_init(&wgpu::util::BufferInitDescriptor {
                label: Some("Tiled OIDN fixture"),
                contents: bytemuck::cast_slice(&values),
                usage: wgpu::BufferUsages::STORAGE,
            });
        let mut denoise = || {
            let (out, _) = filter.submit(&gpu, [&input; 3], 1, false).unwrap();
            gpu.queue.read_buffer(&gpu.device, out.slice(..)).unwrap()
        };
        let reference = denoise();
        gpu.queue.renew().unwrap();
        assert!(reference == denoise(), "Tiled output changed after renewal");
        send.send(()).unwrap();
    });
    result
        .recv_timeout(std::time::Duration::from_secs(90))
        .unwrap();
}

#[test]
fn normalization_shader_is_valid_wgsl() {
    let module =
        naga::front::wgsl::parse_str(&crate::postprocess::sources().unwrap().normalize).unwrap();
    naga::valid::Validator::new(
        naga::valid::ValidationFlags::all(),
        naga::valid::Capabilities::all(),
    )
    .validate(&module)
    .unwrap();
}

#[test]
#[ignore = "requires native OIDN on a real GPU"]
fn offline_oidn_uses_checked_automatic_layouts() {
    let _test = crate::abi_test_lock();
    let gpu = GpuDevice::with_backend(1).unwrap();
    let size = [448, 32];
    for budget in [None, Some(128 << 20)] {
        let filter = Denoiser::new_offline(&gpu, size, None, budget).unwrap();
        let info = filter.prepared.info();
        assert_eq!(info.route, oidn_webgpu::Route::Whole);
        assert_eq!(info.parts, 1);
        assert!(info.runtime_checks);
    }
    let render = Denoiser::new(&gpu, size, None).unwrap();
    assert_eq!(render.prepared.info().route, oidn_webgpu::Route::Whole);
    assert_eq!(render.prepared.info().parts, 1);
}

#[test]
#[ignore = "requires native OIDN on a real GPU"]
fn offline_large_bounds_all_three_workspaces() {
    let _test = crate::abi_test_lock();
    let gpu = GpuDevice::with_backend(1).unwrap();
    let weights =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../../oidn/weights/rt_hdr_calb_cnrm_large.tza");
    for (budget, limit) in [
        (None, OFFLINE_WORKSPACE_MIB),
        (Some(4 << 30), REDUCED_WORKSPACE_MIB),
    ] {
        let filter = Denoiser::new_offline(&gpu, [1920, 1080], Some(&weights), budget).unwrap();
        let guides = &filter.auxiliary.as_ref().unwrap().prepared;
        let networks = std::iter::once(&filter.prepared).chain(guides);
        for (name, net) in ["color", "albedo", "normal"].into_iter().zip(networks) {
            let info = net.info();
            eprintln!("{name} ({limit} MiB) {:?} x {}", info.route, info.parts);
            assert!(info.runtime_checks);
            assert!(info.workspace_bytes <= u64::from(limit) << 20);
            assert!(info.parts > 1);
            if info.precision == oidn_webgpu::Precision::Fp16
                && gpu.device.limits().max_storage_buffer_binding_size >= 512 << 20
            {
                assert_eq!(info.route, oidn_webgpu::Route::Strips);
            }
        }
    }
}

#[test]
#[ignore = "requires native OIDN on a real GPU"]
fn accumulated_inputs_match_the_documented_rust_api_and_retained_outputs() {
    let _test = crate::abi_test_lock();
    let gpu = GpuDevice::with_backend(0).unwrap();
    let size = [17, 13];
    let samples = 4;
    let pixels = size[0] as usize * size[1] as usize;
    let mut color = Vec::new();
    let mut albedo = Vec::new();
    let mut normal = Vec::new();
    for i in 0..pixels {
        let coverage = if i % 5 == 0 {
            0.
        } else if i % 3 == 0 {
            0.5
        } else {
            1.
        };
        color.extend(
            [
                0.2 + (i % 11) as f32 * 0.01,
                0.3,
                0.4,
                0.25 + (i % 3) as f32 * 0.25,
            ]
            .map(|v| v * samples as f32),
        );
        albedo.extend([0.3, 0.4, 0.5, coverage].map(|v| v * samples as f32));
        normal.extend([-0.4, 0.5, -0.1, 1.].map(|v| v * samples as f32));
    }
    let upload = |values: &[f32]| {
        gpu.device
            .create_buffer_init(&wgpu::util::BufferInitDescriptor {
                label: Some("Accumulated OIDN test input"),
                contents: &values
                    .iter()
                    .flat_map(|v| v.to_le_bytes())
                    .collect::<Vec<_>>(),
                usage: wgpu::BufferUsages::STORAGE
                    | wgpu::BufferUsages::COPY_SRC
                    | wgpu::BufferUsages::COPY_DST,
            })
    };
    let source_color = upload(&color);
    let source_albedo = upload(&albedo);
    let source_normal = upload(&normal);
    let small =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../../oidn/weights/rt_hdr_alb_nrm_small.tza");
    for weights_path in [None, Some(small.as_path())] {
        let mut integrated = Denoiser::new(&gpu, size, weights_path).unwrap();
        for flat in [false, true] {
            let (result, _) = integrated
                .submit(
                    &gpu,
                    [&source_color, &source_albedo, &source_normal],
                    samples,
                    flat,
                )
                .unwrap();
            let resolved = crate::hdr::read(
                &gpu,
                [&source_color, &source_normal, &source_albedo],
                size,
                samples,
                flat,
            )
            .unwrap();
            let direct_color = upload(&resolved);
            let direct_albedo = upload(
                &albedo
                    .iter()
                    .map(|v| v / samples as f32)
                    .collect::<Vec<_>>(),
            );
            let direct_normal = upload(
                &normal
                    .iter()
                    .map(|v| v / samples as f32)
                    .collect::<Vec<_>>(),
            );
            let output = upload(&vec![0.; pixels * 4]);
            let weights = weights_path
                .map(std::fs::read)
                .transpose()
                .unwrap()
                .unwrap_or_else(|| {
                    include_bytes!("../../../oidn/weights/rt_hdr_alb_nrm.tza").to_vec()
                });
            let model = Model::from_tza(&weights).unwrap();
            let options = DenoiserOptions::default();
            let mut direct = Network::new(&gpu.device, &gpu.adapter, &model, options).unwrap();
            let mut prepared = direct
                .prepare(
                    size,
                    DenoiseBuffers {
                        color: (&direct_color).into(),
                        albedo: Some((&direct_albedo).into()),
                        normal: Some((&direct_normal).into()),
                        output: (&output).into(),
                    },
                )
                .unwrap();
            let mut encoder = gpu.device.create_command_encoder(&Default::default());
            prepared
                .encode(&mut encoder, DenoiseParams::default().with_input_scale(1.))
                .unwrap();
            gpu.queue.submit([encoder.finish()]);
            let read = |buffer: &wgpu::Buffer| {
                crate::read_average(&gpu.device, &gpu.queue, buffer, size[0], size[1], 1).unwrap()
            };
            let actual = read(&result);
            let expected = read(&output);
            let actual_f32: Vec<_> = actual
                .as_chunks::<4>()
                .0
                .iter()
                .map(|v| f32::from_le_bytes(*v))
                .collect();
            let expected_f32: Vec<_> = expected
                .as_chunks::<4>()
                .0
                .iter()
                .map(|v| f32::from_le_bytes(*v))
                .collect();
            let max_error = actual_f32
                .iter()
                .zip(&expected_f32)
                .map(|(a, b)| (a - b).abs())
                .fold(0., f32::max);
            assert!(max_error < 1e-5, "normalization mismatch: {max_error}");
            for (actual, original) in actual_f32
                .as_chunks::<4>()
                .0
                .iter()
                .zip(resolved.as_chunks::<4>().0)
            {
                assert!(actual[..3].iter().all(|v| v.is_finite() && *v >= 0.));
                assert_eq!(actual[3], original[3]);
            }
            // A later frame must not overwrite the result retained for display.
            let zeros = vec![0u8; color.len() * 4];
            gpu.queue.write_buffer(&source_color, 0, &zeros);
            integrated
                .submit(
                    &gpu,
                    [&source_color, &source_albedo, &source_normal],
                    samples,
                    flat,
                )
                .unwrap();
            assert_eq!(read(&result), actual);
            gpu.queue.write_buffer(
                &source_color,
                0,
                &color
                    .iter()
                    .flat_map(|v| v.to_le_bytes())
                    .collect::<Vec<_>>(),
            );
        }
    }
}
