//! Independent primary-surface passes; all allocations belong to one render.
#[path = "frame_counters.rs"]
pub(crate) mod counters;
#[path = "aov_metadata.rs"]
pub(crate) mod metadata;
#[path = "aov_pipelines.rs"]
mod pipelines;
#[path = "aov_resolve.rs"]
mod resolve;
use crate::*;
pub(crate) use metadata::reproject_metadata;
use pipelines::{create_pipelines, display_source};
pub(crate) use resolve::read_denoise_aov;
use wgpu::util::DeviceExt;

/// AOV pipelines of one compiled path tracer source.
pub(crate) type PipelineCache = Arc<Mutex<PipelineState>>;
pub(crate) struct PipelineState {
    source: Arc<str>,
    default: [Option<Arc<Pipelines>>; 2],
    /// Display-resolution variants, indexed by compact storage.
    display: [DisplayPipelines; 4],
    display_shader: Arc<std::sync::OnceLock<std::result::Result<wgpu::ShaderModule, String>>>,
}
/// Display-resolution pipelines compile a second copy of the path tracer, which
/// can take a second on a cold driver cache, so they build on a worker thread.
enum DisplayPipelines {
    Idle,
    Compiling(std::sync::mpsc::Receiver<std::result::Result<Arc<Pipelines>, String>>),
    Ready(Arc<Pipelines>),
    Failed(String),
}
pub(crate) fn pipeline_cache(source: &str) -> PipelineCache {
    Arc::new(Mutex::new(PipelineState {
        source: source.into(),
        default: [None, None],
        display: std::array::from_fn(|_| DisplayPipelines::Idle),
        display_shader: Default::default(),
    }))
}
/// Held by tests to keep display pipelines compiling.
#[cfg(test)]
pub(crate) static DISPLAY_COMPILE_GATE: std::sync::RwLock<()> = std::sync::RwLock::new(());
pub(crate) struct Pipelines {
    pub(super) layout: wgpu::BindGroupLayout,
    pub(super) trace: wgpu::ComputePipeline,
    pub(super) center: wgpu::ComputePipeline,
}
/// AOV kinds that compact display storage holds: depth, diffuse and specular reflectance.
pub(crate) const COMPACT_MASK: u32 = 1 | 8 | 16;
/// Stride of compact display accumulation: float depth and hit count, and
/// two half-packed reflectance vectors.
const COMPACT_BYTES: u64 = 24;
static BORROW_REVISION: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
/// Size, storage and shader variant of one AOV accumulation.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Layout {
    pub size: [u32; 2],
    /// Display-resolution variant (analytic texture reflectance, no transmission).
    pub display: bool,
    /// 24 B/px storage without center outputs; display only.
    pub compact: bool,
    pub primary: bool,
    pub reflections: bool,
}
pub(crate) struct Query {
    pub retried: Option<Arc<std::sync::atomic::AtomicBool>>,
    pipelines: PipelineCache,
    pub(crate) gpu: GpuDevice,
    shader: wgpu::ShaderModule,
    layouts: Vec<wgpu::BindGroupLayout>,
    groups: Vec<wgpu::BindGroup>,
    retained: scene::PreparedState,
    size: [u32; 2],
}
impl Query {
    pub(crate) fn snapshot(scene: &GpuScene, target: &Target) -> Result<Self> {
        Ok(Self {
            retried: target.probe.as_ref().map(|p| p.retried.clone()),
            pipelines: target.aov_pipelines.clone(),
            gpu: scene.gpu.clone(),
            shader: target.aov_shader.clone(),
            layouts: (0..3)
                .map(|i| {
                    target
                        .pipeline
                        .as_ref()
                        .unwrap_or(&scene.pipeline)
                        .get_bind_group_layout(i)
                })
                .collect(),
            groups: vec![
                scene.groups[0].clone(),
                target
                    .caustics
                    .as_ref()
                    .map(|c| c.textures.clone())
                    .unwrap_or_else(|| scene.groups[1].clone()),
                target.groups[0].clone(),
            ],
            retained: scene
                .retained
                .clone()
                .ok_or("AOV requires a retained scene")?,
            size: [target.width, target.height],
        })
    }
    #[cfg(test)]
    pub(crate) fn metadata(
        &self,
        camera: &[u8],
        size: [u32; 2],
        motion: bool,
        window: Option<crate::api::RenderWindow>,
    ) -> Result<Vec<u32>> {
        self.metadata_for(camera, size, motion, window, Default::default())?
            .into_full_words()
    }
    pub(crate) fn metadata_for(
        &self,
        camera: &[u8],
        size: [u32; 2],
        motion: bool,
        window: Option<crate::api::RenderWindow>,
        known: metadata::Known,
    ) -> Result<metadata::Packet> {
        self.retained
            .aov_metadata_for(camera, size, motion, window, known)
    }
    pub(crate) fn size(&self) -> [u32; 2] {
        self.size
    }
    /// The pipelines of a layout, or `None` while display pipelines compile on
    /// a worker; the first call for a display layout starts that compilation.
    pub(crate) fn pipelines(&self, layout: Layout) -> Result<Option<Arc<Pipelines>>> {
        let mut cached = self.pipelines.lock().unwrap_or_else(|e| e.into_inner());
        if !layout.display {
            let index = usize::from(layout.primary);
            if let Some(pipelines) = &cached.default[index] {
                return Ok(Some(pipelines.clone()));
            }
            let pipelines = Arc::new(create_pipelines(
                &self.gpu,
                &self.layouts,
                &self.shader,
                &[
                    ("DEPTH_QUERY_MODE", 1.),
                    ("AOV_PRIMARY", f64::from(u8::from(layout.primary))),
                ],
            )?);
            cached.default[index] = Some(pipelines.clone());
            return Ok(Some(pipelines));
        }
        let (source, shader) = (cached.source.clone(), cached.display_shader.clone());
        let slot_index = usize::from(layout.compact) + usize::from(layout.primary) * 2;
        let slot = &mut cached.display[slot_index];
        if let DisplayPipelines::Compiling(receive) = slot {
            *slot = match receive.try_recv() {
                Ok(Ok(pipelines)) => DisplayPipelines::Ready(pipelines),
                Ok(Err(error)) => DisplayPipelines::Failed(error),
                Err(std::sync::mpsc::TryRecvError::Empty) => return Ok(None),
                Err(std::sync::mpsc::TryRecvError::Disconnected) => {
                    DisplayPipelines::Failed("Display AOV compilation stopped".into())
                }
            };
        }
        match slot {
            DisplayPipelines::Ready(pipelines) => return Ok(Some(pipelines.clone())),
            DisplayPipelines::Failed(error) => return Err(error.clone().into()),
            _ => {}
        }
        let (send, receive) = std::sync::mpsc::channel();
        let (gpu, layouts, compact, primary) = (
            self.gpu.clone(),
            self.layouts.clone(),
            layout.compact,
            layout.primary,
        );
        std::thread::Builder::new()
            .name("MuTracer display AOVs".into())
            .spawn(move || {
                #[cfg(test)]
                drop(DISPLAY_COMPILE_GATE.read());
                let result = shader
                    .get_or_init(|| {
                        let source = display_source(&source).map_err(|e| e.to_string())?;
                        // Error scopes belong to this thread.
                        let validation = gpu.device.push_error_scope(wgpu::ErrorFilter::Validation);
                        let module =
                            gpu.device
                                .create_shader_module(wgpu::ShaderModuleDescriptor {
                                    label: Some("MuTracer display AOVs"),
                                    source: wgpu::ShaderSource::Wgsl(source.into()),
                                });
                        match pollster::block_on(validation.pop()) {
                            Some(error) => Err(error.to_string()),
                            None => Ok(module),
                        }
                    })
                    .clone()
                    .and_then(|module| {
                        create_pipelines(
                            &gpu,
                            &layouts,
                            &module,
                            &[
                                ("DEPTH_QUERY_MODE", 1.),
                                ("AOV_DISPLAY", 1.),
                                ("AOV_COMPACT", f64::from(u8::from(compact))),
                                ("AOV_PRIMARY", f64::from(u8::from(primary))),
                            ],
                        )
                        .map(Arc::new)
                        .map_err(|e| e.to_string())
                    });
                let _ = send.send(result);
            })
            .map_err(|e| format!("Display AOV compilation thread: {e}"))?;
        *slot = DisplayPipelines::Compiling(receive);
        Ok(None)
    }
}
struct Borrowed {
    image: wgpu::Texture,
    samples: u32,
    revision: u64,
}

