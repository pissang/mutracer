//! Device-scoped caches of compiled compute pipelines.
use super::*;

// Device-local keys compare the full source/layout as well as hashing them, so
// collisions cannot reuse an incompatible shader. Keep retained variants bounded.
#[derive(Hash, PartialEq, Eq)]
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
    let key = PipelineKey {
        source,
        entry: if checked {
            probe::ENTRY.into()
        } else {
            scene.entry_point.clone()
        },
        layout: scene.bind_groups.iter().map(|g| g.layout.clone()).collect(),
        hardware,
    };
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
    let mut cache = gpu.pipelines.lock().unwrap();
    if let Some(cached) = cache.get(&key).filter(|_| !injected) {
        gpu.compilation
            .hits
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        return Ok((cached.clone(), true));
    }
    let _compiling = gpu.compilation.begin();
    #[cfg(test)]
    let invalid_source = injected.then(|| format!("{}\ninvalid_material_graph_shader", key.source));
    #[cfg(test)]
    let source = invalid_source.as_deref().unwrap_or(&key.source);
    #[cfg(not(test))]
    let source = key.source.as_str();
    let compiled = build_pipeline(gpu, scene, &key, source)?;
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
    scene: &Scene,
    key: &PipelineKey,
    shader_source: &str,
) -> Result<CachedPipeline> {
    let device = &gpu.device;
    let layouts: Vec<_> = scene
        .bind_groups
        .iter()
        .enumerate()
        .map(|(index, group)| {
            let mut entries: Vec<_> = group.layout.clone();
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
