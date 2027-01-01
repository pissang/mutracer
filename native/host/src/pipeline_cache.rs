//! Device-scoped caches of compiled pipelines.
use super::*;

// Device-local keys compare the full source/layout as well as hashing them, so
// collisions cannot reuse an incompatible shader. Keep retained variants bounded.
#[derive(Clone, Hash, PartialEq, Eq)]
pub(crate) struct PipelineKey {
    main: MainKey,
    material: Option<String>,
}

#[derive(Clone, Hash, PartialEq, Eq)]
pub(crate) struct MainKey {
    source: String,
    defer_inline: bool,
    pub(crate) entry: String,
    pub(crate) layout: Vec<Vec<wgpu::BindGroupLayoutEntry>>,
    pub(crate) hardware: bool,
}
#[derive(Clone)]
pub(crate) struct CachedPipeline {
    pub(crate) aov_pipelines: aov::PipelineCache,
    pub(crate) _shader: wgpu::ShaderModule,
    pub(crate) layouts: Vec<wgpu::BindGroupLayout>,
    pub(crate) pipeline: RayPipeline,
}
// A caustic target compiles up to nine kernels; keep a few scene variants.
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
    pub(crate) pipeline: RayPipeline,
    /// The pipeline's last bind group, when it has an explicit layout.
    pub(crate) layout: Option<wgpu::BindGroupLayout>,
}
pub(crate) type CausticCache = Arc<Mutex<HashMap<CausticKey, CausticPipeline>>>;
pub(crate) enum CausticBuild<'scope> {
    Ready(CausticPipeline),
    Compiling(std::thread::ScopedJoinHandle<'scope, CausticPipeline>),
}

impl CausticBuild<'_> {
    pub(crate) fn finish(self) -> CausticPipeline {
        match self {
            Self::Ready(p) => p,
            Self::Compiling(job) => job.join().unwrap(),
        }
    }
}

/// `parents` precede the pass's own group `own`; without `own` the pipeline
/// derives its layout from the shader.
pub(crate) fn caustic_pipeline(
    gpu: &GpuDevice,
    source: &str,
    entry: &'static str,
    parents: &[wgpu::BindGroupLayout],
    own: Option<Vec<wgpu::BindGroupLayoutEntry>>,
    label: &str,
) -> CausticPipeline {
    let key = CausticKey::new(source, entry, parents, own);
    key.cached(gpu).unwrap_or_else(|| key.compile(gpu, label))
}

pub(crate) fn queue_caustic<'scope>(
    scope: &'scope std::thread::Scope<'scope, '_>,
    gpu: &'scope GpuDevice,
    source: &str,
    entry: &'static str,
    parents: &[wgpu::BindGroupLayout],
    own: Option<Vec<wgpu::BindGroupLayoutEntry>>,
    label: &'static str,
) -> CausticBuild<'scope> {
    let key = CausticKey::new(source, entry, parents, own);
    // Camera updates normally hit every key. Only start workers for misses.
    if let Some(cached) = key.cached(gpu) {
        return CausticBuild::Ready(cached);
    }
    CausticBuild::Compiling(scope.spawn(move || key.compile(gpu, label)))
}

impl CausticKey {
    fn new(
        source: &str,
        entry: &'static str,
        parents: &[wgpu::BindGroupLayout],
        own: Option<Vec<wgpu::BindGroupLayoutEntry>>,
    ) -> Self {
        Self {
            source: source.to_owned(),
            entry,
            parents: parents.to_vec(),
            own,
        }
    }

    fn cached(&self, gpu: &GpuDevice) -> Option<CausticPipeline> {
        gpu.caustic_pipelines.lock().unwrap().get(self).cloned()
    }

    fn compile(self, gpu: &GpuDevice, label: &str) -> CausticPipeline {
        // Compile outside the device cache lock. Concurrent misses for the
        // same key must agree on the pipeline and its inferred layout.
        let compiled = compile_caustic(gpu, &self, label);
        let mut cache = gpu.caustic_pipelines.lock().unwrap();
        if let Some(existing) = cache.get(&self) {
            return existing.clone();
        }
        if cache.len() >= MAX_CAUSTIC_PIPELINES {
            cache.clear();
        }
        cache.insert(self, compiled.clone());
        compiled
    }
}

