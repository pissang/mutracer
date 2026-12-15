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
    pub(crate) guard_sampling: bool,
    #[cfg(test)]
    pub(crate) query_window: bool,
}
#[derive(Clone)]
pub(crate) struct CachedPipeline {
    // Specializations share the beauty source and layout. A checkpoint can expire
    // without discarding the PSOs already compiled for its target.
    pub(crate) guard_pipelines: Option<query_guard::Pipelines>,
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
