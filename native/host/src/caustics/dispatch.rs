//! Submit the photon grid and final composition once around all trace strips.
use super::*;

#[derive(Clone, Copy)]
pub(crate) struct EmissionFrames<'a> {
    pub step: u32,
    pub split_trace: bool,
    pub workgroup_size: u32,
    pub offsets: &'a [wgpu::BindGroup],
}

// The Metal observer associates each pass with the sampling flight before
// wgpu relabels its tail. Include grid and resolve in both timing and wakeup.
pub(crate) const EMISSION_LABEL: &str = "MuTracer path trace caustic emission";

fn emit(
    uploads: &mut sampling_batch::Uploads,
    commands: &mut sampling_batch::Commands,
    frames: EmissionFrames,
    emission: &Emission,
    groups: [&wgpu::BindGroup; 3],
    template: &[u8],
    batch: u32,
    timer: Option<&profiling::GpuTimer>,
    pair: u32,
) {
    let mut uniform = template.to_vec();
    uniform[80..84].copy_from_slice(&emission.count.to_le_bytes());
    uniform[84..88].copy_from_slice(&batch.to_le_bytes());
    uploads.write(&emission.uniform, 0, &uniform);
    // Each chunk uses the *total* count for flux normalization and the
    // same batch seed. Only the global photon index advances.
    let chunks = emission.count.div_ceil(frames.step);
    for index in 0..chunks {
        if index != 0 {
            commands.split();
        }
        let writes = timer.and_then(|t| t.segment(pair, index == 0, index + 1 == chunks));
        let frame = if index == 0 {
            groups[2]
        } else {
            &frames.offsets[index as usize - 1]
        };
        let count = (emission.count - index * frames.step).min(frames.step);
        let pipeline = match &emission.pipeline {
            RayPipeline::Fragment(pipeline) => {
                // Non-final chunks end on a whole row. mtSample bounds the
                // last row against the total photon count after the X offset.
                let width = fragment_hwrt::PHOTON_WIDTH;
                pipeline.draw(
                    &mut commands.encoder,
                    [groups[0], groups[1], frame, &emission.group],
                    [width, count.div_ceil(width)],
                    EMISSION_LABEL,
                    writes,
                );
                continue;
            }
            RayPipeline::Compute(pipeline, _) => pipeline,
            RayPipeline::InlineSource(..) => unreachable!("caustic emission has its own pipeline"),
        };
        let mut pass = commands
            .encoder
            .begin_compute_pass(&wgpu::ComputePassDescriptor {
                label: Some(EMISSION_LABEL),
                timestamp_writes: writes,
            });
        pass.set_pipeline(pipeline);
        for (i, group) in [groups[0], groups[1], frame, &emission.group]
            .into_iter()
            .enumerate()
        {
            pass.set_bind_group(i as u32, group, &[]);
        }
        let groups = count.div_ceil(frames.workgroup_size);
        pass.dispatch_workgroups(groups.min(65535), groups.div_ceil(65535), 1);
    }
}