fn compile_caustic(gpu: &GpuDevice, key: &CausticKey, label: &str) -> CausticPipeline {
    let entry = key.entry;
    let source = key.source.as_str();
    let device = &gpu.device;
    let layout = key.own.as_deref().map(|entries| {
        device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some(label),
            entries,
        })
    });
    let full = layout.as_ref().map(|own| {
        let groups: Vec<_> = key.parents.iter().map(Some).chain([Some(own)]).collect();
        device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label: Some(label),
            bind_group_layouts: &groups,
            ..Default::default()
        })
    });
    // Only the checked emitter traces rays. Scan, scatter and composition
    // keep their native workgroup layouts and compute pipelines.
    let fragment =
        gpu.fragment_target.is_some() && matches!(entry, probe::ENTRY | caustics::LIGHT_RECORDS);
    let pixel = if entry == probe::ENTRY { "main" } else { entry };
    let source = if fragment {
        fragment_hwrt::augment_wgsl(source, &[pixel], fragment_hwrt::Launch::Photons)
            .0
            .into()
    } else {
        source.into()
    };
    let module = device.create_shader_module(wgpu::ShaderModuleDescriptor {
        label: Some("Shared caustic WGSL"),
        source: wgpu::ShaderSource::Wgsl(source),
    });
    let pipeline = if fragment {
        RayPipeline::new(gpu, full.as_ref().unwrap(), &module, pixel, &[], true)
    } else {
        RayPipeline::Compute(
            device.create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
                label: Some(label),
                layout: full.as_ref(),
                module: &module,
                entry_point: Some(entry),
                compilation_options: Default::default(),
                cache: gpu.pipeline_cache.as_ref(),
            }),
            Vec::new(),
        )
    };
    CausticPipeline { pipeline, layout }
}

/// Returns the pipeline and whether the device cache already held it.
pub(super) fn compile_pipeline(
    gpu: &GpuDevice,
    scene: &Scene,
    source: String,
    hardware: bool,
    checked: bool,
    scene_only: bool,
    mode: usize,
) -> Result<(CachedPipeline, bool)> {
    let mut key = PipelineKey::new(scene, source, hardware, checked).with_continuation(mode)?;
    // Specialized targets supply their own trace shader. Keep the general
    // source for later material edits without building an unused pipeline now.
    let specialized_target = scene
        .native_layout
        .as_ref()
        .is_some_and(|l| l.specialized_target);
    key.main.defer_inline = scene_only && (specialized_target || continuation::defer_inline(scene));
    compile_key(gpu, key)
}

impl PipelineKey {
    fn with_continuation(mut self, mode: usize) -> Result<Self> {
        if mode == layout::continuation::MATERIAL {
            let boundary = self
                .main
                .source
                .find('\0')
                .ok_or("Missing deferred material module")?;
            self.material = Some(self.main.source.split_off(boundary + 1));
            self.main.source.truncate(boundary);
        }
        Ok(self)
    }

    fn new(scene: &Scene, source: String, hardware: bool, checked: bool) -> Self {
        Self {
            material: None,
            main: MainKey {
                source,
                defer_inline: false,
                entry: if checked {
                    probe::ENTRY.into()
                } else {
                    scene.entry_point.clone()
                },
                layout: scene.bind_groups.iter().map(|g| g.layout.clone()).collect(),
                hardware,
            },
        }
    }

    fn cached(&self, gpu: &GpuDevice) -> Option<CachedPipeline> {
        let mut cache = gpu.pipelines.lock().unwrap();
        let (used, cached) = cache.get_mut(self)?;
        *used = Instant::now();
        gpu.compilation
            .hits
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        Some(cached.clone())
    }
}

