//! One timed trace across all the strips of a sample or batch. Callers can
//! append work to the last encoder without repeating it for every strip.
use super::*;
use crate::aov_scheduled::ScheduledAov;

pub(super) struct SamplePass<'a> {
    pub trace: dispatch::Trace<'a>,
    pub sweep: dispatch::Sweep,
    pub frames: &'a [wgpu::BindGroup],
    pub timer: Option<(&'a profiling::GpuTimer, u32)>,
    pub inline_aov: Option<&'a ScheduledAov>,
}

impl SamplePass<'_> {
    pub(super) fn encode(
        self,
        scene: &GpuScene,
        target: &Target,
        mut encoder: wgpu::CommandEncoder,
    ) -> (Vec<wgpu::CommandBuffer>, wgpu::CommandEncoder, bool) {
        let strips = target.sample_strips(self.sweep);
        let n = strips.len();
        let mut commands = Vec::with_capacity(n - usize::from(target.sampling_batch.is_none()));
        let count = self.frames.len() / n;
        debug_assert!(count > 0 && self.frames.len() == count * n);
        let batched = target.sampling_batch.is_some();
        for (i, (_, grid)) in strips.enumerate() {
            let last = i + 1 == n;
            let timestamp_writes = self.timer.filter(|_| i == 0 || last).map(|(t, pair)| {
                let mut writes = t.pass(pair);
                if i != 0 {
                    writes.beginning_of_pass_write_index = None;
                }
                if !last {
                    writes.end_of_pass_write_index = None;
                }
                writes
            });
            let mut pass = encoder.begin_compute_pass(&wgpu::ComputePassDescriptor {
                label: Some(if batched {
                    "MuTracer batched path trace"
                } else {
                    "MuTracer path trace"
                }),
                timestamp_writes,
            });
            self.trace
                .encode(&mut pass, grid, &self.frames[i * count..(i + 1) * count]);
            if last {
                let merged = ScheduledAov::try_encode_in_pass(
                    self.inline_aov,
                    &mut pass,
                    self.timer.is_none(),
                );
                drop(pass);
                return (commands, encoder, merged);
            }
            drop(pass);
            commands.push(encoder.finish());
            encoder = scene.trace_encoder(target);
        }
        unreachable!("render targets have at least one row")
    }
}

impl GpuScene {
    pub(super) fn trace_encoder(&self, target: &Target) -> wgpu::CommandEncoder {
        // Preserve sampling ownership before wgpu relabels the final mirror.
        self.gpu
            .device
            .create_command_encoder(&wgpu::CommandEncoderDescriptor {
                label: Some(if target.sampling_batch.is_some() {
                    "MuTracer path trace batch"
                } else {
                    "MuTracer path trace sample"
                }),
            })
    }

    pub(super) fn encode_samples(
        &self,
        target: &Target,
        bindings: &Bindings,
        first: u32,
        until: u32,
        timer: Option<&profiling::GpuTimer>,
        aov: Option<&ScheduledAov>,
    ) -> (Vec<wgpu::CommandBuffer>, wgpu::CommandEncoder, bool) {
        let slots = target.sample_strips(bindings.sweep).len() * (until - first) as usize;
        let pass = SamplePass {
            trace: dispatch::Trace::target(self, target),
            sweep: bindings.sweep,
            frames: &bindings.groups[..slots],
            timer: timer.map(|t| (t, 0)),
            inline_aov: aov.filter(|_| first == 0),
        };
        let (commands, mut encoder, merged) = pass.encode(self, target, self.trace_encoder(target));
        if first == 0
            && let Some(queue) = &target.continuation
        {
            queue.readback(&mut encoder);
        }
        if let Some(timer) = timer {
            timer.resolve(&mut encoder);
        }
        (commands, encoder, merged)
    }
}
