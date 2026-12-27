//! Device-scoped caches of compiled compute pipelines.
use super::*;

// Device-local keys compare the full source/layout as well as hashing them, so
// collisions cannot reuse an incompatible shader. Keep retained variants bounded.
#[derive(Clone, Hash, PartialEq, Eq)]
pub(crate) struct PipelineKey {
    pub(crate) source: String,
    pub(crate) entry: String,
    pub(crate) layout: Vec<Vec<wgpu::BindGroupLayoutEntry>>,
    pub(crate) hardware: bool,
}
#[derive(Clone)]
pub(crate) struct CachedPipeline {
    pub(crate) aov_pipelines: aov::PipelineCache,
    pub(crate) _shader: wgpu::ShaderModule,
    pub(crate) layouts: Vec<wgpu::BindGroupLayout>,
    pub(crate) pipeline: wgpu::ComputePipeline,
}
// A caustic target compiles up to eight kernels; keep a few scene variants.
const MAX_CAUSTIC_PIPELINES: usize = 32;
/// Compiled caustic kernels outlive their target. Animation rebuilds the target
/// for every camera or sample-sequence change; the kernels depend only on the
/// shader source and binding layouts.
#[derive(PartialEq, Eq, Hash)]
pub(crate) struct CausticKey {
    source: String,
    entry: &'static str,
    parents: Vec<wgpu::BindGroupLayout>,
    own: Option<Vec<wgpu::BindGroupLayoutEntry>>,
}
#[derive(Clone)]
pub(crate) struct CausticPipeline {
    pub(crate) pipeline: wgpu::ComputePipeline,
    /// The pipeline's last bind group, when it has an explicit layout.
    pub(crate) layout: Option<wgpu::BindGroupLayout>,
}
pub(crate) type CausticCache = Arc<Mutex<HashMap<CausticKey, CausticPipeline>>>;
/// `parents` precede the pass's own group `own`; without `own` the pipeline
/// derives its layout from the shader.
pub(crate) fn caustic_pipeline(
    gpu: &GpuDevice,
    source: &str,
    entry: &'static str,
    parents: &[&wgpu::BindGroupLayout],
    own: Option<&[wgpu::BindGroupLayoutEntry]>,
    label: &str,
) -> CausticPipeline {
    let key = CausticKey {
        source: source.to_owned(),
        entry,
        parents: parents.iter().map(|layout| (*layout).clone()).collect(),
        own: own.map(<[_]>::to_vec),
    };
    let mut cache = gpu.caustic_pipelines.lock().unwrap();
    if let Some(cached) = cache.get(&key) {
        return cached.clone();
    }
    let device = &gpu.device;
    let layout = own.map(|entries| {
        device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some(label),
            entries,
        })
    });
    let full = layout.as_ref().map(|own| {
        let groups: Vec<_> = parents
            .iter()
            .map(|l| Some(*l))
            .chain([Some(own)])
            .collect();
        device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label: Some(label),
            bind_group_layouts: &groups,
            ..Default::default()
        })
    });
    let module = device.create_shader_module(wgpu::ShaderModuleDescriptor {
        label: Some("Shared caustic WGSL"),
        source: wgpu::ShaderSource::Wgsl(source.into()),
    });
    let pipeline = device.create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
        label: Some(label),
        layout: full.as_ref(),
        module: &module,
        entry_point: Some(entry),
        compilation_options: Default::default(),
        cache: gpu.pipeline_cache.as_ref(),
    });
    let cached = CausticPipeline { pipeline, layout };
    if cache.len() >= MAX_CAUSTIC_PIPELINES {
        cache.clear();
    }
    cache.insert(key, cached.clone());
    cached
}

/// Returns the pipeline and whether the device cache already held it.
pub(super) fn compile_pipeline(
    gpu: &GpuDevice,
    scene: &Scene,
    source: String,
    hardware: bool,
    checked: bool,
) -> Result<(CachedPipeline, bool)> {
    let key = PipelineKey::new(scene, source, hardware, checked);
    compile_key(gpu, key)
}

