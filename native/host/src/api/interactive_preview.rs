//! GPU history for the viewer's one-sample interactive preview.
use super::offline::{has_emission_step, scene_emissions, scene_revisions};
use crate::{GpuDevice, Result};
use std::{
    collections::BTreeMap,
    sync::{Arc, Weak},
};

pub(super) const AOVS: u32 = 4 | 64 | 512;
const SLOTS: u32 = 3;
/// Window base radius: the history span for fast motion without reliable correspondence. The
/// 16-weight still and tracked-motion caps are compiled into the interactive window shader.
const MOTION_RADIUS: u32 = 5;
const OVERFLOW_BYTES: u64 = 4096 * 32;
const LABEL: &str = "Interactive temporal preview";

#[derive(Default)]
pub(super) struct Preview {
    pub repeats: u32,
    pub cut: u64,
    history: Option<History>,
    kernels: Option<Kernels>,
    scene: Option<Scene>,
    revisions_generation: u64,
    frames: u32,
    pending: Option<u64>,
    accepted_generation: Option<u64>,
    retained_pending: Option<usize>,
    retained_published: usize,
    failed_size: Option<[u32; 2]>,
}

struct Scene {
    descriptor: Weak<Vec<u8>>,
    global: u64,
    lighting: u64,
    materials: Vec<[u32; 2]>,
    emissions: BTreeMap<u32, [f32; 3]>,
}

pub(super) struct Frame<'a> {
    pub size: [u32; 2],
    pub aov: &'a crate::aov::Output,
    pub inputs: &'a [wgpu::Buffer; 3],
    pub camera: [f32; 20],
    pub scene: &'a Arc<Vec<u8>>,
}

impl Preview {
    #[cfg(test)]
    pub(super) fn weights(&self, gpu: &GpuDevice) -> Result<Vec<f32>> {
        let history = self.history.as_ref().ok_or("Missing preview history")?;
        let index = self
            .frames
            .checked_sub(1)
            .ok_or("No accepted preview frame")?;
        let bytes = gpu.queue.read_buffer(
            &gpu.device,
            history.recursive[(index % 2) as usize].slice(..),
        )?;
        let pixels: Vec<[f32; 4]> = bytemuck::pod_collect_to_vec(&bytes);
        Ok(pixels.into_iter().map(|pixel| pixel[3]).collect())
    }

    pub fn invalidate(&mut self) {
        self.frames = 0;
        self.pending = None;
        self.accepted_generation = None;
    }

    pub fn accept(&mut self) {
        if let Some(generation) = self.pending.take() {
            self.frames = self.frames.checked_add(1).unwrap_or(0);
            self.accepted_generation = Some(generation);
            if let Some(slot) = self.retained_pending.take() {
                self.retained_published = slot;
            }
        }
    }

    pub fn discard_pending(&mut self) {
        if self.pending.is_some() {
            self.invalidate();
        }
    }

    pub fn check_motion_source(&mut self, generation: Option<u64>) {
        if self.accepted_generation != generation {
            self.invalidate();
        }
    }

    pub fn available(&self, size: [u32; 2]) -> bool {
        self.failed_size != Some(size)
    }

    pub fn failed(&mut self, size: [u32; 2]) {
        self.invalidate();
        self.history = None;
        self.failed_size = Some(size);
    }

