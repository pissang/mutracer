use crate::api::{
    Backend, CausticSettings, ConvergeOptions, Engine, EngineOptions, Render, RenderSettings,
    RenderSize,
};
use crate::context::{JobState, job_info, poll_job, reset, submit};
use crate::{
    GpuDevice, context, hardware,
    status::{Status, classify},
};

// Rebuild the *same* TLAS with a hidden instance. The production ray query
// now genuinely misses. No test branch in the shader or completion path.
fn visible(gpu: &GpuDevice, visible: bool) {
    let mut tlas = gpu.probe_triangle.get().unwrap().clone();
    tlas[0].as_mut().unwrap().mask = if visible { 255 } else { 0 };
    let mut encoder = gpu.device.create_command_encoder(&Default::default());
    encoder.build_acceleration_structures(std::iter::empty(), [&tlas]);
    hardware::wait_for_as(&gpu.device, gpu.queue.submit([encoder.finish()])).unwrap();
}

#[test]
#[ignore = "requires real Metal ray queries"]
fn a_missed_workgroup_retries_only_the_failed_batch_once() {
    let _lock = crate::abi_test_lock();
    let (scene, camera) = crate::api::caustics_tests::caustic_plane();
    let engine = Engine::new(EngineOptions {
        backend: Backend::Hardware,
    })
    .unwrap();
    engine.set_scene_object(&scene).unwrap();
    engine.set_camera(Some(camera)).unwrap();
    engine.update().unwrap();
    let gpu = &engine.inner.gpu;
    for caustics in [false, true] {
        let render = Render::new(
            &engine,
            RenderSettings {
                size: RenderSize::Fixed {
                    width: 37,
                    height: 25,
                },
                max_samples: 8,
                bounces: 8,
                caustics: CausticSettings {
                    light_tracing: caustics,
                    photon_mapping: caustics,
                    light_photons: 4096,
                    photon_map_photons: 4096,
                    ..Default::default()
                },
                ..Default::default()
            },
        )
        .unwrap();
        let mut options = ConvergeOptions::new(8);
        options.sample_sequence_offset = 17;
        gpu.completion_test
            .lock()
            .unwrap()
            .hangs
            .push_back(if caustics {
                "sample clear"
            } else {
                "sample upload"
            });
        render.converge(options).unwrap();
        assert!(gpu.completion_test.lock().unwrap().hangs.is_empty());
        assert_eq!(render.backend().unwrap().0, Backend::Hardware);
        let handle = render.test_context_id().unwrap();
        let images = || [0, 1, 2].map(|kind| context::read_pixels(handle, kind).unwrap());
        let reference = images();
        reset(handle).unwrap();
        let finish = |job| {
            for _ in 0..20 {
                poll_job(job, 2).unwrap();
                GpuDevice::wait(&gpu.device).unwrap();
                if job_info(job).unwrap().state == JobState::Complete as u32 {
                    return;
                }
            }
            panic!("job did not finish");
        };
        finish(submit(handle, 4).unwrap());
        let job = submit(handle, 4).unwrap();
        visible(gpu, false);
        poll_job(job, 2).unwrap();
        visible(gpu, true);
        poll_job(job, 0).unwrap();
        assert_eq!(job_info(job).unwrap().completed_samples, 0);
        assert!(context::read_hdr(handle).is_err());
        // The previous job is intact. A recovering caustic target must
        // verify one complete sample before continuing the flight.
        poll_job(job, 2).unwrap();
        GpuDevice::wait(&gpu.device).unwrap();
        poll_job(job, 0).unwrap();
        assert_eq!(
            job_info(job).unwrap().completed_samples,
            if caustics { 1 } else { 2 }
        );
        finish(job);
        let info = job_info(job).unwrap();
        assert_eq!(
            (
                info.base_samples,
                info.submitted_samples,
                info.completed_samples
            ),
            (4, 4, 4)
        );
        for (i, (actual, expected)) in images().iter().zip(&reference).enumerate() {
            for (channel, (a, b)) in actual.iter().zip(expected).enumerate() {
                if caustics && i == 0 && channel % 4 != 3 {
                    assert!((a - b).abs() < 1e-5, "{a} vs {b}");
                } else {
                    assert_eq!(a, b);
                }
            }
        }
        // The retry budget follows the frame even across later jobs.
        let next = submit(handle, 1).unwrap();
        visible(gpu, false);
        poll_job(next, 1).unwrap();
        visible(gpu, true);
        let error = poll_job(next, 0).unwrap_err();
        assert_eq!(
            classify(error.as_ref(), Status::Error),
            Status::ContextFailed
        );
        assert!(error.to_string().contains("missed the probe again"));
        assert_eq!(job_info(next).unwrap().completed_samples, 0);
        assert!(context::read_hdr(handle).is_err());
    }
}

