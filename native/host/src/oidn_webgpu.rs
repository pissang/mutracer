//! oidn-webgpu consumer, using only the published Rust API documented at
//! https://github.com/pissang/oidn-webgpu/blob/main/native/README.md
use crate::{GpuDevice, Result};
use oidn_webgpu::{
    DenoiseBuffers, DenoiseParams, Denoiser as Network, DenoiserOptions, Model, PreparedDenoise,
};
use std::path::Path;
#[cfg(test)]
use std::sync::atomic::{AtomicU64, Ordering};
use wgpu::util::DeviceExt;

pub(crate) const BACKEND: u32 = 5;
// Bound each network independently, including whole-image plans. Clean-aux
// keeps three workspaces resident alongside the temporal history.
const OFFLINE_WORKSPACE_MIB: u32 = 448;
const REDUCED_WORKSPACE_MIB: u32 = OFFLINE_WORKSPACE_MIB / 2;

fn offline_options(workspace_mib: u32) -> DenoiserOptions {
    let mut options = DenoiserOptions::default();
    options.max_memory_mb = workspace_mib;
    options
}

pub(crate) fn required_features() -> wgpu::Features {
    Network::required_features()
}
pub(crate) fn recommended_features(adapter: &wgpu::Adapter) -> wgpu::Features {
    Network::recommended_features(adapter)
}

pub(crate) fn experimental_features(adapter: &wgpu::Adapter) -> wgpu::Features {
    Network::experimental_features(adapter)
}

#[cfg(test)]
static NEXT_PREPARATION: AtomicU64 = AtomicU64::new(1);

// The prepared network owns its workspace and keeps these image handles alive.
// The output is reused, so submit() copies both returned images for retention.
// The networks keep compiled pipelines and weights, so resize() only plans and
// allocates the new size.
pub(crate) struct Denoiser {
    size: [u32; 2],
    network: Network,
    prepared: PreparedDenoise,
    auxiliary: Option<Auxiliary>,
    color: wgpu::Buffer,
    albedo: wgpu::Buffer,
    normal: wgpu::Buffer,
    output: wgpu::Buffer,
    normalize: wgpu::ComputePipeline,
    restore: wgpu::ComputePipeline,
    display_prepare: Option<wgpu::ComputePipeline>,
    #[cfg(test)]
    identity: u64,
}
struct Auxiliary {
    networks: [Network; 2],
    prepared: [PreparedDenoise; 2],
    encoded: [wgpu::Buffer; 2],
    filtered: [wgpu::Buffer; 2],
    clean: [wgpu::Buffer; 2],
    encode: wgpu::ComputePipeline,
    decode: wgpu::ComputePipeline,
}
/// Size-bound buffers and workspaces of one preparation.
struct Images {
    prepared: PreparedDenoise,
    color: wgpu::Buffer,
    albedo: wgpu::Buffer,
    normal: wgpu::Buffer,
    output: wgpu::Buffer,
    auxiliary: Option<AuxiliaryImages>,
}
struct AuxiliaryImages {
    prepared: [PreparedDenoise; 2],
    encoded: [wgpu::Buffer; 2],
    filtered: [wgpu::Buffer; 2],
    clean: [wgpu::Buffer; 2],
}
fn prepare_images(
    gpu: &GpuDevice,
    size: [u32; 2],
    network: &mut Network,
    auxiliary: Option<&mut [Network; 2]>,
) -> Result<Images> {
    if !size.into_iter().all(|edge| (1..=16384).contains(&edge)) {
        return Err("Invalid OIDN image dimensions".into());
    }
    let size_bytes = u64::from(size[0]) * u64::from(size[1]) * 16;
    let image = |label| {
        gpu.device.create_buffer(&wgpu::BufferDescriptor {
            label: Some(label),
            size: size_bytes,
            usage: wgpu::BufferUsages::STORAGE
                | wgpu::BufferUsages::COPY_SRC
                | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        })
    };
    let color = image("OIDN linear HDR input");
    let albedo = image("OIDN linear albedo input");
    let normal = image("OIDN signed normal input");
    let output = image("OIDN filtered HDR output");
    let auxiliary = match auxiliary {
        Some(networks) => {
            let encoded = [image("OIDN sRGB albedo"), image("OIDN encoded normal")];
            let filtered = [
                image("OIDN prefiltered albedo"),
                image("OIDN prefiltered normal"),
            ];
            let clean = [
                image("OIDN clean linear albedo"),
                image("OIDN clean signed normal"),
            ];
            let [albedo_network, normal_network] = networks;
            let prepare = |network: &mut Network, i: usize| {
                network.prepare(
                    size,
                    DenoiseBuffers {
                        color: (&encoded[i]).into(),
                        albedo: None,
                        normal: None,
                        output: (&filtered[i]).into(),
                    },
                )
            };
            let prepared = [prepare(albedo_network, 0)?, prepare(normal_network, 1)?];
            Some(AuxiliaryImages {
                prepared,
                encoded,
                filtered,
                clean,
            })
        }
        None => None,
    };
    let prepared = network.prepare(
        size,
        DenoiseBuffers {
            color: (&color).into(),
            albedo: Some(auxiliary.as_ref().map_or(&albedo, |a| &a.clean[0]).into()),
            normal: Some(auxiliary.as_ref().map_or(&normal, |a| &a.clean[1]).into()),
            output: (&output).into(),
        },
    )?;
    Ok(Images {
        prepared,
        color,
        albedo,
        normal,
        output,
        auxiliary,
    })
}
impl Denoiser {
    pub(crate) fn new_offline(
        gpu: &GpuDevice,
        size: [u32; 2],
        weights: Option<&Path>,
        memory_budget: Option<u64>,
    ) -> Result<Self> {
        // The temporal budget covers the frame plan. Start with the smaller
        // workspace when the caller has also constrained history memory.
        let prepare = |limit| Self::with_options(gpu, size, weights, offline_options(limit));
        if memory_budget.is_none() {
            let oom = gpu.device.push_error_scope(wgpu::ErrorFilter::OutOfMemory);
            let preferred = prepare(OFFLINE_WORKSPACE_MIB);
            if pollster::block_on(oom.pop()).is_none() {
                match preferred {
                    Ok(filter) => return Ok(filter),
                    // The upstream preparation scope reports allocation errors
                    // as GPU errors. Retry with the smaller workspace.
                    Err(err)
                        if matches!(
                            err.downcast_ref::<oidn_webgpu::Error>(),
                            Some(
                                oidn_webgpu::Error::LimitExceeded { .. }
                                    | oidn_webgpu::Error::Gpu(_)
                            )
                        ) => {}
                    Err(err) => return Err(err),
                }
            }
        }
        prepare(REDUCED_WORKSPACE_MIB)
    }

