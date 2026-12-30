//! Camera strips and photon chunks share the per-sample frame template.
//! Composition, AOVs and the first emission chunk use the unshifted frame.
use super::*;
use crate::{aov_scheduled, caustics};

impl GpuScene {
    pub(crate) fn add_samples(&self, target: &mut Target, additional: u32) -> Result<()> {
        let end = target
            .samples
            .checked_add(additional)
            .ok_or("Sample count overflow")?;
        if additional == 0 || end > 16384 {
            return Err("Total samples must be 1..16384".into());
        }
        while target.samples < end {
            let count = target.sampling_flight_samples(&self.gpu, end - target.samples);
            self.add_samples_flight(target, count)?;
        }
        Ok(())
    }

    fn add_samples_flight(&self, target: &mut Target, additional: u32) -> Result<()> {
        let mut admission = if target.sampling_batch.is_some() {
            Some(
                self.gpu
                    .schedule
                    .flight
                    .lock()
                    .map_err(|_| "Sampling admission is poisoned")?,
            )
        } else {
            None
        };
        if admission
            .as_ref()
            .and_then(|slot| slot.as_ref())
            .is_some_and(|batch| !batch.is_retired())
        {
            admission
                .as_ref()
                .and_then(|slot| slot.as_ref())
                .unwrap()
                .check_deadline()?;
            // This API already blocks. An asynchronous job on the same device
            // may own the previous buffer even if its caller has not polled it.
            GpuDevice::wait(&self.gpu.device)?;
            self.gpu.loss.check()?;
            if admission
                .as_ref()
                .and_then(|slot| slot.as_ref())
                .is_some_and(|batch| !batch.is_retired())
            {
                return Err("Previous sampling buffer did not retire after GPU wait".into());
            }
        }
        let timer =
            profiling::GpuTimer::new(&self.gpu.device, target.timer_pairs(additional), false);
        let completion =
            self.dispatch_target(target, target.samples, additional, timer.as_ref())?;
        let sampling_done = admission
            .as_ref()
            .map(|_| std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)));
        if let Some(slot) = admission.as_mut() {
            let done = sampling_done.as_ref().unwrap().clone();
            let signal = done.clone();
            self.gpu.queue.on_submitted_work_done(move || {
                signal.store(true, std::sync::atomic::Ordering::Release)
            });
            **slot = Some(Pending::new(completion.clone(), done));
        }
        drop(admission);
        GpuDevice::wait(&self.gpu.device)?;
        let result = completion.require_success("blocking render");
        if let Some(done) = &sampling_done {
            self.gpu.release_sampling(done);
        }
        if target.restart_sampling(&self.gpu, &completion, result)? {
            return Ok(());
        }
        let gpu_ms = timer
            .as_ref()
            .and_then(|t| t.optional_milliseconds(&self.gpu.device, &self.gpu.queue))
            .or_else(|| completion.sampling_gpu_ms());
        completed(&self.gpu, target, additional, gpu_ms, &completion);
        if profiling::gpu_enabled() {
            native_log!(
                "{}",
                serde_json::json!({"nativeRenderProfile": {"firstSample": target.samples, "samples": additional, "kernelGpuMs": gpu_ms}})
            );
        }
        target.samples += additional;
        Ok(())
    }

    pub(crate) fn dispatch_single_samples_with_aov(
        &self,
        target: &Target,
        start: u32,
        end: u32,
        timer: Option<&profiling::GpuTimer>,
        aov: Option<&aov_scheduled::ScheduledAov>,
        mut tail: Option<&mut std::collections::VecDeque<wgpu::CommandBuffer>>,
    ) -> Result<native_completion::Batch> {
        let trace = dispatch::Trace::target(self, target);
        let started = std::time::Instant::now();
        let mut state = target.sampling_batch.as_ref().map(|s| s.lock().unwrap());
        let sweep = state.as_ref().map_or_else(
            || {
                target.raster.sweep(
                    &self.gpu,
                    target.workload_kind(),
                    target.scene_id,
                    target.recovering(),
                )
            },
            |s| s.sweep(&self.gpu, target),
        );
        if let Some(s) = state.as_deref_mut() {
            s.mirror_pending = false;
        }
        let rows = target.sample_strips(sweep).len();
        let emission_plan = PhotonPlan::new(&self.gpu, target);
        let extra = emission_plan.extra;
        let slots = rows + extra as usize;
        let mut local = None;
        let (cache, template) = match state.as_deref_mut() {
            Some(State {
                bindings, trace, ..
            }) => (bindings, Some(trace.as_slice())),
            None => (&mut local, None),
        };
        if slots > 1 && cache.as_ref().is_none_or(|b| b.groups.len() < slots) {
            *cache = Some(Bindings::new(self, target, slots as u32, false));
        }
        let completion = native_completion::Recording::sampling(target.raster.fragment);
        for sample in start..end {
            let mut uploads = Uploads::new(&self.gpu, target);
            uploads.frame(target, sample);
            let mut commands = Commands::new(self, target);
            let groups = if slots == 1 {
                &target.groups[..1]
            } else {
                let tiles = cache.as_mut().unwrap();
                if let Some(trace) = template {
                    let used = tiles.pack(trace, target, sample..sample + 1, sweep);
                    let used = tiles.append_photons(trace.len(), used, emission_plan);
                    uploads.write(&tiles.uniform, 0, &tiles.bytes[..used]);
                } else {
                    tiles.copy_frame(
                        &self.gpu,
                        target,
                        sweep,
                        emission_plan,
                        &mut commands.encoder,
                    );
                }
                &tiles.groups[..slots]
            };
            let (frames, offsets) = groups.split_at(rows);
            let emission = emission_plan.frames(offsets, rows > 1);
            let pair = (sample - start) * target.caustics.as_ref().map_or(1, |c| c.pass_count());
            let pt_pair = pair + target.caustics.as_ref().map_or(0, |c| c.pt_pair());
            let batch = caustics::emission_batch(sample as f32, target.caustic_sequence_offset);
            if let Some(c) = &target.caustics {
                c.before(
                    &mut uploads,
                    &mut commands,
                    emission,
                    [trace.scene, trace.textures, &target.groups[0]],
                    sample,
                    batch,
                    timer,
                    pair,
                );
            }
            let aov_for_sample = (sample == 0).then_some(aov).flatten();
            let pass = encode::SamplePass {
                trace,
                sweep,
                frames,
                timer: timer.map(|t| (t, pt_pair)),
                inline_aov: aov_for_sample.filter(|_| target.caustics.is_none()),
            };
            let before = commands.finished.len();
            let aov_encoded = pass.encode(&mut commands);
            if let Some(c) = &target.caustics {
                c.after(
                    &mut uploads,
                    &mut commands,
                    emission,
                    [trace.scene, trace.textures, &target.groups[0]],
                    batch,
                    timer,
                    pt_pair + 1,
                );
            }
            let mut encoder = commands.encoder;
            if sample == 0
                && let Some(queue) = trace.queue
            {
                queue.readback(&mut encoder);
            }
            aov_scheduled::ScheduledAov::finish_unmerged(aov_for_sample, &mut encoder, aov_encoded);
            if sample + 1 == end {
                if let Some(t) = timer {
                    t.resolve(&mut encoder);
                }
            }
            // A long interactive sample keeps the initial strip window in queue
            // order and retains the rest until there is room, so a superseded
            // camera need not drain the entire raster.
            let ahead = target.raster.ahead();
            if rows >= ahead * 2
                && let Some(tail) = tail.take()
            {
                debug_assert!(end == start + 1 && timer.is_none());
                let keep = if target.caustics.is_some() { 1 } else { ahead };
                tail.extend(commands.finished.drain(before + keep..));
                tail.push_back(encoder.finish());
                target.submit_sampling(&self.gpu, sample, uploads.commands(commands.finished));
                continue;
            }
            let dispatch = commands.finished.into_iter().chain([encoder.finish()]);
            target.submit_sampling(&self.gpu, sample, uploads.commands(dispatch));
        }
        Ok(if state.is_some() {
            timed_completion(completion, &self.gpu, end - start, started)
        } else {
            completion.finish_sampling(&self.gpu, end - start)
        })
    }
}

