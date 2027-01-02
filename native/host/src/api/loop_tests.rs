use super::render_loop::{
    PreviewFrame, ProgressiveState, loop_status, preview_frame, waits_for_preview,
};
use super::tests::{assert_bytes, expected_descriptor, images, lit_scene, oracle, software_engine};
use super::*;
use crate::test_support::read_texture;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

#[test]
fn shared_postprocess_loop_policy_matches_js() {
    let Ok(path) = std::env::var("MUTRACER_POSTPROCESS_SOURCES") else {
        return;
    };
    let reference: serde_json::Value =
        serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();
    for case in reference["scales"].as_array().unwrap() {
        let a: Vec<f64> = serde_json::from_value(case["args"].clone()).unwrap();
        assert_eq!(
            super::render::next_preview_scale(a[0], a[1], a[2], a[3], a[4], a[5]),
            case["expected"].as_f64().unwrap()
        );
    }
    let base = Instant::now();
    for trace in reference["traces"].as_array().unwrap() {
        let mut state = ProgressiveState::default();
        for event in trace["events"].as_array().unwrap() {
            state = state.update(
                event["changed"].as_bool().unwrap(),
                event["active"].as_bool().unwrap(),
                base + Duration::from_secs_f64(event["now"].as_f64().unwrap() / 1e3),
                trace["idleMs"].as_f64().unwrap(),
            );
            let expected = &event["expected"];
            assert_eq!(state.changing, expected["changing"].as_bool().unwrap());
            assert_eq!(
                state.previous_changed,
                expected["previousChanged"].as_bool().unwrap()
            );
            let last = state
                .last_continuous_change
                .map(|v| v.duration_since(base).as_secs_f64() * 1e3);
            assert_eq!(last, expected["lastContinuousChange"].as_f64());
        }
    }
}

#[test]
#[ignore = "requires real GPU"]
fn coalesced_preview_collects_async_denoising_before_committing_motion() {
    struct HeldFilter {
        entered: std::sync::mpsc::Sender<()>,
        release: Mutex<std::sync::mpsc::Receiver<()>>,
        first: std::sync::atomic::AtomicBool,
    }
    impl CustomDenoiser for HeldFilter {
        fn input_mode(&self) -> DenoiseInputMode {
            DenoiseInputMode::ResidentGpu
        }
        fn denoise(
            &self,
            mut input: DenoiseInput,
            _: CancelToken,
        ) -> std::result::Result<DenoiseOutput, String> {
            if self.first.swap(false, std::sync::atomic::Ordering::AcqRel) {
                self.entered.send(()).unwrap();
                self.release
                    .lock()
                    .unwrap()
                    .recv_timeout(Duration::from_secs(30))
                    .map_err(|e| e.to_string())?;
            }
            let frame = input.resident.take().unwrap();
            let output = frame.buffers.color.clone();
            frame.submit([], output).map(DenoiseOutput::Resident)
        }
    }
    let _guard = crate::abi_test_lock();
    let engine = super::aov_tests::aov_engine(Backend::Software);
    engine.display().set_size(16, 12).unwrap();
    let scene = lit_scene();
    engine.set_scene(&scene).unwrap();
    let (entered, observed) = std::sync::mpsc::channel();
    let (release, released) = std::sync::mpsc::channel();
    let mut render_loop = RenderLoop::new(
        &engine,
        RenderLoopOptions {
            preview: Some(LoopRender::Settings(RenderSettings {
                max_samples: 1,
                ..RenderLoop::preview_settings()
            })),
            final_render: LoopRender::Settings(RenderSettings {
                max_samples: 1,
                ..Default::default()
            }),
            coalesce_scene_updates: true,
            select: Some(Box::new(|_| Selection::Preview)),
            ..Default::default()
        },
    )
    .unwrap();
    render_loop
        .preview()
        .unwrap()
        .set_custom_denoiser(
            Some(Arc::new(HeldFilter {
                entered,
                release: Mutex::new(released),
                first: std::sync::atomic::AtomicBool::new(true),
            })),
            DenoiseSchedule::EverySample,
        )
        .unwrap();
    let deadline = Instant::now() + Duration::from_secs(60);
    loop {
        render_loop.tick().unwrap();
        if observed.try_recv().is_ok() {
            break;
        }
        assert!(Instant::now() < deadline, "Preview filter did not start");
        std::thread::sleep(Duration::from_millis(1));
    }
    let before = render_loop.presentations();
    let mut camera = Camera::from_bytes(&scene[162 * 4..194 * 4]).unwrap();
    camera.world_matrix[12] += 0.1;
    engine.set_camera(Some(camera)).unwrap();
    for _ in 0..3 {
        render_loop.tick().unwrap();
    }
    assert!(
        engine.inputs_pending(),
        "Committed motion while preview inference was pending"
    );
    release.send(()).unwrap();
    let deadline = Instant::now() + Duration::from_secs(3);
    while render_loop.presentations() == before || engine.inputs_pending() {
        render_loop.tick().unwrap();
        assert!(
            Instant::now() < deadline,
            "Preview inference completed but the loop never resumed motion/presentation"
        );
        std::thread::sleep(Duration::from_millis(1));
    }
    assert!(render_loop.last_presented().is_some());
    assert!(!render_loop.preview().unwrap().denoising());
}

#[test]
fn progressive_state_starts_final_for_isolated_edits() {
    let t0 = Instant::now();
    let ms = |v: u64| t0 + Duration::from_millis(v);
    // An isolated change does not count as motion.
    let one = ProgressiveState::default().update(true, false, ms(0), 150.);
    assert!(one.previous_changed && !one.changing);
    assert_eq!(one.last_continuous_change, None);
    // Consecutive changes do, until the idle delay passes without changes.
    let two = one.update(true, false, ms(10), 150.);
    assert!(two.changing);
    assert_eq!(two.last_continuous_change, Some(ms(10)));
    let quiet = two.update(false, false, ms(150), 150.);
    assert!(quiet.changing && !quiet.previous_changed);
    assert!(!quiet.update(false, false, ms(160), 150.).changing);
    // Sync activity is motion and clears the consecutive-edit timer.
    let active = two.update(true, true, ms(20), 150.);
    assert!(active.changing && !active.previous_changed);
    assert_eq!(active.last_continuous_change, None);
    let released = active.update(false, false, ms(21), 150.);
    assert!(!released.changing);
    // After activity, the next change is isolated again.
    assert!(!released.update(true, false, ms(22), 150.).changing);
    // A negative delay behaves like zero.
    assert!(!two.update(false, false, ms(10), -5.).changing);
    assert!(!two.update(true, false, ms(11), 0.).changing);
}

#[test]
fn preview_frame_and_presentation_decisions_follow_the_browser_tick() {
    let converging = Some((RenderStatus::Converging, 0, false));
    // No owner: nothing pending.
    assert_eq!(
        preview_frame(false, None, converging, false),
        PreviewFrame::default()
    );
    // The preview owns the frame and is tracing its first sample: hold.
    assert_eq!(
        preview_frame(true, Some(true), converging, false),
        PreviewFrame {
            pending: true,
            tracing: true,
            holding: true
        }
    );
    // The final render owns it but became complete: a preview never replaces it.
    assert_eq!(
        preview_frame(false, Some(true), converging, false),
        PreviewFrame::default()
    );
    // Final incomplete, preview already has a sample: present it, do not hold.
    assert_eq!(
        preview_frame(
            false,
            Some(false),
            Some((RenderStatus::Converging, 1, false)),
            false
        ),
        PreviewFrame {
            pending: true,
            tracing: false,
            holding: false
        }
    );
    // Coalescing holds while the preview filters.
    let denoising = Some((RenderStatus::Denoising, 4, true));
    assert!(preview_frame(true, Some(false), denoising, true).holding);
    assert!(!preview_frame(true, Some(false), denoising, false).holding);
    // A preparing preview is not tracing.
    assert!(
        !preview_frame(
            true,
            Some(false),
            Some((RenderStatus::Preparing, 0, false)),
            false
        )
        .holding
    );

    // Preview selected and tracing its first sample: wait.
    assert!(waits_for_preview(
        true,
        true,
        RenderStatus::Converging,
        0,
        false,
        false,
        false,
        false
    ));
    // Preview with a sample: present it.
    assert!(!waits_for_preview(
        true,
        true,
        RenderStatus::Converging,
        1,
        false,
        false,
        true,
        false
    ));
    // Final selected: only coalescing with a filtering preview fallback waits.
    assert!(!waits_for_preview(
        true,
        false,
        RenderStatus::Converging,
        0,
        false,
        false,
        false,
        true
    ));
    assert!(waits_for_preview(
        true,
        false,
        RenderStatus::Converging,
        0,
        true,
        true,
        false,
        true
    ));
    assert!(!waits_for_preview(
        true,
        false,
        RenderStatus::Converging,
        0,
        true,
        true,
        true,
        true
    ));
    assert!(!waits_for_preview(
        false,
        true,
        RenderStatus::Converging,
        0,
        true,
        true,
        false,
        true
    ));

    assert_eq!(
        loop_status(RenderStatus::Error, true),
        RenderLoopStatus::Error
    );
    assert_eq!(
        loop_status(RenderStatus::Finished, true),
        RenderLoopStatus::Previewing
    );
    assert_eq!(
        loop_status(RenderStatus::Preparing, false),
        RenderLoopStatus::Preparing
    );
    assert_eq!(
        select_default(SelectInfo { changing: true }),
        Selection::Preview
    );
    assert_eq!(
        select_default(SelectInfo { changing: false }),
        Selection::Final
    );
}

#[test]
fn sync_activity_tracks_flags_and_deadlines() {
    let mut activity = SyncActivity::default();
    assert!(!activity.active());
    activity.set_active(true);
    assert!(activity.active());
    activity.set_active(false);
    activity.activate_for(Duration::from_millis(40));
    activity.activate_for(Duration::from_millis(1));
    assert!(activity.active());
    std::thread::sleep(Duration::from_millis(50));
    assert!(!activity.active());
    activity.set_active(true);
    activity.clear();
    assert!(!activity.active());
    let preview = RenderLoop::preview_settings();
    assert_eq!(preview.size, RenderSize::Scale(0.5));
    assert_eq!(preview.time_budget_ms, 80.);
    assert_eq!(preview.bounces, 2);
    assert!(!preview.bevel);
    assert_eq!(preview.dispersion_wavelengths, 1);
    assert_eq!(preview.direct_light_candidates, 2);
    assert_eq!(
        preview.adaptive_resolution,
        Some(AdaptiveResolution {
            target_frame_ms: 80.,
            min_scale: 0.125
        })
    );
    assert!(preview.validate().is_ok());
    let options = RenderLoopOptions::default();
    assert!(matches!(options.preview, Some(LoopRender::Default)));
    assert_eq!(options.idle_ms, 150.);
    assert!(!options.coalesce_scene_updates);
}