    pub(crate) fn new(gpu: &GpuDevice, size: [u32; 2], weights: Option<&Path>) -> Result<Self> {
        Self::with_options(gpu, size, weights, DenoiserOptions::default())
    }

    fn with_options(
        gpu: &GpuDevice,
        size: [u32; 2],
        weights: Option<&Path>,
        options: DenoiserOptions,
    ) -> Result<Self> {
        let clean_aux = weights.filter(|p| {
            p.file_name()
                .is_some_and(|n| n == "rt_hdr_calb_cnrm_large.tza")
        });
        let weights = match weights {
            Some(path) => std::fs::read(path)?,
            None => include_bytes!("../../../oidn/weights/rt_hdr_alb_nrm.tza").to_vec(),
        };
        let model = Model::from_tza(&weights)?;
        if model.input_count() != 3 {
            return Err("OIDN requires color/albedo/normal weights".into());
        }
        let network = |model: &Model, hdr: bool| -> Result<Network> {
            let mut options = options.clone();
            options.hdr = hdr;
            // Keep upstream's checked shaders. No planner FFI, shader extraction,
            // unchecked execution or private network options are needed here.
            Ok(Network::new(&gpu.device, &gpu.adapter, model, options)?)
        };
        let mut main = network(&model, true)?;
        let mut auxiliary = match clean_aux {
            Some(path) => {
                let load = |name: &str| -> Result<Network> {
                    network(
                        &Model::from_tza(&std::fs::read(path.with_file_name(name))?)?,
                        false,
                    )
                };
                Some([load("rt_alb_large.tza")?, load("rt_nrm_large.tza")?])
            }
            None => None,
        };
        let images = prepare_images(gpu, size, &mut main, auxiliary.as_mut())?;
        let sources = crate::postprocess::sources()?;
        let pipelines = |source: &str, label: &str, entries: [&str; 2]| {
            let module = gpu
                .device
                .create_shader_module(wgpu::ShaderModuleDescriptor {
                    label: Some(label),
                    source: wgpu::ShaderSource::Wgsl(source.into()),
                });
            entries.map(|entry| {
                gpu.device
                    .create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
                        label: Some(entry),
                        layout: None,
                        module: &module,
                        entry_point: Some(entry),
                        compilation_options: Default::default(),
                        cache: None,
                    })
            })
        };
        let auxiliary = auxiliary.zip(images.auxiliary).map(|(networks, images)| {
            let [encode, decode] = pipelines(
                sources.auxiliary.as_str(),
                "OIDN clean auxiliary transfer",
                ["encode", "decode"],
            );
            Auxiliary {
                networks,
                prepared: images.prepared,
                encoded: images.encoded,
                filtered: images.filtered,
                clean: images.clean,
                encode,
                decode,
            }
        });
        let [normalize, restore] = pipelines(
            sources.normalize.as_str(),
            "MuTracer OIDN image normalization",
            ["normalize", "restore"],
        );
        Ok(Self {
            size,
            network: main,
            prepared: images.prepared,
            auxiliary,
            color: images.color,
            albedo: images.albedo,
            normal: images.normal,
            output: images.output,
            normalize,
            restore,
            display_prepare: None,
            #[cfg(test)]
            identity: NEXT_PREPARATION.fetch_add(1, Ordering::Relaxed),
        })
    }
    /// The filter in `slot` prepared for `size`: an existing one is resized in
    /// place, keeping its compiled networks; a failed resize empties the slot.
    pub(crate) fn fit<'a>(
        slot: &'a mut Option<Self>,
        gpu: &GpuDevice,
        size: [u32; 2],
        weights: Option<&Path>,
    ) -> Result<&'a mut Self> {
        match slot.take() {
            Some(mut filter) => {
                filter.resize(gpu, size)?;
                Ok(slot.insert(filter))
            }
            None => Ok(slot.insert(Self::new(gpu, size, weights)?)),
        }
    }
    /// Prepares a new image size, reusing the compiled networks and weights.
    fn resize(&mut self, gpu: &GpuDevice, size: [u32; 2]) -> Result<()> {
        if size == self.size {
            return Ok(());
        }
        let networks = self.auxiliary.as_mut().map(|a| &mut a.networks);
        let images = prepare_images(gpu, size, &mut self.network, networks)?;
        if let (Some(aux), Some(images)) = (&mut self.auxiliary, images.auxiliary) {
            aux.prepared = images.prepared;
            aux.encoded = images.encoded;
            aux.filtered = images.filtered;
            aux.clean = images.clean;
        }
        self.size = size;
        self.prepared = images.prepared;
        self.color = images.color;
        self.albedo = images.albedo;
        self.normal = images.normal;
        self.output = images.output;
        #[cfg(test)]
        {
            self.identity = NEXT_PREPARATION.fetch_add(1, Ordering::Relaxed);
        }
        Ok(())
    }
    #[cfg(test)]
    pub(crate) fn size(&self) -> [u32; 2] {
        self.size
    }
    #[cfg(test)]
    pub(crate) fn program_identity(&self) -> u64 {
        self.identity
    }

    #[cfg(test)]
    pub(crate) fn submit(
        &mut self,
        gpu: &GpuDevice,
        sources: [&wgpu::Buffer; 3],
        samples: u32,
        flat: bool,
    ) -> Result<(wgpu::Buffer, wgpu::Buffer)> {
        self.submit_hdr(gpu, sources, samples, flat, false)
    }

    pub(crate) fn submit_offline(
        &mut self,
        gpu: &GpuDevice,
        sources: [&wgpu::Buffer; 3],
        samples: u32,
    ) -> Result<(wgpu::Buffer, wgpu::Buffer)> {
        if gpu.info.backend == wgpu::Backend::Metal {
            wait_for_temporal_inputs(gpu, std::time::Duration::from_secs(30))?;
        }
        // The temporal resolve has separated primary misses before reprojection.
        self.submit_hdr(gpu, sources, samples, false, true)
    }

    pub(crate) fn submit_hdr(
        &mut self,
        gpu: &GpuDevice,
        sources: [&wgpu::Buffer; 3],
        samples: u32,
        flat: bool,
        guard_highlights: bool,
    ) -> Result<(wgpu::Buffer, wgpu::Buffer)> {
        self.submit_sums(gpu, sources, samples, flat, guard_highlights, [0.; 4])
    }

    pub(crate) fn submit_scene(
        &mut self,
        gpu: &GpuDevice,
        sources: [&wgpu::Buffer; 3],
        samples: u32,
        scene: crate::display::Metadata,
        guard_highlights: bool,
    ) -> Result<(wgpu::Buffer, wgpu::Buffer)> {
        self.submit_sums(
            gpu,
            sources,
            samples,
            false,
            guard_highlights,
            scene.backdrop(),
        )
    }

    fn submit_sums(
        &mut self,
        gpu: &GpuDevice,
        sources: [&wgpu::Buffer; 3],
        samples: u32,
        flat: bool,
        guard_highlights: bool,
        sky: [f32; 4],
    ) -> Result<(wgpu::Buffer, wgpu::Buffer)> {
        if samples == 0 {
            return Err("OIDN needs complete samples".into());
        }
        gpu.loss.check()?;
        let flags = u32::from(flat) | (u32::from(guard_highlights) << 1);
        let mut params = [0; 8];
        params[..4].copy_from_slice(&[self.size[0], self.size[1], samples, flags]);
        params[4..].copy_from_slice(&sky.map(f32::to_bits));
        let params = gpu.uniform("OIDN image resolve parameters", &params);
        let normalize = gpu.device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("OIDN accumulation resolve"),
            layout: &self.normalize.get_bind_group_layout(0),
            entries: &[
                entry(0, sources[0]),
                entry(1, sources[1]),
                entry(2, sources[2]),
                entry(3, &self.color),
                entry(4, &self.albedo),
                entry(5, &self.normal),
                entry(6, &params),
            ],
        });
        let mut encoder = gpu
            .device
            .create_command_encoder(&wgpu::CommandEncoderDescriptor {
                label: Some("MuTracer OIDN denoising"),
            });
        {
            let mut pass = crate::profiling::viewer::pass(
                &mut encoder,
                crate::profiling::viewer::Stage::Denoise,
            );
            pass.set_pipeline(&self.normalize);
            pass.set_bind_group(0, &normalize, &[]);
            pass.dispatch_workgroups(self.size[0].div_ceil(8), self.size[1].div_ceil(8), 1);
        }
        self.finish(gpu, encoder, &params, Some([sources[1], sources[2]]))
    }

    pub(crate) fn submit_display(
        &mut self,
        gpu: &GpuDevice,
        color: &wgpu::Texture,
        albedo: &wgpu::Texture,
        normal: &wgpu::Buffer,
        samples: u32,
        temporal_guides: bool,
    ) -> Result<wgpu::Buffer> {
        gpu.loss.check()?;
        if self.display_prepare.is_none() {
            let module = gpu
                .device
                .create_shader_module(wgpu::ShaderModuleDescriptor {
                    label: Some("OIDN composed display inputs"),
                    source: wgpu::ShaderSource::Wgsl(
                        crate::postprocess::sources()?.oidn_display.as_str().into(),
                    ),
                });
            self.display_prepare = Some(gpu.device.create_compute_pipeline(
                &wgpu::ComputePipelineDescriptor {
                    label: Some("OIDN composed display inputs"),
                    layout: None,
                    module: &module,
                    entry_point: Some("prepare"),
                    compilation_options: Default::default(),
                    cache: None,
                },
            ));
        }
        let params = gpu
            .device
            .create_buffer_init(&wgpu::util::BufferInitDescriptor {
                label: Some("OIDN composed input parameters"),
                contents: bytemuck::cast_slice(&[
                    self.size[0],
                    self.size[1],
                    (samples as f32).to_bits(),
                    u32::from(temporal_guides),
                ]),
                usage: wgpu::BufferUsages::UNIFORM,
            });
        let pipeline = self.display_prepare.as_ref().unwrap();
        let views = [
            color.create_view(&Default::default()),
            albedo.create_view(&Default::default()),
        ];
        let group = gpu.device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("OIDN composed input bindings"),
            layout: &pipeline.get_bind_group_layout(0),
            entries: &[
                wgpu::BindGroupEntry {
                    binding: 0,
                    resource: wgpu::BindingResource::TextureView(&views[0]),
                },
                wgpu::BindGroupEntry {
                    binding: 1,
                    resource: wgpu::BindingResource::TextureView(&views[1]),
                },
                entry(2, normal),
                entry(3, &params),
                entry(4, &self.color),
                entry(5, &self.albedo),
                entry(6, &self.normal),
            ],
        });
        if temporal_guides && gpu.info.backend == wgpu::Backend::Metal {
            wait_for_temporal_inputs(gpu, std::time::Duration::from_secs(30))?;
        }
        let mut encoder = gpu.device.create_command_encoder(&Default::default());
        {
            let mut pass = crate::profiling::viewer::pass(
                &mut encoder,
                crate::profiling::viewer::Stage::Denoise,
            );
            pass.set_pipeline(pipeline);
            pass.set_bind_group(0, &group, &[]);
            pass.dispatch_workgroups(self.size[0].div_ceil(8), self.size[1].div_ceil(8), 1);
        }
        Ok(self.finish(gpu, encoder, &params, None)?.0)
    }

    fn finish(
        &mut self,
        gpu: &GpuDevice,
        mut encoder: wgpu::CommandEncoder,
        params: &wgpu::Buffer,
        restore_sources: Option<[&wgpu::Buffer; 2]>,
    ) -> Result<(wgpu::Buffer, wgpu::Buffer)> {
        let retained = |label| {
            gpu.device.create_buffer(&wgpu::BufferDescriptor {
                label: Some(label),
                size: self.output.size(),
                usage: wgpu::BufferUsages::STORAGE
                    | wgpu::BufferUsages::COPY_SRC
                    | wgpu::BufferUsages::COPY_DST,
                mapped_at_creation: false,
            })
        };
        let pixels = retained("Retained OIDN HDR pixels");
        let dispatch = |encoder: &mut wgpu::CommandEncoder,
                        pipeline: &wgpu::ComputePipeline,
                        group: &wgpu::BindGroup| {
            let mut pass =
                crate::profiling::viewer::pass(encoder, crate::profiling::viewer::Stage::Denoise);
            pass.set_pipeline(pipeline);
            pass.set_bind_group(0, group, &[]);
            pass.dispatch_workgroups(self.size[0].div_ceil(8), self.size[1].div_ceil(8), 1);
        };
        if let Some(aux) = &mut self.auxiliary {
            let bind = |pipeline: &wgpu::ComputePipeline, buffers: &[(u32, &wgpu::Buffer)]| {
                gpu.device.create_bind_group(&wgpu::BindGroupDescriptor {
                    label: Some("OIDN auxiliary transfer"),
                    layout: &pipeline.get_bind_group_layout(0),
                    entries: &buffers
                        .iter()
                        .map(|(i, b)| entry(*i, b))
                        .collect::<Vec<_>>(),
                })
            };
            let encode = bind(
                &aux.encode,
                &[
                    (0, &self.albedo),
                    (1, &self.normal),
                    (2, &aux.encoded[0]),
                    (3, &aux.encoded[1]),
                    (8, params),
                ],
            );
            let decode = bind(
                &aux.decode,
                &[
                    (4, &aux.filtered[0]),
                    (5, &aux.filtered[1]),
                    (6, &aux.clean[0]),
                    (7, &aux.clean[1]),
                    (8, params),
                ],
            );
            dispatch(&mut encoder, &aux.encode, &encode);
            for filter in &mut aux.prepared {
                crate::profiling::viewer::inference(&gpu.device, &mut encoder, |encoder| {
                    filter.encode(encoder, DenoiseParams::default())
                })?;
            }
            dispatch(&mut encoder, &aux.decode, &decode);
        }
        crate::profiling::viewer::inference(&gpu.device, &mut encoder, |encoder| {
            self.prepared
                .encode(encoder, DenoiseParams::default().with_input_scale(1.0))
        })?;

        let preview = if let Some(sources) = restore_sources {
            let preview = retained("OIDN display color");
            let restore = gpu.device.create_bind_group(&wgpu::BindGroupDescriptor {
                label: Some("OIDN display normalization"),
                layout: &self.restore.get_bind_group_layout(0),
                entries: &[
                    entry(1, sources[0]),
                    entry(2, sources[1]),
                    entry(3, &self.output),
                    entry(4, &preview),
                    entry(5, params),
                ],
            });
            dispatch(&mut encoder, &self.restore, &restore);
            preview
        } else {
            pixels.clone()
        };
        encoder.copy_buffer_to_buffer(&self.output, 0, &pixels, 0, pixels.size());
        gpu.queue.submit([encoder.finish()]);
        Ok((pixels, preview))
    }
}

// A tiled OIDN encoder needs many native buffers simultaneously at finish(),
// before wgpu can commit any of them. Retire preceding window and display
// work with a bounded fence wait before allocating that batch.
fn wait_for_temporal_inputs(gpu: &GpuDevice, timeout: std::time::Duration) -> Result<()> {
    let _wait = crate::profiling::frame::wait();
    gpu.device
        .poll(wgpu::PollType::Wait {
            submission_index: None,
            timeout: Some(timeout),
        })
        .map_err(|error| {
            crate::status::fail(
                crate::Status::ContextFailed,
                format!("GPU completion failed before temporal OIDN: {error}"),
            )
        })?;
    gpu.loss.check()
}

fn entry(binding: u32, buffer: &wgpu::Buffer) -> wgpu::BindGroupEntry<'_> {
    wgpu::BindGroupEntry {
        binding,
        resource: buffer.as_entire_binding(),
    }
}

#[cfg(test)]
#[path = "oidn_webgpu_tests.rs"]
mod tests;