    pub fn submit(
        &mut self,
        gpu: &GpuDevice,
        frame: Frame<'_>,
        copy_retained: bool,
    ) -> Result<([wgpu::Buffer; 3], Option<wgpu::Buffer>)> {
        let changed = self
            .scene
            .as_ref()
            .is_none_or(|s| s.descriptor.as_ptr() != Arc::as_ptr(frame.scene));
        if changed {
            let (global, lighting, materials) = scene_revisions(frame.scene);
            let emissions = scene_emissions(frame.scene);
            if self.scene.as_ref().is_some_and(|s| {
                (s.global, s.lighting) != (global, lighting)
                    || has_emission_step(&s.emissions, &emissions)
            }) {
                self.invalidate();
            }
            if self.scene.as_ref().is_none_or(|s| s.materials != materials) {
                self.revisions_generation = self.revisions_generation.wrapping_add(1).max(1);
            }
            self.scene = Some(Scene {
                descriptor: Arc::downgrade(frame.scene),
                global,
                lighting,
                materials,
                emissions,
            });
        }
        let revisions = &self.scene.as_ref().unwrap().materials;
        if self.kernels.is_none() {
            self.kernels = Some(Kernels::new(gpu)?);
        }
        if self.history.as_ref().is_none_or(|h| h.size != frame.size) {
            self.frames = 0;
            self.history = Some(History::new(gpu, frame.size)?);
        }
        let history = self.history.as_mut().unwrap();
        let generation = frame.aov.generation;
        // The last accepted image stays readable while this frame runs, so
        // copy into the other retained buffer.
        let retained = copy_retained.then_some(1 - self.retained_published);
        self.retained_pending = retained;
        if let Some(slot) = retained.filter(|&slot| history.retained[slot].is_none()) {
            // Only frames shown without OIDN read these, so allocate on first use.
            let oom = gpu.device.push_error_scope(wgpu::ErrorFilter::OutOfMemory);
            let created = buffer(&gpu.device, history.output.size());
            if let Some(error) = pollster::block_on(oom.pop()) {
                return Err(error.to_string().into());
            }
            history.retained[slot] = Some(created);
        }
        history.submit(
            gpu,
            self.kernels.as_ref().unwrap(),
            self.frames,
            frame,
            revisions,
            self.revisions_generation,
            retained,
        );
        self.pending = Some(generation);
        Ok((
            history.packed.clone(),
            retained.and_then(|slot| history.retained[slot].clone()),
        ))
    }
}

struct Kernels {
    capture: wgpu::ComputePipeline,
    guides: wgpu::ComputePipeline,
    window: wgpu::ComputePipeline,
    pack: wgpu::ComputePipeline,
}
impl Kernels {
    fn new(gpu: &GpuDevice) -> Result<Self> {
        let sources = &crate::postprocess::sources()?.temporal;
        let device = &gpu.device;
        let validation = device.push_error_scope(wgpu::ErrorFilter::Validation);
        let internal = device.push_error_scope(wgpu::ErrorFilter::Internal);
        let pipeline = |name: &str| -> Result<_> {
            let source = sources
                .get(name)
                .ok_or_else(|| format!("Missing temporal shader {name}"))?;
            let module = device.create_shader_module(wgpu::ShaderModuleDescriptor {
                label: Some(name),
                source: wgpu::ShaderSource::Wgsl(source.as_str().into()),
            });
            Ok(
                device.create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
                    label: Some(name),
                    layout: None,
                    module: &module,
                    entry_point: Some("main"),
                    compilation_options: Default::default(),
                    cache: gpu.pipeline_cache.as_ref(),
                }),
            )
        };
        let result = (|| -> Result<_> {
            Ok(Self {
                capture: pipeline("interactiveCapture")?,
                guides: pipeline("interactiveGuides")?,
                window: pipeline("interactiveWindow")?,
                pack: pipeline("interactivePack")?,
            })
        })();
        let internal_error = pollster::block_on(internal.pop());
        let validation_error = pollster::block_on(validation.pop());
        if let Some(error) = internal_error.or(validation_error) {
            return Err(error.to_string().into());
        }
        result
    }
}

