//! Unified strip-tiled AOV dispatch, completion verification, and recovery.
use super::{Output, Query, counters};
use crate::gpu_schedule::{WorkloadKind, submit_paced_strips};
use crate::sampling_batch::dispatch::{Grid, Raster, STRIP_Y};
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

    /// Populate every strip's immutable uniform slot in one upfront copy encoder
    /// before compute strips execute. Keeps every AOV strip purely compute-only
    /// (avoiding per-strip blit CBs that could become InnocentVictims and block
    /// hang recovery) and eliminates redundant copies across multi-sample passes.
    fn populate(
        &self,
        gpu: &GpuDevice,
        trace_src: &wgpu::Buffer,
        strips: &[(u32, Grid)],
    ) -> Result<()> {
        let mut encoder = gpu
            .device
            .create_command_encoder(&wgpu::CommandEncoderDescriptor {
                label: Some("MuTracer AOV tile setup"),
            });
        for (index, &(y, _)) in strips.iter().enumerate().skip(1) {
            let offset = ((index - 1) * self.stride) as u64;
            encoder.copy_buffer_to_buffer(trace_src, 0, &self.uniform, offset, trace_src.size());
            gpu.stage_copy(
                &mut encoder,
                &self.uniform,
                offset + STRIP_Y as u64,
                &(y as f32).to_le_bytes(),
            );
        }
        let recording = native_completion::Recording::new();
        gpu.queue.submit([encoder.finish()]);
        let mut batch = recording.finish();
        if gpu.queue.observed.available() {
            batch.verify_stage(gpu, "surface AOV tile setup")?;
        }
        Ok(())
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
    pipeline: &crate::RayPipeline,
    outputs: &super::queue::Groups,
    strips: &[(u32, Grid)],
    tile_frames: Option<&TileFrames>,
    single_encoder: &mut Option<wgpu::CommandEncoder>,
    commands: &mut Vec<wgpu::CommandBuffer>,
) {
    for (index, &(_, grid)) in strips.iter().enumerate() {
        let frame_group = if index == 0 {
            &query.groups[2]
        } else {
            &tile_frames.expect("AOV tile frames").groups[index - 1]
        };
        // A display-resolution strip may need many more graph tiles than
        // beauty. Retire Metal draws as we go instead of retaining every
        // indirect draw and its resource transitions until the last sample.
        if let (crate::RayPipeline::Fragment(p), Some(q)) = (pipeline, query.material.as_ref()) {
            outputs.each(grid, |tile, out| {
                if native_completion::pace_current_recording(1, |_| {}) {
                    return;
                }
                let mut encoder = gpu.device.create_command_encoder(&Default::default());
                super::queue::Groups::fragment_tile(
                    &mut encoder,
                    p,
                    [&query.groups[0], &query.groups[1], frame_group],
                    tile,
                    out,
                    q,
                    crate::profiling::viewer::Stage::Auxiliary,
                    "MuTracer AOV trace",
                );
                gpu.queue.submit([encoder.finish()]);
                counters::record_aov_submit();
            });
            continue;
        }
        let mut local_encoder = single_encoder.is_none().then(|| {
            gpu.device
                .create_command_encoder(&wgpu::CommandEncoderDescriptor {
                    label: Some("MuTracer AOV trace"),
                })
        });
        let encoder = single_encoder.as_mut().or(local_encoder.as_mut()).unwrap();
        outputs.encode(
            encoder,
            pipeline,
            [&query.groups[0], &query.groups[1], frame_group],
            grid,
            query.material.as_ref(),
            crate::profiling::viewer::Stage::Auxiliary,
            "MuTracer AOV trace",
        );
        if let Some(encoder) = local_encoder {
            commands.push(encoder.finish());
        }
    }
}