impl State {
    pub(crate) fn max_photons(&self) -> u32 {
        self.light
            .as_ref()
            .map_or(0, |l| l.emit.count)
            .max(self.photons.as_ref().map_or(0, |p| p.emit.count))
    }
    pub(crate) fn total_photons(&self) -> u64 {
        self.light.as_ref().map_or(0, |l| u64::from(l.emit.count))
            + self.photons.as_ref().map_or(0, |p| u64::from(p.emit.count))
    }
    pub fn before(
        &self,
        uploads: &mut sampling_batch::Uploads,
        commands: &mut sampling_batch::Commands,
        frames: EmissionFrames,
        groups: [&wgpu::BindGroup; 3],
        sample: u32,
        batch: u32,
        timer: Option<&profiling::GpuTimer>,
        pair: u32,
    ) {
        if sample == 0 {
            for sum in self.light_sums() {
                commands.encoder.clear_buffer(sum, 0, None);
            }
        }
        let Some(p) = &self.photons else { return };
        commands.encoder.clear_buffer(&p.grid, 0, None);
        emit(
            uploads,
            commands,
            frames,
            &p.emit,
            [groups[0], &self.emission_textures, groups[2]],
            &self.template,
            batch,
            timer,
            pair,
        );
        if frames.split_trace || p.emit.count > frames.step {
            commands.split();
        }
        let radius = self
            .radius_scaling
            .radius(self.initial_radius, sample + 1, p.emit.count);
        let mut data = [0u8; 32];
        data[..4].copy_from_slice(&radius.to_le_bytes());
        data[4..8].copy_from_slice(&p.emit.count.to_le_bytes());
        data[8..12].copy_from_slice(&2.0f32.to_le_bytes());
        data[16..20].copy_from_slice(&p.buckets.to_le_bytes());
        // Same caster-center footprint as the web host; only the index changes.
        let word =
            |i: usize| f32::from_le_bytes(self.template[i * 4..i * 4 + 4].try_into().unwrap());
        let depth = if u32::from_le_bytes(self.template[104..108].try_into().unwrap()) != 0 {
            1.0
        } else {
            (word(7) * word(0) + word(11) * word(1) + word(15) * word(2) + word(19)).abs()
        };
        let projection = (word(4).powi(2) + word(8).powi(2) + word(12).powi(2)).sqrt();
        let footprint = 4.0 * depth / (self.size[0] as f32 * projection);
        let fine_radius = if footprint.is_finite() && footprint > 0.0 {
            radius.min(footprint.max(1e-8))
        } else {
            radius
        };
        data[20..24].copy_from_slice(&fine_radius.to_le_bytes());
        data[24..28].copy_from_slice(&self.experiments.to_le_bytes());
        uploads.write(&p.uniform, 0, &data);
        let dispatch =
            |pass: &mut wgpu::ComputePass<'_>, i: usize, pipeline: &wgpu::ComputePipeline| {
                pass.set_pipeline(pipeline);
                pass.set_bind_group(0, &p.group, &[]);
                let groups = match i {
                    1 => p.buckets / 256,
                    2 => 1,
                    3 => p.emit.count.max(p.buckets).div_ceil(64),
                    _ => p.emit.count.div_ceil(64),
                };
                pass.dispatch_workgroups(
                    groups.min(65535),
                    if i == 1 || i == 2 {
                        2
                    } else {
                        groups.div_ceil(65535)
                    },
                    1,
                );
            };
        if let Some(timer) = timer {
            for (i, pipeline) in p.pipelines.iter().enumerate() {
                let mut pass = commands
                    .encoder
                    .begin_compute_pass(&wgpu::ComputePassDescriptor {
                        label: Some("MuTracer path trace photon grid stage"),
                        timestamp_writes: Some(timer.pass(pair + 1 + i as u32)),
                        ..Default::default()
                    });
                dispatch(&mut pass, i, pipeline);
            }
        } else {
            let mut pass = commands
                .encoder
                .begin_compute_pass(&wgpu::ComputePassDescriptor {
                    label: Some("MuTracer path trace photon grid"),
                    ..Default::default()
                });
            for (i, pipeline) in p.pipelines.iter().enumerate() {
                dispatch(&mut pass, i, pipeline);
            }
        }
        // A strip's budget is for the camera rays alone. Keep the grid
        // out of its first command, even when emission fits in one pass.
        if frames.split_trace {
            commands.split();
        }
    }
    pub fn after(
        &self,
        uploads: &mut sampling_batch::Uploads,
        commands: &mut sampling_batch::Commands,
        frames: EmissionFrames,
        groups: [&wgpu::BindGroup; 3],
        batch: u32,
        timer: Option<&profiling::GpuTimer>,
        pair: u32,
    ) {
        let Some(light) = &self.light else { return };
        if frames.split_trace || light.emit.count > frames.step {
            commands.split();
        }
        commands.encoder.clear_buffer(&light.splats, 0, None);
        emit(
            uploads,
            commands,
            frames,
            &light.emit,
            groups,
            &self.template,
            batch,
            timer,
            pair,
        );
        if let Some(scatter) = &light.scatter {
            let mut pass = commands
                .encoder
                .begin_compute_pass(&wgpu::ComputePassDescriptor {
                    label: Some("MuTracer path trace caustic scatter"),
                    ..Default::default()
                });
            pass.set_pipeline(&scatter.pipeline);
            pass.set_bind_group(0, &scatter.group, &[]);
            pass.dispatch_workgroups(scatter.workgroups, 1, 1);
        }
        for (i, (pipeline, group)) in [
            (&light.resolve, &light.resolve_group),
            (&light.compose, &light.compose_group),
        ]
        .into_iter()
        .enumerate()
        {
            let mut pass = commands
                .encoder
                .begin_compute_pass(&wgpu::ComputePassDescriptor {
                    label: Some("MuTracer path trace caustic resolve"),
                    timestamp_writes: timer.map(|t| t.pass(pair + 1 + i as u32)),
                    ..Default::default()
                });
            pass.set_pipeline(pipeline);
            pass.set_bind_group(0, group, &[]);
            let workgroups = self.pixels.div_ceil(64);
            let gpu = uploads.gpu;
            let columns = workgroups.min(gpu.device.limits().max_compute_workgroups_per_dimension);
            pass.dispatch_workgroups(columns, workgroups.div_ceil(columns), 1);
        }
    }
}