pub(crate) struct Output {
    pub generation: u64,
    pub samples: u32,
    pub mask: u32,
    pub layout: Layout,
    size: [u32; 2],
    gpu: GpuDevice,
    accumulated: wgpu::Buffer,
    center: wgpu::Buffer,
    previous_center: wgpu::Buffer,
    /// What `previous_center` holds once the next frame advances.
    history: Option<metadata::TracedFrame>,
    body: metadata::BodyCache,
    scene: wgpu::Buffer,
    params_buffer: wgpu::Buffer,
    params_value: [u32; 4],
    bind_groups: [Option<wgpu::BindGroup>; 2],
    parity: usize,
    pipelines: Arc<Pipelines>,
    resolve: std::sync::OnceLock<wgpu::ComputePipeline>,
    visualizations: HashMap<wgpu::TextureFormat, (wgpu::Texture, wgpu::ComputePipeline)>,
    borrowed: HashMap<u32, Borrowed>,
    borrow_pipelines: HashMap<bool, (wgpu::ComputePipeline, wgpu::RenderPipeline)>,
}
impl Output {
    pub(crate) fn view_projection(&self) -> glam::Mat4 {
        self.body.view_projection()
    }

    /// Generation of the records the next frame's motion points back to.
    pub(crate) fn motion_source(&self) -> Option<u64> {
        self.traced_center().map(|(_, traced)| traced.generation)
    }