/// Moves the camera on every update while `moving`.
struct CameraSync {
    engine: Engine,
    activity: SyncActivity,
    moving: bool,
    step: u32,
    base: Camera,
}
impl LoopSync for CameraSync {
    fn update(&mut self) {
        if self.moving {
            self.step += 1;
            let mut camera = self.base;
            camera.world_matrix[12] = 0.2 + 0.02 * (self.step % 10) as f32;
            self.engine.set_camera(Some(camera)).unwrap();
        }
    }
    fn activity(&self) -> &SyncActivity {
        &self.activity
    }
    fn activity_mut(&mut self) -> &mut SyncActivity {
        &mut self.activity
    }
}
fn camera_sync(engine: &Engine) -> Arc<Mutex<CameraSync>> {
    let scene = lit_scene();
    Arc::new(Mutex::new(CameraSync {
        engine: engine.clone(),
        activity: SyncActivity::default(),
        moving: false,
        step: 0,
        base: Camera::from_bytes(&scene[162 * 4..194 * 4]).unwrap(),
    }))
}
fn tick_until_refill_lease(render_loop: &mut RenderLoop) {
    let deadline = Instant::now() + Duration::from_secs(120);
    loop {
        let status = render_loop.tick().unwrap();
        if render_loop.needs_refill() {
            return;
        }
        let render = render_loop.final_render();
        assert_ne!(
            status,
            RenderLoopStatus::Finished,
            "refill lease became unreachable after terminal completion: samples={}, settings={:?}, gpu_sample_ms={:?}, refill_ready={}, render_status={:?}",
            render.samples(),
            render.settings().unwrap(),
            render.gpu_sample_time_ms(),
            render.refill_ready(),
            render.status(),
        );
        assert_ne!(status, RenderLoopStatus::Error);
        assert!(Instant::now() < deadline, "loop stuck at {status:?}");
        std::thread::sleep(Duration::from_millis(1));
    }
}

fn tick_until(
    render_loop: &mut RenderLoop,
    done: impl Fn(&RenderLoop, RenderLoopStatus) -> bool,
) -> Vec<RenderLoopStatus> {
    let deadline = Instant::now() + Duration::from_secs(120);
    let mut seen = Vec::new();
    loop {
        let status = render_loop.tick().unwrap();
        if seen.last() != Some(&status) {
            seen.push(status);
        }
        if done(render_loop, status) {
            return seen;
        }
        assert_ne!(status, RenderLoopStatus::Error);
        assert!(Instant::now() < deadline, "loop stuck at {status:?}");
        std::thread::sleep(Duration::from_millis(1));
    }
}

#[test]
fn loop_converge_matches_a_fresh_l0_context() {
    let _test = crate::abi_test_lock();
    let Some(engine) = software_engine(Backend::Software) else {
        return;
    };
    engine.display().set_size(16, 12).unwrap();
    let scene = lit_scene();
    engine.set_scene(&scene).unwrap();
    let mut render_loop = RenderLoop::new(&engine, RenderLoopOptions::default()).unwrap();
    let preview = render_loop.preview().unwrap().clone();
    assert_eq!(preview.settings().unwrap(), RenderLoop::preview_settings());
    assert_eq!(render_loop.final_render().fallback_id(), Some(preview.id()));
    assert_eq!(render_loop.status(), RenderLoopStatus::Preparing);
    let statuses = Arc::new(Mutex::new(Vec::new()));
    let recorded = statuses.clone();
    let _status = render_loop
        .on_status(move |status, previous| recorded.lock().unwrap().push((previous, status)));
    let samples = Arc::new(Mutex::new(Vec::new()));
    let counted = samples.clone();
    let _samples = render_loop.on_sample(move |event| counted.lock().unwrap().push(event.samples));
    let mut options = ConvergeOptions::new(6);
    options.samples_per_batch = 4;
    let result = render_loop.converge(options).unwrap();
    assert_eq!(result.samples, 6);
    assert_eq!(render_loop.status(), RenderLoopStatus::Finished);
    assert_eq!(render_loop.samples(), 6);
    assert_eq!(
        render_loop.presented(),
        Some(render_loop.final_render().id())
    );
    assert_eq!(
        statuses.lock().unwrap().last(),
        Some(&(RenderLoopStatus::Converging, RenderLoopStatus::Finished))
    );
    assert_eq!(*samples.lock().unwrap(), vec![4, 6]);
    let settings = render_loop.final_render().settings().unwrap();
    assert_bytes(
        &images(render_loop.final_render()),
        &oracle(
            0,
            &expected_descriptor(&scene, [16, 12], 3, None),
            &settings.l0(settings.sample_cap(6), 0),
            6,
        ),
        "loop converge",
    );
}

#[test]
fn interaction_keeps_an_image_and_never_reverts_a_finished_final() {
    let _test = crate::abi_test_lock();
    let Some(engine) = software_engine(Backend::Software) else {
        return;
    };
    let display = engine.display();
    display.set_size(32, 24).unwrap();
    engine.set_scene(&lit_scene()).unwrap();
    let sync = camera_sync(&engine);
    let mut render_loop = RenderLoop::new(
        &engine,
        RenderLoopOptions {
            preview: Some(LoopRender::Default),
            final_render: LoopRender::Settings(RenderSettings {
                max_samples: 4,
                ..Default::default()
            }),
            syncs: vec![sync.clone()],
            ..Default::default()
        },
    )
    .unwrap();
    let preview = render_loop.preview().unwrap().id();
    let final_id = render_loop.final_render().id();
    assert_eq!(render_loop.final_render().fallback_id(), Some(preview));
    assert!(render_loop.needs_tick());
    tick_until(&mut render_loop, |l, s| {
        s == RenderLoopStatus::Finished && !l.needs_tick()
    });
    assert_eq!(render_loop.presented(), Some(final_id));
    let settled = read_texture(&engine.inner.gpu, &display.texture().unwrap());
    assert!(
        settled.chunks(4).any(|p| p[3] != 0),
        "settled image is blank"
    );

    // Continuous camera motion with an active sync: every frame shows an image.
    {
        let mut sync = sync.lock().unwrap();
        sync.moving = true;
        sync.set_active(true);
    }
    let mut statuses = Vec::new();
    let mut preview_shown = false;
    for _ in 0..40 {
        statuses.push(render_loop.tick().unwrap());
        assert!(render_loop.changing());
        let image = read_texture(&engine.inner.gpu, &display.texture().unwrap());
        assert!(image.chunks(4).any(|p| p[3] != 0), "blank frame");
        preview_shown |= render_loop.presented() == Some(preview);
        std::thread::sleep(Duration::from_millis(2));
    }
    assert!(
        preview_shown,
        "no preview frame was presented: {statuses:?}"
    );
    assert!(statuses.contains(&RenderLoopStatus::Previewing));
    assert_eq!(render_loop.samples(), 0);

    // Release: the final image replaces the preview and stays.
    {
        let mut sync = sync.lock().unwrap();
        sync.moving = false;
        sync.set_active(false);
    }
    let after = tick_until(&mut render_loop, |l, s| {
        s == RenderLoopStatus::Finished && !l.needs_tick()
    });
    assert!(!render_loop.changing());
    assert_eq!(render_loop.presented(), Some(final_id));
    assert_eq!(render_loop.samples(), 4);
    let finished = read_texture(&engine.inner.gpu, &display.texture().unwrap());
    for _ in 0..10 {
        assert_eq!(render_loop.tick().unwrap(), RenderLoopStatus::Finished);
        assert_eq!(render_loop.presented(), Some(final_id));
        assert!(!render_loop.needs_tick());
    }
    assert_eq!(
        read_texture(&engine.inner.gpu, &display.texture().unwrap()),
        finished
    );
    // A display edit re-presents the finished final image, not the preview.
    display
        .set_settings(DisplaySettings {
            tone_mapping_exposure: 2.,
            ..Default::default()
        })
        .unwrap();
    assert!(render_loop.needs_tick());
    assert_eq!(render_loop.tick().unwrap(), RenderLoopStatus::Finished);
    assert_eq!(render_loop.presented(), Some(final_id));
    assert_ne!(
        read_texture(&engine.inner.gpu, &display.texture().unwrap()),
        finished
    );
    assert!(!render_loop.needs_tick());
    // An engine edit needs a tick even before update.
    let mut moved = sync.lock().unwrap().base;
    moved.fov = 50.;
    engine.set_camera(Some(moved)).unwrap();
    assert!(render_loop.needs_tick());
    println!("loop statuses after release: {after:?}");
}

#[test]
fn final_render_presents_the_preview_until_it_is_complete() {
    let _test = crate::abi_test_lock();
    let Some(engine) = software_engine(Backend::Software) else {
        return;
    };
    engine.display().set_size(16, 12).unwrap();
    engine.set_scene(&lit_scene()).unwrap();
    let selection = Arc::new(Mutex::new(Selection::Preview));
    let chosen = selection.clone();
    let mut render_loop = RenderLoop::new(
        &engine,
        RenderLoopOptions {
            preview: Some(LoopRender::Settings(RenderSettings {
                max_samples: 1,
                ..RenderLoop::preview_settings()
            })),
            final_render: LoopRender::Settings(RenderSettings {
                max_samples: 2,
                ..Default::default()
            }),
            select: Some(Box::new(move |_| *chosen.lock().unwrap())),
            ..Default::default()
        },
    )
    .unwrap();
    let preview = render_loop.preview().unwrap().clone();
    let final_render = render_loop.final_render().clone();
    assert!(render_loop.presented_render().is_none());
    tick_until(&mut render_loop, |l, _| {
        l.presented() == Some(preview.id()) && preview.samples() == 1
    });
    assert_eq!(render_loop.status(), RenderLoopStatus::Previewing);
    assert_eq!(render_loop.samples(), 0);
    assert!(Arc::ptr_eq(
        render_loop.presented_render().unwrap(),
        &preview
    ));
    *selection.lock().unwrap() = Selection::Final;
    // The final render has no complete image: its fallback is presented.
    assert_eq!(render_loop.tick().unwrap(), RenderLoopStatus::Previewing);
    assert!(!final_render.complete());
    assert_eq!(render_loop.presented(), Some(preview.id()));
    assert!(Arc::ptr_eq(
        render_loop.presented_render().unwrap(),
        &preview
    ));
    let shown = engine.display().present(&final_render).unwrap().unwrap();
    assert!(shown.fallback);
    let statuses = tick_until(&mut render_loop, |l, s| {
        s == RenderLoopStatus::Finished && l.presented() == Some(final_render.id())
    });
    assert!(!statuses.contains(&RenderLoopStatus::Error));
    assert!(Arc::ptr_eq(
        render_loop.presented_render().unwrap(),
        &final_render
    ));
    assert!(
        !engine
            .display()
            .present(&final_render)
            .unwrap()
            .unwrap()
            .fallback
    );
    // Selecting the preview again shows it; the final image is not lost.
    *selection.lock().unwrap() = Selection::Preview;
    assert_eq!(render_loop.tick().unwrap(), RenderLoopStatus::Previewing);
    assert_eq!(final_render.samples(), 2);
}

