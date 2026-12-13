use super::{Display, Settings, bloom::Bloom, image};
use crate::Result;
pub(super) fn uniform(device: &wgpu::Device, words: &[u32]) -> wgpu::Buffer {
    let buffer = device.create_buffer(&wgpu::BufferDescriptor {
        label: Some("Display pass parameters"),
        size: (words.len() * 4) as u64,
        usage: wgpu::BufferUsages::UNIFORM,
        mapped_at_creation: true,
    });
    buffer
        .get_mapped_range_mut(..)
        .unwrap()
        .copy_from_slice(bytemuck::cast_slice(words));
    buffer.unmap();
    buffer
}
pub(super) struct Effects {
    region: bool,
    pipeline: wgpu::ComputePipeline,
    normalize: wgpu::ComputePipeline,
    hdr_pipeline: Option<wgpu::ComputePipeline>,
    linear_pipeline: Option<wgpu::ComputePipeline>,
    guide_pipeline: Option<wgpu::ComputePipeline>,
    linear_hdr_pipeline: Option<wgpu::ComputePipeline>,
    guide_hdr_pipeline: Option<wgpu::ComputePipeline>,
    dummy: wgpu::Texture,
    zero: wgpu::Buffer,
    normalized: Option<wgpu::Texture>,
    bloom: Option<Bloom>,
    key: Option<(u32, u32, u64, bool)>,
    revision: u64,
    #[cfg(test)]
    pub(super) bloom_runs: u32,
}
impl Effects {
    pub(super) fn get_or_create<'a>(
        slot: &'a mut Option<Self>,
        device: &wgpu::Device,
        region: bool,
    ) -> Result<&'a mut Self> {
        Ok(match slot {
            Some(effects) => effects,
            None => slot.insert(Self::new(device, region)?),
        })
    }

    fn new(device: &wgpu::Device, region: bool) -> Result<Self> {
        let source = if region {
            crate::postprocess::sources()?.region_display[0].as_str()
        } else {
            include_str!("../display-effects.wgsl")
        };
        let shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("Shared Web display effects"),
            source: wgpu::ShaderSource::Wgsl(source.into()),
        });
        let pipeline = |entry| {
            device.create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
                label: Some(entry),
                layout: None,
                module: &shader,
                entry_point: Some(entry),
                compilation_options: Default::default(),
                cache: None,
            })
        };
        Ok(Self {
            region,
            pipeline: pipeline("main"),
            normalize: pipeline("normalize"),
            hdr_pipeline: None,
            linear_pipeline: None,
            guide_pipeline: None,
            linear_hdr_pipeline: None,
            guide_hdr_pipeline: None,
            dummy: image(device, [1, 1], wgpu::TextureFormat::Rgba16Float),
            zero: device.create_buffer(&wgpu::BufferDescriptor {
                label: Some("Empty catcher"),
                size: 48,
                usage: wgpu::BufferUsages::STORAGE,
                mapped_at_creation: false,
            }),
            normalized: None,
            bloom: None,
            key: None,
            revision: 0,
            #[cfg(test)]
            bloom_runs: 0,
        })
    }
    pub(super) fn prepare_composition(
        &mut self,
        device: &wgpu::Device,
        sources: &[String; 2],
        hdr: bool,
    ) -> Result<()> {
        let slots = if hdr {
            [&mut self.linear_hdr_pipeline, &mut self.guide_hdr_pipeline]
        } else {
            [&mut self.linear_pipeline, &mut self.guide_pipeline]
        };
        let sources = if self.region {
            let regional = crate::postprocess::sources()?;
            if hdr {
                &regional.region_composition_hdr
            } else {
                &regional.region_composition
            }
        } else {
            sources
        };
        for (slot, source) in slots.into_iter().zip(sources) {
            if slot.is_none() {
                let module = device.create_shader_module(wgpu::ShaderModuleDescriptor {
                    label: Some("Shared TS JNLM composition"),
                    source: wgpu::ShaderSource::Wgsl(source.as_str().into()),
                });
                *slot = Some(
                    device.create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
                        label: Some("Shared TS JNLM composition"),
                        layout: None,
                        module: &module,
                        entry_point: Some("main"),
                        compilation_options: Default::default(),
                        cache: None,
                    }),
                );
            }
        }
        Ok(())
    }
    pub fn reset(&mut self) {
        self.key = None;
    }
    pub fn compose(
        &mut self,
        display: &Display,
        settings: &Settings,
        premultiply: bool,
        target: &wgpu::Texture,
    ) -> Result<()> {
        self.compose_inner(display, settings, premultiply, target, false, false)
    }
    pub(super) fn compose_guide(
        &mut self,
        display: &Display,
        settings: &Settings,
        target: &wgpu::Texture,
    ) -> Result<()> {
        self.compose_inner(display, settings, false, target, true, false)
    }
    pub(super) fn compose_filter(
        &mut self,
        display: &Display,
        settings: &Settings,
        target: &wgpu::Texture,
        guide: bool,
        hdr: bool,
    ) -> Result<()> {
        self.compose_inner(display, settings, false, target, guide, hdr)
    }
    fn compose_inner(
        &mut self,
        display: &Display,
        settings: &Settings,
        premultiply: bool,
        target: &wgpu::Texture,
        guide: bool,
        filter_hdr: bool,
    ) -> Result<()> {
        let gpu = &display.gpu;
        let device = &gpu.device;
        let linear = target.format() == wgpu::TextureFormat::Rgba32Float;
        let hdr = target.format() == wgpu::TextureFormat::Rgba16Float;
        if hdr && self.hdr_pipeline.is_none() {
            let source = if self.region {
                crate::postprocess::sources()?.region_display[1].as_str()
            } else {
                include_str!("../display-hdr.wgsl")
            };
            let shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
                label: Some("HDR display composition"),
                source: wgpu::ShaderSource::Wgsl(source.into()),
            });
            self.hdr_pipeline = Some(device.create_compute_pipeline(
                &wgpu::ComputePipelineDescriptor {
                    label: Some("HDR display composition"),
                    layout: None,
                    module: &shader,
                    entry_point: Some("main"),
                    compilation_options: Default::default(),
                    cache: None,
                },
            ));
        }
        let final_channel = settings.output == 0 || settings.output == 3;
        let enabled =
            final_channel && settings.bloom_intensity > 0. && display.shown_samples(settings) >= 10;
        let mut words = vec![
            display.size[0],
            display.size[1],
            (display.samples as f32).to_bits(),
            settings.exposure.to_bits(),
            settings.tone_mapping,
            settings.output,
            u32::from(settings.preserve_alpha) | (u32::from(premultiply) << 1),
            (display.shown_samples(settings).max(1) as f32).to_bits(),
        ];
        words.extend(
            [
                settings.contrast,
                settings.saturation,
                settings.temperature,
                settings.tint,
                settings.vignette,
                if enabled {
                    settings.bloom_intensity
                } else {
                    0.
                },
                settings.bloom_threshold,
                settings.bloom_radius,
                settings.shadow_catcher_color[0],
                settings.shadow_catcher_color[1],
                settings.shadow_catcher_color[2],
                settings.shadow_catcher_alpha,
            ]
            .map(f32::to_bits),
        );
        words.extend(
            display
                .shown_metadata(settings)
                .flat_background
                .map(f32::to_bits),
        );
        words.extend([
            u32::from(display.shown_metadata(settings).has_catcher),
            u32::from(display.using_denoised),
        ]);
        words.extend(settings.agx_params().map(f32::to_bits));
        if let Some(window) = display.window {
            words.extend(
                window
                    .display_raster()
                    .map(|value| (value as f32).to_bits()),
            );
        }
        let params = uniform(device, &words);
        let mut encoder = device.create_command_encoder(&Default::default());
        if enabled {
            let key = (
                settings.bloom_threshold.to_bits(),
                settings.bloom_radius.to_bits(),
                display.denoise_revision,
                display.using_denoised,
            );
            if self.key != Some(key)
                || (display.shown_samples(settings) % 10 == 0
                    && self.revision != display.shown_revision(settings))
            {
                let normalized = self.normalized.get_or_insert_with(|| {
                    image(device, display.size, wgpu::TextureFormat::Rgba32Float)
                });
                let view = normalized.create_view(&Default::default());
                let group = device.create_bind_group(&wgpu::BindGroupDescriptor {
                    label: None,
                    layout: &self.normalize.get_bind_group_layout(0),
                    entries: &[
                        wgpu::BindGroupEntry {
                            binding: 0,
                            resource: display.linear.as_entire_binding(),
                        },
                        wgpu::BindGroupEntry {
                            binding: 3,
                            resource: display.shown_albedo(settings).as_entire_binding(),
                        },
                        wgpu::BindGroupEntry {
                            binding: 6,
                            resource: params.as_entire_binding(),
                        },
                        wgpu::BindGroupEntry {
                            binding: 8,
                            resource: wgpu::BindingResource::TextureView(&view),
                        },
                    ],
                });
                {
                    let mut pass = encoder.begin_compute_pass(&Default::default());
                    pass.set_pipeline(&self.normalize);
                    pass.set_bind_group(0, &group, &[]);
                    pass.dispatch_workgroups(
                        display.size[0].div_ceil(8),
                        display.size[1].div_ceil(8),
                        1,
                    );
                }
                let bloom = self
                    .bloom
                    .get_or_insert_with(|| Bloom::new(device, display.size));
                #[cfg(test)]
                super::effects_tests::record_order("Bloom:SceneLinear");
                bloom.run(gpu, &mut encoder, normalized, settings);
                self.key = Some(key);
                self.revision = display.shown_revision(settings);
                #[cfg(test)]
                {
                    self.bloom_runs += 1;
                }
            }
        }
        let bloom = if enabled {
            self.bloom.as_ref().unwrap().output()
        } else {
            &self.dummy
        };
        let pipeline = if linear {
            match (guide, filter_hdr) {
                (true, true) => self.guide_hdr_pipeline.as_ref().unwrap(),
                (true, false) => self.guide_pipeline.as_ref().unwrap(),
                (false, true) => self.linear_hdr_pipeline.as_ref().unwrap(),
                (false, false) => self.linear_pipeline.as_ref().unwrap(),
            }
        } else if hdr {
            self.hdr_pipeline.as_ref().unwrap()
        } else {
            &self.pipeline
        };
        #[cfg(test)]
        if !guide {
            if settings.output != 0 && settings.output != 3 {
                super::effects_tests::record_order("AOV:Raw");
            } else {
                if display.using_denoised && display.shown_metadata(settings).has_catcher {
                    super::effects_tests::record_order("CorrectLayers:SceneLinear");
                }
                super::effects_tests::record_order(if linear || hdr {
                    "Compose:DisplayLinear"
                } else {
                    "Compose:DisplayEncoded"
                });
            }
        }
        let bloom_view = bloom.create_view(&Default::default());
        let output_view = target.create_view(&Default::default());
        let group = device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: None,
            layout: &pipeline.get_bind_group_layout(0),
            entries: &[
                wgpu::BindGroupEntry {
                    binding: 0,
                    resource: display.linear.as_entire_binding(),
                },
                wgpu::BindGroupEntry {
                    binding: 1,
                    resource: display.shown_raw(settings).as_entire_binding(),
                },
                wgpu::BindGroupEntry {
                    binding: 2,
                    resource: display.normal.as_entire_binding(),
                },
                wgpu::BindGroupEntry {
                    binding: 3,
                    resource: display.shown_albedo(settings).as_entire_binding(),
                },
                wgpu::BindGroupEntry {
                    binding: 4,
                    resource: display
                        .shown_shadow(settings)
                        .unwrap_or(&self.zero)
                        .as_entire_binding(),
                },
                wgpu::BindGroupEntry {
                    binding: 5,
                    resource: wgpu::BindingResource::TextureView(&bloom_view),
                },
                wgpu::BindGroupEntry {
                    binding: 6,
                    resource: params.as_entire_binding(),
                },
                wgpu::BindGroupEntry {
                    binding: 7,
                    resource: wgpu::BindingResource::TextureView(&output_view),
                },
            ],
        });
        {
            let mut pass = encoder.begin_compute_pass(&Default::default());
            pass.set_pipeline(pipeline);
            pass.set_bind_group(0, &group, &[]);
            pass.dispatch_workgroups(display.size[0].div_ceil(8), display.size[1].div_ceil(8), 1);
        }
        gpu.queue.submit([encoder.finish()]);
        Ok(())
    }
}
#[cfg(test)]
impl Effects {
    pub(super) fn bloom_output(&self) -> Option<(&wgpu::Texture, u32)> {
        self.bloom.as_ref().map(|b| (b.output(), self.bloom_runs))
    }
}
