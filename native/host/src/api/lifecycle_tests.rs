use super::*;
use std::sync::{Arc, Mutex};
use std::time::Duration;

pub(super) fn fixture() -> (Engine, Arc<Render>) {
    fixture_with_backend(Backend::Software)
}

pub(super) fn fixture_with_backend(backend: Backend) -> (Engine, Arc<Render>) {
    let engine = Engine::new(EngineOptions { backend }).unwrap();
    engine.display().set_size(8, 6).unwrap();
    let render = Arc::new(
        Render::new(
            &engine,
            RenderSettings {
                max_samples: 2,
                ..Default::default()
            },
        )
        .unwrap(),
    );
    (engine, render)
}

#[test]
#[ignore = "requires a real GPU; run npm run native:ci:gpu"]
fn execution_failure_is_reported_and_a_new_render_recovers() {
    let _lock = crate::abi_test_lock();
    for blocking in [false, true] {
        let (engine, render) = fixture();
        engine.set_scene(&crate::scene::tests::input()).unwrap();
        engine.update().unwrap();
        let errors = Arc::new(Mutex::new(Vec::new()));
        let sink = errors.clone();
        let _subscription = engine.on(move |event| {
            if let EngineEvent::Error { message } = event {
                sink.lock().unwrap().push(message.clone());
            }
        });
        let other = render.clone();
        let injection = std::thread::spawn(move || {
            let deadline = std::time::Instant::now() + Duration::from_secs(30);
            loop {
                let state = other.engine().lock();
                let context = state.renders[&other.id()].context();
                if crate::context::inject_flight_failure(
                    context,
                    "controlled Metal execution failure",
                ) {
                    break;
                }
                drop(state);
                assert!(std::time::Instant::now() < deadline, "no flight to inject");
                std::thread::yield_now();
            }
        });
        if blocking {
            let error = render.converge(ConvergeOptions::new(2)).unwrap_err();
            assert_eq!(error.status, Status::ContextFailed);
        } else {
            let deadline = std::time::Instant::now() + Duration::from_secs(30);
            while render.refine().unwrap() != RenderStatus::Error {
                assert!(std::time::Instant::now() < deadline);
                std::thread::yield_now();
            }
        }
        injection.join().unwrap();
        assert_eq!(render.status(), RenderStatus::Error);
        assert_eq!(render.samples(), 0, "failed flight credited samples");
        assert!(
            engine
                .last_error()
                .unwrap()
                .contains("controlled Metal execution failure")
        );
        assert!(
            errors
                .lock()
                .unwrap()
                .iter()
                .any(|e| e.contains("controlled Metal execution failure"))
        );
        drop(render);
        let recovered = Render::new(
            &engine,
            RenderSettings {
                max_samples: 2,
                ..Default::default()
            },
        )
        .unwrap();
        recovered.converge(ConvergeOptions::new(2)).unwrap();
        assert_eq!(recovered.status(), RenderStatus::Finished);
        assert_eq!(recovered.samples(), 2);
        assert!(
            recovered
                .read_pixels(PixelKind::Hdr)
                .unwrap()
                .data
                .iter()
                .all(|v| v.is_finite())
        );
    }
}
#[test]
#[ignore = "requires a real GPU; run npm run native:ci:gpu"]
fn backlog_compile_status_is_observable_on_actual_miss() {
    let _lock = crate::abi_test_lock();
    let (engine, render) = fixture();
    let (receive, resume) = engine.inner.gpu.compilation.pause_next();
    engine.set_scene(&crate::scene::tests::input()).unwrap();
    engine.update().unwrap();
    receive.recv_timeout(Duration::from_secs(30)).unwrap();
    let status = render.status();
    let compiling = engine.diagnostics().compiling;
    let refined = render.refine();
    resume.send(()).unwrap();
    render.converge(ConvergeOptions::new(1)).unwrap();
    assert_eq!(status, RenderStatus::Compiling);
    assert!(compiling);
    assert_eq!(refined.unwrap(), RenderStatus::Compiling);
    assert!(!engine.diagnostics().compiling);
}