#[test]
fn sync_activity_and_consecutive_edits_drive_changing() {
    let _test = crate::abi_test_lock();
    let Some(engine) = software_engine(Backend::Software) else {
        return;
    };
    engine.display().set_size(8, 6).unwrap();
    engine.set_scene(&lit_scene()).unwrap();
    let sync = camera_sync(&engine);
    let shared: SharedSync = sync.clone();
    let mut render_loop = RenderLoop::new(
        &engine,
        RenderLoopOptions {
            final_render: LoopRender::Settings(RenderSettings {
                max_samples: 1,
                ..Default::default()
            }),
            idle_ms: 60.,
            ..Default::default()
        },
    )
    .unwrap();
    render_loop.add_sync(shared.clone());
    render_loop.add_sync(shared.clone());
    tick_until(&mut render_loop, |_, s| s == RenderLoopStatus::Finished);
    assert!(!render_loop.changing());
    // Explicit activity without edits.
    sync.lock().unwrap().set_active(true);
    render_loop.tick().unwrap();
    assert!(render_loop.changing());
    assert!(render_loop.needs_tick());
    sync.lock().unwrap().set_active(false);
    render_loop.tick().unwrap();
    assert!(!render_loop.changing());
    sync.lock().unwrap().activate_for(Duration::from_millis(40));
    render_loop.tick().unwrap();
    assert!(render_loop.changing());
    std::thread::sleep(Duration::from_millis(50));
    render_loop.tick().unwrap();
    assert!(!render_loop.changing());
    // Consecutive edits without activity: changing until the idle delay passes.
    sync.lock().unwrap().moving = true;
    render_loop.tick().unwrap();
    assert!(!render_loop.changing(), "an isolated edit is not motion");
    render_loop.tick().unwrap();
    assert!(render_loop.changing());
    sync.lock().unwrap().moving = false;
    render_loop.tick().unwrap();
    assert!(render_loop.changing());
    std::thread::sleep(Duration::from_millis(70));
    render_loop.tick().unwrap();
    assert!(!render_loop.changing());
    // A removed sync is no longer updated or consulted.
    render_loop.remove_sync(&shared);
    sync.lock().unwrap().set_active(true);
    render_loop.tick().unwrap();
    assert!(!render_loop.changing());
    sync.lock().unwrap().dispose();
    assert!(!sync.lock().unwrap().active());
}

#[test]
fn unsubscribing_inside_a_callback_stops_later_events() {
    let _test = crate::abi_test_lock();
    let Some(engine) = software_engine(Backend::Software) else {
        return;
    };
    engine.display().set_size(8, 6).unwrap();
    engine.set_scene(&lit_scene()).unwrap();
    let mut render_loop = RenderLoop::new(
        &engine,
        RenderLoopOptions {
            final_render: LoopRender::Settings(RenderSettings {
                max_samples: 4,
                ..Default::default()
            }),
            ..Default::default()
        },
    )
    .unwrap();
    // Each callback drops its own subscription on its first call.
    fn once<S: Send + 'static>() -> (Arc<Mutex<Option<S>>>, Arc<Mutex<u32>>) {
        (Arc::new(Mutex::new(None)), Arc::new(Mutex::new(0)))
    }
    let (status_slot, status_calls) = once::<LoopSubscription>();
    let (slot, calls) = (status_slot.clone(), status_calls.clone());
    *status_slot.lock().unwrap() = Some(render_loop.on_status(move |_, _| {
        *calls.lock().unwrap() += 1;
        slot.lock().unwrap().take();
    }));
    let (loop_sample_slot, loop_sample_calls) = once::<LoopSubscription>();
    let (slot, calls) = (loop_sample_slot.clone(), loop_sample_calls.clone());
    *loop_sample_slot.lock().unwrap() = Some(render_loop.on_sample(move |_| {
        *calls.lock().unwrap() += 1;
        slot.lock().unwrap().take();
    }));
    let (render_slot, render_calls) = once::<Subscription>();
    let (slot, calls) = (render_slot.clone(), render_calls.clone());
    *render_slot.lock().unwrap() = Some(render_loop.final_render().on_sample(move |_| {
        *calls.lock().unwrap() += 1;
        slot.lock().unwrap().take();
    }));
    let (engine_slot, engine_calls) = once::<Subscription>();
    let (slot, calls) = (engine_slot.clone(), engine_calls.clone());
    *engine_slot.lock().unwrap() = Some(engine.on(move |_| {
        *calls.lock().unwrap() += 1;
        slot.lock().unwrap().take();
    }));
    // Control listeners that stay subscribed.
    let statuses = Arc::new(Mutex::new(0));
    let counted = statuses.clone();
    let _statuses = render_loop.on_status(move |_, _| *counted.lock().unwrap() += 1);
    let samples = Arc::new(Mutex::new(0));
    let counted = samples.clone();
    let _samples = render_loop.on_sample(move |_| *counted.lock().unwrap() += 1);
    let progress = Arc::new(Mutex::new(0));
    let counted = progress.clone();
    let _progress = engine.on(move |_| *counted.lock().unwrap() += 1);
    tick_until(&mut render_loop, |_, s| s == RenderLoopStatus::Finished);
    assert!(*statuses.lock().unwrap() >= 2);
    assert_eq!(*samples.lock().unwrap(), 4);
    assert!(*progress.lock().unwrap() >= 2);
    for (name, calls) in [
        ("loop status", &status_calls),
        ("loop sample", &loop_sample_calls),
        ("render sample", &render_calls),
        ("engine", &engine_calls),
    ] {
        assert_eq!(*calls.lock().unwrap(), 1, "{name}");
    }
}

#[test]
fn collect_accounts_a_batch_without_submitting_another() {
    let _test = crate::abi_test_lock();
    let Some(engine) = software_engine(Backend::Software) else {
        return;
    };
    engine.set_scene(&lit_scene()).unwrap();
    engine.update().unwrap();
    let render = Render::new(
        &engine,
        RenderSettings {
            max_samples: 8,
            size: RenderSize::Fixed {
                width: 16,
                height: 12,
            },
            ..Default::default()
        },
    )
    .unwrap();
    // Refine until one batch is in flight.
    let deadline = Instant::now() + Duration::from_secs(60);
    while !render.engine().lock().renders[&render.id()].in_flight() {
        render.refine().unwrap();
        assert!(Instant::now() < deadline);
    }
    let before = render.samples();
    while !render.collect().unwrap() {
        assert!(Instant::now() < deadline);
        std::thread::sleep(Duration::from_millis(1));
    }
    assert_eq!(render.samples(), before + 1);
    assert!(!render.engine().lock().renders[&render.id()].in_flight());
    assert!(render.complete());
    // Collecting again changes nothing; the next refine continues.
    assert!(render.collect().unwrap());
    assert_eq!(render.samples(), before + 1);
    render.refine().unwrap();
    assert!(render.engine().lock().renders[&render.id()].in_flight());
}

#[test]
#[ignore = "requires real GPU timestamps"]
fn refill_preserves_frame_ownership_expires_and_cancels_on_input() {
    let _test = crate::abi_test_lock();
    let engine = super::aov_tests::aov_engine(Backend::Software);
    engine.display().set_size(64, 48).unwrap();
    engine.set_scene(&lit_scene()).unwrap();
    let updates = Arc::new(std::sync::atomic::AtomicU32::new(0));
    struct CountSync(Arc<std::sync::atomic::AtomicU32>, SyncActivity);
    impl LoopSync for CountSync {
        fn update(&mut self) {
            self.0.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        }
        fn activity(&self) -> &SyncActivity {
            &self.1
        }
        fn activity_mut(&mut self) -> &mut SyncActivity {
            &mut self.1
        }
    }
    let sync: SharedSync = Arc::new(Mutex::new(CountSync(
        updates.clone(),
        SyncActivity::default(),
    )));
    let mut render_loop = RenderLoop::new(
        &engine,
        RenderLoopOptions {
            preview: None,
            final_render: LoopRender::Settings(RenderSettings {
                // Keep enough work and short tick batches to observe several
                // refill leases before this fixture reaches its sample cap.
                max_samples: 16384,
                // The first lease uses ample budget so it does not depend on
                // this machine's single-sample timing. Boundary checks below
                // set the tested budgets explicitly.
                time_budget_ms: 1000.,
                batch_samples: true,
                aovs: 1,
                aov_samples: 3,
                ..Default::default()
            }),
            syncs: vec![sync.clone()],
            ..Default::default()
        },
    )
    .unwrap();
    assert!(
        !render_loop.final_render().refill_ready(),
        "no queued sampling must not grant a refill"
    );
    tick_until_refill_lease(&mut render_loop);
    assert!(render_loop.final_render().gpu_sample_time_ms().unwrap() > 0.);
    let table: serde_json::Value = serde_json::from_str(include_str!(
        "../../../../tests/fixtures/display-schedule.json"
    ))
    .unwrap();
    for ms in table["refillSampleTimesMs"].as_array().unwrap() {
        let render = render_loop.final_render();
        let mut settings = render.settings().unwrap();
        settings.time_budget_ms = render.gpu_sample_time_ms().unwrap() * 21. / ms.as_f64().unwrap();
        render.set_settings(settings).unwrap();
        assert_eq!(
            render_loop.needs_refill(),
            ms.as_f64().unwrap() <= 21.,
            "an individual native sample must fit the input latency budget"
        );
    }

    let mut settings = render_loop.final_render().settings().unwrap();
    settings.time_budget_ms = 1.;
    render_loop.final_render().set_settings(settings).unwrap();
    let samples = render_loop.samples();
    let presentations = render_loop.presentations();
    let sync_updates = updates.load(std::sync::atomic::Ordering::Relaxed);
    let deadline = Instant::now() + Duration::from_millis(15);
    while render_loop.samples() == samples && Instant::now() < deadline {
        render_loop.refill().unwrap();
        std::thread::yield_now();
    }
    assert!(render_loop.samples() > samples);
    assert_eq!(render_loop.presentations(), presentations);
    assert_eq!(
        updates.load(std::sync::atomic::Ordering::Relaxed),
        sync_updates
    );
    render_loop.cancel_refill();
    assert!(!render_loop.refill().unwrap());
    tick_until_refill_lease(&mut render_loop);
    std::thread::sleep(Duration::from_millis(17));
    assert!(!render_loop.refill().unwrap());
    tick_until_refill_lease(&mut render_loop);
    sync.lock().unwrap().set_active(true);
    assert!(!render_loop.refill().unwrap());
    render_loop.tick().unwrap();
    let s = render_loop.final_render().settings().unwrap();
    assert!(
        s.batch_samples,
        "interaction must override one call, preserving user settings"
    );
    sync.lock().unwrap().set_active(false);
    let mut camera = Camera::default();
    camera.world_matrix[12] = 0.2;
    engine.set_camera(Some(camera)).unwrap();
    assert!(!render_loop.refill().unwrap());
    let events = Arc::new(Mutex::new(Vec::new()));
    let observed = events.clone();
    let _events = render_loop.on_sample(move |e| observed.lock().unwrap().push(e.samples));
    let mut display = engine.display().settings();
    display.channel = Channel::Depth;
    engine.display().set_settings(display).unwrap();
    tick_until(&mut render_loop, |_, s| s == RenderLoopStatus::Finished);
    assert_eq!(render_loop.final_render().aov_samples_rendered(), 3);
    assert_eq!(render_loop.samples(), render_loop.final_render().samples());
    assert!(
        events.lock().unwrap().is_empty(),
        "AOV samples must not emit beauty sample events"
    );
    assert!(!render_loop.needs_refill());
}

