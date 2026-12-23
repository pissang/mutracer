//! One timed pass for the whole physical batch, including queue management.
use super::*;
impl GpuScene {
    pub(super) fn encode_samples(
        &self,
        target: &Target,
        bindings: &Bindings,
        first: u32,
        until: u32,
        timer: Option<&profiling::GpuTimer>,
        aov: Option<&crate::aov_scheduled::ScheduledAov>,
    ) -> (wgpu::CommandEncoder, bool) {
        let mut encoder = self
            .gpu
            .device
            .create_command_encoder(&wgpu::CommandEncoderDescriptor {
                label: Some("MuTracer sampling batch"),
            });
        let mut aov_encoded = false;
        let mut sample = first;
        while sample < until {
            let cache = target.cache_for_sample(sample);
            let stop = if cache.is_some() { sample + 1 } else { until };
            let timestamp_writes = timer.and_then(|t| {
                let mut writes = t.pass(0);
                if sample != first {
                    writes.beginning_of_pass_write_index = None;
                }
                if stop != until || cache.is_some() {
                    writes.end_of_pass_write_index = None;
                }
                (writes.beginning_of_pass_write_index.is_some()
                    || writes.end_of_pass_write_index.is_some())
                .then_some(writes)
            });
            let mut pass = encoder.begin_compute_pass(&wgpu::ComputePassDescriptor {
                label: Some("MuTracer batched path trace"),
                timestamp_writes,
            });
            let bind = |pass: &mut wgpu::ComputePass<'_>| {
                pass.set_pipeline(target.pipeline.as_ref().unwrap_or(&self.pipeline));
                pass.set_bind_group(0, &self.groups[0], &[]);
                pass.set_bind_group(1, self.sample_texture_group(target), &[]);
                pass.set_bind_group(3, &target.groups[1], &[]);
            };
            let dispatch = target.continuation.as_ref().and_then(|q| q.dispatch());
            if dispatch.is_none() {
                bind(&mut pass);
            }
            for sample in sample..stop {
                if let Some(queue) = dispatch {
                    queue.reset(&mut pass);
                    bind(&mut pass);
                }
                let slot = (sample - first) as usize;
                pass.set_bind_group(2, &bindings.groups[slot], &[]);
                let rows = target.height.div_ceil(target.workgroup_size);
                pass.dispatch_workgroups(target.width.div_ceil(target.workgroup_size), rows, 1);
                if let Some(queue) = dispatch {
                    queue.prepare(&mut pass);
                    bind(&mut pass);
                    pass.set_bind_group(2, &bindings.groups[slot], &[]);
                    pass.dispatch_workgroups_indirect(&queue.args, 0);
                }
            }
            aov_encoded |= crate::aov_scheduled::ScheduledAov::try_encode_in_pass(
                aov,
                &mut pass,
                !aov_encoded && sample == 0 && cache.is_none() && timer.is_none(),
            );
            drop(pass);
            if let Some(cache) = cache {
                let timestamp_writes = timer.filter(|_| stop == until).map(|t| {
                    let mut writes = t.pass(0);
                    writes.beginning_of_pass_write_index = None;
                    writes
                });
                cache.update(&mut encoder, timestamp_writes);
            }
            sample = stop;
        }
        if first == 0
            && let Some(queue) = &target.continuation
        {
            queue.readback(&mut encoder);
        }
        if let Some(timer) = timer {
            timer.resolve(&mut encoder);
        }
        (encoder, aov_encoded)
    }
}
