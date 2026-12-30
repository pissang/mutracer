use super::*;

fn automatic() -> State {
    let mut state = State::new(&[], false);
    state.adaptive = true;
    state.reset_adaptation();
    state
}
#[test]
fn compute_and_fragment_use_their_own_flight_targets() {
    for (fragment, expected) in [(false, 32), (true, 4)] {
        let mut state = State::new(&[], fragment);
        for _ in 0..2 {
            state.observe(4, Some(9.), None);
        }
        assert_eq!(state.limit(), expected);
    }
}

#[test]
fn automatic_batches_calibrate_then_bound_growth_and_back_off_on_slow_work() {
    let mut state = automatic();
    state.observe(4, Some(0.4), None);
    assert_eq!(state.limit(), 4);
    state.observe(4, Some(0.4), None);
    assert_eq!(state.limit(), 32);
    state.observe(32, Some(2. * COMPUTE_TARGET_MS), None);
    assert_eq!(state.limit(), 8);
    state.observe(8, Some(2. * COMPUTE_TARGET_MS), None);
    assert_eq!(state.limit(), 4);
}
#[test]
fn missing_timestamps_use_completed_wall_time() {
    let mut state = automatic();
    for _ in 0..2 {
        state.observe(4, Some(f64::NAN), Some(std::time::Duration::from_millis(1)));
    }
    assert_eq!(state.limit(), 32);
    state.observe(0, Some(1.), None);
    assert_eq!(state.limit(), 32);
    state.write_trace(0, &[]);
    state.observe(4, Some(0.4), None);
    assert_eq!(state.limit(), 4);
}
#[test]
fn hysteresis_and_explicit_caps_keep_submission_sizes_stable() {
    let mut state = automatic();
    for _ in 0..8 {
        state.observe(4, Some(COMPUTE_TARGET_MS / 10.), None);
    }
    assert_eq!(
        state.limit(),
        8,
        "32 dispatches do not fit the growth margin"
    );
    for cap in [4, 8, 32] {
        state.set_limit(cap);
        for _ in 0..3 {
            state.observe(4, Some(0.004), None);
            state.observe(4, Some(400.), None);
        }
        assert_eq!(state.limit(), cap);
    }
}
#[test]
#[ignore = "requires a real GPU; run npm run native:ci:gpu"]
fn adaptive_large_flight_and_partial_tail_preserve_all_accumulations() {
    let _test = crate::abi_test_lock();
    let _entry = crate::entry_lock();
    let gpu = GpuDevice::with_backend(1).unwrap();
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
            state.observe(4, Some(0.4), None);
        }
        assert_eq!(state.limit(), 32);
    }
    renderer.add_samples(&mut target, 65).unwrap();
    assert_eq!(
        read(&target),
        expected,
        "adaptive slot growth changed samples"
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
        // production eligibility (hardware ray queries only).
        target.sampling_batch = Some(crate::Mutex::new(State::new(
            &renderer.display_trace,
            target.raster.fragment,
        )));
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
        for limit in [4, 8, 32] {
            target
                .sampling_batch
                .as_ref()
                .unwrap()
                .lock()
                .unwrap()
                .set_limit(limit);
            renderer.reset_target(&mut target).unwrap();
            for count in [limit - 1, limit + 1, 65 - 2 * limit] {
                renderer.add_samples(&mut target, count).unwrap();
            }
            assert_eq!(
                read(&renderer, &target),
                changed,
                "backend={backend} limit={limit}: cached slots or partial batches"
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
                &target.frame.at(64)[source..source + 4]
            );
        }
    }
}

#[test]
fn direct_sample_limit_calibrates_and_backs_off_with_cost() {
    let mut state = automatic();
    assert_eq!(state.direct_limit(), 1);
    state.observe(1, Some(0.25), None);
    assert_eq!(state.direct_limit(), DEFAULT_DISPATCHES);
    state.observe(4, Some(4. * COMPUTE_TARGET_MS / 2.), None);
    assert_eq!(state.direct_limit(), 2);
    state.observe(2, Some(3. * COMPUTE_TARGET_MS), None);
    assert_eq!(state.direct_limit(), 1);
    state.reset_accumulation();
    assert_eq!(state.direct_limit(), 1);
}