#[cfg(target_os = "macos")]
#[test]
#[ignore = "requires real Metal ray queries"]
fn discarded_trace_and_sample_mirror_replay_from_the_checkpoint() {
    let _lock = crate::abi_test_lock();
    let engine = Engine::new(EngineOptions {
        backend: Backend::Hardware,
    })
    .unwrap();
    let (scene, camera) = crate::api::caustics_tests::caustic_plane();
    engine.set_scene_object(&scene).unwrap();
    engine.set_camera(Some(camera)).unwrap();
    engine.update().unwrap();
    let gpu = &engine.inner.gpu;
    let render = Render::new(&engine, RenderSettings::fixed(37, 25)).unwrap();
    render.converge(ConvergeOptions::new(18)).unwrap();
    let handle = render.test_context_id().unwrap();
    let reference = context::read_hdr(handle).unwrap();
    reset(handle).unwrap();
    let prefix = submit(handle, 17).unwrap();
    for _ in 0..20 {
        poll_job(prefix, 4).unwrap();
        GpuDevice::wait(&gpu.device).unwrap();
        if job_info(prefix).unwrap().completed_samples == 17 {
            break;
        }
    }
    assert_eq!(job_info(prefix).unwrap().completed_samples, 17);
    // The mirror is replayable but must not count as a second timed trace.
    assert!(context::job_gpu_sample_time(handle).is_some());
    let job = submit(handle, 1).unwrap();
    gpu.completion_test
        .lock()
        .unwrap()
        .hangs
        .push_back("trace and mirror");
    poll_job(job, 1).unwrap();
    GpuDevice::wait(&gpu.device).unwrap();
    assert!(gpu.completion_test.lock().unwrap().hangs.is_empty());
    poll_job(job, 0).unwrap();
    assert_eq!(job_info(job).unwrap().completed_samples, 0);
    poll_job(job, 1).unwrap();
    GpuDevice::wait(&gpu.device).unwrap();
    poll_job(job, 0).unwrap();
    let info = job_info(job).unwrap();
    assert_eq!((info.base_samples, info.completed_samples), (17, 1));
    // Exclude retried work from adaptive timing.
    assert!(context::job_gpu_sample_time(handle).is_none());
    assert!(context::read_hdr(handle).unwrap() == reference);
}

