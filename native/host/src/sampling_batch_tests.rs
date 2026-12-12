use super::*;

fn automatic() -> State {
    let mut state = State::new(&[]);
    state.adaptive = true;
    state.reset_adaptation();
    state
}
#[test]
fn automatic_batches_calibrate_then_bound_growth_and_back_off_on_slow_work() {
    let mut state = automatic();
    state.observe(4, Some(0.4), None, false);
    assert_eq!(state.limit(), 4);
    state.observe(4, Some(0.4), None, false);
    assert_eq!(state.limit(), 32);
    state.observe(32, Some(32.), None, false);
    assert_eq!(state.limit(), 8);
    state.observe(8, Some(160.), None, false);
    assert_eq!(state.limit(), 4);
}
#[test]
fn replay_limit_bounds_execution_error_batches_by_sample_cost() {
    let mut state = automatic();
    assert_eq!(state.replay_limit(true, 1), 1);
    assert_eq!(state.replay_limit(true, 4), 4);
    assert_eq!(state.replay_limit(true, 16), 4);

    for _ in 0..2 {
        state.observe(4, Some(0.4), None, false);
    }
    assert_eq!(state.limit(), 32);
    assert_eq!(state.replay_limit(false, 32), 32);
    assert_eq!(state.replay_limit(true, 32), 4);

    state.observe(1, Some(80.), None, false);
    assert_eq!(state.replay_limit(true, 4), 2);

    state.observe(1, Some(300.), None, false);
    assert_eq!(state.limit(), 4);
    assert_eq!(state.replay_limit(true, 4), 1);
}
#[test]
fn missing_timestamps_use_completed_wall_time_and_failed_work_never_enlarges_batches() {
    let mut state = automatic();
    for _ in 0..2 {
        state.observe(
            4,
            Some(f64::NAN),
            Some(std::time::Duration::from_millis(1)),
            false,
        );
    }
    assert_eq!(state.limit(), 32);
    state.observe(0, Some(1.), None, false);
    assert_eq!(state.limit(), 32);
    state.observe(32, Some(0.1), None, true);
    assert_eq!(state.limit(), 4);
    state.observe(4, Some(0.4), None, false);
    assert_eq!(state.limit(), 4);
    state.write_trace(0, &[]);
    state.observe(4, Some(0.4), None, false);
    assert_eq!(state.limit(), 4);
}
#[test]
fn hysteresis_and_explicit_caps_keep_submission_sizes_stable() {
    let mut state = automatic();
    for _ in 0..8 {
        state.observe(4, Some(1.6), None, false);
    }
    assert_eq!(
        state.limit(),
        8,
        "32 dispatches do not fit the growth margin"
    );
    for cap in [4, 8, 32] {
        state.set_limit(cap);
        for _ in 0..3 {
            state.observe(4, Some(0.004), None, false);
            state.observe(4, Some(400.), None, true);
        }
        assert_eq!(state.limit(), cap);
    }
}
#[test]
#[ignore = "requires a real GPU; run npm run native:ci:gpu"]
fn adaptive_large_flight_repair_and_partial_tail_preserve_all_accumulations() {
    let _test = crate::abi_test_lock();
    let _entry = crate::entry_lock();
    let gpu = GpuDevice::with_backend(1).unwrap();
    if gpu.info.backend != wgpu::Backend::Metal {
        return;
    }
    let (mut scene, mut assets, _) =
        crate::scene::prepare_retained(&crate::scene::tests::translated_camera_input(), true)
            .unwrap();
    scene.hwrt = Some(
        crate::hardware::capture_from_resources(&mut assets, scene.native_layout.as_ref().unwrap())
            .unwrap(),
    );
    let (renderer, mut target) = GpuScene::new(
        scene,
        &crate::RenderOptions {
            flags: 4,
            ..Default::default()
        },
        &assets,
        gpu.clone(),
    )
    .unwrap();
    let read = |target: &Target| {
        (0..4)
            .map(|i| {
                gpu.queue
                    .read_buffer(&gpu.device, target.output(i).unwrap().slice(..))
                    .unwrap()
            })
            .collect::<Vec<_>>()
    };
    renderer.add_samples(&mut target, 65).unwrap();
    let expected = read(&target);
    renderer.reset_target(&mut target).unwrap();
    {
        let mut state = target.sampling_batch.as_ref().unwrap().lock().unwrap();
        state.adaptive = true;
        state.reset_adaptation();
        for _ in 0..2 {
            state.observe(4, Some(0.4), None, false);
        }
        assert_eq!(state.limit(), 32);
    }
    gpu.recovery_test.lock().unwrap().replayed_ranges.clear();
    gpu.recovery_test.lock().unwrap().silent_sample = Some(20);
    renderer.add_samples(&mut target, 65).unwrap();
    assert_eq!(
        read(&target),
        expected,
        "adaptive slot growth or rollback changed samples"
    );
    assert!(
        !gpu.recovery_test.lock().unwrap().replayed_ranges.is_empty(),
        "tail failure must replay from the checkpoint"
    );
}