#[test]
#[ignore = "requires real GPU"]
fn jnlm_shapes_recompose_without_changing_accumulation() {
    let _test = crate::abi_test_lock();
    let engine = super::aov_tests::aov_engine(Backend::Software);
    let display = engine.display();
    display.set_size(24, 16).unwrap();
    engine.set_scene(&lit_scene()).unwrap();
    engine.update().unwrap();
    let render = Render::new(
        &engine,
        RenderSettings {
            max_samples: 16,
            ..Default::default()
        },
    )
    .unwrap();
    render
        .set_jnlm_display_filter(Some(JnlmOptions::default()))
        .unwrap();
    render.converge(ConvergeOptions::new(16)).unwrap();
    let hdr = render.read_pixels(PixelKind::Hdr).unwrap();
    let mut settings = display.settings();
    settings.vignette = 0.3;
    settings.bloom_intensity = 0.15;
    settings.tone_mapping_exposure = 1.2;
    display.set_settings(settings).unwrap();
    render.set_jnlm_display_filter(None).unwrap();
    let raw = display.read_rgba8(&render).unwrap().2;
    let mut images = Vec::new();
    for options in [
        JnlmOptions::default(),
        JnlmOptions {
            strength: 0.3,
            search_radius: 2,
            patch_radius: 0,
            albedo_bandwidth: 0.07,
            normal_bandwidth: 0.02,
            iterations: 1,
        },
        JnlmOptions {
            strength: 2.,
            search_radius: 7,
            patch_radius: 3,
            albedo_bandwidth: 0.2,
            normal_bandwidth: 0.1,
            iterations: 4,
        },
    ] {
        render.set_jnlm_display_filter(Some(options)).unwrap();
        let image = display.read_rgba8(&render).unwrap().2;
        assert_eq!(display.read_rgba8(&render).unwrap().2, image);
        assert_eq!(render.read_pixels(PixelKind::Hdr).unwrap(), hdr);
        assert_eq!(render.samples(), 16);
        images.push(image);
    }
    assert!(images.iter().any(|image| *image != raw));
    assert!(images.windows(2).any(|pair| pair[0] != pair[1]));
    render.set_jnlm_display_filter(None).unwrap();
    assert_eq!(display.read_rgba8(&render).unwrap().2, raw);
    if let Some(folder) = std::env::var_os("MUTRACER_JNLM_EVIDENCE") {
        let folder = std::path::PathBuf::from(folder);
        std::fs::create_dir_all(&folder).unwrap();
        std::fs::write(folder.join("raw.rgba8"), raw).unwrap();
        for (i, image) in images.iter().enumerate() {
            std::fs::write(folder.join(format!("shape-{i}.rgba8")), image).unwrap();
        }
    }
}

#[test]
#[ignore = "requires real GPU"]
fn jnlm_composes_and_exports_without_changing_beauty_and_large_oidn_prefilters_guides() {
    let _test = crate::abi_test_lock();
    let engine = super::aov_tests::aov_engine(Backend::Software);
    engine.display().set_size(24, 16).unwrap();
    engine.set_scene(&lit_scene()).unwrap();
    engine.update().unwrap();
    let render = Render::new(
        &engine,
        RenderSettings {
            max_samples: 8,
            ..Default::default()
        },
    )
    .unwrap();
    render
        .set_jnlm_display_filter(Some(JnlmOptions::default()))
        .unwrap();
    render.converge(ConvergeOptions::new(8)).unwrap();
    let hdr = render.read_pixels(PixelKind::Hdr).unwrap();
    let display = engine.display();
    let (_, _, filtered) = display.read_rgba8(&render).unwrap();
    assert_eq!(filtered.len(), 24 * 16 * 4);
    assert_eq!(
        display.read_rgba8(&render).unwrap().2,
        filtered,
        "a finished filter is stable"
    );
    render.set_jnlm_display_filter(None).unwrap();
    let raw = display.read_rgba8(&render).unwrap().2;
    assert_ne!(raw, filtered, "JNLM should filter this noisy scene");
    assert_eq!(render.read_pixels(PixelKind::Hdr).unwrap(), hdr);
    assert_eq!(render.samples(), 8);
    for filename in ["rt_hdr_alb_nrm_small.tza", "rt_hdr_calb_cnrm_large.tza"] {
        render
            .set_denoiser(Some(DenoiserOptions {
                backend: DENOISE_OIDN_WEBGPU,
                library: Some(
                    std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
                        .join("../../oidn/weights")
                        .join(filename),
                ),
                max_tile_size: 32,
                ..Default::default()
            }))
            .unwrap();
        render.converge(ConvergeOptions::new(8)).unwrap();
        assert!(
            render
                .read_pixels(PixelKind::Denoised)
                .unwrap()
                .data
                .iter()
                .all(|v| v.is_finite())
        );
        assert_eq!(render.read_pixels(PixelKind::Hdr).unwrap(), hdr);
    }
}

#[test]
#[ignore = "requires real GPU"]
fn grounded_background_edits_match_fresh_contexts() {
    use crate::scene_api::{Environment, GroundedBackground, Scene, Texture, TexturePixels};
    let _test = crate::abi_test_lock();
    let engine = super::aov_tests::aov_engine(Backend::Software);
    engine.display().set_size(16, 12).unwrap();
    let mut scene = Scene::new();
    let geometry = scene
        .add_geometry(crate::scene_api::Geometry::new(
            vec![-0.7, -0.5, 0., 0.7, -0.5, 0., 0., 0.5, 0.],
            vec![0, 1, 2],
        ))
        .unwrap();
    let material = scene
        .add_material(crate::scene_api::OpenPbrMaterial::default())
        .unwrap();
    scene
        .add_mesh(crate::scene_api::Mesh::new(geometry, material))
        .unwrap();
    let pixels: Vec<f32> = (0..4)
        .flat_map(|y| (0..8).flat_map(move |x| [x as f32 / 7., y as f32 / 3., 0.2, 1.]))
        .collect();
    let texture = scene
        .add_texture(Texture {
            pixels: TexturePixels::Rgba32F(pixels.into()),
            ..Texture::rgba8(8, 4, vec![])
        })
        .unwrap();
    scene
        .set_environment(Environment {
            texture: Some(texture),
            background: Some(texture),
            ..Default::default()
        })
        .unwrap();
    let mut camera = Camera::default();
    camera.world_matrix[13] = 1.;
    camera.world_matrix[14] = 3.;
    engine.set_camera(Some(camera)).unwrap();
    let settings = RenderSettings {
        max_samples: 2,
        bevel: false,
        dispersion_wavelengths: 1,
        ..Default::default()
    };
    let render = Render::new(&engine, settings.clone()).unwrap();
    let mut previous = None;
    for value in [
        Some(GroundedBackground {
            height: 1.6,
            radius: 32.,
            ground_height: 0.,
            center: [0., 0.],
        }),
        Some(GroundedBackground {
            height: 2.7,
            radius: 30.,
            ground_height: -0.2,
            center: [0.3, -0.2],
        }),
        None,
    ] {
        scene.set_grounded_background(value).unwrap();
        engine.set_scene_object(&scene).unwrap();
        engine.update().unwrap();
        render.converge(ConvergeOptions::new(2)).unwrap();
        let descriptor =
            expected_descriptor(&scene.descriptor().unwrap(), [16, 12], 0, Some(&camera));
        let actual = images(&render);
        assert_bytes(
            &actual,
            &oracle(0, &descriptor, &settings.l0(settings.sample_cap(2), 0), 2),
            "ground projection",
        );
        if let Some(before) = previous {
            assert_ne!(
                actual[0], before,
                "projection changes must reach the retained scene"
            );
        }
        previous = Some(actual[0].clone());
    }
}

#[test]
#[ignore = "requires real GPU"]
fn custom_loop_refine_until_respects_deadline_cancellation_and_display() {
    let _test = crate::abi_test_lock();
    let engine = super::aov_tests::aov_engine(Backend::Software);
    engine.display().set_size(64, 48).unwrap();
    engine.set_scene(&lit_scene()).unwrap();
    let mut render_loop = RenderLoop::new(
        &engine,
        RenderLoopOptions {
            preview: None,
            final_render: LoopRender::Settings(RenderSettings {
                max_samples: 16384,
                // Establish the initial refill lease independently of GPU
                // speed; the later deadline checks set their own budgets.
                time_budget_ms: 1000.,
                batch_samples: true,
                ..Default::default()
            }),
            ..Default::default()
        },
    )
    .unwrap();
    tick_until_refill_lease(&mut render_loop);
    let render = render_loop.final_render();
    let mut settings = render.settings().unwrap();
    settings.time_budget_ms = 1000.;
    render.set_settings(settings).unwrap();
    let cancel = CancelToken::new();
    cancel.cancel();
    let before = render.samples();
    render
        .refine_until(Instant::now() + Duration::from_secs(10), Some(&cancel))
        .unwrap();
    assert!(render.samples() >= before);
    // Restore a queued batch and ordinary presentation without the loop policy.
    render.refine().unwrap();
    engine.display().present(render).unwrap();
    let entered = Instant::now();
    render.refine_until(entered, None).unwrap();
    assert!(entered.elapsed() < Duration::from_secs(1));
    render.refine().unwrap();
    engine.display().present(render).unwrap();
    let warm = Instant::now();
    while render.gpu_sample_time_ms().is_none() && warm.elapsed() < Duration::from_secs(5) {
        render.refine().unwrap();
        engine.display().present(render).unwrap();
        std::thread::sleep(Duration::from_millis(1));
    }
    assert!(render.gpu_sample_time_ms().is_some());
    let before = render.samples();
    render
        .refine_until(Instant::now() + Duration::from_millis(100), None)
        .unwrap();
    assert!(
        render.samples() > before,
        "an application loop must collect/refill sampling: before={before}, after={}, status={:?}, ready={}, gpu={:?}",
        render.samples(),
        render.status(),
        render.refill_ready(),
        render.gpu_sample_time_ms()
    );
    // An auxiliary channel cannot grant a between-frame refill.
    let mut display = engine.display().settings();
    display.channel = Channel::Albedo;
    engine.display().set_settings(display).unwrap();
    let entered = Instant::now();
    render
        .refine_until(entered + Duration::from_secs(10), None)
        .unwrap();
    assert!(entered.elapsed() < Duration::from_secs(1));
    // Cancellation may arrive on another application thread during the wait.
    display.channel = Channel::Final;
    engine.display().set_settings(display).unwrap();
    render.refine().unwrap();
    engine.display().present(render).unwrap();
    let cancel = CancelToken::new();
    let other = cancel.clone();
    let worker = std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(5));
        other.cancel();
    });
    let entered = Instant::now();
    render
        .refine_until(entered + Duration::from_secs(10), Some(&cancel))
        .unwrap();
    worker.join().unwrap();
    assert!(entered.elapsed() < Duration::from_secs(1));
}