#[test]
#[ignore = "requires real Metal ray queries"]
fn only_recoverable_metal_failures_restart_sampling() {
    let _lock = crate::abi_test_lock();
    for failure in ["probe", "cancel", "unknown", "shared upload", "checkpoint"] {
        let gpu = GpuDevice::with_backend(1).unwrap();
        let handle = context::create_with_gpu(gpu.clone(), 1).unwrap();
        let input = crate::scene::tests::translated_camera_input();
        let mut error = [0i8; 1024];
        assert_eq!(
            unsafe {
                context::mt_context_commit(
                    handle,
                    input.as_ptr(),
                    input.len(),
                    error.as_mut_ptr(),
                    error.len(),
                )
            },
            0
        );
        let mut blocking =
            || unsafe { context::mt_context_render(handle, 2, error.as_mut_ptr(), error.len()) };
        let hook = &gpu.completion_test;
        if failure == "checkpoint" {
            assert_eq!(blocking(), Status::Ok as i32);
            hook.lock().unwrap().hangs.push_back("checkpoint");
            assert_eq!(blocking(), Status::ContextFailed as i32);
            assert_eq!(hook.lock().unwrap().submissions, 2);
        } else if failure == "shared upload" {
            let other = gpu.device.create_buffer(&wgpu::BufferDescriptor {
                label: None,
                size: 4,
                usage: wgpu::BufferUsages::COPY_DST,
                mapped_at_creation: false,
            });
            gpu.queue.write_buffer(&other, 0, &[1; 4]);
            hook.lock().unwrap().hangs.push_back("shared upload");
            assert_eq!(blocking(), Status::ContextFailed as i32);
            assert_eq!(hook.lock().unwrap().submissions, 1);
        } else if failure == "cancel" {
            hook.lock().unwrap().hangs.push_back("sample upload");
            assert_eq!(blocking(), Status::Ok as i32);
            assert_eq!(gpu.completion_test.lock().unwrap().submissions, 2);
            reset(handle).unwrap();
            hook.lock().unwrap().hangs.push_back("sampling");
            let job = submit(handle, 2).unwrap();
            poll_job(job, 2).unwrap();
            context::cancel_job(job).unwrap();
            GpuDevice::wait(&gpu.device).unwrap();
            assert!(
                poll_job(job, 2)
                    .unwrap_err()
                    .to_string()
                    .contains("controlled Metal hang")
            );
            assert_eq!(hook.lock().unwrap().submissions, 3);
        } else if failure == "unknown" {
            visible(&gpu, false);
            let job = submit(handle, 2).unwrap();
            poll_job(job, 2).unwrap();
            assert!(context::inject_flight_failure(
                handle,
                "explicit Metal failure"
            ));
            GpuDevice::wait(&gpu.device).unwrap();
            assert!(
                poll_job(job, 0)
                    .unwrap_err()
                    .to_string()
                    .contains("explicit Metal failure")
            );
            assert_eq!(gpu.completion_test.lock().unwrap().submissions, 1);
        } else {
            visible(&gpu, false);
            assert_eq!(blocking(), Status::ContextFailed as i32);
            assert_eq!(gpu.completion_test.lock().unwrap().submissions, 2);
        }
        assert!(context::read_hdr(handle).is_err());
        assert_eq!(
            unsafe { context::mt_context_destroy(handle, error.as_mut_ptr(), error.len()) },
            0
        );
    }
}

#[test]
#[ignore = "requires real Metal ray queries"]
fn surface_passes_detect_silent_misses_and_share_one_retry() {
    use crate::aov::{Layout, Output};
    let _lock = crate::abi_test_lock();
    let engine = super::aov_tests::aov_engine(Backend::Hardware);
    let scene = super::tests::lit_scene();
    engine.set_scene(&scene).unwrap();
    engine.update().unwrap();
    let gpu = &engine.inner.gpu;
    let offset = crate::layout::header::CAMERA_OFFSET * 4;
    let start = u32::from_le_bytes(scene[offset..offset + 4].try_into().unwrap()) as usize * 4;
    for center in [true, false] {
        let render = Render::new(
            &engine,
            RenderSettings {
                size: RenderSize::Fixed {
                    width: 37,
                    height: 25,
                },
                ..Default::default()
            },
        )
        .unwrap();
        render.converge(ConvergeOptions::new(2)).unwrap();
        let query = context::aov_query(render.test_context_id().unwrap()).unwrap();
        let size = query.size();
        let words = query
            .metadata(&scene[start..start + 128], size, false, None)
            .unwrap();
        let layout = Layout {
            size,
            display: false,
            compact: false,
            primary: false,
            reflections: false,
        };
        let mut output = Output::new(&query, 1, &words, None, layout).unwrap();
        // Isolate each entry point. Restore visibility after submission so
        // the retry can succeed without a fault branch in production WGSL.
        let passes = output.schedule_single(&query, 1, 1).unwrap();
        let pass = if center { passes.center } else { passes.trace }.unwrap();
        visible(gpu, false);
        let mut encoder = gpu.device.create_command_encoder(&Default::default());
        pass.encode(&mut encoder);
        let recording = crate::native_completion::Recording::new();
        gpu.queue.submit([encoder.finish()]);
        let batch = recording.finish();
        visible(gpu, true);
        assert!(query.probe.as_ref().unwrap().check_aov(gpu, batch).unwrap());
        output.render(&query, 2, 1).unwrap();
        assert_eq!(output.samples, 2);
        visible(gpu, false);
        let err = output.render(&query, 3, 1).unwrap_err();
        visible(gpu, true);
        assert_eq!(classify(err.as_ref(), Status::Error), Status::ContextFailed);
        assert_eq!(output.samples, 0);
    }
}