impl Output {
    pub(crate) fn render(&mut self, query: &Query, samples: u32, mask: u32) -> Result<()> {
        let initial_samples = self.samples;
        let scene_id = query.scene_id;
        let gpu = self.gpu.clone();
        let observe = |report: &DispatchReport, gpu_ms: Option<f64>| {
            if report.passes > 0 && report.strip_rays > 0 {
                gpu.schedule.observe(
                    WorkloadKind::SurfaceAov,
                    scene_id,
                    u64::from(report.strip_rays),
                    gpu_ms,
                );
            }
        };
        let on_hang = |report: &DispatchReport| {
            gpu.schedule
                .record_hang(WorkloadKind::SurfaceAov, scene_id, report.strip_rays);
        };
        if let Some(probe) = &query.probe {
            let mut recovering = false;
            loop {
                let recording = native_completion::Recording::new();
                let report = self.dispatch(query, samples, mask, recovering)?;
                let batch = recording.finish();
                let gpu_ms = batch.max_compute_gpu_ms();
                match probe.check_aov(&gpu, batch) {
                    Ok(false) => {
                        observe(&report, gpu_ms);
                        return Ok(());
                    }
                    Ok(true) => {
                        on_hang(&report);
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
        let result = native_completion::retry_stage(
            &gpu,
            "surface AOV",
            native_completion::ReplayScope::ComputeOnly,
            |recovering| {
                self.samples = if recovering { 0 } else { initial_samples };
                self.dispatch(query, samples, mask, recovering)
            },
            |report, batch| observe(report, batch.max_compute_gpu_ms()),
            on_hang,
        );
        if result.is_err() {
            self.samples = 0;
        }
        result.map(|_| ())
    }

    /// Verify tile uploads separately so a trace failure cannot discard
    /// them as InnocentVictims and invalidate the replay.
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
        let raster = Raster::new(self.size, layout::continuation::EDGE as u32)
            .with_fragment(query.fragment)
            .with_query_slots(query.material.as_ref().map(|m| m.slots()));
        let sweep = raster.sweep(
            &self.gpu,
            WorkloadKind::SurfaceAov,
            query.scene_id,
            recovering,
        );
        let strips: Vec<(u32, Grid)> = raster.strips(sweep).collect();
        let strip_rays = raster.max_strip_rays(sweep);
        let tiled = strips.len() > 1;
        let mut work: Vec<(bool, super::queue::Groups)> = Vec::new();

        if single_sample {
            let outputs = self.prepare_single(query, mask);
            if self.samples == 0 && !self.layout.compact {
                work.push((true, outputs.clone()));
            }
            if center_only {
                self.samples = samples.min(1);
            } else if self.samples < samples {
                work.push((false, outputs));
                self.samples += 1;
            }
        } else {
            let make_outputs = |this: &Self, sample: u32| {
                let words = [this.size[0], this.size[1], sample, mask];
                let padded = [words[0], words[1], sample, mask, 0, 0, 0, 0];
                let parameters: &[u8] = if query.material.is_some() {
                    bytemuck::cast_slice(&padded)
                } else {
                    bytemuck::cast_slice(&words)
                };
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
                this.outputs(query, words, &parameters)
            };
            if self.samples == 0 && !self.layout.compact {
                work.push((true, make_outputs(self, 0)));
            }
            for sample in self.samples..samples {
                work.push((false, make_outputs(self, sample)));
            }
            self.samples = samples;
        }

        let gpu = self.gpu.clone();
        let pipelines = self.pipelines.clone();
        let tiles = if tiled && !work.is_empty() {
            let tiles = TileFrames::ensure(&mut self.tile_frames, query, strips.len() - 1);
            tiles.populate(&gpu, &query.frame_buffers[1], &strips)?;
            Some(tiles)
        } else {
            None
        };

        let split_cb = tiled || !single_sample || (query.fragment && query.material.is_some());
        let mut single_encoder = (!split_cb && !work.is_empty()).then(|| {
            gpu.device
                .create_command_encoder(&wgpu::CommandEncoderDescriptor {
                    label: Some("MuTracer AOV trace"),
                })
        });
        let mut commands = Vec::new();
        for (is_center, outputs) in &work {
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
        }
        if let Some(encoder) = single_encoder {
            commands.push(encoder.finish());
        }
        if !work.is_empty() {
            // Resolve borrowed textures again on their next use.
            for borrowed in self.borrowed.values_mut() {
                borrowed.samples = u32::MAX;
            }
        }
        self.mask = mask;
        if !commands.is_empty() {
            submit_paced_strips(&gpu, commands, raster.ahead());
            counters::record_aov_submit();
        }
        Ok(DispatchReport {
            passes: work.len() as u64,
            strip_rays,
        })
    }
}