#[test]
#[ignore = "uses the GPU history and interactive RenderLoop"]
fn temporal_preview_reprojects_motion_and_hands_off_to_final() {
    use crate::scene_api::{Geometry, Mesh, OpenPbrMaterial, Scene};
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicBool, Ordering};

    let _test = crate::abi_test_lock();
    let engine = software_engine(Backend::Software).expect("GPU for temporal preview");
    engine.display().set_size(64, 48).unwrap();
    let mut scene = Scene::new();
    let geometry = scene
        .add_geometry(Geometry::new(
            vec![-2., -2., 0., 2., -2., 0., 2., 2., 0., -2., 2., 0.],
            vec![0, 1, 2, 0, 2, 3],
        ))
        .unwrap();
    let material = scene.add_material(OpenPbrMaterial::default()).unwrap();
    scene.add_mesh(Mesh::new(geometry, material)).unwrap();
    engine.set_scene_object(&scene).unwrap();
    let mut camera = Camera::default();
    camera.world_matrix[14] = 4.;
    engine.set_camera(Some(camera)).unwrap();
    let moving = Arc::new(AtomicBool::new(true));
    let activity = moving.clone();
    let mut loop_ = RenderLoop::new(
        &engine,
        RenderLoopOptions {
            preview: Some(LoopRender::Settings(RenderSettings {
                max_samples: 1,
                size: RenderSize::Scale(1.),
                adaptive_resolution: None,
                ..RenderLoop::preview_settings()
            })),
            final_render: LoopRender::Settings(RenderSettings {
                max_samples: 3,
                ..Default::default()
            }),
            select: Some(Box::new(move |_| {
                if activity.load(Ordering::Relaxed) {
                    Selection::Preview
                } else {
                    Selection::Final
                }
            })),
            coalesce_scene_updates: true,
            ..Default::default()
        },
    )
    .unwrap();
    let preview = loop_.preview().unwrap().clone();
    preview.set_viewer_temporal_preview(None, 0, 0).unwrap();
    let tick_until = |loop_: &mut RenderLoop, done: &dyn Fn(&RenderLoop) -> bool| {
        let deadline = Instant::now() + Duration::from_secs(20);
        while !done(loop_) && Instant::now() < deadline {
            assert_ne!(
                loop_.tick().unwrap(),
                RenderLoopStatus::Error,
                "{:?}",
                engine.last_error()
            );
            std::thread::sleep(Duration::from_millis(1));
        }
        assert!(
            done(loop_),
            "{:?}: {:?}",
            loop_.status(),
            engine.last_error()
        );
    };
    let finish_preview = |loop_: &mut RenderLoop| {
        let presented = loop_.presentations();
        tick_until(loop_, &|l| {
            l.presentations() > presented && preview.diagnostics().unwrap().denoised_samples == 1
        });
        preview.temporal_history_weights()
    };
    let first = finish_preview(&mut loop_);
    assert_eq!(first.iter().copied().fold(0., f32::max), 1.);

    camera.world_matrix[12] += 0.025;
    engine.set_camera(Some(camera)).unwrap();
    let second = finish_preview(&mut loop_);
    let reprojected = second.iter().filter(|&&weight| weight > 1.1).count();
    assert!(
        reprojected > 500,
        "{reprojected} pixels reused the moving history"
    );
    let same_pose = finish_preview(&mut loop_);
    assert!(
        same_pose.iter().copied().fold(0., f32::max) > second.iter().copied().fold(0., f32::max)
    );

    preview.set_viewer_temporal_preview(None, 0, 1).unwrap();
    let after_cut = finish_preview(&mut loop_);
    assert_eq!(after_cut.iter().copied().fold(0., f32::max), 1.);

    let weights = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../oidn/weights/rt_hdr_alb_nrm_small.tza");
    preview
        .set_viewer_temporal_preview(Some(weights), 0, 1)
        .unwrap();
    crate::display::effects_tests::take_order();
    #[cfg(feature = "viewer-support")]
    {
        let gpu = &engine.inner.gpu;
        if let Some(mut capture) = crate::profiling::viewer::Capture::new(&gpu.device) {
            capture.during(|| finish_preview(&mut loop_));
            let pending = capture.resolve(&gpu.device, &gpu.queue).unwrap();
            crate::GpuDevice::wait(&gpu.device).unwrap();
            let times = pending.read().unwrap().unwrap();
            assert!(
                times.temporal > 0. && times.denoise > 0. && times.present > 0.,
                "{times:?}"
            );
        } else {
            finish_preview(&mut loop_);
        }
    }
    #[cfg(not(feature = "viewer-support"))]
    finish_preview(&mut loop_);
    let table: serde_json::Value = serde_json::from_str(include_str!(
        "../../../../tests/fixtures/display-order.json"
    ))
    .unwrap();
    assert_eq!(
        serde_json::json!(crate::display::effects_tests::take_order()),
        table["temporalPresentation"]["nativeInteractiveTrace"]
    );
    let filtered = preview.read_pixels(PixelKind::Denoised).unwrap();
    assert!(filtered.data.iter().all(|value| value.is_finite()));
    assert!(filtered.data.chunks_exact(4).any(|pixel| pixel[3] > 0.));

    // Commit a last camera edit as the user settles. Even if the fallback
    // captures a raw sample for this pose, keep the last temporal image.
    let held_image = engine.display().texture().unwrap();
    let held_pixels = crate::display::read_image(&engine.inner.gpu, &held_image).unwrap();
    let before_handoff = loop_.presentations();
    camera.world_matrix[12] += 0.015;
    engine.set_camera(Some(camera)).unwrap();
    moving.store(false, Ordering::Relaxed);
    tick_until(&mut loop_, &|l| l.final_render().display_complete());
    assert_eq!(loop_.final_render().samples(), 1);
    assert_eq!(loop_.presentations(), before_handoff);
    assert_eq!(
        crate::display::read_image(&engine.inner.gpu, &engine.display().texture().unwrap())
            .unwrap(),
        held_pixels
    );
    tick_until(&mut loop_, &|l| {
        if l.presented_render()
            .is_some_and(|r| r.id() == l.final_render().id())
        {
            assert!(l.last_presented().unwrap().samples >= 2);
        }
        l.status() == RenderLoopStatus::Finished && !l.needs_tick()
    });
    assert_eq!(loop_.samples(), 3);
    assert_eq!(
        loop_.presented_render().unwrap().id(),
        loop_.final_render().id()
    );

    let final_render = loop_.final_render().clone();
    final_render
        .set_viewer_denoiser(Some(DenoiserOptions {
            backend: DENOISE_OIDN_WEBGPU,
            library: Some(
                PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                    .join("../../oidn/weights/rt_hdr_alb_nrm.tza"),
            ),
            schedule: DenoiseSchedule::Progressive,
            max_tile_size: 0,
        }))
        .unwrap();
    camera.world_matrix[12] += 0.015;
    engine.set_camera(Some(camera)).unwrap();
    moving.store(true, Ordering::Relaxed);
    finish_preview(&mut loop_);

    let before_handoff = loop_.presentations();
    camera.world_matrix[12] += 0.015;
    engine.set_camera(Some(camera)).unwrap();
    moving.store(false, Ordering::Relaxed);
    tick_until(&mut loop_, &|l| l.presentations() > before_handoff);
    assert_eq!(loop_.presented_render().unwrap().id(), final_render.id());
    assert!(final_render.diagnostics().unwrap().denoised_samples > 0);
    println!(
        "{reprojected} of {} pixels reused history after camera motion",
        second.len()
    );
}

#[test]
#[ignore = "requires OIDN 3 weights and a real GPU"]
fn sdk_oidn3_preview_matches_one_sample_sequence() {
    let _guard = crate::abi_test_lock();
    let engine = software_engine(Backend::Software).expect("GPU");
    engine.display().set_size(64, 48).unwrap();
    engine.set_scene(&lit_scene()).unwrap();
    let mut camera = Camera::default();
    camera.world_matrix[14] = 4.;
    let new_render = || {
        Render::new(
            &engine,
            RenderSettings {
                max_samples: 1,
                ..RenderSettings::fixed(32, 24)
            },
        )
        .unwrap()
    };
    let preview = new_render();
    let control = new_render();
    let options = Oidn3TemporalOptions {
        upscale: Oidn3Upscale::Display,
        ..Default::default()
    };
    preview
        .set_oidn3_temporal(Some(options.clone()), DenoiseSchedule::EverySample)
        .unwrap();
    let events = Arc::new(Mutex::new(Vec::new()));
    let observed = events.clone();
    let _sub = preview.on_sample(move |e| observed.lock().unwrap().push(e.samples));
    let deadline = Instant::now() + Duration::from_secs(45);
    let finish = |camera| {
        engine.set_camera(Some(camera)).unwrap();
        engine.update().unwrap();
        events.lock().unwrap().clear();
        loop {
            let status = preview.refine_preview().unwrap();
            assert_ne!(status, RenderStatus::Error, "{:?}", engine.last_error());
            if status == RenderStatus::Finished {
                break;
            }
            assert!(Instant::now() < deadline, "{status:?}");
            std::thread::sleep(Duration::from_millis(1));
        }
        assert_eq!(*events.lock().unwrap(), vec![1]);
        assert_eq!(preview.samples(), 1);
    };
    finish(camera);
    assert!(preview.denoise_report().is_none());
    let mut sequence = options.clone().begin_with_warmup(&control, 0).unwrap();
    for index in 0..3 {
        loop {
            camera.world_matrix[12] += 0.002;
            finish(camera);
            if preview.denoise_report().is_some() {
                break;
            }
            assert!(Instant::now() < deadline);
        }
        let report = preview.denoise_report().unwrap();
        assert_eq!(report.backend, "oidn3-temporal");
        assert!(report.milliseconds > 0.);
        assert_eq!(
            sequence.render_frame(ConvergeOptions::new(1)).unwrap(),
            index
        );
        for kind in [PixelKind::Hdr, PixelKind::Denoised] {
            let actual = preview.read_pixels(kind).unwrap();
            let reference = control.read_pixels(kind).unwrap();
            assert_eq!(
                [actual.width, actual.height],
                [reference.width, reference.height]
            );
            assert!(actual.data == reference.data, "frame {index}, {kind:?}");
        }
    }
    preview
        .set_oidn3_temporal_cut(Some(options), DenoiseSchedule::EverySample, 1)
        .unwrap();
    assert!(preview.denoise_report().is_none());
    #[cfg(feature = "viewer-support")]
    {
        let gpu = &engine.inner.gpu;
        if let Some(mut capture) = crate::profiling::viewer::Capture::new(&gpu.device) {
            capture.during(|| finish(camera));
            let pending = capture.resolve(&gpu.device, &gpu.queue).unwrap();
            crate::GpuDevice::wait(&gpu.device).unwrap();
            let times = pending.read().unwrap().unwrap();
            assert!(
                times.trace > 0. && times.temporal > 0. && times.denoise > 0.,
                "{times:?}"
            );
        } else {
            finish(camera);
        }
    }
    #[cfg(not(feature = "viewer-support"))]
    finish(camera);
    assert!(preview.denoise_report().is_some());
    let raw = new_render();
    raw.converge(ConvergeOptions::new(1)).unwrap();
    let expected = raw.read_pixels(PixelKind::Hdr).unwrap();
    assert!(preview.read_pixels(PixelKind::Hdr).unwrap().data != expected.data);
    events.lock().unwrap().clear();
    while preview.refine().unwrap() != RenderStatus::Finished {
        assert!(Instant::now() < deadline, "{:?}", engine.last_error());
        std::thread::sleep(Duration::from_millis(1));
    }
    assert_eq!(*events.lock().unwrap(), vec![1]);
    assert!(preview.read_pixels(PixelKind::Hdr).unwrap().data == expected.data);
    assert!(preview.denoise_report().unwrap().error.is_none());
    camera.world_matrix[12] += 0.01;
    finish(camera);
    assert!(preview.denoise_report().is_some());
    preview
        .set_oidn3_temporal(None, DenoiseSchedule::EverySample)
        .unwrap();
    finish(camera);
    assert!(preview.denoise_report().is_none());
}