#[test]
#[ignore = "requires a real GPU; run npm run native:ci:gpu"]
fn clear_scene_diagnostics_and_cache_reuse() {
    let _lock = crate::abi_test_lock();
    let (engine, render) = fixture();
    assert_eq!(render.status(), RenderStatus::Idle);
    assert!(!engine.diagnostics().has_scene);
    let seen = Arc::new(Mutex::new(Vec::new()));
    let listener = seen.clone();
    let _subscription = engine.on(move |e| listener.lock().unwrap().push(e.clone()));
    let scene = crate::scene::tests::input();
    engine.set_scene(&scene).unwrap();
    engine.update().unwrap();
    render.converge(ConvergeOptions::new(2)).unwrap();
    engine.display().present(&render).unwrap();
    let initial = engine.diagnostics();
    assert!(initial.has_scene && initial.compilations_started > 0);
    assert_eq!(initial.compilations_started, initial.compilations_completed);
    assert_eq!(initial.renders[0].samples, 2);
    let events = seen.lock().unwrap();
    let start = events.iter().position(|e| matches!(e, EngineEvent::Progress { stage: ProgressStage::Compilation, progress } if *progress == 0.)).unwrap();
    let finish = events.iter().position(|e| matches!(e, EngineEvent::Progress { stage: ProgressStage::Compilation, progress } if *progress == 1.)).unwrap();
    let published = events.iter().position(|e| matches!(e, EngineEvent::Progress { stage: ProgressStage::Preparation, progress } if *progress == 1.)).unwrap();
    assert!(start < finish && finish < published);
    drop(events);
    let second = Render::new(&engine, RenderSettings::default()).unwrap();
    engine.clear_scene().unwrap();
    assert!(engine.diagnostics().has_scene); // Recorded, not committed.
    assert!(engine.update().unwrap());
    assert!(!engine.update().unwrap());
    for r in [&*render, &second] {
        assert_eq!(r.status(), RenderStatus::Idle);
        assert_eq!(r.samples(), 0);
        assert_eq!(r.refine().unwrap(), RenderStatus::Idle);
        assert!(r.get_output_texture(OutputKind::Hdr).unwrap().is_none());
        assert!(engine.display().present(r).unwrap().is_none());
    }
    assert!(engine.display().texture().is_none());
    engine.set_scene(&scene).unwrap();
    engine.update().unwrap();
    render.converge(ConvergeOptions::new(2)).unwrap();
    assert_eq!(render.samples(), 2);
    assert!(engine.diagnostics().pipeline_cache_hits > initial.pipeline_cache_hits);
    // Clear while a full candidate is pending, then immediately reload.
    engine.clear_scene().unwrap();
    engine.update().unwrap();
    engine.set_scene(&scene).unwrap();
    engine.update().unwrap();
    engine.clear_scene().unwrap();
    engine.update().unwrap();
    assert!(!engine.diagnostics().preparing);
    engine.set_scene(&scene).unwrap();
    engine.update().unwrap();
    render.converge(ConvergeOptions::new(1)).unwrap();
}

#[test]
#[ignore = "requires a real GPU; device and scene diagnostics only"]
fn material_texture_diagnostics_report_enabled_device_and_committed_scene() {
    let _lock = crate::abi_test_lock();
    let engine = Engine::new(EngineOptions {
        backend: Backend::Software,
    })
    .unwrap();
    let before = engine.diagnostics();
    assert_eq!(before.material_textures_bindless, None);
    assert_eq!(
        before.material_texture_budget_bytes,
        crate::texture_budget::bytes() as u64
    );
    engine.set_scene(&crate::scene::small_fixture()).unwrap();
    engine.update().unwrap();
    {
        let mut state = engine.lock();
        let mut events = Vec::new();
        while !matches!(
            super::render::scene_step(&mut state, true, &mut events).unwrap(),
            super::render::SceneStep::Published
        ) {}
    }
    let current = engine.diagnostics();
    assert_eq!(
        current.material_textures_bindless,
        Some(current.bindless_texture_capacity > 0)
    );
    eprintln!(
        "{}",
        serde_json::json!({"adapter": current.info.adapter_name, "bindlessEnabled": current.bindless_texture_capacity > 0, "capacity": current.bindless_texture_capacity, "sceneBindless": current.material_textures_bindless, "textureBudgetMiB": current.material_texture_budget_bytes / (1024 * 1024)})
    );
    engine.clear_scene().unwrap();
    engine.update().unwrap();
    assert_eq!(engine.diagnostics().material_textures_bindless, None);
}

#[test]
#[ignore = "requires a real GPU; run npm run native:ci:gpu"]
fn camera_pipeline_miss_keeps_the_latest_camera() {
    let _lock = crate::abi_test_lock();
    let (engine, render) = fixture();
    engine.set_scene(&super::tests::lit_scene()).unwrap();
    engine.update().unwrap();
    render.converge(ConvergeOptions::new(2)).unwrap();
    let other = Render::new(&engine, render.settings().unwrap()).unwrap();
    other.converge(ConvergeOptions::new(2)).unwrap();
    let initial = engine.diagnostics().compilations_started;
    let settings = RenderSettings {
        sampling_pattern: SamplingPattern::Random,
        ..render.settings().unwrap()
    };
    render.set_settings(settings.clone()).unwrap();
    other.set_settings(settings.clone()).unwrap();
    let (entered, resume) = engine.inner.gpu.compilation.pause_next();
    let mut camera = Camera::default();
    camera.world_matrix[14] = 4.;
    engine.set_camera(Some(camera)).unwrap();
    engine.update().unwrap();
    entered.recv_timeout(Duration::from_secs(5)).unwrap();
    camera.world_matrix[12] = 0.3;
    engine.set_camera(Some(camera)).unwrap();
    engine.update().unwrap();
    assert_eq!(render.refine().unwrap(), RenderStatus::Compiling);
    assert_eq!(render.samples(), 0);
    resume.send(()).unwrap();
    let deadline = std::time::Instant::now() + Duration::from_secs(30);
    while !render.converged() {
        assert_ne!(render.refine().unwrap(), RenderStatus::Error);
        assert!(std::time::Instant::now() < deadline);
        std::thread::sleep(Duration::from_millis(1));
    }
    other.converge(ConvergeOptions::new(2)).unwrap();
    assert_eq!(engine.diagnostics().compilations_started, initial + 1);
    let reference = Render::new(&engine, settings).unwrap();
    reference.converge(ConvergeOptions::new(2)).unwrap();
    assert!(
        render.read_pixels(PixelKind::Hdr).unwrap().data
            == reference.read_pixels(PixelKind::Hdr).unwrap().data
    );
}