impl PipelineKey {
    fn new(scene: &Scene, source: String, hardware: bool, checked: bool) -> Self {
        Self {
            source,
            entry: if checked {
                probe::ENTRY.into()
            } else {
                scene.entry_point.clone()
            },
            layout: scene.bind_groups.iter().map(|g| g.layout.clone()).collect(),
            hardware,
        }
    }

    fn cached(&self, gpu: &GpuDevice) -> Option<CachedPipeline> {
        let cached = gpu.pipelines.lock().unwrap().get(self).cloned()?;
        gpu.compilation
            .hits
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        Some(cached)
    }
}

// At most one outstanding specialization per target. A completed build only
// supplies the pipeline: publication always uses the latest camera and buffers.
pub(crate) struct PendingPipeline {
    key: PipelineKey,
    task: std::thread::JoinHandle<std::result::Result<CachedPipeline, String>>,
}
impl PendingPipeline {
    pub(crate) fn running(&self) -> bool {
        !self.task.is_finished()
    }

    fn poll(
        gpu: &GpuDevice,
        key: PipelineKey,
        pending: &mut Option<Self>,
    ) -> Result<CachedPipeline> {
        if let Some(previous) = pending.take() {
            if previous.running() {
                *pending = Some(previous);
                return Err(fail(Status::Busy, "Target pipeline is compiling"));
            }
            if previous.key == key {
                return previous
                    .task
                    .join()
                    .map_err(|_| "Target pipeline worker stopped")?
                    .map_err(Into::into);
            }
        }
        if let Some(cached) = key.cached(gpu) {
            return Ok(cached);
        }
        let device = gpu.clone();
        let variant = key.clone();
        let task = std::thread::Builder::new()
            .name("MuTracer target pipeline".into())
            .spawn(move || {
                compile_key(&device, variant)
                    .map(|(pipeline, _)| pipeline)
                    .map_err(|e| e.to_string())
            })?;
        *pending = Some(Self { key, task });
        Err(fail(Status::Busy, "Target pipeline is compiling"))
    }
}

impl GpuScene {
    pub(super) fn target_pipeline(
        &self,
        packet: &mut scene::TargetPacket,
        compact: bool,
        pending: Option<&mut Option<PendingPipeline>>,
    ) -> Result<Option<CachedPipeline>> {
        if compact && (packet.shader.is_none() || packet.caustics.is_some()) {
            return Err("Compact pixel dispatch needs a target shader without caustics".into());
        }
        let Some(mut source) = packet.shader.take() else {
            return Ok(None);
        };
        let mut target_scene = packet
            .caustics
            .as_ref()
            .map(|p| caustics::State::extend_scene(&self.scene, p))
            .unwrap_or_else(|| self.scene.clone());
        let camera_bytes = packet.camera.len() as u64;
        if camera_bytes != 144 {
            let layout = &mut target_scene.bind_groups[layout::group::FRAME].layout;
            let entry = layout
                .iter_mut()
                .find(|entry| entry.binding == layout::frame_binding::CAMERA as u32)
                .ok_or("Missing camera binding")?;
            if let wgpu::BindingType::Buffer {
                min_binding_size, ..
            } = &mut entry.ty
            {
                *min_binding_size = wgpu::BufferSize::new(camera_bytes);
            }
        }
        if compact {
            source = compact_dispatch_shader(&source, layout::continuation::EDGE as u32)?;
            target_scene.bind_groups[layout::group::OUTPUT]
                .layout
                .push(storage_layout(PIXEL_LIST_BINDING, true));
        }
        if packet.capture_reflections {
            target_scene.bind_groups[layout::group::OUTPUT]
                .layout
                .push(storage_layout(REFLECTED_RADIANCE_BINDING, false));
        }
        continuation::extend(&mut target_scene, packet.volume);
        let key = PipelineKey::new(&target_scene, source, self.hardware.is_some(), self.checked);
        match pending {
            Some(slot) => PendingPipeline::poll(&self.gpu, key, slot).map(Some),
            None => compile_key(&self.gpu, key).map(|(pipeline, _)| Some(pipeline)),
        }
    }
}