struct History {
    size: [u32; 2],
    surface: wgpu::TextureView,
    motion: wgpu::TextureView,
    material: wgpu::TextureView,
    ids: wgpu::TextureView,
    hdr: wgpu::TextureView,
    guides: wgpu::TextureView,
    cameras: wgpu::Buffer,
    overflow: wgpu::Buffer,
    total: wgpu::Buffer,
    output: wgpu::Buffer,
    rejects: wgpu::Buffer,
    recursive: [wgpu::Buffer; 2],
    albedo_history: wgpu::Buffer,
    packed: [wgpu::Buffer; 3],
    retained: [Option<wgpu::Buffer>; 2],
    revisions: wgpu::Buffer,
    revisions_generation: u64,
    capture_params: wgpu::Buffer,
    window_params: [wgpu::Buffer; 2],
    pack_params: wgpu::Buffer,
    capture_bindings: [Option<([wgpu::Buffer; 4], wgpu::BindGroup)>; 2],
    capture_slot: usize,
    guides_bindings: [Option<([wgpu::Buffer; 4], wgpu::BindGroup)>; 2],
    guides_slot: usize,
    window_bindings: [[Option<wgpu::BindGroup>; 2]; 2],
    pack_binding: Option<wgpu::BindGroup>,
}
impl History {
    fn new(gpu: &GpuDevice, size: [u32; 2]) -> Result<Self> {
        let [width, height] = size;
        let device = &gpu.device;
        let limits = device.limits();
        // Full native AOV records are 64 bytes per pixel.
        let pixels = u64::from(width) * u64::from(height);
        if pixels * 64
            > u64::from(limits.max_storage_buffer_binding_size).min(limits.max_buffer_size)
        {
            return Err(
                "Interactive temporal preview exceeds the device's AOV buffer limit".into(),
            );
        }
        let bytes = pixels * 16;
        let oom = device.push_error_scope(wgpu::ErrorFilter::OutOfMemory);
        let texture = |format, layers| {
            device
                .create_texture(&wgpu::TextureDescriptor {
                    label: Some(LABEL),
                    size: wgpu::Extent3d {
                        width,
                        height,
                        depth_or_array_layers: layers,
                    },
                    mip_level_count: 1,
                    sample_count: 1,
                    dimension: wgpu::TextureDimension::D2,
                    format,
                    usage: wgpu::TextureUsages::TEXTURE_BINDING
                        | wgpu::TextureUsages::STORAGE_BINDING,
                    view_formats: &[],
                })
                .create_view(&wgpu::TextureViewDescriptor {
                    dimension: Some(wgpu::TextureViewDimension::D2Array),
                    ..Default::default()
                })
        };
        use wgpu::TextureFormat::*;
        let history = Self {
            size,
            surface: texture(Rgba16Float, 2 * SLOTS),
            motion: texture(Rgba32Float, SLOTS),
            material: texture(R32Uint, SLOTS),
            ids: texture(Rgba32Uint, SLOTS),
            hdr: texture(Rgba16Float, SLOTS),
            guides: texture(Rgba16Float, 2),
            cameras: buffer(device, u64::from(SLOTS) * 80),
            overflow: buffer(device, u64::from(SLOTS) * OVERFLOW_BYTES),
            total: buffer(device, bytes),
            output: buffer(device, bytes),
            rejects: buffer(device, 64),
            recursive: std::array::from_fn(|_| buffer(device, bytes)),
            albedo_history: buffer(device, bytes),
            packed: std::array::from_fn(|_| buffer(device, bytes)),
            retained: [None, None],
            revisions: buffer(device, 8),
            revisions_generation: 0,
            capture_params: uniform_buffer(device, 24),
            window_params: std::array::from_fn(|_| uniform_buffer(device, 48)),
            pack_params: uniform_buffer(device, 16),
            capture_bindings: Default::default(),
            capture_slot: 0,
            guides_bindings: Default::default(),
            guides_slot: 0,
            window_bindings: Default::default(),
            pack_binding: None,
        };
        if let Some(error) = pollster::block_on(oom.pop()) {
            return Err(error.to_string().into());
        }
        Ok(history)
    }

