//! Independent first-surface and viewport frame producer. Optical branch
//! records remain unverified.
use super::strips::FrameStrips;
use super::*;
use crate::api::RenderWindow;
use crate::gpu_schedule::{TEMPORAL_BEAUTY, WorkloadKind};
use crate::sampling_batch::dispatch::{Raster, Trace};
use crate::{CachedPipeline, GpuScene, Result, compile_pipeline, layout, storage_layout};
use std::sync::Arc;

#[path = "bindings.rs"]
mod bindings;
use bindings::FrameBindings;

pub use crate::layout::FramePixelRecord;

/// Immutable scene bindings captured before releasing the context registry.
pub(crate) struct ProducerScene {
    pub scene_id: u64,
    pub recovering: bool,
    pub continuation: Option<crate::continuation::Queue>,
    pub can_queue: bool,
    /// Completed main sums, consumed by viewport resolve before the next scene write.
    pub beauty: Option<crate::api::DenoiseBuffers>,
    pub gpu: crate::GpuDevice,
    pub scene: crate::Scene,
    pub hwrt_shader: bool,
    pub checked: bool,
    pub hardware: bool,
    pub scene_layout: wgpu::BindGroupLayout,
    pub groups: Vec<wgpu::BindGroup>,
    pub buffers: std::collections::HashMap<usize, wgpu::Buffer>,
}
impl ProducerScene {
    pub fn snapshot(scene: &GpuScene) -> Self {
        Self {
            scene_id: scene.id,
            recovering: false,
            beauty: None,
            continuation: None,
            can_queue: crate::continuation::supports_queue(scene, 0),
            gpu: scene.gpu.clone(),
            scene: scene.scene.clone(),
            hwrt_shader: scene.hwrt_shader,
            checked: scene.checked,
            hardware: scene.hardware.is_some(),
            scene_layout: scene.layouts[layout::group::SCENE].clone(),
            groups: scene.groups[..2].to_vec(),
            buffers: std::collections::HashMap::from([(
                layout::resource::LIGHT_UNIFORM,
                scene.buffers[&layout::resource::LIGHT_UNIFORM].clone(),
            )]),
        }
    }
}
/// Viewport capture appends material and receiver records after the ordinary
/// albedo and normal planes, using the same layout as the WebGPU integrator.
pub(crate) fn guide_bytes(size: [u32; 2], viewport: bool) -> u64 {
    let plane = size[0] as u64 * size[1] as u64 * 16;
    if viewport {
        super::viewport::Capture::output_size(plane)
    } else {
        plane
    }
}

pub(crate) struct FrameProducer {
    trace: CachedPipeline,
    resolve: Option<wgpu::ComputePipeline>,
    viewport: Option<super::viewport::Capture>,
    device: DeviceKey,
    checked: bool,
}
impl FrameProducer {
    pub fn new(scene: &GpuScene, source: String) -> Result<Self> {
        Self::new_snapshot(&ProducerScene::snapshot(scene), source, false)
    }
    pub fn new_snapshot(scene: &ProducerScene, source: String, viewport: bool) -> Result<Self> {
        Self::with_outputs(scene, source, viewport, !viewport)
    }