#[cfg(target_os = "macos")]
#[test]
#[ignore = "requires real Metal ray queries"]
fn interrupted_strip_preserves_the_last_complete_sample_when_moving() {
    let _lock = crate::abi_test_lock();
    let engine = Engine::new(EngineOptions {
        backend: Backend::Hardware,
    })
    .unwrap();
    let (scene, camera) = crate::api::caustics_tests::caustic_plane();
    engine.set_scene_object(&scene).unwrap();
    engine.set_camera(Some(camera)).unwrap();
    engine.update().unwrap();
    let gpu = &engine.inner.gpu;
    let render = Render::new(&engine, RenderSettings::fixed(1152, 961)).unwrap();
    render.converge(ConvergeOptions::new(27)).unwrap();
    let handle = render.test_context_id().unwrap();
    let images = || [0, 1, 2].map(|kind| context::read_pixels(handle, kind).unwrap());
    let prefix = images();
    let run = |job| {
        poll_job(job, 1).unwrap();
        GpuDevice::wait(&gpu.device).unwrap();
    };
    let reference_job = submit(handle, 1).unwrap();
    run(reference_job);
    poll_job(reference_job, 0).unwrap();
    assert!(context::job_gpu_sample_time(handle).is_some());
    let reference = images();
    assert!(prefix != reference);
    for moving in [true, false] {
        reset(handle).unwrap();
        let first = submit(handle, 27).unwrap();
        for _ in 0..30 {
            poll_job(first, 4).unwrap();
            GpuDevice::wait(&gpu.device).unwrap();
            if job_info(first).unwrap().completed_samples == 27 {
                break;
            }
        }
        assert!(images() == prefix);
        let job = submit(handle, 1).unwrap();
        gpu.completion_test
            .lock()
            .unwrap()
            .hangs
            .push_back("second trace");
        run(job);
        assert!(gpu.completion_test.lock().unwrap().hangs.is_empty());
        if moving {
            context::supersede_job(job).unwrap();
        }
        poll_job(job, 0).unwrap();
        let info = job_info(job).unwrap();
        assert_eq!((info.base_samples, info.completed_samples), (27, 0));
        let next = if moving {
            assert_eq!(info.state, JobState::Cancelled as u32);
            assert!(images() == prefix);
            submit(handle, 1).unwrap()
        } else {
            job
        };
        run(next);
        poll_job(next, 0).unwrap();
        assert_eq!(job_info(next).unwrap().completed_samples, 1);
        assert!(images() == reference);
    }
}

#[cfg(target_os = "macos")]
#[test]
#[ignore = "requires real Metal ray queries"]
fn camera_update_retires_an_interrupted_view_without_replaying_it() {
    let _lock = crate::abi_test_lock();
    let engine = Engine::new(EngineOptions {
        backend: Backend::Hardware,
    })
    .unwrap();
    let (scene, mut camera) = crate::api::caustics_tests::caustic_plane();
    engine.set_scene_object(&scene).unwrap();
    engine.set_camera(Some(camera)).unwrap();
    engine.update().unwrap();
    let gpu = &engine.inner.gpu;
    let render = Render::new(&engine, RenderSettings::fixed(1152, 961)).unwrap();
    render.converge(ConvergeOptions::new(1)).unwrap();
    let hook = &gpu.completion_test;
    let previous = hook.lock().unwrap().submissions;
    // A Fragment preview admits only one strip before the next poll.
    let fault = if gpu.fragment_target.is_some() {
        "sampling"
    } else {
        "second trace"
    };
    hook.lock().unwrap().hangs.push_back(fault);
    render.refine().unwrap();
    assert!(hook.lock().unwrap().hangs.is_empty());
    camera.world_matrix[12] += 0.25;
    engine.set_camera(Some(camera)).unwrap();
    engine.update().unwrap();
    assert_eq!(hook.lock().unwrap().submissions, previous + 1);
    assert_eq!(render.samples(), 0);
    render.converge(ConvergeOptions::new(2)).unwrap();
    assert_eq!(render.samples(), 2);
    let pixels = render.read_pixels(crate::api::PixelKind::Hdr).unwrap();
    let fresh = Render::new(&engine, render.settings().unwrap()).unwrap();
    fresh.converge(ConvergeOptions::new(2)).unwrap();
    assert!(pixels.data == fresh.read_pixels(crate::api::PixelKind::Hdr).unwrap().data);
}