    fn submit(
        &mut self,
        gpu: &GpuDevice,
        kernels: &Kernels,
        index: u32,
        frame: Frame<'_>,
        revisions: &[[u32; 2]],
        revisions_generation: u64,
        retained: Option<usize>,
    ) {
        let [w, h] = self.size;
        let slot = index % SLOTS;
        let bank = (index % 2) as usize;
        let [raw, albedo, normal] = frame.inputs;
        let (center, aov) = frame.aov.temporal_records();
        let revision_bytes = bytemuck::cast_slice(revisions);
        let grew_revisions = self.revisions.size() < revision_bytes.len() as u64;
        if grew_revisions {
            self.revisions = buffer(&gpu.device, revision_bytes.len() as u64);
            self.guides_bindings = Default::default();
        }
        if !revision_bytes.is_empty()
            && (grew_revisions || self.revisions_generation != revisions_generation)
        {
            gpu.queue.write_buffer(&self.revisions, 0, revision_bytes);
        }
        self.revisions_generation = revisions_generation;
        gpu.queue.write_buffer(
            &self.cameras,
            u64::from(slot) * 80,
            bytemuck::cast_slice(&frame.camera),
        );
        let mut encoder = gpu.device.create_command_encoder(&Default::default());
        encoder.clear_buffer(
            &self.overflow,
            u64::from(slot) * OVERFLOW_BYTES,
            Some(OVERFLOW_BYTES),
        );
        let image = wgpu::BindingResource::TextureView;
        let encode = |encoder: &mut wgpu::CommandEncoder,
                      pipeline: &wgpu::ComputePipeline,
                      group: &wgpu::BindGroup| {
            let mut pass =
                crate::profiling::viewer::pass(encoder, crate::profiling::viewer::Stage::Temporal);
            pass.set_pipeline(pipeline);
            pass.set_bind_group(0, group, &[]);
            pass.dispatch_workgroups(w.div_ceil(8), h.div_ceil(8), 1);
        };
        let capture = [w, h, slot, 1, 0, revisions.len() as u32];
        gpu.queue
            .write_buffer(&self.capture_params, 0, bytemuck::cast_slice(&capture));
        let capture_key = [center.clone(), aov.clone(), albedo.clone(), raw.clone()];
        let capture_group = cached_group(
            &mut self.capture_bindings,
            &mut self.capture_slot,
            capture_key,
            || {
                bind_group(
                    &gpu.device,
                    &kernels.capture,
                    &self.capture_params,
                    &[
                        center.as_entire_binding(),
                        aov.as_entire_binding(),
                        albedo.as_entire_binding(),
                        raw.as_entire_binding(),
                        image(&self.surface),
                        image(&self.hdr),
                        image(&self.motion),
                        self.overflow.as_entire_binding(),
                        image(&self.material),
                    ],
                )
            },
        );
        encode(&mut encoder, &kernels.capture, capture_group);
        let guides_key = [
            center.clone(),
            self.revisions.clone(),
            albedo.clone(),
            normal.clone(),
        ];
        let guides_group = cached_group(
            &mut self.guides_bindings,
            &mut self.guides_slot,
            guides_key,
            || {
                bind_group(
                    &gpu.device,
                    &kernels.guides,
                    &self.capture_params,
                    &[
                        center.as_entire_binding(),
                        self.revisions.as_entire_binding(),
                        albedo.as_entire_binding(),
                        normal.as_entire_binding(),
                        image(&self.ids),
                        image(&self.guides),
                    ],
                )
            },
        );
        encode(&mut encoder, &kernels.guides, guides_group);
        let neighbors = index.min(2);
        for (stage, distance) in [(0, neighbors.min(1)), (1, 2)]
            .into_iter()
            .take(1 + usize::from(neighbors == 2))
        {
            let source = (index - distance) % SLOTS;
            let mode = 4 | if stage == 0 && distance == 1 { 256 } else { 0 };
            let params = [
                w,
                h,
                slot,
                source,
                0u32.wrapping_sub(distance),
                0,
                stage,
                mode,
                MOTION_RADIUS,
                MOTION_RADIUS,
                bank as u32,
                0,
            ];
            let uniform = &self.window_params[stage as usize];
            gpu.queue
                .write_buffer(uniform, 0, bytemuck::cast_slice(&params));
            let window_group =
                self.window_bindings[stage as usize][bank].get_or_insert_with(|| {
                    bind_group(
                        &gpu.device,
                        &kernels.window,
                        uniform,
                        &[
                            image(&self.surface),
                            image(&self.ids),
                            image(&self.hdr),
                            self.cameras.as_entire_binding(),
                            self.total.as_entire_binding(),
                            self.output.as_entire_binding(),
                            self.overflow.as_entire_binding(),
                            self.rejects.as_entire_binding(),
                            image(&self.motion),
                            image(&self.material),
                            self.recursive[1 - bank].as_entire_binding(),
                            self.recursive[bank].as_entire_binding(),
                            image(&self.guides),
                            self.albedo_history.as_entire_binding(),
                        ],
                    )
                });
            encode(&mut encoder, &kernels.window, window_group);
        }
        let pack_params = [w, h, 1, bank as u32];
        gpu.queue
            .write_buffer(&self.pack_params, 0, bytemuck::cast_slice(&pack_params));
        let [color, albedo, normal] = &self.packed;
        let pack_group = self.pack_binding.get_or_insert_with(|| {
            bind_group(
                &gpu.device,
                &kernels.pack,
                &self.pack_params,
                &[
                    self.output.as_entire_binding(),
                    image(&self.guides),
                    color.as_entire_binding(),
                    albedo.as_entire_binding(),
                    normal.as_entire_binding(),
                    self.albedo_history.as_entire_binding(),
                ],
            )
        });
        encode(&mut encoder, &kernels.pack, pack_group);
        if let Some(retained) = retained.and_then(|slot| self.retained[slot].as_ref()) {
            encoder.copy_buffer_to_buffer(&self.packed[0], 0, retained, 0, retained.size());
        }
        gpu.queue.submit([encoder.finish()]);
    }
}

