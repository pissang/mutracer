use super::*;

#[test]
#[ignore = "requires a real GPU; run npm run native:ci:gpu"]
fn collection_without_scene_owner_preserves_original_failure_state() {
    let _lock = crate::abi_test_lock();
    let gpu = GpuDevice::with_backend(0).unwrap();
    let owner = create_scene_with_gpu(gpu.clone(), 0).unwrap();
    let target = create_with_gpu(gpu.clone(), 0).unwrap();
    let input = scene::tests::input();
    let mut error = [0i8; 1024];
    assert_eq!(
        unsafe {
            mt_context_commit(
                owner,
                input.as_ptr(),
                input.len(),
                error.as_mut_ptr(),
                error.len(),
            )
        },
        0
    );
    let at = layout::header::CAMERA_OFFSET * 4;
    let at = u32::from_le_bytes(input[at..at + 4].try_into().unwrap()) as usize * 4;
    let camera = input[at..at + 128].try_into().unwrap();
    set_target(
        target,
        owner,
        &settings::RenderSettings::default(),
        [32, 24],
        0,
        0,
        &camera,
        false,
        Default::default(),
    )
    .unwrap();
    let job = submit(target, 2).unwrap();
    poll_job(job, 2).unwrap();
    assert!(inject_flight_failure(
        target,
        "controlled ownerless collection failure"
    ));
    GpuDevice::wait(&gpu.device).unwrap();
    with_registry(|registry| {
        let context = registry.contexts.get_mut(&target).unwrap();
        let failure = advance_job(context, None, 0).unwrap_err();
        assert!(
            failure
                .to_string()
                .contains("controlled ownerless collection failure")
        );
        assert!(context.failed);
        let job = context.job.as_ref().unwrap();
        assert_eq!(job.state as u32, JobState::Failed as u32);
        assert_eq!(job.completed, 0);
        Ok(())
    })
    .unwrap();
    for handle in [target, owner] {
        assert_eq!(
            unsafe { mt_context_destroy(handle, error.as_mut_ptr(), error.len()) },
            0
        );
    }
}

#[test]
#[ignore = "requires a real GPU; run npm run native:ci:gpu"]
fn metal_sampling_submits_the_next_buffer_only_after_flight_retirement() {
    let _lock = crate::abi_test_lock();
    for limit in [4, 8, 32] {
        let gpu = GpuDevice::with_backend(1).unwrap();
        if gpu.info.backend != wgpu::Backend::Metal {
            continue;
        }
        let handle = create_with_gpu(gpu.clone(), 1).unwrap();
        let input = scene::tests::input();
        let mut error = [0i8; 1024];
        assert_eq!(
            unsafe {
                mt_context_commit(
                    handle,
                    input.as_ptr(),
                    input.len(),
                    error.as_mut_ptr(),
                    error.len(),
                )
            },
            0
        );
        with_registry(|registry| {
            let target = registry
                .contexts
                .get_mut(&handle)
                .unwrap()
                .target
                .as_mut()
                .unwrap();
            target
                .sampling_batch
                .as_ref()
                .unwrap()
                .lock()
                .unwrap()
                .set_limit(limit);
            Ok(())
        })
        .unwrap();
        let requested = limit * 2 + 1;
        let job = submit(handle, requested).unwrap();
        poll_job(job, 64).unwrap();
        // The GPU may already have finished this tiny scene. Hold only the
        // retirement notification so the test deterministically exercises polls
        // with an outstanding flight, independent of device speed.
        let gate = Arc::new(AtomicBool::new(false));
        with_registry(|registry| {
            let job = registry
                .contexts
                .get_mut(&handle)
                .unwrap()
                .job
                .as_mut()
                .unwrap();
            assert_eq!(job.submitted, limit);
            assert_eq!(job.completed, 0);
            job.flight.as_mut().unwrap().done = gate.clone();
            Ok(())
        })
        .unwrap();
        for _ in 0..3 {
            poll_job(job, 64).unwrap();
        }
        assert_eq!(gpu.completion_test.lock().unwrap().submissions, 1);
        assert_eq!(job_info(job).unwrap().submitted_samples, limit);
        GpuDevice::wait(&gpu.device).unwrap();
        gate.store(true, Ordering::Release);
        while job_info(job).unwrap().state != JobState::Complete as u32 {
            poll_job(job, 64).unwrap();
            GpuDevice::wait(&gpu.device).unwrap();
        }
        let info = job_info(job).unwrap();
        assert_eq!(info.completed_samples, requested);
        assert_eq!(gpu.completion_test.lock().unwrap().submissions, 3);
        assert_eq!(
            unsafe { mt_context_destroy(handle, error.as_mut_ptr(), error.len()) },
            0
        );
    }
}