#[cfg(target_os = "macos")]
#[test]
#[ignore = "requires real Metal ray queries"]
fn reported_hang_rearms_recovery_only_once_after_verified_progress() {
    let _lock = crate::abi_test_lock();
    let engine = Engine::new(EngineOptions {
        backend: Backend::Hardware,
    })
    .unwrap();
    let (scene, camera) = crate::api::caustics_tests::caustic_plane();
    engine.set_scene_object(&scene).unwrap();
    engine.set_camera(Some(camera)).unwrap();
    engine.update().unwrap();
    let gpu = &engine.inner.gpu;
    for scenario in [
        "later hang",
        "later miss",
        "replay fails",
        "checkpoint fails",
    ] {
        let render = Render::new(&engine, RenderSettings::fixed(37, 25)).unwrap();
        render.converge(ConvergeOptions::new(3)).unwrap();
        let handle = render.test_context_id().unwrap();
        let reference = context::read_hdr(handle).unwrap();
        reset(handle).unwrap();
        let prefix = submit(handle, 1).unwrap();
        poll_job(prefix, 1).unwrap();
        GpuDevice::wait(&gpu.device).unwrap();
        poll_job(prefix, 0).unwrap();
        let job = submit(handle, 2).unwrap();
        let run = |fault: Option<&'static str>| {
            if let Some(fault) = fault {
                gpu.completion_test.lock().unwrap().hangs.push_back(fault);
            }
            poll_job(job, 1).unwrap();
            GpuDevice::wait(&gpu.device).unwrap();
            poll_job(job, 0)
        };
        run(Some("sampling")).unwrap();
        assert_eq!(job_info(job).unwrap().completed_samples, 0);
        if scenario == "replay fails" {
            assert!(run(Some("sampling")).is_err());
            assert_eq!(job_info(job).unwrap().completed_samples, 0);
            continue;
        }
        run(None).unwrap();
        assert_eq!(job_info(job).unwrap().completed_samples, 1);
        if scenario == "checkpoint fails" {
            assert!(run(Some("checkpoint")).is_err());
            assert_eq!(job_info(job).unwrap().completed_samples, 1);
            continue;
        }
        if scenario == "later miss" {
            visible(gpu, false);
            poll_job(job, 1).unwrap();
            visible(gpu, true);
            poll_job(job, 0).unwrap();
        } else {
            run(Some("sampling")).unwrap();
        }
        assert_eq!(job_info(job).unwrap().completed_samples, 1);
        run(None).unwrap();
        assert_eq!(job_info(job).unwrap().completed_samples, 2);
        assert!(context::read_hdr(handle).unwrap() == reference);
        let last = submit(handle, 1).unwrap();
        gpu.completion_test
            .lock()
            .unwrap()
            .hangs
            .push_back("sampling");
        poll_job(last, 1).unwrap();
        GpuDevice::wait(&gpu.device).unwrap();
        assert!(poll_job(last, 0).is_err());
        assert_eq!(job_info(last).unwrap().completed_samples, 0);
    }
}

#[cfg(target_os = "macos")]
#[test]
#[ignore = "requires real Metal ray queries"]
fn metal_raster_strips_preserve_caustics_and_replay_as_one_sample() {
    caustic_replay([1152, 961], [4096; 2], "second trace");
}

#[cfg(target_os = "macos")]
#[test]
#[ignore = "requires real Metal ray queries"]
fn metal_photon_chunks_preserve_sequence_and_replay_without_double_credit() {
    // A small raster cannot split the camera pass. Both emission counts
    // straddle workgroup boundaries and use different tail lengths.
    caustic_replay([64, 48], [1048609, 1100003], "second emission");
}