fn bind_group(
    device: &wgpu::Device,
    pipeline: &wgpu::ComputePipeline,
    uniform: &wgpu::Buffer,
    resources: &[wgpu::BindingResource<'_>],
) -> wgpu::BindGroup {
    let entries = std::iter::once(uniform.as_entire_binding())
        .chain(resources.iter().cloned())
        .enumerate()
        .map(|(binding, resource)| wgpu::BindGroupEntry {
            binding: binding as u32,
            resource,
        })
        .collect::<Vec<_>>();
    device.create_bind_group(&wgpu::BindGroupDescriptor {
        label: Some(LABEL),
        layout: &pipeline.get_bind_group_layout(0),
        entries: &entries,
    })
}

fn cached_group<'a>(
    slots: &'a mut [Option<([wgpu::Buffer; 4], wgpu::BindGroup)>; 2],
    cursor: &mut usize,
    key: [wgpu::Buffer; 4],
    build: impl FnOnce() -> wgpu::BindGroup,
) -> &'a wgpu::BindGroup {
    if let Some(pos) = slots
        .iter()
        .position(|entry| entry.as_ref().is_some_and(|(k, _)| *k == key))
    {
        return &slots[pos].as_ref().unwrap().1;
    }
    let idx = *cursor % 2;
    *cursor = idx ^ 1;
    slots[idx] = Some((key, build()));
    &slots[idx].as_ref().unwrap().1
}

fn buffer(device: &wgpu::Device, size: u64) -> wgpu::Buffer {
    device.create_buffer(&wgpu::BufferDescriptor {
        label: Some(LABEL),
        size,
        usage: wgpu::BufferUsages::STORAGE
            | wgpu::BufferUsages::COPY_SRC
            | wgpu::BufferUsages::COPY_DST,
        mapped_at_creation: false,
    })
}

fn uniform_buffer(device: &wgpu::Device, size: u64) -> wgpu::Buffer {
    device.create_buffer(&wgpu::BufferDescriptor {
        label: Some(LABEL),
        size,
        usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
        mapped_at_creation: false,
    })
}

#[cfg(test)]
mod tests {
    #[test]
    fn interactive_motion_radius_matches_display_schedule_contract() {
        let schedule: serde_json::Value = serde_json::from_str(include_str!(
            "../../../../tests/fixtures/display-schedule.json"
        ))
        .unwrap();
        assert_eq!(
            u64::from(super::MOTION_RADIUS),
            schedule["temporalContract"]["interactiveMotionRadius"]
                .as_u64()
                .unwrap()
        );
    }
}