#[derive(Clone, Copy)]
struct PhotonPlan {
    step: u32,
    extra: u32,
    workgroup_size: u32,
}

impl PhotonPlan {
    fn new(gpu: &GpuDevice, target: &Target) -> Self {
        // Older prebuilt AOT entries don't read a frame offset. Preserve
        // their single dispatch and the original 64-lane emission layout.
        let caustics = target.caustics.as_ref();
        let width = caustics.and_then(|c| c.emission_workgroup_size);
        let photons = caustics.map_or(0, |c| c.max_photons());
        let step = match width {
            Some(width) => {
                if target.raster.fragment {
                    let cap = gpu.schedule.fragment_budget(
                        crate::gpu_schedule::WorkloadKind::CausticEmission,
                        target.scene_id,
                        target.recovering(),
                    );
                    dispatch::photon_step(
                        photons,
                        cap,
                        crate::fragment_hwrt::PHOTON_WIDTH * crate::fragment_hwrt::TILE,
                    )
                } else {
                    let cap = gpu.schedule.ray_budget(
                        crate::gpu_schedule::WorkloadKind::CausticEmission,
                        target.scene_id,
                        target.recovering(),
                    );
                    dispatch::photon_step(photons, cap, width.get())
                }
            }
            _ => u32::MAX,
        };
        Self {
            step,
            extra: photons.saturating_sub(1) / step,
            workgroup_size: width.map_or(64, |n| n.get()),
        }
    }
    fn frames(
        self,
        offsets: &[wgpu::BindGroup],
        split_trace: bool,
    ) -> caustics::EmissionFrames<'_> {
        caustics::EmissionFrames {
            step: self.step,
            workgroup_size: self.workgroup_size,
            offsets,
            split_trace,
        }
    }
}

impl Bindings {
    fn append_photons(&mut self, size: usize, mut used: usize, plan: PhotonPlan) -> usize {
        for i in 1..=plan.extra {
            self.bytes.copy_within(..size, used);
            let offset = used + dispatch::PHOTON_X;
            self.bytes[offset..offset + 4].copy_from_slice(&((i * plan.step) as f32).to_le_bytes());
            used += self.stride;
        }
        used
    }
    // Software traversal has no persistent batch template. Copy the live
    // uniform after its frame upload.
    fn copy_frame(
        &self,
        gpu: &GpuDevice,
        target: &Target,
        sweep: dispatch::Sweep,
        plan: PhotonPlan,
        encoder: &mut wgpu::CommandEncoder,
    ) {
        let original = &target.buffers[&layout::resource::TRACE_UNIFORM];
        let rows = target
            .sample_strips(sweep)
            .map(|(y, _)| (dispatch::STRIP_Y, y));
        let photons = (1..=plan.extra).map(|i| (dispatch::PHOTON_X, i * plan.step));
        for (i, (field, start)) in rows.chain(photons).enumerate() {
            let offset = (i * self.stride) as u64;
            encoder.copy_buffer_to_buffer(original, 0, &self.uniform, offset, original.size());
            if start != 0 {
                gpu.stage_copy(
                    encoder,
                    &self.uniform,
                    offset + field as u64,
                    &(start as f32).to_le_bytes(),
                );
            }
        }
    }
}