#[test]
#[ignore = "requires a real GPU; run npm run native:ci:gpu"]
fn batch_uniform_updates_and_slot_reuse_match_unbatched_outputs() {
    let _test = crate::abi_test_lock();
    let _entry = crate::entry_lock();
    for backend in [0, 1] {
        let gpu = GpuDevice::with_backend(backend).unwrap();
        let (mut scene, mut assets, retained) = crate::scene::prepare_retained(
            &crate::scene::tests::translated_camera_input(),
            backend == 1,
        )
        .unwrap();
        if backend == 1 {
            scene.hwrt = Some(
                crate::hardware::capture_from_resources(
                    &mut assets,
                    scene.native_layout.as_ref().unwrap(),
                )
                .unwrap(),
            );
        }
        let (mut renderer, mut target) = GpuScene::new(
            scene,
            &crate::RenderOptions {
                flags: if backend == 1 { 4 } else { 0 },
                ..Default::default()
            },
            &assets,
            gpu.clone(),
        )
        .unwrap();
        renderer.retained = Some(retained);
        // Exercise the encoder on Software too, independently of its
        // production eligibility (Metal hardware ray queries only).
        target.sampling_batch = Some(Mutex::new(State::new(&renderer.display_trace)));
        let read = |renderer: &GpuScene, target: &Target| {
            (0..3)
                .map(|kind| renderer.read_target(target, kind).unwrap())
                .collect::<Vec<_>>()
        };
        renderer.add_samples(&mut target, 65).unwrap();
        let before = read(&renderer, &target);
        let environment: Vec<_> = [
            1u32,
            0,
            0,
            0,
            0.15f32.to_bits(),
            0.65f32.to_bits(),
            0.3f32.to_bits(),
            1f32.to_bits(),
            0,
            0,
            0,
            0,
        ]
        .into_iter()
        .flat_map(u32::to_le_bytes)
        .collect();
        let updates = renderer
            .retained
            .as_ref()
            .unwrap()
            .environment(&environment)
            .unwrap();
        renderer.validate_lighting(&updates, Some(&target)).unwrap();
        renderer.update_lighting(&updates, Some(&target)).unwrap();
        renderer
            .retained
            .as_ref()
            .unwrap()
            .accept_lighting()
            .unwrap();
        renderer.reset_target(&mut target).unwrap();
        renderer.add_samples(&mut target, 65).unwrap();
        let changed = read(&renderer, &target);
        assert_ne!(changed[0], before[0], "background update was not visible");
        let cache = target.sampling_batch.take();
        renderer.reset_target(&mut target).unwrap();
        for _ in 0..65 {
            renderer.add_samples(&mut target, 1).unwrap();
        }
        assert_eq!(
            read(&renderer, &target),
            changed,
            "backend={backend}: stale trace parameters"
        );
        target.sampling_batch = cache;
        target.dispatch_audit = Some(crate::DispatchAudit::new(&gpu.device));
        for limit in [4, 8, 32] {
            target
                .sampling_batch
                .as_ref()
                .unwrap()
                .lock()
                .unwrap()
                .set_limit(limit);
            renderer.reset_target(&mut target).unwrap();
            gpu.recovery_test.lock().unwrap().replayed_ranges.clear();
            for count in [limit - 1, limit + 1, 65 - 2 * limit] {
                renderer.add_samples(&mut target, count).unwrap();
            }
            assert_eq!(
                read(&renderer, &target),
                changed,
                "backend={backend} limit={limit}: cached slots or partial batches"
            );
            crate::query_guard::assert_audit_attempts(
                &gpu,
                0,
                &renderer.read_dispatch_audit(&target, 0, 65).unwrap(),
            );
        }
        let uniform = gpu
            .queue
            .read_buffer(
                &gpu.device,
                target.buffers[&layout::resource::TRACE_UNIFORM].slice(..),
            )
            .unwrap();
        for (source, destination) in [
            (0, layout::ray_uniform::SAMPLE_COUNT),
            (4, layout::ray_uniform::BOUNCES),
            (8, layout::ray_uniform::SEQUENCE_SEED),
        ] {
            assert_eq!(
                &uniform[destination..destination + 4],
                &target.frames[64][source..source + 4]
            );
        }
    }
}
