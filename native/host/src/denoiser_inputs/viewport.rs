//! The same spatial guide capture and viewport AOV passes used by WebGPU.
use super::*;
use crate::{CachedPipeline, GpuDevice, layout::viewport as layout};
use wgpu::util::DeviceExt;

pub(super) struct Capture {
    aov: crate::aov::Pipelines,
    resolve: wgpu::ComputePipeline,
}

impl Capture {
    pub(super) fn new(gpu: &GpuDevice, trace: &CachedPipeline) -> crate::Result<Self> {
        let aov = crate::aov::create_pipelines(
            gpu,
            &trace.layouts,
            &trace._shader,
            false,
            &[
                ("DEPTH_QUERY_MODE", 1.),
                ("AOV_PRIMARY", 1.),
                ("AOV_TILE_OFFSET", 1.),
            ],
        )?;
        let scope = gpu.device.push_error_scope(wgpu::ErrorFilter::Validation);
        let shader = gpu
            .device
            .create_shader_module(wgpu::ShaderModuleDescriptor {
                label: Some("OIDN 3 viewport guide resolve"),
                source: wgpu::ShaderSource::Wgsl(
                    crate::postprocess::sources()?
                        .frame_viewport_resolve
                        .as_str()
                        .into(),
                ),
            });
        let resolve = gpu
            .device
            .create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
                label: Some("OIDN 3 viewport guide resolve"),
                layout: None,
                module: &shader,
                entry_point: Some("main"),
                compilation_options: Default::default(),
                cache: None,
            });
        if let Some(error) = pollster::block_on(scope.pop()) {
            return Err(error.to_string().into());
        }
        Ok(Self { aov, resolve })
    }

    pub(super) fn output_size(plane: u64) -> u64 {
        plane * (1 + layout::RECORD_VECTORS as u64)
    }

    pub(super) fn encode(
        &self,
        gpu: &GpuDevice,
        resolve: wgpu::CommandEncoder,
        commands: &mut Vec<wgpu::CommandBuffer>,
        scene_groups: [&wgpu::BindGroup; 2],
        tiles: &[(wgpu::BindGroup, crate::sampling_batch::dispatch::Grid)],
        [color, normal, albedo]: [&wgpu::Buffer; 3],
        beauty: Option<&crate::api::DenoiseBuffers>,
        flat_background: [f32; 4],
        aov_samples: u32,
        mut scene_words: Vec<u32>,
        metadata: &FrameMetadata,
        previous: Option<&FrameMetadata>,
        resources: &GpuFrameResources,
        preview: bool,
    ) -> Vec<wgpu::Buffer> {
        let mut resolve = resolve;
        let size = metadata.input_extent;
        let pixels = size[0] as u64 * size[1] as u64;
        let plane = pixels * 16;
        let records = plane * layout::RECORD_VECTORS as u64;
        let allocate = |label, size| {
            gpu.device.create_buffer(&wgpu::BufferDescriptor {
                label: Some(label),
                size,
                usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_DST,
                mapped_at_creation: false,
            })
        };
        let initialize = |label: &str, bytes: &[u8], usage| {
            gpu.device
                .create_buffer_init(&wgpu::util::BufferInitDescriptor {
                    label: Some(label),
                    contents: bytes,
                    usage,
                })
        };
        // The aligned AOV bindings hold only the appended records. Copying the
        // slice also supports arbitrary image edges on devices requiring 256-byte offsets.
        let material = allocate("Viewport material", records);
        let receivers = allocate("Viewport receivers", records);
        let center = allocate(
            "Viewport center",
            pixels * (layout::CENTER_BYTES + layout::PRIMARY_BYTES) as u64,
        );
        resolve.copy_buffer_to_buffer(albedo, plane, &material, 0, records);
        resolve.copy_buffer_to_buffer(normal, plane, &receivers, 0, records);

        shift_projection(&mut scene_words[20..36], metadata.jitter_pixels, size);
        let correction = previous.map_or([0.; 2], |prior| {
            shift_projection(&mut scene_words[..16], prior.jitter_pixels, size);
            std::array::from_fn(|axis| prior.jitter_pixels[axis] - metadata.jitter_pixels[axis])
        });
        let scene = initialize(
            "Viewport AOV correspondence",
            bytemuck::cast_slice(&scene_words),
            wgpu::BufferUsages::STORAGE,
        );
        // Keep center and material passes on the same guide grid. Beauty uses
        // its own grid and completes before these passes consume the sums.
        let tiled = tiles.len() > 1;
        let max_inflight = if preview {
            crate::gpu_schedule::MAX_PREVIEW_INFLIGHT
        } else {
            crate::gpu_schedule::MAX_SYNC_INFLIGHT
        };
        let mut aborted = false;
        if tiled {
            commands.push(resolve.finish());
            aborted = crate::gpu_schedule::submit_paced_strips(
                gpu,
                std::mem::take(commands),
                max_inflight,
            );
            resolve = gpu
                .device
                .create_command_encoder(&wgpu::CommandEncoderDescriptor {
                    label: Some("MuTracer temporal guide resolve"),
                });
        }
        // The paired spatial walk already accumulated material records. Match
        // WebGPU's capped independent AOV sampling for pixels needing a fallback.
        let mut parameters = Vec::new();
        'samples: for sample in 0..metadata.sample_count.min(aov_samples).max(1) {
            if aborted {
                break;
            }
            let words = [size[0], size[1], sample, layout::AOV_MASK as u32];
            let params = initialize(
                "Viewport AOV parameters",
                bytemuck::cast_slice(&words),
                wgpu::BufferUsages::UNIFORM,
            );
            let entries = [&material, &center, &scene, &params, &receivers];
            let group = gpu.device.create_bind_group(&wgpu::BindGroupDescriptor {
                label: Some("Viewport AOV output"),
                layout: &self.aov.layout,
                entries: &entries
                    .iter()
                    .enumerate()
                    .map(|(i, buffer)| wgpu::BindGroupEntry {
                        binding: i as u32 + 5,
                        resource: buffer.as_entire_binding(),
                    })
                    .collect::<Vec<_>>(),
            });
            let center = (sample == 0).then_some(&self.aov.center);
            for pipeline in center.into_iter().chain([&self.aov.trace]) {
                for (frame_group, grid) in tiles {
                    let mut tile_encoder = tiled.then(|| {
                        gpu.device
                            .create_command_encoder(&wgpu::CommandEncoderDescriptor {
                                label: Some("MuTracer temporal AOV"),
                            })
                    });
                    let encoder = tile_encoder.as_mut().unwrap_or(&mut resolve);
                    let mut pass = crate::profiling::viewer::named_pass(
                        encoder,
                        crate::profiling::viewer::Stage::Temporal,
                        Some("MuTracer temporal AOV"),
                    );
                    pass.set_pipeline(pipeline);
                    for (i, group) in scene_groups
                        .into_iter()
                        .chain([frame_group, &group])
                        .enumerate()
                    {
                        pass.set_bind_group(i as u32, group, &[]);
                    }
                    grid.dispatch(&mut pass);
                    drop(pass);
                    if let Some(encoder) = tile_encoder {
                        commands.push(encoder.finish());
                    }
                }
                if tiled {
                    if crate::gpu_schedule::submit_paced_strips(
                        gpu,
                        std::mem::take(commands),
                        max_inflight,
                    ) {
                        aborted = true;
                        parameters.push(params);
                        break 'samples;
                    }
                }
            }
            parameters.push(params);
        }
        if !aborted && tiled && gpu.info.backend == wgpu::Backend::Metal {
            // Drain AOV strips before submitting the resolve pass, which
            // references the fresh guide textures and triggers wgpu's lazy
            // zero-init PendingWrites command buffer.
            aborted = crate::native_completion::drain_current_recording();
        }
        if aborted {
            commands.clear();
            parameters.extend([material, receivers, center, scene]);
            return parameters;
        }

        let resolve_words = [
            size[0],
            size[1],
            correction[0].to_bits(),
            correction[1].to_bits(),
            u32::from(previous.is_some()),
            u32::from(beauty.is_some() || metadata.sample_count > 1),
            0,
            0,
            flat_background[0].to_bits(),
            flat_background[1].to_bits(),
            flat_background[2].to_bits(),
            flat_background[3].to_bits(),
        ];
        let resolve_params = initialize(
            "Viewport resolve parameters",
            bytemuck::cast_slice(&resolve_words),
            wgpu::BufferUsages::UNIFORM,
        );
        // The records may come from either walk. Always resolve radiance,
        // sample counts and coverage from the same accumulation.
        let (color, normal, albedo) = match beauty {
            Some(sums) => (&sums.color, &sums.normal, &sums.albedo),
            None => (color, normal, albedo),
        };
        let mut entries: Vec<_> = [&resolve_params, &center, &material, normal]
            .iter()
            .enumerate()
            .map(|(i, buffer)| wgpu::BindGroupEntry {
                binding: i as u32,
                resource: buffer.as_entire_binding(),
            })
            .collect();
        entries.extend(
            [
                Guide::NormalRoughness,
                Guide::LinearDepth,
                Guide::DiffuseAlbedo,
                Guide::SpecularAlbedo,
                Guide::ViewportMotion,
            ]
            .iter()
            .enumerate()
            .map(|(i, kind)| wgpu::BindGroupEntry {
                binding: i as u32 + 4,
                resource: wgpu::BindingResource::TextureView(&resources.guide(*kind).unwrap().view),
            }),
        );
        entries.extend([
            wgpu::BindGroupEntry {
                binding: 9,
                resource: color.as_entire_binding(),
            },
            wgpu::BindGroupEntry {
                binding: 10,
                resource: albedo.as_entire_binding(),
            },
            wgpu::BindGroupEntry {
                binding: 11,
                resource: wgpu::BindingResource::TextureView(
                    &resources.guide(Guide::NoisyColor).unwrap().view,
                ),
            },
        ]);
        let bind = gpu.device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("Viewport guide textures"),
            layout: &self.resolve.get_bind_group_layout(0),
            entries: &entries,
        });
        let mut pass =
            crate::profiling::viewer::pass(&mut resolve, crate::profiling::viewer::Stage::Temporal);
        pass.set_pipeline(&self.resolve);
        pass.set_bind_group(0, &bind, &[]);
        pass.dispatch_workgroups(size[0].div_ceil(8), size[1].div_ceil(8), 1);
        drop(pass);
        commands.push(resolve.finish());
        parameters.extend([material, receivers, center, scene, resolve_params]);
        parameters
    }
}

// Same clip-space translation as WebGPU jitteredProjection, with native
// metadata's top-down pixel Y. The AOV center uses the jittered raster and
// resolve removes the image shifts to obtain OIDN's unjittered motion.
fn shift_projection(words: &mut [u32], jitter: [f32; 2], size: [u32; 2]) {
    for column in words.chunks_exact_mut(4) {
        let w = f32::from_bits(column[3]);
        column[0] = (f32::from_bits(column[0]) - 2. * jitter[0] / size[0] as f32 * w).to_bits();
        column[1] = (f32::from_bits(column[1]) + 2. * jitter[1] / size[1] as f32 * w).to_bits();
    }
}