#[test]
#[ignore = "requires a real GPU; run npm run native:ci:gpu"]
fn shared_device_sampling_does_not_require_the_previous_render_to_be_polled() {
    let _lock = crate::abi_test_lock();
    let gpu = GpuDevice::with_backend(1).unwrap();
    if gpu.info.backend != wgpu::Backend::Metal {
        return;
    }
    let mut error = [0i8; 1024];
    let input = scene::tests::input();
    let mut handles = Vec::new();
    let other = GpuDevice::on_device(&gpu.adapter, &gpu.device, &gpu.queue, None);
    for imported in [gpu.clone(), other.clone()] {
        let handle = create_with_gpu(imported, 1).unwrap();
        assert_eq!(
            unsafe {
                mt_context_commit(
                    handle,
                    input.as_ptr(),
                    input.len(),
                    error.as_mut_ptr(),
                    error.len(),
                )
            },
            0
        );
        handles.push(handle);
    }
    let first = submit(handles[0], 9).unwrap();
    let second = submit(handles[1], 9).unwrap();
    // A different producer is still encoding a sampling buffer. Polling must
    // yield without allocating/submitting work or waiting for its CPU lock.
    let reservation = gpu.sampling_admission.flight.lock().unwrap();
    poll_job(second, 64).unwrap();
    assert_eq!(job_info(second).unwrap().submitted_samples, 0);
    assert_eq!(other.completion_test.lock().unwrap().submissions, 0);
    drop(reservation);
    poll_job(first, 64).unwrap();
    // Leave the first job uncollected; device retirement, not another caller's
    // progress query, must allow the second render to finish.
    while job_info(second).unwrap().state != JobState::Complete as u32 {
        poll_job(second, 64).unwrap();
        GpuDevice::wait(&gpu.device).unwrap();
    }
    assert_eq!(job_info(first).unwrap().completed_samples, 0);
    while job_info(first).unwrap().state != JobState::Complete as u32 {
        poll_job(first, 64).unwrap();
        GpuDevice::wait(&gpu.device).unwrap();
    }
    for imported in [&gpu, &other] {
        assert_eq!(imported.completion_test.lock().unwrap().submissions, 3);
    }
    for kind in 0..3 {
        assert_eq!(
            read_pixels(handles[0], kind).unwrap(),
            read_pixels(handles[1], kind).unwrap()
        );
    }
    // Also mix an asynchronous job with the already-blocking C render API.
    let next = submit(handles[0], 4).unwrap();
    poll_job(next, 64).unwrap();
    assert_eq!(
        unsafe { mt_context_render(handles[1], 4, error.as_mut_ptr(), error.len()) },
        0
    );
    while job_info(next).unwrap().state != JobState::Complete as u32 {
        poll_job(next, 64).unwrap();
        GpuDevice::wait(&gpu.device).unwrap();
    }
    for handle in handles {
        assert_eq!(
            unsafe { mt_context_destroy(handle, error.as_mut_ptr(), error.len()) },
            0
        );
    }
}

#[test]
#[ignore = "requires a real GPU; run npm run native:ci:gpu"]
fn expired_sampling_callback_fails_without_credit_but_late_collection_succeeds() {
    let _lock = crate::abi_test_lock();
    let gpu = GpuDevice::with_backend(1).unwrap();
    if gpu.info.backend != wgpu::Backend::Metal {
        return;
    }
    for missing_callback in [false, true] {
        let handle = create_with_gpu(gpu.clone(), 1).unwrap();
        let input = scene::tests::input();
        let mut error = [0i8; 1024];
        assert_eq!(
            unsafe {
                mt_context_commit(
                    handle,
                    input.as_ptr(),
                    input.len(),
                    error.as_mut_ptr(),
                    error.len(),
                )
            },
            0
        );
        let job = submit(handle, 4).unwrap();
        poll_job(job, 4).unwrap();
        GpuDevice::wait(&gpu.device).unwrap();
        with_registry(|registry| {
            let context = registry.contexts.get_mut(&handle).unwrap();
            let flight = context.job.as_mut().unwrap().flight.as_mut().unwrap();
            flight.native.deadline = Some(Instant::now() - Duration::from_secs(1));
            if missing_callback {
                flight.done.store(false, Ordering::Release);
            }
            let result = advance_job(context, None, 0);
            if missing_callback {
                let error = result.unwrap_err();
                assert_eq!(
                    status::classify(error.as_ref(), Status::Error),
                    Status::ContextFailed
                );
                assert!(error.to_string().contains("completion deadline"));
                assert!(context.failed);
                assert_eq!(context.job.as_ref().unwrap().completed, 0);
                assert_eq!(context.target.as_ref().unwrap().samples, 0);
            } else {
                result?;
                assert_eq!(context.job.as_ref().unwrap().completed, 4);
                assert!(!context.failed);
            }
            Ok(())
        })
        .unwrap();
        assert_eq!(
            unsafe { mt_context_destroy(handle, error.as_mut_ptr(), error.len()) },
            0
        );
    }
}