    pub(super) fn with_outputs(
        scene: &ProducerScene,
        source: String,
        viewport: bool,
        records: bool,
    ) -> Result<Self> {
        let mut description = scene.scene.clone();
        use layout::frame_input_binding as binding;
        let output = &mut description.bind_groups[layout::group::OUTPUT].layout;
        if records {
            let correspondence = wgpu::BindGroupLayoutEntry {
                binding: binding::CORRESPONDENCE as u32,
                visibility: wgpu::ShaderStages::COMPUTE,
                ty: wgpu::BindingType::Buffer {
                    ty: wgpu::BufferBindingType::Uniform,
                    has_dynamic_offset: false,
                    min_binding_size: None,
                },
                count: None,
            };
            output.extend([
                storage_layout(binding::PIXELS as u32, false),
                storage_layout(binding::BACKGROUND_MOTION as u32, false),
                correspondence,
            ]);
        }
        let mode = scene.continuation.as_ref().map_or(0, |q| q.mode());
        crate::continuation::extend(&mut description, mode);
        let checked = scene.checked && !records;
        let (trace, _) = compile_pipeline(
            &scene.gpu,
            &description,
            source,
            scene.hardware,
            checked,
            false,
            mode,
        )?;
        let resolve = if records {
            let scope = scene
                .gpu
                .device
                .push_error_scope(wgpu::ErrorFilter::Validation);
            let shader = scene
                .gpu
                .device
                .create_shader_module(wgpu::ShaderModuleDescriptor {
                    label: Some("MuTracer first-surface frame resolve"),
                    source: wgpu::ShaderSource::Wgsl(
                        crate::postprocess::sources()?.frame_resolve.as_str().into(),
                    ),
                });
            let resolve =
                scene
                    .gpu
                    .device
                    .create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
                        label: Some("MuTracer first-surface frame resolve"),
                        layout: None,
                        module: &shader,
                        entry_point: Some("main"),
                        compilation_options: Default::default(),
                        cache: None,
                    });
            if let Some(error) = pollster::block_on(scope.pop()) {
                return Err(error.to_string().into());
            }
            Some(resolve)
        } else {
            None
        };
        let viewport = viewport
            .then(|| super::viewport::Capture::new(scene, &trace, records))
            .transpose()?;
        Ok(Self {
            trace,
            resolve,
            viewport,
            device: scene.gpu.frame_device,
            checked,
        })
    }
    /// The scene is borrowed only until its producer is submitted. Subsequent
    /// scene writes queue behind it; the returned frame owns its separate outputs.
    /// No previous progressive accumulation is sampled or reset here.
    pub fn produce(
        &self,
        scene: &GpuScene,
        history: &mut GpuFrameHistory,
        metadata: FrameMetadata,
        geometry: GeometrySnapshot,
        camera: &[u8],
        trace: &[u8],
    ) -> Result<(Arc<GpuFrame>, ProducerDependency)> {
        self.produce_snapshot(
            &mut ProducerScene::snapshot(scene),
            history,
            metadata,
            geometry,
            camera,
            trace,
            None,
            1,
        )
        .map(|(frame, dependency, _)| (frame, dependency))
    }
    pub fn produce_snapshot(
        &self,
        scene: &mut ProducerScene,
        history: &mut GpuFrameHistory,
        mut metadata: FrameMetadata,
        geometry: GeometrySnapshot,
        camera: &[u8],
        trace: &[u8],
        window: Option<RenderWindow>,
        aov_samples: u32,
    ) -> Result<(Arc<GpuFrame>, ProducerDependency, Dispatch)> {
        metadata.validate()?;
        if self.viewport.is_none() && metadata.sample_count != 1 {
            return Err("First-surface frame inputs require exactly one sample".into());
        }
        scene.gpu.loss.check()?;
        if self.device != scene.gpu.frame_device
            || camera.len() != if window.is_some() { 160 } else { 144 }
            || !crate::scene::valid_trace_size(trace.len())
        {
            return Err("Frame producer device/camera/trace mismatch".into());
        }
        let mut packed = [0f32; 40];
        bytemuck::cast_slice_mut(&mut packed)[..camera.len()].copy_from_slice(camera);
        if packed[32] != metadata.camera.aperture_radius {
            return Err("Frame camera metadata does not match the actual aperture".into());
        }
        // The OIDN viewport passes use the same lens-sampled color and material
        // inputs and pinhole center reprojection as WebGPU. The separate
        // first-surface correspondence contract still requires a pinhole lens.
        if self.viewport.is_none() && packed[32] != 0.0 {
            return Err(
                "Frame producer requires a pinhole camera for first-surface correspondence".into(),
            );
        }
        let size = metadata.input_extent;
        let mut actual_inverse = glam::Mat4::from_cols_slice(&packed[..16]);
        let mut raster_size = size;
        if let Some(window) = window {
            if window.size != size || packed[36..40] != window.raster.map(|n| n as f32) {
                return Err("Frame camera raster does not match the input window".into());
            }
            actual_inverse *= window.local_to_full_clip();
            raster_size = [window.raster[2], window.raster[3]];
        }
        let expected_inverse = glam::Mat4::from_cols_array(&metadata.camera.view_inverse)
            * glam::Mat4::from_cols_array(&metadata.camera.projection_inverse);
        for (actual, expected) in actual_inverse
            .to_cols_array()
            .into_iter()
            .zip(expected_inverse.to_cols_array())
            .chain(
                packed[16..32]
                    .iter()
                    .copied()
                    .zip(metadata.camera.view_inverse),
            )
        {
            if !actual.is_finite() || (actual - expected).abs() > 2e-5 * expected.abs().max(1.) {
                return Err("Frame camera metadata does not match the actual primary ray".into());
            }
        }
        metadata.capabilities.noisy_color = Support::Ready;
        metadata.capabilities.normal_roughness = Support::Ready;
        metadata.capabilities.linear_depth = Support::Ready;
        metadata.capabilities.diffuse_albedo = Support::Ready;
        metadata.capabilities.specular_albedo = Support::Ready;
        // These guides have per-pixel validity. Their presence never promotes
        // missing motion/path data into a declaration of complete RR inputs.
        metadata.capabilities.camera_motion = Support::Ready;
        metadata.capabilities.rigid_motion = if geometry.aov.is_none() {
            Support::Unverified
        } else {
            Support::Ready
        };
        metadata.capabilities.deformation_motion = Support::Unverified;
        metadata.capabilities.specular_distance = Support::Unverified;
        metadata.capabilities.glass = GlassCapabilities::default();
        let gpu = &scene.gpu;
        let pixels = size[0] as u64 * size[1] as u64;
        // Only built-in viewport filtering can consume these records. Other
        // consumers still require the full independent first-surface contract.
        let paired = scene.beauty.as_ref().filter(|b| {
            self.viewport.is_some()
                && b.normal.size() == guide_bytes(size, true)
                && b.albedo.size() == guide_bytes(size, true)
        });
        let records = paired.is_none() && self.resolve.is_some();
        if records
            && pixels * size_of::<FramePixelRecord>() as u64
                > gpu.device.limits().max_storage_buffer_binding_size as u64
        {
            return Err("Frame records exceed device storage limits".into());
        }
        metadata.capabilities.first_surface = if !records {
            Support::Unverified
        } else {
            Support::Ready
        };
        let mut resources = GpuFrameResources::allocate(
            gpu,
            size,
            if !records {
                &[
                    Guide::NoisyColor,
                    Guide::NormalRoughness,
                    Guide::LinearDepth,
                    Guide::DiffuseAlbedo,
                    Guide::SpecularAlbedo,
                    Guide::ViewportMotion,
                ]
            } else {
                &[
                    Guide::NoisyColor,
                    Guide::NormalRoughness,
                    Guide::LinearDepth,
                    Guide::Validity,
                    Guide::DiffuseAlbedo,
                    Guide::SpecularAlbedo,
                    Guide::Motion,
                    Guide::ViewportMotion,
                ]
            },
            0,
            0,
        )?;
        let display = crate::display::Metadata::from_trace(trace);
        let mut trace = trace.to_vec();
        let viewport = self.viewport.is_some();
        let flags =
            u32::from_le_bytes(trace[layout::ray_uniform::SCENE_FEATURE_FLAGS..][..4].try_into()?);
        let mut word =
            |at: usize, value: u32| trace[at..at + 4].copy_from_slice(&value.to_le_bytes());
        use layout::ray_uniform as u;
        word(u::OUTPUT_SIZE, (size[0] as f32).to_bits());
        word(u::OUTPUT_SIZE + 4, (size[1] as f32).to_bits());
        word(u::SAMPLE_COUNT, 0f32.to_bits());
        word(u::SAMPLE_SEQUENCE_OFFSET, metadata.sample_index);
        word(u::SEQUENCE_SEED, metadata.seed);
        // Rays normalize full-raster coordinates. One local pixel has the same pitch.
        word(
            u::JITTER,
            (metadata.jitter_pixels[0] / raster_size[0] as f32).to_bits(),
        );
        word(
            u::JITTER + 4,
            (-metadata.jitter_pixels[1] / raster_size[1] as f32).to_bits(),
        );
        for (i, value) in [1f32, 1.0, 0.0, 0.0].iter().enumerate() {
            word(u::SCALE_OFFSET + i * 4, value.to_bits());
        }
        word(u::ADAPTIVE_SAMPLING, 0);
        if viewport {
            word(
                u::REFLECTED_METAL_GUIDES,
                layout::viewport::GUIDE_RULE as u32,
            );
            if scene.beauty.is_none() {
                let mut preview = layout::viewport::JITTER_BIT as u32;
                if metadata.sample_count == 1 {
                    preview |= layout::viewport::SINGLE_SAMPLE_BIT as u32;
                }
                word(u::SCENE_FEATURE_FLAGS, flags | preview);
            }
            word(u::VARIANCE_MOMENTS, 0);
        }
        let probe = crate::probe::Probe::new(gpu, self.checked && paired.is_none())?;
        let bindings = FrameBindings {
            probe: probe.as_ref(),
            gpu,
            trace: &self.trace,
            queue: &scene.continuation,
        };
        let camera_bytes = camera;
        let camera = bindings.uniform("Frame immutable camera", camera);
        let trace_bytes = trace;
        let trace = bindings.uniform("Frame immutable trace parameters", &trace_bytes);
        let frame_group = bindings.bind(
            layout::group::FRAME,
            &[
                &camera,
                &trace,
                &scene.buffers[&layout::resource::LIGHT_UNIFORM],
            ],
        );
        let stable = geometry.aov.is_some();
        let previous_frame = history.previous_snapshot().cloned();
        let previous = previous_frame.as_ref().filter(|previous| {
            history.projection_compatible(&previous.metadata.camera, &metadata.camera)
                && previous.metadata.input_extent == size
                && (stable
                    || (previous.metadata.scene_revision == metadata.scene_revision
                        && Arc::ptr_eq(&previous.geometry.publication, &geometry.publication)))
        });
        let correspondence = history.correspondence_buffer(
            gpu,
            &geometry,
            &metadata,
            previous.map(AsRef::as_ref),
            self.viewport.is_some(),
        )?;
        let raster = Raster::new(size, layout::continuation::EDGE as u32)
            .with_trace(&self.trace.pipeline, scene.continuation.as_ref());
        let mut tile_uniforms = Vec::new();
        // Both grids address the same raster. Share immutable uniforms whenever
        // their starting rows coincide, including the full-frame fast path.
        let mut groups = std::collections::HashMap::new();
        let mut group_for_row = |y| {
            if y == 0 {
                return frame_group.clone();
            }
            groups
                .entry(y)
                .or_insert_with(|| {
                    bindings.tile_group(
                        y,
                        &trace_bytes,
                        &camera,
                        &scene.buffers[&layout::resource::LIGHT_UNIFORM],
                        &mut tile_uniforms,
                    )
                })
                .clone()
        };
        let mut strips = FrameStrips::new(scene, raster, viewport, &mut group_for_row);
        // independent_sums expects the two uniforms before the trace outputs.
        resources.producer_buffers.extend([camera.clone(), trace]);
        let mut commands = Vec::new();
        let mut resolve = gpu
            .device
            .create_command_encoder(&wgpu::CommandEncoderDescriptor {
                label: Some("MuTracer temporal guide resolve"),
            });
        let mut aborted = false;
        if paired.is_none() {
            aborted = self.encode_independent(
                scene,
                &mut resources,
                &metadata,
                previous.filter(|p| p.resources.pixel_records.is_some()),
                stable,
                correspondence.clone(),
                &mut strips,
                &mut commands,
                &mut resolve,
                &bindings,
            );
            // Retire strips before lazy initialization of downstream textures.
            aborted = aborted || strips.drain();
        }
        let retry_probe = !aborted && strips.retry_probe(probe.as_ref(), &mut commands)?;
        if !retry_probe
            && !aborted
            && let Some(queue) = &scene.continuation
            && let Some(packet) = queue.frame_retry(gpu)?
        {
            // Nothing has been published. Replay this input with the same
            // jitter and sample index, before the AOV pass and history.prepare.
            scene.continuation = None;
            let producer = Self::new_snapshot(
                scene,
                packet.shader.ok_or("Missing inline frame shader")?,
                true,
            )?;
            return producer.produce_snapshot(
                scene,
                history,
                metadata,
                geometry,
                &packet.camera,
                &packet.trace,
                window,
                aov_samples,
            );
        }
        if retry_probe
            || (!aborted
                && scene
                    .continuation
                    .as_ref()
                    .is_some_and(|q| q.take_wave_retry()))
        {
            scene.recovering |= retry_probe;
            if let Some(queue) = &mut scene.continuation {
                if retry_probe {
                    queue.discard_material(gpu)?;
                }
                queue.plan_material(false);
            }
            return self.produce_snapshot(
                scene,
                history,
                metadata,
                geometry,
                camera_bytes,
                &trace_bytes,
                window,
                aov_samples,
            );
        }
        let viewport_buffers = if aborted {
            commands.clear();
            Vec::new()
        } else if let Some(viewport) = self.viewport.as_ref() {
            let guides = match paired {
                Some(sums) => [&sums.color, &sums.normal, &sums.albedo],
                None => resources.independent_sums(),
            };
            viewport.encode(
                gpu,
                resolve,
                &mut commands,
                [&scene.groups[0], &scene.groups[1]],
                &mut strips,
                guides,
                scene.beauty.as_ref(),
                display.flat_background,
                aov_samples,
                correspondence,
                &metadata,
                previous.map(|p| &p.metadata),
                &resources,
            )
        } else {
            commands.push(resolve.finish());
            Vec::new()
        };
        let dispatch = strips.dispatch;
        resources.producer_buffers.extend(viewport_buffers);
        resources.producer_buffers.extend(tile_uniforms);
        resources.gpu_bytes += resources
            .producer_buffers
            .iter()
            .map(|b| b.size())
            .sum::<u64>()
            + resources.stable_ids.as_ref().map_or(0, wgpu::Buffer::size);
        let frame = history.prepare(metadata, geometry, resources)?;
        let dependency = ProducerDependency::Commands {
            frame: frame.clone(),
            commands,
        }
        .submit_producer(gpu);
        let dependency = match dependency {
            Ok(dependency) => dependency,
            Err(error) => {
                history.reject(frame.key())?;
                if gpu.loss.reason().is_some() {
                    history.device_lost();
                }
                return Err(error);
            }
        };
        Ok((frame, dependency, dispatch))
    }

    fn encode_independent(
        &self,
        scene: &ProducerScene,
        resources: &mut GpuFrameResources,
        metadata: &FrameMetadata,
        previous: Option<&Arc<Snapshot<GpuFrameResources>>>,
        stable: bool,
        motion_metadata: wgpu::Buffer,
        strips: &mut FrameStrips,
        commands: &mut Vec<wgpu::CommandBuffer>,
        resolve: &mut wgpu::CommandEncoder,
        bindings: &FrameBindings,
    ) -> bool {
        let gpu = &scene.gpu;
        let viewport = self.viewport.is_some();
        let size = metadata.input_extent;
        let pixels = size[0] as u64 * size[1] as u64;
        let allocate = |size| {
            gpu.device.create_buffer(&wgpu::BufferDescriptor {
                label: Some("Frame independent trace output"),
                size,
                usage: wgpu::BufferUsages::STORAGE
                    | wgpu::BufferUsages::COPY_SRC
                    | wgpu::BufferUsages::COPY_DST,
                mapped_at_creation: false,
            })
        };
        let guide_bytes = guide_bytes(size, viewport);
        let outputs = [
            allocate(pixels * 16),
            allocate(guide_bytes),
            allocate(guide_bytes),
            allocate(pixels * 48),
        ];
        let Some(pipeline) = &self.resolve else {
            let group = bindings.bind(layout::group::OUTPUT, &outputs.each_ref());
            let aborted = self.encode_sweeps(
                scene,
                &group,
                strips,
                metadata.sample_count,
                commands,
                resolve,
            );
            resources.producer_buffers.extend(outputs);
            return aborted;
        };
        let records = allocate(pixels * size_of::<FramePixelRecord>() as u64);
        let stable_ids = allocate(pixels * 16);
        let empty_ids = allocate(16);
        let previous_ids = previous
            .and_then(|p| p.resources.stable_ids.as_ref())
            .unwrap_or(&empty_ids);
        let view_projection = |camera: &CameraSnapshot| {
            (glam::Mat4::from_cols_array(&camera.projection)
                * glam::Mat4::from_cols_array(&camera.view))
            .to_cols_array()
        };
        let current_matrix = view_projection(&metadata.camera);
        let previous_camera = previous.map_or(&metadata.camera, |p| &p.metadata.camera);
        let previous_matrix = view_projection(previous_camera);
        let inverse_view = previous_camera.view_inverse;
        let previous_forward = -glam::Vec3::from_slice(&inverse_view[8..11]).normalize();
        let previous_jitter = previous.map_or([0.; 2], |p| p.metadata.jitter_pixels);
        let resolve_values: Vec<f32> = current_matrix
            .into_iter()
            .chain(previous_matrix)
            .chain([inverse_view[12], inverse_view[13], inverse_view[14], 0.])
            .chain([
                previous_forward.x,
                previous_forward.y,
                previous_forward.z,
                0.,
            ])
            .chain([previous_jitter[0], previous_jitter[1], 0., 0.])
            .collect();
        let mut resolve_parameters = bytemuck::cast_slice(&resolve_values).to_vec();
        resolve_parameters.extend_from_slice(bytemuck::cast_slice(&[
            u32::from(previous.is_some()),
            u32::from(stable),
            u32::from(viewport),
            0,
        ]));
        let resolve_parameters =
            bindings.uniform("Frame correspondence parameters", &resolve_parameters);
        // The trace writes background motion into the fresh, zeroed ID buffer.
        // Resolve consumes it before publishing the stable IDs in the same slots.
        let mut trace_outputs: Vec<_> = outputs.iter().collect();
        trace_outputs.extend([&records, &stable_ids, &resolve_parameters]);
        let output_group = bindings.bind(layout::group::OUTPUT, &trace_outputs);
        let aborted = self.encode_sweeps(
            scene,
            &output_group,
            strips,
            metadata.sample_count,
            commands,
            resolve,
        );
        if aborted {
            resources.producer_buffers.extend(outputs);
            resources.producer_buffers.push(records);
            resources.producer_buffers.push(resolve_parameters);
            resources.producer_buffers.push(motion_metadata);
            resources.producer_buffers.push(empty_ids);
            resources.stable_ids = Some(stable_ids);
            return true;
        }
        let previous_pixels = previous
            .and_then(|p| p.resources.pixel_records.as_ref())
            .unwrap_or(&records);
        let mut resolve_entries = vec![wgpu::BindGroupEntry {
            binding: 0,
            resource: records.as_entire_binding(),
        }];
        for (i, kind) in [
            Guide::NoisyColor,
            Guide::NormalRoughness,
            Guide::LinearDepth,
            Guide::Validity,
            Guide::DiffuseAlbedo,
            Guide::SpecularAlbedo,
            Guide::Motion,
        ]
        .iter()
        .enumerate()
        {
            resolve_entries.push(wgpu::BindGroupEntry {
                binding: i as u32 + 1,
                resource: wgpu::BindingResource::TextureView(&resources.guide(*kind).unwrap().view),
            });
        }
        resolve_entries.push(wgpu::BindGroupEntry {
            binding: 8,
            resource: resolve_parameters.as_entire_binding(),
        });
        resolve_entries.push(wgpu::BindGroupEntry {
            binding: 9,
            resource: previous_pixels.as_entire_binding(),
        });
        for (binding, buffer) in [
            (10, &motion_metadata),
            (11, previous_ids),
            (12, &stable_ids),
        ] {
            resolve_entries.push(wgpu::BindGroupEntry {
                binding,
                resource: buffer.as_entire_binding(),
            });
        }
        resolve_entries.push(wgpu::BindGroupEntry {
            binding: 13,
            resource: wgpu::BindingResource::TextureView(
                &resources.guide(Guide::ViewportMotion).unwrap().view,
            ),
        });
        let resolve_group = gpu.device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: None,
            layout: &pipeline.get_bind_group_layout(0),
            entries: &resolve_entries,
        });
        {
            let mut pass =
                crate::profiling::viewer::pass(resolve, crate::profiling::viewer::Stage::Guides);
            pass.set_pipeline(pipeline);
            pass.set_bind_group(0, &resolve_group, &[]);
            pass.dispatch_workgroups(size[0].div_ceil(8), size[1].div_ceil(8), 1);
        }
        resources.pixel_records = Some(records.clone());
        resources.producer_buffers.extend(outputs);
        resources.producer_buffers.push(records);
        resources.producer_buffers.push(resolve_parameters);
        resources.producer_buffers.push(motion_metadata);
        resources.producer_buffers.push(empty_ids);
        resources.stable_ids = Some(stable_ids);
        false
    }
    fn encode_sweeps(
        &self,
        scene: &ProducerScene,
        output_group: &wgpu::BindGroup,
        strips: &mut FrameStrips,
        samples: u32,
        commands: &mut Vec<wgpu::CommandBuffer>,
        resolve: &mut wgpu::CommandEncoder,
    ) -> bool {
        let gpu = &scene.gpu;
        strips.material_query = crate::aov::queue::MaterialQuery::new(
            scene.continuation.as_ref(),
            &self.trace.pipeline,
            output_group,
        );
        let trace = Trace {
            pipeline: &self.trace.pipeline,
            scene: &scene.groups[0],
            textures: &scene.groups[1],
            output: output_group,
            queue: scene.continuation.as_ref(),
        };
        // Complete each sweep before queuing the next one. All pixels use their
        // full-raster coordinates and the same sample sequence and accumulation.
        // On Metal, bounded dispatches and paced submits avoid queue saturation.
        for _ in 0..samples {
            if strips.sweep(
                WorkloadKind::Beauty,
                |group, grid| {
                    let mut encoder =
                        gpu.device
                            .create_command_encoder(&wgpu::CommandEncoderDescriptor {
                                label: Some(TEMPORAL_BEAUTY),
                            });
                    let mut readbacks = crate::continuation::MaterialReadbacks::new(trace.queue, 1);
                    if let crate::RayPipeline::Fragment(pipeline) = trace.pipeline {
                        crate::profiling::viewer::record(
                            crate::profiling::viewer::Stage::Trace,
                            |writes| {
                                pipeline.trace(
                                    &mut encoder,
                                    trace.groups(group),
                                    grid.extent,
                                    TEMPORAL_BEAUTY,
                                    writes,
                                    &mut readbacks,
                                );
                            },
                        );
                    } else {
                        let mut pass = crate::profiling::viewer::named_pass(
                            &mut encoder,
                            crate::profiling::viewer::Stage::Trace,
                            Some(TEMPORAL_BEAUTY),
                        );
                        trace.encode(&mut pass, grid, std::slice::from_ref(group));
                        drop(pass);
                        readbacks.capture(&gpu.device, &mut encoder, 1, grid.extent);
                    }
                    Some(encoder.finish())
                },
                commands,
            ) {
                return true;
            }
            // Non-streaming devices must submit before frame_retry waits on the receipt.
            if !commands.is_empty()
                && (samples > 1
                    || trace
                        .queue
                        .is_some_and(|q| q.mode() == layout::continuation::MATERIAL))
            {
                gpu.queue.submit(std::mem::take(commands));
            }
        }
        if let Some(queue) = &scene.continuation {
            queue.readback(resolve);
        }
        false
    }
}
