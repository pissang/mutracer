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
        let mut admission = self
            .gpu
            .schedule
            .flight
            .lock()
            .map_err(|_| "Sampling admission is poisoned")?;
        if let Some(previous) = admission.as_ref().filter(|batch| !batch.is_retired()) {
            previous.check_deadline()?;
            // An asynchronous job may still own the queue before its next poll.
            GpuDevice::wait(&self.gpu.device)?;
            self.gpu.loss.check()?;
            if !previous.is_retired() {
                return Err("Previous sampling buffer did not retire after GPU wait".into());
            }
        }
        let timer =
            profiling::GpuTimer::new(&self.gpu.device, target.timer_pairs(additional), false);
        let completion =
            self.dispatch_target(target, target.samples, additional, timer.as_ref())?;
        let done = Pending::track(&self.gpu, &completion, &mut admission);
        drop(admission);
        GpuDevice::wait(&self.gpu.device)?;
        let result = completion.require_success("blocking render");
        self.gpu.release_sampling(&done);
        if target.restart_sampling(&self.gpu, &completion, result)?
            || self.retry_material(target)?
        {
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
        mut tail: Option<&mut StripQueue>,
    ) -> Result<native_completion::Batch> {
        let trace = dispatch::Trace::target(self, target);
        let started = std::time::Instant::now();
        let mut state = target.batch();
        let sweep = state.sweep(&self.gpu, target);
        state.mirror_pending = false;
        let rows = target.sample_strips(sweep).len();
        let emission_plan = PhotonPlan::new(&self.gpu, target);
        let extra = emission_plan.extra;
        let slots = rows + extra as usize;
        let State {
            bindings: cache,
            trace: template,
            ..
        } = &mut *state;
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
                let used = tiles.pack(template, target, sample..sample + 1, sweep);
                let used = tiles.append_photons(template.len(), used, emission_plan);
                uploads.write(&tiles.uniform, 0, &tiles.bytes[..used]);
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
            let material_tail = if target.verifying_material() {
                tail.take()
            } else {
                None
            };
            let aov_encoded = pass.encode(&mut commands, material_tail);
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
                tail.extend(commands.finished.drain(before + keep..).map(Strip::Ready));
                tail.push_back(Strip::Ready(encoder.finish()));
                target.submit_sampling(&self.gpu, sample, uploads.commands(commands.finished));
                continue;
            }
            let dispatch = commands.finished.into_iter().chain([encoder.finish()]);
            target.submit_sampling(&self.gpu, sample, uploads.commands(dispatch));
        }
        Ok(timed_completion(
            completion,
            &self.gpu,
            end - start,
            started,
        ))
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
}