/// Maps each workgroup to consecutive entries of the compact pixel list,
/// leaving the image-sized dispatch and the per-pixel target test unchanged.
fn compact_dispatch_shader(source: &str, workgroup: u32) -> Result<String> {
    let anchor = "  let coord = globalId.xy * vec2u(scaleOffset.xy) + vec2u(scaleOffset.zw);";
    let entry = source
        .find(anchor)
        .filter(|_| source.matches(anchor).count() == 1)
        .and_then(|at| source[..at].rfind("\n@compute"));
    let Some(entry) = entry else {
        return Err("Shared shader changed; update compact dispatch anchors".into());
    };
    let lanes = workgroup * workgroup;
    let lookup = format!(
        "  let mtGroups = (u32(outputSize.x) + {workgroup}u - 1u) / {workgroup}u;\n  let mtEntry = ((globalId.y / {workgroup}u) * mtGroups + globalId.x / {workgroup}u) * {lanes}u + (globalId.y % {workgroup}u) * {workgroup}u + globalId.x % {workgroup}u;\n  if (mtEntry >= mtPixelList[0]) {{ return; }}\n  let mtPixel = mtPixelList[1u + mtEntry];\n  let coord = vec2u(mtPixel & 65535u, mtPixel >> 16u);"
    );
    let declaration = format!(
        "\n@group({}) @binding({PIXEL_LIST_BINDING}) var<storage, read> mtPixelList: array<u32>;\n",
        layout::group::OUTPUT
    );
    let mut patched = String::with_capacity(source.len() + 512);
    patched.push_str(&source[..entry]);
    patched.push_str(&declaration);
    patched.push_str(&source[entry..]);
    Ok(patched.replace(anchor, &lookup))
}

// A graph edit can retain the beauty pipeline while changing inline AOVs.
// Match both keys before publishing a worker result. Cache the two modules
// independently so identical beauty kernels still share their compiled stages.
#[derive(Clone, PartialEq, Eq)]
struct TargetKey {
    trace: PipelineKey,
    guides: Option<PipelineKey>,
}

impl TargetKey {
    fn cached(&self, gpu: &GpuDevice) -> Option<CachedPipeline> {
        let mut trace = self.trace.cached(gpu)?;
        if let Some(key) = &self.guides {
            trace.use_queries(key.cached(gpu)?);
        }
        Some(trace)
    }

    fn compile(self, gpu: &GpuDevice) -> Result<CachedPipeline> {
        let mut trace = compile_key(gpu, self.trace)?.0;
        if let Some(key) = self.guides {
            trace.use_queries(compile_key(gpu, key)?.0);
        }
        Ok(trace)
    }
}

impl CachedPipeline {
    fn use_queries(&mut self, queries: Self) {
        self._shader = queries._shader;
        self.aov_pipelines = queries.aov_pipelines;
    }
}

// At most one outstanding specialization per target. A completed build only
// supplies the pipeline: publication always uses the latest camera and buffers.
pub(crate) struct PendingPipeline {
    key: TargetKey,
    task: std::thread::JoinHandle<std::result::Result<CachedPipeline, String>>,
}
impl PendingPipeline {
    pub(crate) fn running(&self) -> bool {
        !self.task.is_finished()
    }

    fn poll(gpu: &GpuDevice, key: TargetKey, pending: &mut Option<Self>) -> Result<CachedPipeline> {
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
            .spawn(move || variant.compile(&device).map_err(|e| e.to_string()))?;
        *pending = Some(Self { key, task });
        Err(fail(Status::Busy, "Target pipeline is compiling"))
    }
}

// Only immutable descriptors and device handles cross the registry boundary.
// Target publication rechecks both scene and target after compilation.
pub(super) struct TargetCompiler {
    gpu: GpuDevice,
    scene: Scene,
    hardware: bool,
    checked: bool,
    inline: Option<Arc<str>>,
    depth_shader: wgpu::ShaderModule,
    aov_pipelines: aov::PipelineCache,
}

impl GpuScene {
    pub(super) fn target_compiler(&self) -> TargetCompiler {
        TargetCompiler {
            gpu: self.gpu.clone(),
            scene: self.scene.clone(),
            hardware: self.hardware.is_some(),
            checked: self.checked,
            inline: match &self.pipeline {
                RayPipeline::InlineSource(source, _) => Some(source.clone()),
                _ => None,
            },
            depth_shader: self.depth_shader.clone(),
            aov_pipelines: self.aov_pipelines.clone(),
        }
    }
}

