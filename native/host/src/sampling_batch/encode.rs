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
        let mut pass = encoder.begin_compute_pass(&wgpu::ComputePassDescriptor {
            label: Some("MuTracer batched path trace"),
            timestamp_writes: timer.map(|t| t.pass(0)),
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
        for sample in first..until {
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
        let aov_encoded = crate::aov_scheduled::ScheduledAov::try_encode_in_pass(
            aov,
            &mut pass,
            first == 0 && timer.is_none(),
        );
        drop(pass);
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