#[test]
#[ignore = "requires OIDN 3 weights and a real GPU"]
fn sdk_oidn3_multisample_preview_keeps_ordinary_hdr() {
    let _guard = crate::abi_test_lock();
    let engine = software_engine(Backend::Software).expect("GPU");
    engine.set_scene(&lit_scene()).unwrap();
    let mut camera = Camera::default();
    camera.world_matrix[14] = 4.;
    engine.set_camera(Some(camera)).unwrap();
    engine.update().unwrap();
    let settings = RenderSettings {
        max_samples: 2,
        ..RenderSettings::fixed(32, 24)
    };
    let preview = Render::new(&engine, settings.clone()).unwrap();
    let control = Render::new(&engine, settings).unwrap();
    preview
        .set_oidn3_temporal(Some(Default::default()), DenoiseSchedule::Converged)
        .unwrap();
    let deadline = Instant::now() + Duration::from_secs(45);
    while preview.refine_preview().unwrap() != RenderStatus::Finished {
        assert!(Instant::now() < deadline, "{:?}", engine.last_error());
        std::thread::sleep(Duration::from_millis(1));
    }
    let report = preview.denoise_report().unwrap();
    assert!(report.error.is_none());
    assert_eq!(report.samples, 2);
    control.converge(ConvergeOptions::new(2)).unwrap();
    assert!(
        preview.read_pixels(PixelKind::Hdr).unwrap().data
            == control.read_pixels(PixelKind::Hdr).unwrap().data
    );
}

#[test]
#[ignore = "requires OIDN 3 weights and a real GPU"]
fn sdk_oidn3_loop_holds_preview_until_complete_with_continuous_edits() {
    let _guard = crate::abi_test_lock();
    let engine = software_engine(Backend::Software).expect("GPU");
    engine.display().set_size(64, 48).unwrap();
    engine.set_scene(&lit_scene()).unwrap();
    let mut camera = Camera::default();
    camera.world_matrix[14] = 4.;
    let settings = RenderSettings {
        max_samples: 1,
        ..RenderSettings::fixed(32, 24)
    };
    let mut loop_ = RenderLoop::new(
        &engine,
        RenderLoopOptions {
            preview: Some(LoopRender::Settings(settings.clone())),
            select: Some(Box::new(|_| Selection::Preview)),
            ..Default::default()
        },
    )
    .unwrap();
    let preview = loop_.preview().unwrap().clone();
    preview
        .set_oidn3_temporal(Some(Default::default()), DenoiseSchedule::EverySample)
        .unwrap();
    let control = Render::new(&engine, settings).unwrap();
    let mut sequence = Oidn3TemporalOptions::default()
        .begin_with_warmup(&control, 0)
        .unwrap();
    let deadline = Instant::now() + Duration::from_secs(45);
    let mut completed = 0;
    let mut previous = loop_.presentations();
    while completed < 3 {
        assert!(Instant::now() < deadline, "{:?}", engine.last_error());
        let pending = preview.denoising();
        camera.world_matrix[12] += 0.001;
        engine.set_camera(Some(camera)).unwrap();
        #[cfg(feature = "viewer-support")]
        if pending {
            let graphs = crate::scene_api::viewer_support::graph_diagnostics(&engine).unwrap();
            assert!(graphs.has_scene);
            assert!(engine.inputs_pending(), "graph polling consumed the camera");
        }
        assert_ne!(loop_.tick().unwrap(), RenderLoopStatus::Error);
        if pending {
            assert!(
                engine.inputs_pending(),
                "a new camera displaced an unfinished preview"
            );
        }
        if loop_.presentations() > previous {
            previous = loop_.presentations();
            if let Some(report) = preview.denoise_report() {
                assert!(report.error.is_none());
                assert!(!preview.denoising());
                assert_eq!(
                    sequence.render_frame(ConvergeOptions::new(1)).unwrap(),
                    completed
                );
                for kind in [PixelKind::Hdr, PixelKind::Denoised] {
                    assert!(
                        preview.read_pixels(kind).unwrap().data
                            == control.read_pixels(kind).unwrap().data,
                        "preview {completed} {kind:?}"
                    );
                }
                completed += 1;
            }
        }
        std::thread::sleep(Duration::from_millis(1));
    }
}

#[test]
#[ignore = "requires OIDN 3 weights and a real GPU"]
fn sdk_oidn3_warmup_keeps_cached_previews_moving() {
    use std::sync::atomic::{AtomicBool, Ordering};
    let _guard = crate::abi_test_lock();
    let engine = software_engine(Backend::Software).expect("GPU");
    engine.display().set_size(64, 48).unwrap();
    engine.set_scene(&lit_scene()).unwrap();
    let settings = RenderSettings {
        max_samples: 1,
        sampling_pattern: SamplingPattern::Random,
        ..RenderSettings::fixed(32, 24)
    };
    let final_render = Arc::new(Render::new(&engine, settings.clone()).unwrap());
    let moving = Arc::new(AtomicBool::new(false));
    let selected = moving.clone();
    let mut render_loop = RenderLoop::new(
        &engine,
        RenderLoopOptions {
            final_render: LoopRender::Render(final_render.clone()),
            preview: Some(LoopRender::Settings(settings)),
            select: Some(Box::new(move |_| {
                if selected.load(Ordering::Acquire) {
                    Selection::Preview
                } else {
                    Selection::Final
                }
            })),
            ..Default::default()
        },
    )
    .unwrap();
    let preview = render_loop.preview().unwrap().clone();
    preview
        .set_oidn3_temporal(Some(Default::default()), DenoiseSchedule::EverySample)
        .unwrap();
    engine.update().unwrap();
    final_render.converge(ConvergeOptions::new(1)).unwrap();
    // Warmup must still be asynchronous after a beauty cache hit.
    let started = engine.diagnostics().compilations_started;
    let (entered, resume) = engine.inner.gpu.compilation.preview.arm();
    tick_until(&mut render_loop, |l, _| {
        l.presented() == Some(final_render.id())
    });
    entered.recv_timeout(Duration::from_secs(5)).unwrap();
    assert_eq!(preview.samples(), 0);
    assert!(preview.denoise_report().is_none());
    let hits = engine.diagnostics().pipeline_cache_hits;
    moving.store(true, Ordering::Release);
    let mut camera = Camera::default();
    camera.world_matrix[14] = 4.;
    let before = render_loop.presentations();
    let deadline = Instant::now() + Duration::from_secs(5);
    while render_loop.presentations() < before + 2 {
        camera.world_matrix[12] += 0.001;
        engine.set_camera(Some(camera)).unwrap();
        assert_ne!(render_loop.tick().unwrap(), RenderLoopStatus::Error);
        assert!(Instant::now() < deadline, "preview blocked by filter warmup");
        std::thread::sleep(Duration::from_millis(1));
    }
    assert_eq!(engine.diagnostics().compilations_started, started);
    assert!(engine.diagnostics().pipeline_cache_hits > hits);
    assert_eq!(render_loop.presented(), Some(preview.id()));
    assert!(preview.denoise_report().is_none());
    resume.send(()).unwrap();
    while preview.denoise_report().is_none() {
        camera.world_matrix[12] += 0.001;
        engine.set_camera(Some(camera)).unwrap();
        assert_ne!(render_loop.tick().unwrap(), RenderLoopStatus::Error);
        assert!(Instant::now() < deadline + Duration::from_secs(30));
        std::thread::sleep(Duration::from_millis(1));
    }
    assert!(preview.denoise_report().unwrap().error.is_none());
}

#[test]
#[ignore = "requires OIDN 3 weights and a real GPU"]
fn sdk_oidn3_resize_keeps_the_filtered_preview_until_reconstruction() {
    let _guard = crate::abi_test_lock();
    let engine = software_engine(Backend::Software).expect("GPU");
    let display = engine.display();
    display.set_size(64, 48).unwrap();
    engine.set_scene(&lit_scene()).unwrap();
    let mut camera = Camera::default();
    camera.world_matrix[14] = 4.;
    let settings = |width, height| RenderSettings {
        max_samples: 1,
        ..RenderSettings::fixed(width, height)
    };
    let mut render_loop = RenderLoop::new(
        &engine,
        RenderLoopOptions {
            preview: Some(LoopRender::Settings(settings(32, 24))),
            select: Some(Box::new(|_| Selection::Preview)),
            ..Default::default()
        },
    )
    .unwrap();
    let preview = render_loop.preview().unwrap().clone();
    preview
        .set_oidn3_temporal(
            Some(Oidn3TemporalOptions {
                upscale: Oidn3Upscale::Display,
                ..Default::default()
            }),
            DenoiseSchedule::EverySample,
        )
        .unwrap();
    let deadline = Instant::now() + Duration::from_secs(45);
    while preview.diagnostics().unwrap().denoised_samples == 0 {
        camera.world_matrix[12] += 0.001;
        engine.set_camera(Some(camera)).unwrap();
        assert_ne!(render_loop.tick().unwrap(), RenderLoopStatus::Error);
        assert!(Instant::now() < deadline);
        std::thread::sleep(Duration::from_millis(1));
    }

    // No further camera edit is required to finish the new size.
    for (w, h) in [(24, 18), (32, 24)] {
        let previous = render_loop.presentations();
        let image = read_texture(&engine.inner.gpu, &display.texture().unwrap());
        preview.set_settings(settings(w, h)).unwrap();
        camera.world_matrix[12] += 0.05;
        engine.set_camera(Some(camera)).unwrap();
        tick_until(&mut render_loop, |l, _| {
            if l.presentations() == previous {
                assert!(read_texture(&engine.inner.gpu, &display.texture().unwrap()) == image);
                return false;
            }
            assert_eq!(preview.diagnostics().unwrap().denoised_samples, 1);
            assert_eq!([preview.width(), preview.height()], [w, h]);
            let shown = l.last_presented().unwrap();
            assert_eq!([shown.width, shown.height], display.size());
            true
        });
    }

    // An unrelated scene must not wait on the previous scene's preview.
    engine.set_scene(&crate::scene::tests::input()).unwrap();
    preview.set_settings(settings(24, 18)).unwrap();
    let previous = render_loop.presentations();
    tick_until(&mut render_loop, |l, _| l.presentations() > previous);
    assert_eq!([preview.width(), preview.height()], [24, 18]);
    assert_eq!(preview.samples(), 1);
    assert!(preview.denoise_report().is_none());
}