#[test]
#[ignore = "requires a real GPU; run npm run native:ci:gpu"]
fn cold_target_does_not_block_scene_publication_or_preview() {
    use super::tests::{finish, lit_scene};
    let _lock = crate::abi_test_lock();
    let (engine, preview) = fixture();
    let scene = lit_scene();
    engine.set_scene(&scene).unwrap();
    engine.update().unwrap();
    assert_eq!(finish(&preview), RenderStatus::Finished);
    // Keep the shared scene pipeline cached. Only the new final target
    // needs a different shader when the scene is first linked to it.
    engine.clear_scene().unwrap();
    engine.update().unwrap();
    let target = Render::new(
        &engine,
        RenderSettings {
            sampling_pattern: SamplingPattern::Random,
            max_samples: 1,
            ..Default::default()
        },
    )
    .unwrap();
    target.set_fallback(Some(&preview)).unwrap();
    let (entered, resume) = engine.inner.gpu.compilation.pause_next();
    engine.set_scene(&scene).unwrap();
    let deadline = std::time::Instant::now() + Duration::from_secs(10);
    loop {
        engine.update().unwrap();
        if entered.try_recv().is_ok() {
            break;
        }
        assert!(std::time::Instant::now() < deadline);
        std::thread::sleep(Duration::from_millis(1));
    }
    while preview.samples() == 0 {
        assert_eq!(target.refine().unwrap(), RenderStatus::Compiling);
        assert!(std::time::Instant::now() < deadline);
        std::thread::sleep(Duration::from_millis(1));
    }
    assert!(engine.display().present(&target).unwrap().unwrap().fallback);
    assert_eq!(target.samples(), 0);
    assert!(engine.diagnostics().compiling);
    resume.send(()).unwrap();
    assert_eq!(finish(&target), RenderStatus::Finished);
    assert!(!engine.display().present(&target).unwrap().unwrap().fallback);
}

#[test]
#[ignore = "requires a real GPU; run npm run native:ci:gpu"]
fn direct_viewport_and_ordinary_sampling_cache_separate_variants() {
    let _lock = crate::abi_test_lock();
    let (engine, initial) = fixture();
    engine.display().set_size(32, 24).unwrap();
    engine.set_scene(&super::tests::lit_scene()).unwrap();
    engine.update().unwrap();
    initial.converge(ConvergeOptions::new(1)).unwrap();

    let warm = engine.diagnostics().compilations_started;
    let mut temporal = Oidn3TemporalOptions::default()
        .begin_with_warmup(&initial, 0)
        .unwrap();
    temporal.render_frame(ConvergeOptions::new(1)).unwrap();
    assert_eq!(engine.diagnostics().compilations_started, warm + 1);
    temporal.render_frame(ConvergeOptions::new(1)).unwrap();
    drop(temporal);
    initial.converge(ConvergeOptions::new(1)).unwrap();
    assert_eq!(engine.diagnostics().compilations_started, warm + 1);

    // Random needs a different beauty shader from the shared Sobol scene.
    let settings = RenderSettings {
        sampling_pattern: SamplingPattern::Random,
        ..initial.settings().unwrap()
    };
    let render = Render::new(&engine, settings.clone()).unwrap();
    let mut sequence = Oidn3TemporalOptions::default()
        .begin_with_warmup(&render, 0)
        .unwrap();
    let input = || {
        let mut options = ConvergeOptions::new(2);
        options.sample_sequence_offset = 0;
        options
    };
    let before = engine.diagnostics().compilations_started;
    sequence.render_frame(input()).unwrap();
    assert_eq!(engine.diagnostics().compilations_started, before + 1);
    assert!(
        render
            .read_pixels(PixelKind::Denoised)
            .unwrap()
            .data
            .iter()
            .all(|v| v.is_finite())
    );

    // Same camera and sample range must still select a dispatchable target.
    render.converge(input()).unwrap();
    assert_eq!(engine.diagnostics().compilations_started, before + 2);
    let reference = Render::new(&engine, settings).unwrap();
    reference.converge(input()).unwrap();
    assert!(
        render.read_pixels(PixelKind::Hdr).unwrap().data
            == reference.read_pixels(PixelKind::Hdr).unwrap().data
    );
}