fn compile_key(gpu: &GpuDevice, key: PipelineKey) -> Result<(CachedPipeline, bool)> {
    #[cfg(test)]
    let injected = key.source.contains("fn mx_eval")
        && FAIL_GRAPH_PIPELINES
            .fetch_update(
                std::sync::atomic::Ordering::SeqCst,
                std::sync::atomic::Ordering::SeqCst,
                |n| n.checked_sub(1),
            )
            .is_ok();
    #[cfg(not(test))]
    let injected = false;
    if !injected && let Some(cached) = key.cached(gpu) {
        return Ok((cached, true));
    }
    // A different worker may have filled this entry while we waited.
    let lock = gpu.compilation.build_lock(&key);
    let _build = lock.lock().unwrap();
    if !injected && let Some(cached) = key.cached(gpu) {
        return Ok((cached, true));
    }
    let _compiling = gpu.compilation.begin();
    #[cfg(test)]
    let invalid_source = injected.then(|| format!("{}\ninvalid_material_graph_shader", key.source));
    #[cfg(test)]
    let source = invalid_source.as_deref().unwrap_or(&key.source);
    #[cfg(not(test))]
    let source = key.source.as_str();
    let compiled = build_pipeline(gpu, &key, source)?;
    let mut cache = gpu.pipelines.lock().unwrap();
    if cache.len() >= 32 {
        cache.clear();
    }
    cache.insert(key, compiled.clone());
    gpu.compilation
        .cached
        .store(cache.len(), std::sync::atomic::Ordering::Release);
    Ok((compiled, false))
}

fn build_pipeline(
    gpu: &GpuDevice,
    key: &PipelineKey,
    shader_source: &str,
) -> Result<CachedPipeline> {
    let device = &gpu.device;
    let layouts: Vec<_> = key
        .layout
        .iter()
        .enumerate()
        .map(|(index, group)| {
            let mut entries: Vec<_> = group.clone();
            if index == layout::group::SCENE && key.hardware {
                entries.extend([
                    wgpu::BindGroupLayoutEntry {
                        binding: layout::hwrt_binding::ACCELERATION as u32,
                        visibility: wgpu::ShaderStages::COMPUTE,
                        ty: wgpu::BindingType::AccelerationStructure {
                            vertex_return: false,
                        },
                        count: None,
                    },
                    wgpu::BindGroupLayoutEntry {
                        binding: layout::hwrt_binding::INDICES as u32,
                        visibility: wgpu::ShaderStages::COMPUTE,
                        ty: wgpu::BindingType::Buffer {
                            ty: wgpu::BufferBindingType::Storage { read_only: true },
                            has_dynamic_offset: false,
                            min_binding_size: None,
                        },
                        count: None,
                    },
                ]);
            }
            if index == layout::group::OUTPUT && key.entry == probe::ENTRY {
                entries.extend(probe::layout_entries());
            }
            device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
                label: Some("MuTracer capture layout"),
                entries: &entries,
            })
        })
        .collect();
    let layout = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
        label: Some("MuTracer capture pipeline layout"),
        bind_group_layouts: &layouts.iter().map(Some).collect::<Vec<_>>(),
        ..Default::default()
    });
    with_error_scopes(
        device,
        || {
            let shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
                label: Some("MuTracer path tracer"),
                source: wgpu::ShaderSource::Wgsl(shader_source.into()),
            });
            let pipeline = device.create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
                label: Some("MuTracer native path tracer"),
                layout: Some(&layout),
                module: &shader,
                entry_point: Some(&key.entry),
                compilation_options: Default::default(),
                cache: gpu.pipeline_cache.as_ref(),
            });
            Ok(CachedPipeline {
                aov_pipelines: aov::pipeline_cache(&key.source),
                pipeline,
                _shader: shader,
                layouts,
            })
        },
        |error| format!("Shader pipeline compilation failed: {error}").into(),
    )
}