    fn traced_center(&self) -> Option<(&wgpu::Buffer, metadata::TracedFrame)> {
        match self.samples {
            0 => Some((&self.previous_center, self.history.clone()?)),
            _ => Some((&self.center, self.body.traced(self.generation))),
        }
    }

    pub(crate) fn body_revision(&self) -> u32 {
        self.body.revision
    }

    /// Full render-resolution records use the shared Web AOV layout.
    pub(crate) fn temporal_records(&self) -> (&wgpu::Buffer, &wgpu::Buffer) {
        debug_assert!(self.layout.primary && !self.layout.compact && !self.layout.display);
        (&self.center, &self.accumulated)
    }

    /// `words` is the camera/identity metadata; compact layouts ignore it.
    #[cfg(test)]
    pub(crate) fn new(
        query: &Query,
        generation: u64,
        words: &[u32],
        previous: Option<&Self>,
        layout: Layout,
    ) -> Result<Self> {
        Self::new_from_packet(
            query,
            generation,
            metadata::Packet::Full {
                body_revision: 0,
                words: Arc::new(words.to_vec()),
            },
            previous,
            layout,
        )
    }

    pub(crate) fn new_from_packet(
        query: &Query,
        generation: u64,
        packet: metadata::Packet,
        previous: Option<&Self>,
        layout: Layout,
    ) -> Result<Self> {
        let device = &query.gpu.device;
        query.gpu.loss.check()?;
        let (body_revision, raw_words) = match packet {
            metadata::Packet::Full {
                body_revision,
                words,
            } => (body_revision, words),
            metadata::Packet::HeaderOnly { .. } => {
                return Err("Full AOV metadata required for new output".into());
            }
        };
        let size = layout.size;
        let pixels = u64::from(size[0]) * u64::from(size[1]);
        let stride = if layout.compact { COMPACT_BYTES } else { 64 };
        let limits = device.limits();
        if pixels * stride > u64::from(limits.max_storage_buffer_binding_size)
            || pixels * stride > limits.max_buffer_size
        {
            return Err(fail(
                Status::InvalidArgument,
                "AOV accumulation exceeds the storage binding size limit",
            ));
        }
        let pipelines = query
            .pipelines(layout)?
            .ok_or("Display AOV pipelines are not ready")?;
        // The optional primary-surface tail changes the buffer length, but the
        // first 32 bytes per pixel still hold the compatible ID/motion history.
        let previous = previous
            .filter(|p| {
                p.layout.size == layout.size
                    && p.layout.display == layout.display
                    && p.layout.compact == layout.compact
                    && !layout.compact
            })
            .and_then(Self::traced_center);
        let center_bytes = if layout.compact {
            32
        } else {
            pixels * 32 * (1 + u64::from(layout.primary) + u64::from(layout.reflections))
        };
        let buffer = |label, size| {
            counters::record_aov_buffer_create();
            device.create_buffer(&wgpu::BufferDescriptor {
                label: Some(label),
                size,
                usage: wgpu::BufferUsages::STORAGE
                    | wgpu::BufferUsages::COPY_SRC
                    | wgpu::BufferUsages::COPY_DST,
                mapped_at_creation: false,
            })
        };
        let current_header = metadata::BodyCache::header_from_slice(&raw_words);
        let (gpu_state, words) = if layout.compact {
            (metadata::GpuBodyState::Unreprojected, (*raw_words).clone())
        } else if let Some((_, prev)) = &previous {
            (
                metadata::GpuBodyState::Custom,
                metadata::reproject_metadata_with_header(
                    &raw_words,
                    Some((&prev.header, prev.raw_words.as_slice())),
                ),
            )
        } else {
            (
                metadata::GpuBodyState::Unreprojected,
                metadata::reproject_metadata_with_header(&raw_words, None),
            )
        };
        let previous_center = buffer("Previous AOV center", center_bytes);
        if let Some((center, _)) = previous {
            let mut encoder = device.create_command_encoder(&Default::default());
            encoder.copy_buffer_to_buffer(center, 0, &previous_center, 0, pixels * 32);
            query.gpu.queue.submit([encoder.finish()]);
            counters::record_aov_submit();
        }
        let bytes: &[u8] = bytemuck::cast_slice(&words);
        counters::record_aov_buffer_create();
        counters::record_aov_upload_bytes(bytes.len() as u64);
        let scene = device.create_buffer_init(&wgpu::util::BufferInitDescriptor {
            label: Some("AOV identities/history"),
            contents: bytes,
            usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_DST,
        });
        counters::record_aov_buffer_create();
        let params_buffer = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("AOV parameters"),
            size: 16,
            usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        Ok(Self {
            generation,
            visualizations: HashMap::new(),
            previous_center,
            history: previous.map(|(_, history)| history),
            body: metadata::BodyCache {
                revision: body_revision,
                current_header,
                raw_words,
                gpu_state,
                gpu_capacity_bytes: bytes.len() as u64,
            },
            samples: 0,
            mask: 0,
            layout,
            size,
            gpu: query.gpu.clone(),
            accumulated: buffer("AOV accumulation", pixels * stride),
            center: buffer("AOV center", center_bytes),
            scene,
            params_buffer,
            params_value: [u32::MAX; 4],
            bind_groups: [None, None],
            parity: 0,
            pipelines,
            resolve: Default::default(),
            borrowed: HashMap::new(),
            borrow_pipelines: HashMap::new(),
        })
    }

