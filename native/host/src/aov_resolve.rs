//! AOV snapshot resolve, display visualization, texture borrowing and CPU readback.
use super::*;

impl Output {
    pub(crate) fn snapshot(&self, mask: u32) -> Result<Vec<api::GpuAov>> {
        self.ordered_snapshot(mask, false)
    }

    pub(crate) fn ordered_snapshot(&self, mask: u32, top_first: bool) -> Result<Vec<api::GpuAov>> {
        let device = &self.gpu.device;
        let pipeline = self.resolve.get_or_init(|| {
            device.create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
                label: Some("AOV resolve"),
                layout: None,
                module: &device.create_shader_module(wgpu::ShaderModuleDescriptor {
                    label: Some("AOV resolve"),
                    source: wgpu::ShaderSource::Wgsl(include_str!("aov-resolve.wgsl").into()),
                }),
                entry_point: Some("main"),
                compilation_options: wgpu::PipelineCompilationOptions {
                    constants: &self.constants(),
                    ..Default::default()
                },
                cache: None,
            })
        });
        let mut result = Vec::new();
        for index in 0..10 {
            if mask & (1 << index) == 0 {
                continue;
            }
            let buffer = device.create_buffer(&wgpu::BufferDescriptor {
                label: Some("Custom AOV input"),
                size: self.size[0] as u64 * self.size[1] as u64 * 16,
                usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_SRC,
                mapped_at_creation: false,
            });
            let bytes: Vec<_> = bytemuck::cast_slice(&[
                self.size[0],
                self.size[1],
                self.samples,
                index | (u32::from(top_first) << 8),
            ])
            .to_vec();
            let parameters = device.create_buffer_init(&wgpu::util::BufferInitDescriptor {
                label: None,
                contents: &bytes,
                usage: wgpu::BufferUsages::UNIFORM,
            });
            let group = device.create_bind_group(&wgpu::BindGroupDescriptor {
                label: None,
                layout: &pipeline.get_bind_group_layout(0),
                entries: &[&self.accumulated, &self.center, &buffer, &parameters]
                    .iter()
                    .enumerate()
                    .map(|(binding, buffer)| wgpu::BindGroupEntry {
                        binding: binding as u32,
                        resource: buffer.as_entire_binding(),
                    })
                    .collect::<Vec<_>>(),
            });
            let mut encoder = device.create_command_encoder(&Default::default());
            {
                let mut pass = crate::profiling::viewer::pass(
                    &mut encoder,
                    crate::profiling::viewer::Stage::Auxiliary,
                );
                pass.set_pipeline(pipeline);
                pass.set_bind_group(0, &group, &[]);
                pass.dispatch_workgroups(self.size[0].div_ceil(8), self.size[1].div_ceil(8), 1);
            }
            self.gpu.queue.submit([encoder.finish()]);
            result.push(api::GpuAov {
                kind: api::PixelKind::from_aov_index(index),
                buffer,
            });
        }
        Ok(result)
    }

    pub(crate) fn visualize(
        &mut self,
        kind: u32,
        options: &api::AovDisplayOptions,
        hdr: bool,
    ) -> Result<wgpu::Texture> {
        if self.samples == 0 {
            return Err("AOV output is not ready".into());
        }
        let format = if hdr {
            wgpu::TextureFormat::Rgba16Float
        } else {
            wgpu::TextureFormat::Rgba8Unorm
        };
        let device = &self.gpu.device;
        let constants = self.constants();
        let (texture, pipeline) = self.visualizations.entry(format).or_insert_with(|| {
            let source = if hdr {
                include_str!("aov-display-hdr.wgsl")
            } else {
                include_str!("aov-display.wgsl")
            };
            let pipeline = device.create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
                label: Some("AOV visualization"),
                layout: None,
                module: &device.create_shader_module(wgpu::ShaderModuleDescriptor {
                    label: Some("AOV visualization"),
                    source: wgpu::ShaderSource::Wgsl(source.into()),
                }),
                entry_point: Some("main"),
                compilation_options: wgpu::PipelineCompilationOptions {
                    constants: &constants,
                    ..Default::default()
                },
                cache: None,
            });
            (crate::display::image(device, self.size, format), pipeline)
        });
        let words = [
            self.size[0],
            self.size[1],
            self.samples,
            kind,
            options.depth_range[0].to_bits(),
            options.depth_range[1].to_bits(),
            options.position_scale.to_bits(),
            options.motion_scale.to_bits(),
            options.id_component as u32,
            u32::from(hdr),
            0,
            0,
        ];
        let bytes: Vec<_> = bytemuck::cast_slice(&words).to_vec();
        let parameters = device.create_buffer_init(&wgpu::util::BufferInitDescriptor {
            label: Some("AOV display parameters"),
            contents: &bytes,
            usage: wgpu::BufferUsages::UNIFORM,
        });
        let view = texture.create_view(&Default::default());
        let group = device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: None,
            layout: &pipeline.get_bind_group_layout(0),
            entries: &[
                wgpu::BindGroupEntry {
                    binding: 0,
                    resource: self.accumulated.as_entire_binding(),
                },
                wgpu::BindGroupEntry {
                    binding: 1,
                    resource: self.center.as_entire_binding(),
                },
                wgpu::BindGroupEntry {
                    binding: 2,
                    resource: wgpu::BindingResource::TextureView(&view),
                },
                wgpu::BindGroupEntry {
                    binding: 3,
                    resource: parameters.as_entire_binding(),
                },
            ],
        });
        let mut encoder = device.create_command_encoder(&Default::default());
        {
            let mut pass = crate::profiling::viewer::pass(
                &mut encoder,
                crate::profiling::viewer::Stage::Auxiliary,
            );
            pass.set_pipeline(pipeline);
            pass.set_bind_group(0, &group, &[]);
            pass.dispatch_workgroups(self.size[0].div_ceil(8), self.size[1].div_ceil(8), 1);
        }
        self.gpu.queue.submit([encoder.finish()]);
        Ok(texture.clone())
    }

    /// Raw linear depth (Rg32Float: depth, coverage/center validity) or reflectance
    /// (Rgba8UnormSrgb, coverage in alpha) for AOV index 0, 3, 4 or 8, top row
    /// first, and a revision that changes whenever its contents are resolved.
    pub(crate) fn texture(&mut self, index: u32) -> Result<(wgpu::Texture, u64)> {
        if self.samples == 0 || ![0, 3, 4, 8].contains(&index) {
            return Err("AOV texture is not available".into());
        }
        let device = &self.gpu.device;
        let depth = index == 0 || index == 8;
        let constants = self.constants();
        let (compute, render) = self.borrow_pipelines.entry(depth).or_insert_with(|| {
            let options = wgpu::PipelineCompilationOptions {
                constants: &constants,
                ..Default::default()
            };
            let module = |source: &str| {
                device.create_shader_module(wgpu::ShaderModuleDescriptor {
                    label: Some("Borrow AOV"),
                    source: wgpu::ShaderSource::Wgsl(source.into()),
                })
            };
            let depth_module = module(include_str!("aov-borrow-depth.wgsl"));
            let reflectance = module(include_str!("aov-borrow-reflectance.wgsl"));
            (
                device.create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
                    label: Some("Borrow AOV depth"),
                    layout: None,
                    module: &depth_module,
                    entry_point: Some("main"),
                    compilation_options: options.clone(),
                    cache: None,
                }),
                device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
                    label: Some("Borrow AOV reflectance"),
                    layout: None,
                    vertex: wgpu::VertexState {
                        module: &reflectance,
                        entry_point: Some("vertex"),
                        compilation_options: options.clone(),
                        buffers: &[],
                    },
                    primitive: Default::default(),
                    depth_stencil: None,
                    multisample: Default::default(),
                    fragment: Some(wgpu::FragmentState {
                        module: &reflectance,
                        entry_point: Some("fragment"),
                        compilation_options: options,
                        targets: &[Some(wgpu::TextureFormat::Rgba8UnormSrgb.into())],
                    }),
                    multiview_mask: None,
                    cache: None,
                }),
            )
        });
        let entry = self.borrowed.entry(index).or_insert_with(|| Borrowed {
            image: device.create_texture(&wgpu::TextureDescriptor {
                label: Some("Borrowed AOV"),
                size: wgpu::Extent3d {
                    width: self.size[0],
                    height: self.size[1],
                    depth_or_array_layers: 1,
                },
                mip_level_count: 1,
                sample_count: 1,
                dimension: wgpu::TextureDimension::D2,
                // Reflectance in [0,1] is stored sRGB-encoded in 8 bits (decoded
                // on load) with fine steps for dark albedo; depth keeps float32.
                format: if depth {
                    wgpu::TextureFormat::Rg32Float
                } else {
                    wgpu::TextureFormat::Rgba8UnormSrgb
                },
                usage: if depth {
                    wgpu::TextureUsages::STORAGE_BINDING
                } else {
                    wgpu::TextureUsages::RENDER_ATTACHMENT
                } | wgpu::TextureUsages::TEXTURE_BINDING
                    | wgpu::TextureUsages::COPY_SRC,
                view_formats: &[],
            }),
            samples: 0,
            revision: 0,
        });
        if entry.samples != self.samples {
            let bytes: Vec<_> =
                bytemuck::cast_slice(&[self.size[0], self.size[1], self.samples, index]).to_vec();
            let parameters = device.create_buffer_init(&wgpu::util::BufferInitDescriptor {
                label: Some("Borrow AOV parameters"),
                contents: &bytes,
                usage: wgpu::BufferUsages::UNIFORM,
            });
            let view = entry.image.create_view(&Default::default());
            let mut entries = vec![
                wgpu::BindGroupEntry {
                    binding: 0,
                    resource: self.accumulated.as_entire_binding(),
                },
                wgpu::BindGroupEntry {
                    binding: 1,
                    resource: self.center.as_entire_binding(),
                },
                wgpu::BindGroupEntry {
                    binding: 3,
                    resource: parameters.as_entire_binding(),
                },
            ];
            let mut encoder = device.create_command_encoder(&Default::default());
            if depth {
                entries.push(wgpu::BindGroupEntry {
                    binding: 2,
                    resource: wgpu::BindingResource::TextureView(&view),
                });
                let group = device.create_bind_group(&wgpu::BindGroupDescriptor {
                    label: None,
                    layout: &compute.get_bind_group_layout(0),
                    entries: &entries,
                });
                let mut pass = crate::profiling::viewer::pass(
                    &mut encoder,
                    crate::profiling::viewer::Stage::Auxiliary,
                );
                pass.set_pipeline(compute);
                pass.set_bind_group(0, &group, &[]);
                pass.dispatch_workgroups(self.size[0].div_ceil(8), self.size[1].div_ceil(8), 1);
            } else {
                let group = device.create_bind_group(&wgpu::BindGroupDescriptor {
                    label: None,
                    layout: &render.get_bind_group_layout(0),
                    entries: &entries,
                });
                let mut pass = crate::profiling::viewer::draw(
                    &mut encoder,
                    wgpu::RenderPassDescriptor {
                        label: Some("Resolve borrowed AOV"),
                        color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                            view: &view,
                            depth_slice: None,
                            resolve_target: None,
                            ops: wgpu::Operations {
                                load: wgpu::LoadOp::Clear(wgpu::Color::TRANSPARENT),
                                store: wgpu::StoreOp::Store,
                            },
                        })],
                        ..Default::default()
                    },
                );
                pass.set_pipeline(render);
                pass.set_bind_group(0, &group, &[]);
                pass.draw(0..3, 0..1);
            }
            self.gpu.queue.submit([encoder.finish()]);
            entry.samples = self.samples;
            entry.revision = BORROW_REVISION.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        }
        Ok((entry.image.clone(), entry.revision))
    }

    pub(crate) fn read(&self, kind: u32) -> Result<api::Image> {
        if !(4..=13).contains(&kind) {
            return Err("Unknown AOV kind".into());
        }
        // Use the same GPU resolve as immutable filter snapshots. Repeating the
        // normalization on the CPU can differ from the device reciprocal by an
        // ULP, even for two reads of the same accumulation on one adapter.
        let snapshot = self.snapshot(1 << (kind - 4))?.pop().unwrap();
        let bytes = self
            .gpu
            .queue
            .read_buffer(&self.gpu.device, snapshot.buffer.slice(..))?;
        let [width, height] = self.size;
        let mut words = Vec::with_capacity((width * height * 4) as usize);
        let row = width as usize * 16;
        // GPU accumulation/snapshots are bottom-first; public images are top-first.
        for y in (0..height as usize).rev() {
            words.extend(bytemuck::pod_collect_to_vec::<u8, u32>(
                &bytes[y * row..(y + 1) * row],
            ));
        }
        Ok(api::Image {
            width,
            height,
            data: if kind == 9 {
                Vec::new()
            } else {
                words.iter().map(|v| f32::from_bits(*v)).collect()
            },
            id_data: (kind == 9).then_some(words),
        })
    }
}

pub(crate) fn read_denoise_aov(gpu: &GpuDevice, aov: &api::GpuAov) -> Result<api::DenoiseAov> {
    let bytes = gpu.queue.read_buffer(&gpu.device, aov.buffer.slice(..))?;
    let mut output = api::DenoiseAov {
        kind: aov.kind,
        data: Vec::new(),
        id_data: None,
    };
    if aov.kind == api::PixelKind::Id {
        output.id_data = Some(bytemuck::pod_collect_to_vec::<u8, u32>(&bytes));
    } else {
        output.data = bytemuck::pod_collect_to_vec::<u8, f32>(&bytes);
    }
    Ok(output)
}
