use super::*;

#[derive(Clone, Copy, PartialEq)]
pub(super) enum Stop {
    Cancelled,
    Superseded,
}

impl RenderJob {
    pub(super) fn stop(&mut self, reason: Stop) {
        self.prepared = None;
        // Publication must never override an explicit cancellation.
        if self.stop.is_none() || reason == Stop::Cancelled {
            self.stop = Some(reason);
        }
    }
}

pub(crate) fn cancel_job(id: u64) -> Result<()> {
    stop_job(id, Stop::Cancelled)
}

pub(crate) fn supersede_job(id: u64) -> Result<()> {
    stop_job(id, Stop::Superseded)
}

fn stop_job(id: u64, reason: Stop) -> Result<()> {
    with_registry(|registry| {
        let context = job_context(registry, id)?;
        let job = context.job.as_mut().unwrap();
        if !job.active() {
            return Ok(());
        }
        job.stop(reason);
        job.state =
            if job.flight.is_some() || context.target.as_ref().is_some_and(|t| job.rebuilding(t)) {
                JobState::Cancelling
            } else {
                JobState::Cancelled
            };
        Ok(())
    })
}

/// `owner` is the scene a linked context renders; it is needed only to dispatch.
pub(super) fn advance_job(
    context: &mut Context,
    owner: Option<&GpuScene>,
    budget: u32,
) -> Result<()> {
    let result = advance(context, owner, budget);
    if result.is_err() {
        context.failed = true;
        let lost = context.gpu.loss.check().is_err();
        if let Some(job) = context.job.as_mut() {
            job.state = JobState::Failed;
            if lost {
                job.flight = None;
            }
        }
        if lost
            && let Some(history) = context
                .target
                .as_mut()
                .and_then(|t| t.frame_inputs.as_mut())
        {
            history.device_lost();
        }
    }
    result
}

fn advance(context: &mut Context, owner: Option<&GpuScene>, budget: u32) -> Result<()> {
    let gpu = &context.gpu;
    gpu.loss.check()?;
    let job = context.job.as_mut().ok_or("Missing render job")?;
    if !job.active() {
        return Ok(());
    }
    gpu.device.poll(wgpu::PollType::Poll)?;
    gpu.retire_sampling();
    gpu.loss.check()?;
    let target = context.target.as_mut().ok_or("No render target")?;
    if let Some(flight) = &job.flight {
        if !flight.done.load(Ordering::Acquire) {
            let result = flight.native.check_deadline();
            if result.is_err() && flight.native.is_retired() {
                gpu.release_sampling(&flight.done);
            }
            return result;
        }
        let result = match flight.native.check(&format!(
            "context={} job={} flight={}..{}",
            context.id, job.id, flight.start, flight.end
        )) {
            Ok(false) => return Ok(()),
            Err(e) if job.stop == Some(Stop::Cancelled) => return Err(e),
            result => result.map(|_| ()),
        };
        if result.is_ok()
            && flight
                .timer
                .as_ref()
                .is_some_and(|(_, rx)| matches!(rx.try_recv(), Err(mpsc::TryRecvError::Empty)))
        {
            return flight.native.check_deadline();
        }
        // A superseded view can roll back to the last verified checkpoint.
        // The stop below prevents replaying a single ray for the old camera.
        let restarted = target.restart_sampling(gpu, &flight.native, result)?;
        let flight = job.flight.take().unwrap();
        gpu.release_sampling(&flight.done);
        if restarted {
            job.prepared = None;
            if target.samples == 0 {
                job.aov_merged = false;
            }
            job.gpu_ms = None;
        } else {
            job.collect(gpu, target, flight);
        }
    }
    let scene = owner.or(context.scene.as_ref());
    if (job.following == 0 && job.completed == job.requested) || job.stop.is_some() {
        if let Some(scene) = scene {
            scene.flush_sample_uniform(target);
        }
    }
    if job.completed == job.requested {
        job.state = JobState::Complete;
        return Ok(());
    }
    if job.stop.is_some() {
        if job.rebuilding(target) {
            return Err(fail(
                Status::ContextFailed,
                "Cancelled while rebuilding the accumulated image",
            ));
        }
        job.state = JobState::Cancelled;
        return Ok(());
    }
    if budget == 0 {
        return Ok(());
    }
    let scene = scene.ok_or("Missing render target scene")?;
    submit_flight(scene, target, job, budget)
}