    /// Reuses resident accumulation, center/previous ping-pong and static scene
    /// buffers across camera moves and scene edits on the same AOV layout.
    pub(crate) fn advance_in_place(
        &mut self,
        query: &Query,
        generation: u64,
        packet: metadata::Packet,
    ) -> Result<()> {
        debug_assert!(!self.layout.compact);
        query.gpu.loss.check()?;
        let pipelines = query
            .pipelines(self.layout)?
            .ok_or("Display AOV pipelines are not ready")?;
        if !Arc::ptr_eq(&self.pipelines, &pipelines) {
            self.pipelines = pipelines;
            self.bind_groups = [None, None];
        }
        if self.samples > 0 {
            std::mem::swap(&mut self.center, &mut self.previous_center);
            self.parity ^= 1;
            self.history = Some(self.body.traced(self.generation));
        }
        match packet {
            metadata::Packet::HeaderOnly {
                body_revision,
                header,
            } if body_revision != 0 && body_revision == self.body.revision => {
                self.upload_against_history(body_revision, header, None);
            }
            metadata::Packet::Full {
                body_revision,
                words,
            } => {
                let header = metadata::BodyCache::header_from_slice(&words);
                self.upload_against_history(body_revision, header, Some(words));
            }
            metadata::Packet::HeaderOnly { .. } => {
                return Err("AOV body revision mismatch on compact packet".into());
            }
        }
        self.generation = generation;
        self.samples = 0;
        self.mask = 0;
        for borrowed in self.borrowed.values_mut() {
            borrowed.samples = u32::MAX;
        }
        Ok(())
    }