impl TargetCompiler {
    pub(super) fn compile(
        self,
        packet: &mut scene::TargetPacket,
        compact: bool,
        pending: Option<&mut Option<PendingPipeline>>,
    ) -> Result<Option<CachedPipeline>> {
        if compact && (packet.shader.is_none() || packet.caustics.is_some()) {
            return Err("Compact pixel dispatch needs a target shader without caustics".into());
        }
        let mut source = match (packet.shader.take(), self.inline) {
            (Some(source), _) => source,
            // Includes queue retries. Use the same error scopes, worker and
            // device cache as any other target before publishing the result.
            (None, Some(source)) => source.to_string(),
            (None, _) => return Ok(None),
        };
        let mut target_scene = packet
            .caustics
            .as_ref()
            .map(|p| caustics::State::extend_scene(&self.scene, p))
            .unwrap_or(self.scene);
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
        // Inline queries use the target camera (including a raster window),
        // but none of the beauty pass's additional output or queue bindings.
        let material = packet.volume == layout::continuation::MATERIAL;
        let guides = if material {
            let queue = packet.scratch.as_ref().ok_or("Missing material queue")?;
            queue.guide_source()?.map(|source| {
                let mut key = PipelineKey::new(&target_scene, source, self.hardware, self.checked);
                key.main.defer_inline = true;
                key
            })
        } else {
            None
        };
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
        let trace = PipelineKey::new(&target_scene, source, self.hardware, self.checked)
            .with_continuation(packet.volume)?;
        let scene_queries = material && guides.is_none();
        let key = TargetKey { trace, guides };
        let mut compiled = match pending {
            Some(slot) => PendingPipeline::poll(&self.gpu, key, slot)?,
            None => key.compile(&self.gpu)?,
        };
        if scene_queries {
            compiled._shader = self.depth_shader;
            compiled.aov_pipelines = self.aov_pipelines;
        }
        Ok(Some(compiled))
    }
}

fn compile_key(gpu: &GpuDevice, key: PipelineKey) -> Result<(CachedPipeline, bool)> {
    #[cfg(test)]
    let injected = key.main.source.contains("fn mx_eval")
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
    // Material programs can change while the integrator and ordering stages
    // stay byte-identical. Serialize misses on those shared stages too.
    let lock = gpu.compilation.build_lock(&key.main);
    let _build = lock.lock().unwrap();
    if !injected && let Some(cached) = key.cached(gpu) {
        return Ok((cached, true));
    }
    let _compiling = gpu.compilation.begin();
    #[cfg(test)]
    let invalid_source =
        injected.then(|| format!("{}\ninvalid_material_graph_shader", key.main.source));
    #[cfg(test)]
    let source = invalid_source.as_deref().unwrap_or(&key.main.source);
    #[cfg(not(test))]
    let source = key.main.source.as_str();
    let reusable = key.material.as_ref().and_then(|_| {
        gpu.pipelines
            .lock()
            .unwrap()
            .iter()
            .filter(|(candidate, _)| candidate.material.is_some() && candidate.main == key.main)
            // Prefer a variant that can also lend its ordering pipelines.
            .max_by_key(|(candidate, _)| !candidate.material.as_ref().unwrap().starts_with('\0'))
            .map(|(_, (_, compiled))| compiled.clone())
    });
    let compiled = match reusable {
        Some(mut cached) if !injected => {
            let source = key.material.as_deref().unwrap();
            with_error_scopes(
                &gpu.device,
                || {
                    let layout = pipeline_layout(&gpu.device, &cached.layouts);
                    let stages = graph_stages(&mut cached.pipeline);
                    // Retain the sort stages only when both variants use them.
                    stages.pop();
                    compile_material(gpu, &layout, &cached._shader, source, stages)?;
                    Ok(())
                },
                |error| format!("Material pipeline compilation failed: {error}").into(),
            )?;
            cached
        }
        _ => build_pipeline(gpu, &key.main, source, key.material.as_deref())?,
    };
    let mut cache = gpu.pipelines.lock().unwrap();
    if cache.len() >= 32
        && let Some(oldest) = cache.values().map(|(t, _)| *t).min()
    {
        cache.retain(|_, (used, _)| *used != oldest);
    }
    cache.insert(key, (Instant::now(), compiled.clone()));
    gpu.compilation
        .cached
        .store(cache.len(), std::sync::atomic::Ordering::Release);
    Ok((compiled, false))
}

impl GpuDevice {
    // Only Metal hardware ray queries need the raster launch. Keep software
    // tracing, its guide queries and material dispatches in compute.
    pub(super) fn fragment_trace(&self, hardware: bool) -> bool {
        hardware && self.fragment_target.is_some()
    }
}