impl RenderJob {
    pub(super) fn rebuilding(&self, target: &Target) -> bool {
        target.samples < self.base + self.completed
    }

    fn collect(&mut self, gpu: &GpuDevice, target: &mut Target, flight: Flight) {
        let measured = flight
            .timer
            .and_then(|(timer, _)| timer.mapped_milliseconds(&gpu.queue))
            .or_else(|| flight.native.sampling_gpu_ms());
        crate::sampling_batch::completed(
            target,
            flight.end - flight.start,
            measured,
            &flight.native,
        );
        self.aov_merged |= flight.aov_merged;
        self.gpu_ms = self.gpu_ms.zip(measured).map(|(sum, ms)| sum + ms);
        target.samples = flight.end;
        self.completed = self.completed.max(flight.end.saturating_sub(self.base));
    }
}

fn submit_flight(scene: &GpuScene, t: &Target, job: &mut RenderJob, budget: u32) -> Result<()> {
    // The target cursor can rewind to zero. Job counters only describe the
    // requested interval and must not count a second copy of earlier samples.
    let gpu = &scene.gpu;
    let start = t.samples;
    let goal = job.base + job.requested;
    let count = t.sampling_flight_samples(budget.min(goal - start));
    let end = start + count;
    let terminal = job.following == 0 && end == goal;
    let mut admission = if t.sampling_batch.is_some() {
        let slot = match gpu.sampling_admission.flight.try_lock() {
            Ok(slot) => slot,
            Err(std::sync::TryLockError::WouldBlock) => return Ok(()),
            Err(std::sync::TryLockError::Poisoned(_)) => {
                return Err("Metal sampling admission is poisoned".into());
            }
        };
        if let Some(batch) = slot.as_ref().filter(|batch| !batch.is_retired()) {
            batch.check_deadline()?;
            return Ok(());
        }
        Some(slot)
    } else {
        None
    };
    let aov = job.aov.as_ref().filter(|_| start == 0);
    let had_aov = aov.is_some();
    let (native, timer) = if let Some(next) = if aov.is_none() {
        job.prepared
            .take()
            .filter(|p| p.matches(t, start, count))
            .or_else(|| scene.prepare_next(t, start, count, terminal))
    } else {
        None
    } {
        next.commit(scene, t)
    } else {
        let timer = if scene.native_sampling_time(t) {
            None
        } else {
            crate::profiling::GpuTimer::realtime(&gpu.device, t.timer_pairs(count), false)
        };
        (
            scene.dispatch_target_with_aov(t, start, count, timer.as_ref(), aov)?,
            timer,
        )
    };
    // The native callback wakes the owner. Batch::check still verifies every
    // submitted command before publishing samples.
    let done = if t.sampling_batch.is_some()
        && let Some(done) = &native.sampling_done
    {
        done.clone()
    } else {
        let done = Arc::new(AtomicBool::new(false));
        let signal = done.clone();
        gpu.queue.on_submitted_work_done(move || {
            signal.store(true, Ordering::Release);
        });
        done
    };
    if let Some(slot) = admission.as_mut() {
        **slot = Some(crate::sampling_batch::Pending::new(
            native.clone(),
            done.clone(),
        ));
    }
    drop(admission);
    job.submitted = job.submitted.max(end.saturating_sub(job.base));
    job.flight = Some(Flight {
        start,
        aov_merged: had_aov,
        native,
        end,
        done,
        timer: timer.map(|timer| {
            let rx = timer.map();
            (timer, rx)
        }),
    });
    let left = goal - end;
    let next = if left > 0 {
        left
    } else if t
        .sampling_batch
        .as_ref()
        .is_some_and(|s| s.lock().unwrap().long_flight())
    {
        0
    } else {
        job.following
    };
    if next > 0 && t.sampling_batch.is_some() {
        let count = t.sampling_flight_samples(budget.min(next));
        job.prepared = scene.prepare_next(t, end, count, job.following == 0 && end + count == goal);
    }
    job.state = JobState::Running;
    Ok(())
}