    /// Uploads `header` (and `words` when the body changed) with motion
    /// relative to the last traced center records.
    fn upload_against_history(
        &mut self,
        revision: u32,
        header: [u32; metadata::HEADER_WORDS],
        words: Option<Arc<Vec<u32>>>,
    ) {
        let history = self.history.clone();
        if revision != 0
            && revision == self.body.revision
            && history.as_ref().is_none_or(|h| h.revision == revision)
        {
            return self.upload_stationary_update(&header, history.as_ref().map(|h| &h.header));
        }
        let words = words.unwrap_or_else(|| {
            let mut words = (*self.body.raw_words).clone();
            words[..metadata::HEADER_WORDS].copy_from_slice(&header);
            Arc::new(words)
        });
        let previous = history
            .as_ref()
            .map(|h| (&h.header, h.raw_words.as_slice()));
        self.upload_scene_words(&metadata::reproject_metadata_with_header(&words, previous));
        self.body.revision = revision;
        self.body.current_header = header;
        self.body.raw_words = words;
        self.body.gpu_state = if history.is_some() {
            metadata::GpuBodyState::Custom
        } else {
            metadata::GpuBodyState::Unreprojected
        };
    }

    fn upload_stationary_update(
        &mut self,
        next_header: &[u32; metadata::HEADER_WORDS],
        previous: Option<&[u32; metadata::HEADER_WORDS]>,
    ) {
        let has_previous = previous.is_some();
        let header = if let Some(previous) = previous {
            metadata::reprojected_header(next_header, previous)
        } else {
            let mut header = *next_header;
            header[..16].fill(0);
            header[44..52].fill(0);
            header
        };
        let header_bytes: &[u8] = bytemuck::cast_slice(&header);
        if has_previous && self.body.gpu_state != metadata::GpuBodyState::StationaryIdentity {
            let instances = metadata::stationary_instance_words(&self.body.raw_words);
            let mut prefix = Vec::with_capacity(metadata::HEADER_WORDS + instances.len());
            prefix.extend_from_slice(&header);
            prefix.extend_from_slice(&instances);
            let bytes: &[u8] = bytemuck::cast_slice(&prefix);
            self.gpu.queue.write_buffer(&self.scene, 0, bytes);
            counters::record_aov_upload_bytes(bytes.len() as u64);
            self.body.gpu_state = metadata::GpuBodyState::StationaryIdentity;
        } else {
            self.gpu.queue.write_buffer(&self.scene, 0, header_bytes);
            counters::record_aov_upload_bytes(header_bytes.len() as u64);
        }
        self.body.current_header = *next_header;
    }

    fn upload_scene_words(&mut self, words: &[u32]) {
        let bytes: &[u8] = bytemuck::cast_slice(words);
        let len = bytes.len() as u64;
        if len <= self.body.gpu_capacity_bytes {
            self.gpu.queue.write_buffer(&self.scene, 0, bytes);
            counters::record_aov_upload_bytes(len);
        } else {
            counters::record_aov_buffer_create();
            counters::record_aov_upload_bytes(len);
            self.scene = self
                .gpu
                .device
                .create_buffer_init(&wgpu::util::BufferInitDescriptor {
                    label: Some("AOV identities/history"),
                    contents: bytes,
                    usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_DST,
                });
            self.body.gpu_capacity_bytes = len;
            self.bind_groups = [None, None];
        }
    }

