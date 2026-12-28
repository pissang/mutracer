//! Unified strip-tiled AOV dispatch, completion verification, and recovery.
use super::{Output, Query, counters};
use crate::gpu_schedule::{MAX_SYNC_INFLIGHT, WorkloadKind, submit_paced_strips};
use crate::sampling_batch::dispatch::{Grid, Raster, STRIP_Y, Sweep};
use crate::{GpuDevice, Result, layout, native_completion};
use wgpu::util::DeviceExt;

pub(super) struct TileFrames {
    source_buffers: [wgpu::Buffer; 3],
    uniform: wgpu::Buffer,
    stride: usize,
    groups: Vec<wgpu::BindGroup>,
}

impl TileFrames {
    fn ensure<'a>(slot: &'a mut Option<Self>, query: &Query, needed: usize) -> &'a Self {
        let needs_rebuild = slot.as_ref().is_none_or(|cache| {
            cache.groups.len() < needed || cache.source_buffers != query.frame_buffers
        });
        if needs_rebuild {
            let device = &query.gpu.device;
            let alignment = device.limits().min_uniform_buffer_offset_alignment as usize;
            let trace_size = query.frame_buffers[1].size();
            let stride = (trace_size as usize).div_ceil(alignment) * alignment;
            let capacity = needed.next_multiple_of(8);
            let uniform = device.create_buffer(&wgpu::BufferDescriptor {
                label: Some("MuTracer AOV tile uniforms"),
                size: (stride * capacity) as u64,
                usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
                mapped_at_creation: false,
            });
            let groups = (0..capacity)
                .map(|index| {
                    device.create_bind_group(&wgpu::BindGroupDescriptor {
                        label: Some("MuTracer AOV tile frame"),
                        layout: &query.layouts[layout::group::FRAME],
                        entries: &[
                            wgpu::BindGroupEntry {
                                binding: layout::frame_binding::CAMERA as u32,
                                resource: query.frame_buffers[0].as_entire_binding(),
                            },
                            wgpu::BindGroupEntry {
                                binding: layout::frame_binding::TRACE_UNIFORM as u32,
                                resource: wgpu::BindingResource::Buffer(wgpu::BufferBinding {
                                    buffer: &uniform,
                                    offset: (index * stride) as u64,
                                    size: std::num::NonZeroU64::new(trace_size),
                                }),
                            },
                            wgpu::BindGroupEntry {
                                binding: layout::frame_binding::LIGHT_UNIFORM as u32,
                                resource: query.frame_buffers[2].as_entire_binding(),
                            },
                        ],
                    })
                })
                .collect();
            *slot = Some(Self {
                source_buffers: query.frame_buffers.clone(),
                uniform,
                stride,
                groups,
            });
        }
        slot.as_ref().unwrap()
    }
}

struct DispatchReport {
    passes: u64,
    strip_rays: u32,
}

#[allow(clippy::too_many_arguments)]
fn encode_pass(
    gpu: &GpuDevice,
    query: &Query,
    pipeline: &wgpu::ComputePipeline,
    outputs: &wgpu::BindGroup,
    strips: &[(u32, Grid)],
    tile_frames: Option<&TileFrames>,
    single_encoder: &mut Option<wgpu::CommandEncoder>,
    commands: &mut Vec<wgpu::CommandBuffer>,
) {
    let trace_src = &query.frame_buffers[1];
    for (index, &(y, grid)) in strips.iter().enumerate() {
        let mut local_encoder = single_encoder.is_none().then(|| {
            gpu.device
                .create_command_encoder(&wgpu::CommandEncoderDescriptor {
                    label: Some("MuTracer AOV trace"),
                })
        });
        let encoder = single_encoder.as_mut().or(local_encoder.as_mut()).unwrap();
        let frame_group = if index == 0 {
            &query.groups[2]
        } else {
            let tiles = tile_frames.expect("AOV tile frames");
            let offset = ((index - 1) * tiles.stride) as u64;
            encoder.copy_buffer_to_buffer(trace_src, 0, &tiles.uniform, offset, trace_src.size());
            gpu.stage_copy(
                encoder,
                &tiles.uniform,
                offset + STRIP_Y as u64,
                &(y as f32).to_le_bytes(),
            );
            &tiles.groups[index - 1]
        };
        {
            let mut pass = crate::profiling::viewer::named_pass(
                encoder,
                crate::profiling::viewer::Stage::Auxiliary,
                Some("MuTracer AOV trace"),
            );
            pass.set_pipeline(pipeline);
            pass.set_bind_group(0, &query.groups[0], &[]);
            pass.set_bind_group(1, &query.groups[1], &[]);
            pass.set_bind_group(2, frame_group, &[]);
            pass.set_bind_group(3, outputs, &[]);
            grid.dispatch(&mut pass);
        }
        if let Some(encoder) = local_encoder {
            commands.push(encoder.finish());
        }
    }
}