#[cfg(target_os = "macos")]
fn caustic_replay([width, height]: [u32; 2], counts: [u32; 2], fault: &'static str) {
    let _lock = crate::abi_test_lock();
    let engine = Engine::new(EngineOptions {
        backend: Backend::Hardware,
    })
    .unwrap();
    let (scene, camera) = crate::api::caustics_tests::caustic_plane();
    engine.set_scene_object(&scene).unwrap();
    engine.set_camera(Some(camera)).unwrap();
    engine.update().unwrap();
    let gpu = &engine.inner.gpu;
    for (light_tracing, photon_mapping) in [(true, false), (false, true), (true, true)] {
        let render = Render::new(
            &engine,
            RenderSettings {
                size: RenderSize::Fixed { width, height },
                max_samples: 2,
                bounces: 8,
                caustics: CausticSettings {
                    light_tracing,
                    photon_mapping,
                    light_photons: counts[0],
                    photon_map_photons: counts[1],
                    ..Default::default()
                },
                ..Default::default()
            },
        )
        .unwrap();
        let mut options = ConvergeOptions::new(2);
        options.sample_sequence_offset = 17;
        options.samples_per_batch = 1;
        render.converge(options).unwrap();
        let handle = render.test_context_id().unwrap();
        let images = || [0, 1, 2].map(|kind| context::read_pixels(handle, kind).unwrap());
        let reference = images();
        reset(handle).unwrap();
        let job = submit(handle, 2).unwrap();
        let run = || {
            poll_job(job, 2).unwrap();
            GpuDevice::wait(&gpu.device).unwrap();
            poll_job(job, 0).unwrap();
            job_info(job).unwrap().completed_samples
        };
        assert_eq!(run(), 1);
        gpu.completion_test.lock().unwrap().hangs.push_back(fault);
        assert_eq!(run(), 1);
        assert!(gpu.completion_test.lock().unwrap().hangs.is_empty());
        assert_eq!(run(), 2);
        for (actual, expected) in images().iter().zip(&reference) {
            for (&a, &b) in actual.iter().zip(expected) {
                assert!((a - b).abs() < 1e-5, "{a} vs {b}");
            }
        }
    }
}

#[cfg(target_os = "macos")]
#[test]
#[ignore = "requires real Metal ray queries"]
fn interrupted_caustic_gather_discards_unsubmitted_strips() {
    let _lock = crate::abi_test_lock();
    let engine = Engine::new(EngineOptions {
        backend: Backend::Hardware,
    })
    .unwrap();
    let (scene, camera) = crate::api::caustics_tests::caustic_plane();
    engine.set_scene_object(&scene).unwrap();
    engine.set_camera(Some(camera)).unwrap();
    engine.update().unwrap();
    let gpu = &engine.inner.gpu;
    let render = Render::new(
        &engine,
        RenderSettings {
            size: RenderSize::Fixed {
                width: 1024,
                height: 1120,
            },
            max_samples: 2,
            caustics: CausticSettings {
                light_tracing: true,
                photon_mapping: true,
                light_photons: 4096,
                photon_map_photons: 4096,
                ..Default::default()
            },
            ..Default::default()
        },
    )
    .unwrap();
    render.converge(ConvergeOptions::new(2)).unwrap();
    let handle = render.test_context_id().unwrap();
    let images = || [0, 1, 2].map(|kind| context::read_pixels(handle, kind).unwrap());
    let reference = images();
    reset(handle).unwrap();
    let run = |job| {
        for _ in 0..32 {
            poll_job(job, 1).unwrap();
            GpuDevice::wait(&gpu.device).unwrap();
            if job_info(job).unwrap().completed_samples == 1 {
                return;
            }
        }
        panic!("strip submission did not finish");
    };
    let start = || context::submit_chunk(handle, 1, 0, context::JobMode::Interactive).unwrap();
    let interrupt = |samples| {
        let job = start();
        poll_job(job, 1).unwrap();
        GpuDevice::wait(&gpu.device).unwrap();
        // Retire and extend the same flight before changing the camera.
        poll_job(job, 1).unwrap();
        GpuDevice::wait(&gpu.device).unwrap();
        context::supersede_job(job).unwrap();
        poll_job(job, 0).unwrap();
        let info = job_info(job).unwrap();
        assert_eq!(
            (info.state, info.base_samples, info.completed_samples),
            (JobState::Cancelled as u32, samples, 0)
        );
    };
    interrupt(0);
    run(start());
    let prefix = images();
    interrupt(1);
    assert!(images() == prefix);
    run(start());
    assert!(context::job_gpu_sample_time(handle).is_some());
    for (actual, expected) in images().iter().zip(&reference) {
        for (&a, &b) in actual.iter().zip(expected) {
            assert!((a - b).abs() < 1e-5, "{a} vs {b}");
        }
    }
}