    pub(crate) fn primary_records(&self) -> &wgpu::Buffer {
        debug_assert!(self.layout.primary);
        &self.center
    }
    /// Shared AOV_COMPACT override of the resolve and display shaders.
    fn constants(&self) -> [(&'static str, f64); 1] {
        [("AOV_COMPACT", f64::from(u8::from(self.layout.compact)))]
    }
    pub(crate) fn read_center_records(&self) -> Result<Vec<u8>> {
        self.gpu
            .queue
            .read_buffer(&self.gpu.device, self.center.slice(..))
    }

    fn prepare_single(&mut self, mask: u32) -> &wgpu::BindGroup {
        let params = [self.size[0], self.size[1], self.samples, mask];
        if self.params_value != params {
            let bytes: &[u8] = bytemuck::cast_slice(&params);
            self.gpu.queue.write_buffer(&self.params_buffer, 0, bytes);
            counters::record_aov_upload_bytes(bytes.len() as u64);
            self.params_value = params;
        }
        let device = &self.gpu.device;
        let layout = &self.pipelines.layout;
        let accumulated = &self.accumulated;
        let center = &self.center;
        let scene = &self.scene;
        let params_buffer = &self.params_buffer;
        let previous_center = &self.previous_center;
        self.bind_groups[self.parity].get_or_insert_with(|| {
            device.create_bind_group(&wgpu::BindGroupDescriptor {
                label: None,
                layout,
                entries: &[
                    (5, accumulated),
                    (6, center),
                    (7, scene),
                    (8, params_buffer),
                    (9, previous_center),
                ]
                .map(|(binding, buffer)| wgpu::BindGroupEntry {
                    binding,
                    resource: buffer.as_entire_binding(),
                }),
            })
        })
    }

    pub(crate) fn schedule_single(
        &mut self,
        query: &Query,
        mask: u32,
        samples: u32,
    ) -> Option<crate::aov_scheduled::ScheduledAov> {
        let center_only = mask & 31 == 0 || mask & (1 << 31) != 0;
        if self.samples != 0 || self.layout.display || (!center_only && samples != 1) {
            return None;
        }
        let need_center = !self.layout.compact;
        let need_trace = !center_only;
        if !need_center && !need_trace {
            return None;
        }
        let outputs = self.prepare_single(mask).clone();
        let workgroups = [self.size[0].div_ceil(8), self.size[1].div_ceil(8)];
        let pass = |pipeline: &wgpu::ComputePipeline| crate::aov_scheduled::ScheduledPass {
            pipeline: pipeline.clone(),
            groups: [
                query.groups[0].clone(),
                query.groups[1].clone(),
                query.groups[2].clone(),
                outputs.clone(),
            ],
            workgroups,
        };
        Some(crate::aov_scheduled::ScheduledAov {
            center: need_center.then(|| pass(&self.pipelines.center)),
            trace: need_trace.then(|| pass(&self.pipelines.trace)),
            samples: if center_only { samples.min(1) } else { 1 },
        })
    }

    pub(crate) fn complete_scheduled(&mut self, mask: u32, samples: u32) {
        for borrowed in self.borrowed.values_mut() {
            borrowed.samples = u32::MAX;
        }
        self.samples = samples;
        self.mask = mask;
    }

    pub(crate) fn render(&mut self, query: &Query, samples: u32, mask: u32) -> Result<()> {
        self.gpu.loss.check()?;
        let device = &self.gpu.device;
        let center_only = mask & 31 == 0 || mask & (1 << 31) != 0;
        let single_sample = center_only || samples <= self.samples + 1;
        let mut encoder = device.create_command_encoder(&wgpu::CommandEncoderDescriptor {
            label: Some("MuTracer AOV trace"),
        });
        let size = self.size;
        let dispatch_with = |encoder: &mut wgpu::CommandEncoder,
                             pipeline: &wgpu::ComputePipeline,
                             outputs: &wgpu::BindGroup| {
            let mut pass =
                crate::profiling::viewer::pass(encoder, crate::profiling::viewer::Stage::Auxiliary);
            pass.set_pipeline(pipeline);
            for (i, group) in query.groups.iter().enumerate() {
                pass.set_bind_group(i as u32, group, &[]);
            }
            pass.set_bind_group(3, outputs, &[]);
            pass.dispatch_workgroups(size[0].div_ceil(8), size[1].div_ceil(8), 1);
        };
        let mut changed = false;
        if single_sample {
            let outputs = self.prepare_single(mask).clone();
            if self.samples == 0 && !self.layout.compact {
                dispatch_with(&mut encoder, &self.pipelines.center, &outputs);
                changed = true;
            }
            if center_only {
                self.samples = samples.min(1);
            } else if self.samples < samples {
                dispatch_with(&mut encoder, &self.pipelines.trace, &outputs);
                self.samples += 1;
                changed = true;
            }
        } else {
            let run = |encoder: &mut wgpu::CommandEncoder,
                       pipeline: &wgpu::ComputePipeline,
                       sample: u32| {
                let words = [self.size[0], self.size[1], sample, mask];
                let parameters: &[u8] = bytemuck::cast_slice(&words);
                counters::record_aov_buffer_create();
                counters::record_aov_upload_bytes(parameters.len() as u64);
                let parameters = device.create_buffer_init(&wgpu::util::BufferInitDescriptor {
                    label: Some("AOV parameters"),
                    contents: parameters,
                    usage: wgpu::BufferUsages::UNIFORM,
                });
                let outputs = device.create_bind_group(&wgpu::BindGroupDescriptor {
                    label: None,
                    layout: &self.pipelines.layout,
                    entries: &[
                        (5, &self.accumulated),
                        (6, &self.center),
                        (7, &self.scene),
                        (8, &parameters),
                        (9, &self.previous_center),
                    ]
                    .map(|(binding, buffer)| wgpu::BindGroupEntry {
                        binding,
                        resource: buffer.as_entire_binding(),
                    }),
                });
                dispatch_with(encoder, pipeline, &outputs);
            };
            if self.samples == 0 && !self.layout.compact {
                run(&mut encoder, &self.pipelines.center, 0);
                changed = true;
            }
            while self.samples < samples {
                run(&mut encoder, &self.pipelines.trace, self.samples);
                self.samples += 1;
                changed = true;
            }
        }
        if changed {
            // Resolve borrowed textures again on their next use.
            for borrowed in self.borrowed.values_mut() {
                borrowed.samples = u32::MAX;
            }
        }
        self.mask = mask;
        self.gpu.queue.submit([encoder.finish()]);
        counters::record_aov_submit();
        Ok(())
    }
    /// Reuses an existing compatible `Output` in place (via compact header-only
    /// metadata and ping-pong buffers) or creates a fresh one when layout changes.
    pub(crate) fn sync(
        slot: &mut Option<Self>,
        query: &Query,
        generation: u64,
        layout: Layout,
        camera: &[u8],
        motion: bool,
        window: Option<crate::api::RenderWindow>,
        scene: u32,
    ) -> Result<()> {
        let reuse = !layout.compact && slot.as_ref().is_some_and(|a| a.layout == layout);
        let body = slot
            .as_ref()
            .filter(|_| reuse)
            .map_or(0, Self::body_revision);
        let known = metadata::Known { body, scene };
        let packet = if layout.compact {
            metadata::Packet::Full {
                body_revision: 0,
                words: Arc::new(vec![0; 64]),
            }
        } else {
            query.metadata_for(camera, layout.size, motion, window, known)?
        };
        if reuse {
            slot.as_mut()
                .unwrap()
                .advance_in_place(query, generation, packet)
        } else {
            *slot = Some(Self::new_from_packet(
                query,
                generation,
                packet,
                slot.as_ref(),
                layout,
            )?);
            Ok(())
        }
    }

    pub(crate) fn settle_motion(&mut self, query: &Query) -> Result<()> {
        if !self.layout.compact {
            if self.samples > 0 {
                std::mem::swap(&mut self.center, &mut self.previous_center);
                self.parity ^= 1;
                self.history = Some(self.body.traced(self.generation));
            }
            let (revision, header) = (self.body.revision, self.body.current_header);
            self.upload_against_history(revision, header, None);
        }
        // Motion is written by the center trace, rather than resolved from
        // metadata at display time. Refresh that record against the stationary
        // history without touching beauty or jittered surface accumulation.
        self.samples = 0;
        self.render(query, 1, self.mask)
    }
}