fn build_pipeline(
    gpu: &GpuDevice,
    key: &MainKey,
    shader_source: &str,
    material: Option<&str>,
) -> Result<CachedPipeline> {
    let device = &gpu.device;
    let checked = key.entry == probe::ENTRY;
    let pixel = if checked { "main" } else { &key.entry };
    let augmented = gpu.fragment_trace(key.hardware).then(|| {
        fragment_hwrt::augment_wgsl(
            shader_source,
            &[pixel, "aovTrace", "aovTraceCenter", "depthQuery"],
            fragment_hwrt::Launch::Raster { checked },
        )
    });
    let fragment = augmented
        .as_ref()
        .is_some_and(|(_, entries)| entries.iter().any(|name| name == pixel));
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
            if fragment {
                for entry in &mut entries {
                    entry.visibility |= wgpu::ShaderStages::FRAGMENT;
                }
            }
            device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
                label: Some("MuTracer capture layout"),
                entries: &entries,
            })
        })
        .collect();
    with_error_scopes(
        device,
        || {
            let shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
                label: Some("MuTracer path tracer"),
                source: wgpu::ShaderSource::Wgsl(
                    augmented.map_or_else(|| shader_source.into(), |(s, _)| s.into()),
                ),
            });
            let layout = pipeline_layout(device, &layouts);
            let main = || {
                if key.defer_inline {
                    RayPipeline::InlineSource(Arc::from(shader_source), fragment)
                } else {
                    RayPipeline::new(
                        gpu,
                        &layout,
                        &shader,
                        if fragment { pixel } else { &key.entry },
                        &[],
                        fragment,
                    )
                }
            };
            let pipeline = if let Some(source) = material {
                let (mut pipeline, stages) = compilation::pair(
                    device,
                    || Ok(main()),
                    || {
                        let mut stages = Vec::new();
                        compile_material(gpu, &layout, &shader, source, &mut stages)?;
                        Ok(stages)
                    },
                )?;
                *graph_stages(&mut pipeline) = stages;
                pipeline
            } else {
                main()
            };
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

fn pipeline_layout(
    device: &wgpu::Device,
    layouts: &[wgpu::BindGroupLayout],
) -> wgpu::PipelineLayout {
    device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
        label: Some("MuTracer capture pipeline layout"),
        bind_group_layouts: &layouts.iter().map(Some).collect::<Vec<_>>(),
        ..Default::default()
    })
}

fn graph_stages(pipeline: &mut RayPipeline) -> &mut Vec<wgpu::ComputePipeline> {
    match pipeline {
        RayPipeline::Fragment(main) => &mut main.graphs,
        RayPipeline::Compute(_, graphs) => graphs,
        RayPipeline::InlineSource(..) => unreachable!(),
    }
}

fn ordering(
    gpu: &GpuDevice,
    layout: &wgpu::PipelineLayout,
    shader: &wgpu::ShaderModule,
) -> Result<[wgpu::ComputePipeline; 2]> {
    let stage = |entry| RayPipeline::new(gpu, layout, shader, entry, &[], false).into_compute();
    let (count, order) = compilation::pair(
        &gpu.device,
        || Ok(stage("countHits")),
        || Ok(stage("orderHits")),
    )?;
    Ok([count, order])
}

fn evaluator(
    gpu: &GpuDevice,
    layout: &wgpu::PipelineLayout,
    source: &str,
) -> wgpu::ComputePipeline {
    let module = gpu
        .device
        .create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("Deferred materials"),
            source: wgpu::ShaderSource::Wgsl(source.strip_prefix('\0').unwrap_or(source).into()),
        });
    RayPipeline::new(gpu, layout, &module, "graphPass", &[], false).into_compute()
}

fn compile_material(
    gpu: &GpuDevice,
    layout: &wgpu::PipelineLayout,
    shader: &wgpu::ShaderModule,
    source: &str,
    stages: &mut Vec<wgpu::ComputePipeline>,
) -> Result<()> {
    let direct = source.starts_with('\0');
    if direct {
        stages.clear();
    }
    if !direct && stages.is_empty() {
        let (sort, evaluator) = compilation::pair(
            &gpu.device,
            || ordering(gpu, layout, shader),
            || Ok(evaluator(gpu, layout, source)),
        )?;
        stages.extend(sort);
        stages.push(evaluator);
    } else {
        stages.push(evaluator(gpu, layout, source));
    }
    Ok(())
}