#[test]
#[ignore = "requires OIDN 3 weights and a real GPU"]
fn caustic_preview_warms_without_sampling_or_replacing_the_beauty() {
    let _guard = crate::abi_test_lock();
    let engine = software_engine(Backend::Software).expect("GPU");
    let (scene, camera) = super::caustics_tests::caustic_plane();
    engine.display().set_size(64, 48).unwrap();
    engine.set_scene_object(&scene).unwrap();
    engine.set_camera(Some(camera)).unwrap();
    let settings = RenderSettings {
        max_samples: 1,
        caustics: CausticSettings {
            light_tracing: true,
            photon_mapping: true,
            light_photons: 4096,
            photon_map_photons: 4096,
            ..Default::default()
        },
        ..RenderSettings::fixed(32, 24)
    };
    let control = Render::new(&engine, settings.clone()).unwrap();
    let preview = Render::new(&engine, settings).unwrap();
    preview
        .set_oidn3_temporal(Some(Default::default()), DenoiseSchedule::EverySample)
        .unwrap();
    engine.update().unwrap();
    control.converge(ConvergeOptions::new(1)).unwrap();
    engine.update().unwrap();
    // Warmup must still be asynchronous after a beauty cache hit.
    let started = engine.diagnostics().compilations_started;
    let (entered, resume) = engine.inner.gpu.compilation.preview.arm();
    preview.warm_preview();
    entered.recv_timeout(Duration::from_secs(5)).unwrap();
    assert_eq!(engine.diagnostics().compilations_started, started);
    assert_eq!(preview.samples(), 0);
    assert!(preview.denoise_report().is_none());
    assert_eq!(preview.refine_preview().unwrap(), RenderStatus::Preparing);
    resume.send(()).unwrap();
    let finish = || {
        let deadline = Instant::now() + Duration::from_secs(45);
        while preview.refine_preview().unwrap() != RenderStatus::Finished {
            assert!(Instant::now() < deadline, "{:?}", engine.last_error());
            std::thread::sleep(Duration::from_millis(1));
        }
    };
    #[cfg(feature = "viewer-support")]
    {
        let gpu = &engine.inner.gpu;
        if let Some(mut capture) = crate::profiling::viewer::Capture::new(&gpu.device) {
            capture.during(finish);
            let pending = capture.resolve(&gpu.device, &gpu.queue).unwrap();
            crate::GpuDevice::wait(&gpu.device).unwrap();
            let times = pending.read().unwrap().unwrap();
            // The main sample has its own timer. An extra trace here would
            // mean the viewport repeated the walk just to collect guides.
            assert!(times.temporal > 0. && times.trace == 0., "{times:?}");
        } else {
            finish();
        }
    }
    #[cfg(not(feature = "viewer-support"))]
    finish();
    assert_eq!(preview.samples(), 1);
    assert!(preview.denoise_report().unwrap().error.is_none());
    let raw = preview.read_pixels(PixelKind::Hdr).unwrap().data;
    let expected = control.read_pixels(PixelKind::Hdr).unwrap().data;
    assert_eq!(raw.len(), expected.len());
    assert!(raw.iter().zip(expected).all(|(a, b)| (a - b).abs() < 1e-4));
    let mut sequence = Oidn3TemporalOptions::default()
        .begin_with_warmup(&control, 0)
        .unwrap();
    sequence.render_frame(ConvergeOptions::new(1)).unwrap();
    let filtered = preview.read_pixels(PixelKind::Denoised).unwrap().data;
    let reference = control.read_pixels(PixelKind::Denoised).unwrap().data;
    assert_eq!(filtered.len(), reference.len());
    assert!(
        filtered
            .iter()
            .zip(reference)
            .all(|(a, b)| (a - b).abs() < 1e-4)
    );

    let mut moved = camera;
    moved.world_matrix[12] += 0.01;
    for (offset, pose) in [(1, moved), (2, camera)] {
        engine.set_camera(Some(pose)).unwrap();
        engine.update().unwrap();
        finish();
        finish(); // Polling a completed preview must not skip another sample.
        let mut options = ConvergeOptions::new(1);
        options.sample_sequence_offset = offset;
        sequence.render_frame(options).unwrap();
        let actual = preview.read_pixels(PixelKind::Hdr).unwrap().data;
        let expected = control.read_pixels(PixelKind::Hdr).unwrap().data;
        assert_eq!(actual.len(), expected.len());
        assert!(
            actual
                .iter()
                .zip(expected)
                .all(|(a, b)| (a - b).abs() < 1e-4)
        );
        if offset == 2 {
            assert_ne!(actual, raw);
        }
    }
}

#[test]
#[ignore = "requires OIDN 3 weights and a real GPU"]
fn sdk_oidn3_stationary_preview_counts_fresh_frames_and_resumes_final() {
    let _guard = crate::abi_test_lock();
    let engine = software_engine(Backend::Software).expect("GPU");
    engine.display().set_size(64, 48).unwrap();
    let (scene, mut camera) = super::caustics_tests::caustic_plane();
    engine.set_scene_object(&scene).unwrap();
    engine.set_camera(Some(camera)).unwrap();
    let schedule: serde_json::Value = serde_json::from_str(include_str!(
        "../../../../tests/fixtures/display-schedule.json"
    ))
    .unwrap();
    let request = &schedule["stationaryPreview"];
    let limit = request["limit"].as_u64().unwrap() as u32;
    for caustics in [false, true] {
        let preview_settings = RenderSettings {
            max_samples: 1,
            caustics: CausticSettings {
                light_tracing: caustics,
                photon_mapping: caustics,
                ..Default::default()
            },
            ..RenderSettings::fixed(32, 24)
        };
        let mut loop_ = RenderLoop::new(
            &engine,
            RenderLoopOptions {
                preview: Some(LoopRender::Settings(preview_settings)),
                final_render: LoopRender::Settings(RenderSettings {
                    max_samples: limit,
                    ..RenderSettings::fixed(64, 48)
                }),
                idle_ms: 0.,
                ..Default::default()
            },
        )
        .unwrap();
        let preview = loop_.preview().unwrap().clone();
        preview
            .set_oidn3_temporal(Some(Default::default()), DenoiseSchedule::EverySample)
            .unwrap();
        loop_.set_keep_temporal_preview(true);
        for _ in 0..2 {
            camera.world_matrix[12] += 0.01;
            engine.set_camera(Some(camera)).unwrap();
            let mut previous = None;
            let mut counts = vec![0];
            let mut images = Vec::new();
            let deadline = Instant::now() + Duration::from_secs(45);
            loop {
                assert!(
                    Instant::now() < deadline,
                    "{counts:?} {:?}",
                    engine.last_error()
                );
                let before = loop_.presentations();
                let status = loop_.tick().unwrap();
                assert_ne!(status, RenderLoopStatus::Error, "{:?}", engine.last_error());
                if loop_.presentations() != before
                    && let Some(id) = preview.viewer_temporal_frame()
                    && Some(id) != previous
                {
                    previous = Some(id);
                    counts.push(loop_.stationary_preview_samples().unwrap());
                    images.push(preview.read_pixels(PixelKind::Hdr).unwrap().data);
                    assert!(
                        preview
                            .read_pixels(PixelKind::Denoised)
                            .unwrap()
                            .data
                            .iter()
                            .all(|v| v.is_finite())
                    );
                }
                if status == RenderLoopStatus::Finished {
                    break;
                }
                std::thread::sleep(Duration::from_millis(1));
            }
            assert_eq!(serde_json::json!(counts), request["expectedSamples"]);
            assert!(images.windows(2).all(|pair| pair[0] != pair[1]));
            assert_eq!(loop_.final_render().samples(), 0);
            assert!(!loop_.needs_tick());
            let before = loop_.presentations();
            assert_eq!(loop_.tick().unwrap(), RenderLoopStatus::Finished);
            assert_eq!(before, loop_.presentations());
        }
        let mut settings = preview.settings().unwrap();
        settings.bounces += 1;
        preview.set_settings(settings).unwrap();
        assert!(loop_.needs_tick());
        assert_ne!(loop_.tick().unwrap(), RenderLoopStatus::Finished);
        assert!(loop_.stationary_preview_samples().unwrap() <= 1);
        tick_until(&mut loop_, |_, status| status == RenderLoopStatus::Finished);
        assert_eq!(loop_.stationary_preview_samples(), Some(limit));
        loop_.set_keep_temporal_preview(false);
        assert!(loop_.needs_tick());
        tick_until(&mut loop_, |_, status| status == RenderLoopStatus::Finished);
        assert_eq!(loop_.final_render().samples(), limit);
        assert_eq!(loop_.stationary_preview_samples(), None);
    }
}

#[cfg(target_os = "macos")]
#[test]
#[ignore = "requires OIDN 3 weights and Metal"]
fn sdk_oidn3_preview_replays_a_discarded_trace_once_without_crediting_bad_history() {
    let _guard = crate::abi_test_lock();
    let engine = software_engine(Backend::Software).expect("GPU");
    let size = [384, 240];
    engine.display().set_size(size[0], size[1]).unwrap();
    engine.set_scene(&lit_scene()).unwrap();
    let mut camera = Camera::default();
    camera.world_matrix[14] = 4.;
    let settings = RenderSettings {
        max_samples: 1,
        ..RenderSettings::fixed(size[0], size[1])
    };
    let preview = Render::new(&engine, settings.clone()).unwrap();
    let control = Render::new(&engine, settings).unwrap();
    preview
        .set_oidn3_temporal(Some(Default::default()), DenoiseSchedule::EverySample)
        .unwrap();
    let events = Arc::new(Mutex::new(Vec::new()));
    let observed = events.clone();
    let _sub = preview.on_sample(move |e| observed.lock().unwrap().push(e.samples));
    let gpu = &engine.inner.gpu;
    let finish = |camera| {
        engine.set_camera(Some(camera)).unwrap();
        engine.update().unwrap();
        events.lock().unwrap().clear();
        let deadline = Instant::now() + Duration::from_secs(45);
        loop {
            let status = preview.refine_preview().unwrap();
            if matches!(status, RenderStatus::Finished | RenderStatus::Error) {
                return status;
            }
            assert!(Instant::now() < deadline, "{status:?}");
            std::thread::sleep(Duration::from_millis(1));
        }
    };
    let mut sequence = Oidn3TemporalOptions::default()
        .begin_with_warmup(&control, 0)
        .unwrap();
    // The cold pose may use an ordinary sample while the viewport is prepared.
    let deadline = Instant::now() + Duration::from_secs(45);
    loop {
        camera.world_matrix[12] += 0.01;
        assert_eq!(
            finish(camera),
            RenderStatus::Finished,
            "{:?}",
            engine.last_error()
        );
        if preview.denoise_report().is_some() {
            break;
        }
        assert!(Instant::now() < deadline);
    }
    sequence.render_frame(ConvergeOptions::new(1)).unwrap();
    gpu.completion_test
        .lock()
        .unwrap()
        .hangs
        .push_back("preview trace and transit");
    camera.world_matrix[12] += 0.01;
    assert_eq!(
        finish(camera),
        RenderStatus::Finished,
        "{:?}",
        engine.last_error()
    );
    assert!(gpu.completion_test.lock().unwrap().hangs.is_empty());
    assert_eq!(*events.lock().unwrap(), vec![1]);
    assert!(preview.denoise_report().unwrap().error.is_none());
    sequence.reset().unwrap();
    let mut options = ConvergeOptions::new(1);
    options.sample_sequence_offset = 1;
    sequence.render_frame(options).unwrap();
    for kind in [PixelKind::Hdr, PixelKind::Denoised] {
        let actual = preview.read_pixels(kind).unwrap().data;
        let expected = control.read_pixels(kind).unwrap().data;
        assert_eq!(actual.len(), expected.len());
        let max_error = actual
            .iter()
            .zip(expected)
            .map(|(a, b)| (a - b).abs())
            .fold(0f32, f32::max);
        assert!(max_error < 1e-4, "{kind:?} {max_error}");
    }
    // A discarded shared upload cannot be reconstructed from a new viewport.
    {
        let mut hook = gpu.completion_test.lock().unwrap();
        hook.discard_pending_writes = true;
        hook.hangs.push_back("OIDN 3 preview");
    }
    camera.world_matrix[12] += 0.01;
    assert_eq!(finish(camera), RenderStatus::Error);
    assert!(events.lock().unwrap().is_empty());
    assert_eq!(preview.samples(), 0);
    gpu.completion_test.lock().unwrap().discard_pending_writes = false;

    // A second fault must surface. No sample or temporal image may escape.
    gpu.completion_test
        .lock()
        .unwrap()
        .hangs
        .extend(["OIDN 3 preview"; 2]);
    camera.world_matrix[12] += 0.01;
    assert_eq!(finish(camera), RenderStatus::Error);
    assert!(gpu.completion_test.lock().unwrap().hangs.is_empty());
    assert!(events.lock().unwrap().is_empty());
    assert_eq!(preview.samples(), 0);
    assert!(preview.temporal_frame_id().is_none());
}