impl Output {
    pub(crate) fn render(&mut self, query: &Query, samples: u32, mask: u32) -> Result<()> {
        let initial_samples = self.samples;
        let scene_id = query.scene_id;
        if let Some(probe) = &query.probe {
            let mut recovering = false;
            loop {
                let recording = native_completion::Recording::new();
                let report = self.dispatch(query, samples, mask, recovering)?;
                let batch = recording.finish();
                let gpu_ms = batch.max_compute_gpu_ms();
                let check = probe.check_aov(&self.gpu, batch);
                match check {
                    Ok(false) => {
                        if report.passes > 0 && report.strip_rays > 0 {
                            self.gpu.schedule.observe(
                                WorkloadKind::SurfaceAov,
                                scene_id,
                                u64::from(report.strip_rays),
                                gpu_ms,
                            );
                        }
                        return Ok(());
                    }
                    Ok(true) => {
                        self.gpu.schedule.record_hang(
                            WorkloadKind::SurfaceAov,
                            scene_id,
                            report.strip_rays,
                        );
                        // Sample zero overwrites both passes without rotating motion history.
                        self.samples = 0;
                        recovering = true;
                    }
                    Err(error) => {
                        self.samples = 0;
                        return Err(error);
                    }
                }
            }
        }
        let gpu = self.gpu.clone();
        let result = native_completion::retry_stage(
            &gpu,
            "surface AOV",
            native_completion::ReplayScope::ComputeOnly,
            |recovering| {
                self.samples = if recovering { 0 } else { initial_samples };
                self.dispatch(query, samples, mask, recovering)
            },
            |report, batch| {
                if report.passes > 0 && report.strip_rays > 0 {
                    gpu.schedule.observe(
                        WorkloadKind::SurfaceAov,
                        scene_id,
                        u64::from(report.strip_rays),
                        batch.max_compute_gpu_ms(),
                    );
                }
            },
            |report| {
                gpu.schedule
                    .record_hang(WorkloadKind::SurfaceAov, scene_id, report.strip_rays);
            },
        );
        if result.is_err() {
            self.samples = 0;
        }
        result.map(|_| ())
    }

    fn dispatch(
        &mut self,
        query: &Query,
        samples: u32,
        mask: u32,
        recovering: bool,
    ) -> Result<DispatchReport> {
        self.gpu.loss.check()?;
        let center_only = mask & 31 == 0 || mask & (1 << 31) != 0;
        let single_sample = center_only || samples <= self.samples + 1;
        let raster = Raster::new(self.gpu.info.backend, self.size, 8);
        let sweep: Sweep =
            self.gpu
                .schedule
                .sweep(WorkloadKind::SurfaceAov, query.scene_id, recovering);
        let strips: Vec<(u32, Grid)> = raster.strips(sweep).collect();
        let strip_rays = raster.max_strip_rays(sweep);
        let tiled = strips.len() > 1;
        let mut commands = Vec::new();
        let mut passes = 0u64;
        let mut changed = false;
        let split_cb = tiled || !single_sample;
        let mut single_encoder = (!split_cb).then(|| {
            self.gpu
                .device
                .create_command_encoder(&wgpu::CommandEncoderDescriptor {
                    label: Some("MuTracer AOV trace"),
                })
        });

        if single_sample {
            let outputs = self.prepare_single(query, mask);
            let gpu = self.gpu.clone();
            let pipelines = self.pipelines.clone();
            let tiles =
                tiled.then(|| TileFrames::ensure(&mut self.tile_frames, query, strips.len() - 1));
            if self.samples == 0 && !self.layout.compact {
                encode_pass(
                    &gpu,
                    query,
                    &pipelines.center,
                    &outputs,
                    &strips,
                    tiles,
                    &mut single_encoder,
                    &mut commands,
                );
                passes += 1;
                changed = true;
            }
            if center_only {
                self.samples = samples.min(1);
            } else if self.samples < samples {
                encode_pass(
                    &gpu,
                    query,
                    &pipelines.trace,
                    &outputs,
                    &strips,
                    tiles,
                    &mut single_encoder,
                    &mut commands,
                );
                passes += 1;
                self.samples += 1;
                changed = true;
            }
        } else {
            let mut param_groups = Vec::new();
            let make_outputs = |this: &Self, sample: u32| {
                let words = [this.size[0], this.size[1], sample, mask];
                let parameters: &[u8] = bytemuck::cast_slice(&words);
                counters::record_aov_buffer_create();
                counters::record_aov_upload_bytes(parameters.len() as u64);
                let parameters =
                    this.gpu
                        .device
                        .create_buffer_init(&wgpu::util::BufferInitDescriptor {
                            label: Some("AOV parameters"),
                            contents: parameters,
                            usage: wgpu::BufferUsages::UNIFORM,
                        });
                this.outputs(query, &parameters)
            };
            if self.samples == 0 && !self.layout.compact {
                param_groups.push((true, make_outputs(self, 0)));
            }
            for sample in self.samples..samples {
                param_groups.push((false, make_outputs(self, sample)));
            }
            let gpu = self.gpu.clone();
            let pipelines = self.pipelines.clone();
            let tiles =
                tiled.then(|| TileFrames::ensure(&mut self.tile_frames, query, strips.len() - 1));
            for (is_center, outputs) in &param_groups {
                let pipeline = if *is_center {
                    &pipelines.center
                } else {
                    &pipelines.trace
                };
                encode_pass(
                    &gpu,
                    query,
                    pipeline,
                    outputs,
                    &strips,
                    tiles,
                    &mut single_encoder,
                    &mut commands,
                );
                passes += 1;
            }
            self.samples = samples;
            changed = true;
        }
        if let Some(encoder) = single_encoder {
            commands.push(encoder.finish());
        }
        if changed {
            // Resolve borrowed textures again on their next use.
            for borrowed in self.borrowed.values_mut() {
                borrowed.samples = u32::MAX;
            }
        }
        self.mask = mask;
        if !commands.is_empty() {
            submit_paced_strips(&self.gpu, commands, MAX_SYNC_INFLIGHT);
            counters::record_aov_submit();
        }
        Ok(DispatchReport { passes, strip_rays })
    }
}