#[cfg(target_os = "macos")]
#[test]
#[ignore = "requires real Metal ray queries"]
fn metal_aov_strips_match_merged_and_recover_from_hang() {
    use crate::aov::{Layout, Output};
    use crate::gpu_schedule::{REPLAY_RAYS, WorkloadKind};
    let _lock = crate::abi_test_lock();
    let engine = super::aov_tests::aov_engine(Backend::Hardware);
    let scene = super::tests::lit_scene();
    engine.set_scene(&scene).unwrap();
    engine.update().unwrap();
    let gpu = &engine.inner.gpu;
    let offset = crate::layout::header::CAMERA_OFFSET * 4;
    let start = u32::from_le_bytes(scene[offset..offset + 4].try_into().unwrap()) as usize * 4;
    // The same small AOV needs several cold compute strips or one render pass.
    let render = Render::new(
        &engine,
        RenderSettings {
            size: RenderSize::Fixed {
                width: 640,
                height: 360,
            },
            aovs: 1 | 2 | 4 | 8 | 16,
            ..Default::default()
        },
    )
    .unwrap();
    render.converge(ConvergeOptions::new(1)).unwrap();
    let query = context::aov_query(render.test_context_id().unwrap()).unwrap();
    let size = query.size();
    let words = query
        .metadata(&scene[start..start + 128], size, false, None)
        .unwrap();
    let layout = Layout {
        size,
        display: false,
        compact: false,
        primary: false,
        reflections: false,
    };
    let mut output = Output::new(&query, 1, &words, None, layout).unwrap();
    let raster = crate::sampling_batch::dispatch::Raster::new(gpu.info.backend, size, 8)
        .with_fragment(gpu.fragment_target.is_some());
    let sweep = || raster.sweep(gpu, WorkloadKind::SurfaceAov, query.scene_id, false);
    let cold_strips = raster.strips(sweep()).len();
    if raster.fragment {
        assert_eq!(cold_strips, 1);
    } else {
        assert!(cold_strips >= 3);
    }
    output.render(&query, 1, 1 | 2 | 4 | 8 | 16).unwrap();
    let baseline_center = output.read_center_records().unwrap();
    // Merged AOV during converge must produce identical center records.
    let merged_center = render
        .engine()
        .lock()
        .renders
        .get(&render.id())
        .unwrap()
        .aov
        .as_ref()
        .unwrap()
        .read_center_records()
        .unwrap();
    assert_eq!(merged_center, baseline_center);

    // Recoverable Metal hang on AOV must shrink the SurfaceAov governor ceiling
    // and replay cleanly without corrupting output.
    gpu.completion_test
        .lock()
        .unwrap()
        .hangs
        .push_back("surface AOV");
    let mut recovered = Output::new(&query, 2, &words, None, layout).unwrap();
    recovered.render(&query, 1, 1 | 2 | 4 | 8 | 16).unwrap();
    assert!(gpu.completion_test.lock().unwrap().hangs.is_empty());
    if raster.fragment {
        assert_eq!(
            raster.max_strip_rays(sweep()),
            size[0] * crate::fragment_hwrt::TILE
        );
    } else {
        assert!(raster.max_strip_rays(sweep()) <= REPLAY_RAYS);
    }
    assert_eq!(recovered.read_center_records().unwrap(), baseline_center);

    // Second AOV fault must fail cleanly as ContextFailed without infinite retry.
    gpu.completion_test
        .lock()
        .unwrap()
        .hangs
        .push_back("surface AOV");
    let mut failed = Output::new(&query, 3, &words, None, layout).unwrap();
    let err = failed.render(&query, 1, 1 | 2 | 4 | 8 | 16).unwrap_err();
    assert_eq!(classify(err.as_ref(), Status::Error), Status::ContextFailed);
    assert_eq!(failed.samples, 0);
}
