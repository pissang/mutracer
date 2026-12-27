//! Direct samples keep their original frame uniform for photon emission,
//! composition and AOVs. Only tracing reads the row-offset copies.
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
    ) -> Result<native_completion::Batch> {
        let trace = dispatch::Trace::target(self, target);
        let sweep = if target.recovering() {
            dispatch::Sweep::Fine
        } else {
            dispatch::Sweep::Beauty
        };
        let n = target.sample_strips(sweep).len();
        let tiles = (n > 1).then(|| Bindings::new(self, target, n as u32, false));
        let completion = native_completion::Recording::new();
        for sample in start..end {
            let mut uploads = Uploads::new(&self.gpu, target);
            uploads.frame(target, sample);
            let mut encoder = self.trace_encoder(target);
            let frames = if let Some(tiles) = &tiles {
                tiles.copy_frame(&self.gpu, target, sweep, &mut encoder);
                &tiles.groups[..n]
            } else {
                &target.groups[..1]
            };
            let pair = (sample - start) * target.caustics.as_ref().map_or(1, |c| c.pass_count());
            let pt_pair = pair + target.caustics.as_ref().map_or(0, |c| c.pt_pair());
            let batch = caustics::emission_batch(sample as f32, target.caustic_sequence_offset);
            if let Some(c) = &target.caustics {
                c.before(
                    &mut uploads,
                    &mut encoder,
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
            let (commands, mut encoder, aov_encoded) = pass.encode(self, target, encoder);
            if let Some(c) = &target.caustics {
                c.after(
                    &mut uploads,
                    &mut encoder,
                    [trace.scene, trace.textures, &target.groups[0]],
                    batch,
                    timer,
                    pt_pair + 1,
                );
            }
            aov_scheduled::ScheduledAov::finish_unmerged(aov_for_sample, &mut encoder, aov_encoded);
            if sample + 1 == end {
                if let Some(t) = timer {
                    t.resolve(&mut encoder);
                }
            }
            let dispatch = commands.into_iter().chain([encoder.finish()]);
            target.submit_sampling(&self.gpu, sample, uploads.commands(dispatch));
        }
        Ok(completion.finish_sampling(&self.gpu, end - start))
    }
}

impl Bindings {
    // The direct path also handles incremental scene updates. Copy the live
    // uniform after its frame upload instead of maintaining a second template.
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
