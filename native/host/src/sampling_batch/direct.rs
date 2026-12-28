//! Camera strips and photon chunks share the per-sample frame template.
//! Composition, AOVs and the first emission chunk use the unshifted frame.
use super::*;
use crate::{aov_scheduled, caustics};

impl GpuScene {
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
        let sweep = state
            .as_ref()
            .map_or(dispatch::Sweep::Beauty, |s| s.sweep(target));
        let rows = target.sample_strips(sweep).len();
        let emission_plan = PhotonPlan::new(target);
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
        let completion = native_completion::Recording::new();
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
                    tiles.copy_frame(&self.gpu, target, sweep, &mut commands.encoder);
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
            aov_scheduled::ScheduledAov::finish_unmerged(aov_for_sample, &mut encoder, aov_encoded);
            if sample + 1 == end {
                if let Some(t) = timer {
                    t.resolve(&mut encoder);
                }
            }
            // A long interactive sample keeps the grid and the first strip
            // together in queue order. Retain the rest until there is room,
            // so a superseded camera need not drain the entire raster.
            if rows >= super::STRIPS_AHEAD * 2
                && let Some(tail) = tail.take()
            {
                debug_assert!(end == start + 1 && timer.is_none());
                tail.extend(commands.finished.drain(before + 1..));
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
    fn new(target: &Target) -> Self {
        // Older prebuilt AOT entries don't read a frame offset. Preserve
        // their single dispatch and the original 64-lane emission layout.
        let caustics = target.caustics.as_ref();
        let width = caustics.and_then(|c| c.emission_workgroup_size);
        let photons = caustics.map_or(0, |c| c.max_photons());
        let step = match width {
            Some(width) if target.probe.is_some() => {
                dispatch::photon_step(photons, target.recovering(), width.get())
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
        encoder: &mut wgpu::CommandEncoder,
    ) {
        let original = &target.buffers[&layout::resource::TRACE_UNIFORM];
        for (i, (y, _)) in target.sample_strips(sweep).enumerate() {
            let offset = (i * self.stride) as u64;
            encoder.copy_buffer_to_buffer(original, 0, &self.uniform, offset, original.size());
            if y != 0 {
                gpu.stage_copy(
                    encoder,
                    &self.uniform,
                    offset + dispatch::STRIP_Y as u64,
                    &(y as f32).to_le_bytes(),
                );
            }
        }
    }
}