#[cfg(target_os = "macos")]
#[test]
#[ignore = "requires OIDN 3 weights and Metal"]
fn sdk_oidn3_sequence_replays_once_and_keeps_tightened_budget() {
    let _guard = crate::abi_test_lock();
    let engine = software_engine(Backend::Hardware).expect("GPU");
    let size = [384, 240];
    engine.display().set_size(size[0], size[1]).unwrap();
    engine.set_scene(&lit_scene()).unwrap();
    let mut camera = Camera::default();
    camera.world_matrix[14] = 4.;
    engine.set_camera(Some(camera)).unwrap();
    engine.update().unwrap();
    let settings = RenderSettings {
        max_samples: 1,
        ..RenderSettings::fixed(size[0], size[1])
    };
    let render = Render::new(&engine, settings.clone()).unwrap();
    let control = Render::new(&engine, settings).unwrap();
    let mut seq = Oidn3TemporalOptions::default()
        .begin_with_warmup(&render, 0)
        .unwrap();
    let mut expected = Oidn3TemporalOptions::default()
        .begin_with_warmup(&control, 0)
        .unwrap();
    assert_eq!(seq.render_frame(ConvergeOptions::new(1)).unwrap(), 0);
    assert_eq!(expected.render_frame(ConvergeOptions::new(1)).unwrap(), 0);

    // Inject a recoverable hang + collateral Transit discard on frame 1.
    let gpu = &engine.inner.gpu;
    let scene_id = render
        .engine()
        .lock()
        .shared
        .context()
        .and_then(|c| crate::context::temporal_query(c, true).ok())
        .map(|(s, _)| s.scene_id)
        .unwrap();
    let budget = || {
        let kind = crate::gpu_schedule::WorkloadKind::Beauty;
        if gpu.fragment_target.is_some() {
            gpu.schedule.fragment_budget(kind, scene_id, false)
        } else {
            gpu.schedule.ray_budget(kind, scene_id, false)
        }
    };
    let before_hang = budget();
    gpu.completion_test
        .lock()
        .unwrap()
        .hangs
        .push_back("preview trace and transit");
    camera.world_matrix[12] += 0.02;
    engine.set_camera(Some(camera)).unwrap();
    engine.update().unwrap();
    assert_eq!(seq.render_frame(ConvergeOptions::new(1)).unwrap(), 1);
    assert!(gpu.completion_test.lock().unwrap().hangs.is_empty());

    // Replay must preserve exact sample offset and produce clean non-black output.
    expected.reset().unwrap();
    let mut opts = ConvergeOptions::new(1);
    opts.sample_sequence_offset = 1;
    expected.render_frame(opts).unwrap();
    for kind in [PixelKind::Hdr, PixelKind::Denoised] {
        let actual = render.read_pixels(kind).unwrap().data;
        let reference = control.read_pixels(kind).unwrap().data;
        let max_err = actual
            .iter()
            .zip(reference)
            .map(|(a, b)| (a - b).abs())
            .fold(0f32, f32::max);
        assert!(max_err < 1e-4, "{kind:?} max_err={max_err}");
    }

    // Subsequent frame must retain the tightened strip budget on the governor.
    let after_hang = budget();
    assert!(
        gpu.schedule
            .has_hang(crate::gpu_schedule::WorkloadKind::Beauty, scene_id),
        "expected recoverable hang to be recorded in unified governor"
    );
    assert!(
        after_hang < before_hang && after_hang <= crate::gpu_schedule::FINE_RAYS,
        "before_hang={before_hang} after_hang={after_hang}"
    );
    camera.world_matrix[12] += 0.02;
    engine.set_camera(Some(camera)).unwrap();
    engine.update().unwrap();
    assert_eq!(seq.render_frame(ConvergeOptions::new(1)).unwrap(), 2);
    // Even after a fast healthy frame, the sticky hang cap must hold.
    assert!(budget() <= after_hang);

    // Repeated fault must fail cleanly without infinite retry.
    gpu.completion_test
        .lock()
        .unwrap()
        .hangs
        .extend(["OIDN 3 frame"; 2]);
    camera.world_matrix[12] += 0.02;
    engine.set_camera(Some(camera)).unwrap();
    engine.update().unwrap();
    let err = seq.render_frame(ConvergeOptions::new(1)).unwrap_err();
    assert_eq!(err.status, Status::ContextFailed);
    assert!(gpu.completion_test.lock().unwrap().hangs.is_empty());
}

#[cfg(target_os = "macos")]
#[test]
#[ignore = "requires OIDN 3 weights and Metal"]
fn sdk_spatial_oidn_and_paired_caustic_guides_recover_once_without_black_frames() {
    let _guard = crate::abi_test_lock();
    let (scene, camera) = crate::api::caustics_tests::caustic_plane();
    let engine = Engine::new(EngineOptions {
        backend: Backend::Hardware,
    })
    .unwrap();
    engine.set_scene_object(&scene).unwrap();
    engine.set_camera(Some(camera)).unwrap();
    engine.update().unwrap();
    let gpu = &engine.inner.gpu;

    // 1. Spatial OIDN WebGPU: recover from a single hang and match reference.
    let spatial = Render::new(&engine, RenderSettings::fixed(128, 96)).unwrap();
    let control = Render::new(&engine, RenderSettings::fixed(128, 96)).unwrap();
    let opts = DenoiserOptions {
        backend: crate::oidn_webgpu::BACKEND.into(),
        library: None,
        schedule: DenoiseSchedule::Converged,
        max_tile_size: 0,
    };
    spatial.set_denoiser(Some(opts.clone())).unwrap();
    control.set_denoiser(Some(opts)).unwrap();
    control.converge(ConvergeOptions::new(2)).unwrap();
    let reference = control.read_pixels(PixelKind::Denoised).unwrap().data;

    gpu.completion_test
        .lock()
        .unwrap()
        .hangs
        .push_back("OIDN spatial");
    spatial.converge(ConvergeOptions::new(2)).unwrap();
    assert!(gpu.completion_test.lock().unwrap().hangs.is_empty());
    let recovered = spatial.read_pixels(PixelKind::Denoised).unwrap().data;
    assert_eq!(recovered, reference);

    // Repeated spatial OIDN fault must error without publishing a black frame.
    gpu.completion_test
        .lock()
        .unwrap()
        .hangs
        .extend(["OIDN spatial"; 2]);
    let err = spatial.converge(ConvergeOptions::new(2)).unwrap_err();
    assert_eq!(err.status, Status::ContextFailed);
    assert!(gpu.completion_test.lock().unwrap().hangs.is_empty());

    // 2. Paired dual-caustics + OIDN 3 Temporal: guide hang recovers once.
    let caustic_settings = RenderSettings {
        size: RenderSize::Fixed {
            width: 128,
            height: 96,
        },
        max_samples: 1,
        bounces: 6,
        caustics: CausticSettings {
            light_tracing: true,
            photon_mapping: true,
            light_photons: 4096,
            photon_map_photons: 4096,
            ..Default::default()
        },
        ..Default::default()
    };
    let paired = Render::new(&engine, caustic_settings).unwrap();
    paired
        .set_oidn3_temporal(Some(Default::default()), DenoiseSchedule::Converged)
        .unwrap();
    gpu.completion_test
        .lock()
        .unwrap()
        .hangs
        .push_back("OIDN 3 guides");
    paired.converge(ConvergeOptions::new(1)).unwrap();
    assert!(gpu.completion_test.lock().unwrap().hangs.is_empty());
    assert_eq!(paired.samples(), 1);
    let denoised = paired.read_pixels(PixelKind::Denoised).unwrap().data;
    assert!(denoised.iter().all(|v| v.is_finite()));
    assert!(denoised.chunks_exact(4).any(|p| p[0] > 0.01));

    // Repeated paired guide fault must surface as ContextFailed.
    gpu.completion_test
        .lock()
        .unwrap()
        .hangs
        .extend(["OIDN 3 guides"; 2]);
    let err = paired.converge(ConvergeOptions::new(1)).unwrap_err();
    assert_eq!(err.status, Status::ContextFailed);
    assert!(gpu.completion_test.lock().unwrap().hangs.is_empty());
}

#[cfg(target_os = "macos")]
#[test]
#[ignore = "requires OIDN 3 weights and Metal"]
fn sdk_oidn3_png_observes_both_stages_and_replays_before_encoding() {
    use crate::gpu_schedule::WorkloadKind::{Beauty, SurfaceAov};
    let _guard = crate::abi_test_lock();
    let engine = software_engine(Backend::Hardware).expect("GPU");
    engine.display().set_size(384, 240).unwrap();
    engine.set_scene(&lit_scene()).unwrap();
    let mut camera = Camera::default();
    camera.world_matrix[14] = 4.;
    engine.set_camera(Some(camera)).unwrap();
    engine.update().unwrap();
    let render = Render::new(&engine, RenderSettings::fixed(384, 240)).unwrap();
    let mut seq = Oidn3TemporalOptions::default()
        .begin_with_warmup(&render, 0)
        .unwrap();
    let gpu = &engine.inner.gpu;
    let mut jobs = Vec::new();
    let mut first = None;
    for i in 0..2 {
        let (index, job) = seq
            .render_frame_png(ConvergeOptions::new(1), PngCompression::Fast)
            .unwrap();
        assert_eq!(index, i);
        jobs.push(job);
        let context = engine.lock().shared.context().unwrap();
        let id = crate::context::temporal_query(context, true)
            .unwrap()
            .0
            .scene_id;
        let observations = [Beauty, SurfaceAov].map(|kind| {
            gpu.schedule
                .observed_budget(kind, id)
                .expect("missing strip measurement")
        });
        for (cost, budget) in observations {
            assert!(cost > 0.);
            assert!(budget >= crate::gpu_schedule::MIN_RAYS);
        }
        if let Some((scene, prior)) = first {
            assert_eq!(scene, id);
            for ((cost, new), (old_cost, old)) in observations.into_iter().zip(prior) {
                // Both frames fast enough to grow, even with the EMA.
                if f64::max(cost, old_cost) * (f64::from(old) + 1.)
                    < crate::gpu_schedule::STRIP_GROWTH_MS * 1e6
                {
                    assert!(new > old, "budget did not grow after two fast frames");
                }
            }
        } else {
            first = Some((id, observations));
        }
    }
    let (id, _) = first.unwrap();
    gpu.completion_test
        .lock()
        .unwrap()
        .hangs
        .push_back("producer drain");
    let (index, job) = seq
        .render_frame_png(ConvergeOptions::new(1), PngCompression::Fast)
        .unwrap();
    assert_eq!(index, 2);
    assert!(gpu.schedule.has_hang(Beauty, id));
    jobs.push(job);
    for job in jobs {
        let image = job.wait_with_timing().unwrap();
        assert_eq!(image.gpu_wait_ms, 0.);
        assert!(image.bytes.starts_with(b"\x89PNG"));
    }
}
