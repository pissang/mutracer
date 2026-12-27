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
                // The Metal observer records the path trace prefix before wgpu
                // relabels a trailing sample-uniform mirror as its queue signal.
                label: Some("MuTracer path trace batch"),
            });
        let mut pass = encoder.begin_compute_pass(&wgpu::ComputePassDescriptor {
            label: Some("MuTracer batched path trace"),
            timestamp_writes: timer.map(|t| t.pass(0)),
        });
        let grid = dispatch::Grid::full([target.width, target.height], target.workgroup_size);
        dispatch::Trace::target(self, target).encode(
            &mut pass,
            grid,
            &bindings.groups[..(until - first) as usize],
        );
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