#[test]
#[ignore = "requires a real GPU; run npm run native:ci:gpu"]
fn an_expired_shared_device_flight_does_not_leave_other_jobs_waiting_forever() {
    let _lock = crate::abi_test_lock();
    let gpu = GpuDevice::with_backend(1).unwrap();
    if gpu.info.backend != wgpu::Backend::Metal {
        return;
    }
    let mut handles = Vec::new();
    let mut error = [0i8; 1024];
    let input = scene::tests::input();
    for _ in 0..2 {
        let handle = create_with_gpu(gpu.clone(), 1).unwrap();
        assert_eq!(
            unsafe {
                mt_context_commit(
                    handle,
                    input.as_ptr(),
                    input.len(),
                    error.as_mut_ptr(),
                    error.len(),
                )
            },
            0
        );
        handles.push(handle);
    }
    let first = submit(handles[0], 4).unwrap();
    poll_job(first, 4).unwrap();
    GpuDevice::wait(&gpu.device).unwrap();
    with_registry(|registry| {
        let flight = registry
            .contexts
            .get_mut(&handles[0])
            .unwrap()
            .job
            .as_mut()
            .unwrap()
            .flight
            .as_mut()
            .unwrap();
        flight.native.deadline = Some(Instant::now() - Duration::from_secs(1));
        flight.done.store(false, Ordering::Release);
        *gpu.sampling_admission.flight.lock().unwrap() = Some(crate::sampling_batch::Pending::new(
            flight.native.clone(),
            flight.done.clone(),
        ));
        Ok(())
    })
    .unwrap();
    let second = submit(handles[1], 4).unwrap();
    let failure = poll_job(second, 4).unwrap_err();
    assert!(failure.to_string().contains("completion deadline"));
    assert_eq!(job_info(second).unwrap().state, JobState::Failed as u32);
    assert_eq!(job_info(second).unwrap().submitted_samples, 0);
    assert!(poll_job(first, 0).is_err());
    for handle in handles {
        assert_eq!(
            unsafe { mt_context_destroy(handle, error.as_mut_ptr(), error.len()) },
            0
        );
    }
}

#[test]
#[ignore = "requires a real Metal GPU"]
fn cancellation_discards_prepared_work_and_a_smaller_poll_budget_wins() {
    let _lock = crate::abi_test_lock();
    let gpu = GpuDevice::with_backend(1).unwrap();
    if gpu.info.backend != wgpu::Backend::Metal {
        return;
    }
    let handle = create_with_gpu(gpu.clone(), 1).unwrap();
    let input = scene::tests::input();
    let mut error = [0i8; 1024];
    assert_eq!(
        unsafe {
            mt_context_commit(
                handle,
                input.as_ptr(),
                input.len(),
                error.as_mut_ptr(),
                error.len(),
            )
        },
        0
    );
    let prepared = || {
        with_registry(|registry| {
            Ok(registry.contexts[&handle]
                .job
                .as_ref()
                .unwrap()
                .prepared
                .is_some())
        })
        .unwrap()
    };
    let job = submit(handle, 12).unwrap();
    poll_job(job, 4).unwrap();
    assert!(prepared());
    cancel_job(job).unwrap();
    assert!(!prepared());
    GpuDevice::wait(&gpu.device).unwrap();
    poll_job(job, 0).unwrap();
    let info = job_info(job).unwrap();
    assert_eq!(info.state, JobState::Cancelled as u32);
    assert_eq!((info.submitted_samples, info.completed_samples), (4, 4));
    let job = submit(handle, 10).unwrap();
    poll_job(job, 4).unwrap();
    assert!(prepared());
    GpuDevice::wait(&gpu.device).unwrap();
    poll_job(job, 1).unwrap();
    assert_eq!(job_info(job).unwrap().submitted_samples, 5);
    while job_info(job).unwrap().state != JobState::Complete as u32 {
        GpuDevice::wait(&gpu.device).unwrap();
        poll_job(job, 4).unwrap();
    }
    assert_eq!(job_info(job).unwrap().completed_samples, 10);
    assert_eq!(
        unsafe { mt_context_destroy(handle, error.as_mut_ptr(), error.len()) },
        0
    );
}
