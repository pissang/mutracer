//! Headless native experiments for raw descriptors and prepared MuTracer scenes.
//! Blocking probes and persistent contexts expose experimental subsets of MuTracer.
#![recursion_limit = "256"]
#[cfg(not(target_endian = "little"))]
compile_error!("Native byte conversions require a little-endian target");

use serde_json::json;
use std::{
    borrow::Cow,
    collections::HashMap,
    ffi::{CStr, c_char},
    fs,
    path::Path,
    sync::{Arc, Mutex, mpsc},
    time::{Duration, Instant},
};
use wgpu::util::DeviceExt;
// Bound each staging allocation like the Web uploader. A large resident buffer
// remains one binding; splitting a binding would require a different shader ABI.
fn write_scene_buffer(queue: &GpuQueue, buffer: &wgpu::Buffer, data: &[u8]) {
    const CHUNK: usize = 64 * 1024 * 1024;
    for (i, chunk) in data.chunks(CHUNK).enumerate() {
        queue.write_buffer(buffer, (i * CHUNK) as u64, chunk);
    }
}
fn create_scene_buffer(
    device: &wgpu::Device,
    queue: &GpuQueue,
    label: &str,
    data: &[u8],
    usage: wgpu::BufferUsages,
) -> wgpu::Buffer {
    create_scene_buffer_reserved(device, queue, label, data, usage, data.len() as u64)
}
fn create_scene_buffer_reserved(
    device: &wgpu::Device,
    queue: &GpuQueue,
    label: &str,
    data: &[u8],
    usage: wgpu::BufferUsages,
    allocation: u64,
) -> wgpu::Buffer {
    let buffer = device.create_buffer(&wgpu::BufferDescriptor {
        label: Some(label),
        size: allocation.max(data.len() as u64).max(4),
        usage: usage | wgpu::BufferUsages::COPY_DST,
        mapped_at_creation: false,
    });
    write_scene_buffer(queue, &buffer, data);
    buffer
}

#[macro_use]
pub mod logging;
mod aov;
pub mod api;
mod caustics;
mod commit_plan;
mod compilation;
pub mod context;
pub mod denoise;
mod denoise_ffi;
mod denoiser_inputs;
mod depth;
mod device_loss;
pub mod display;
mod hardware;
mod hdr;
pub mod hit_diagnostics;
mod image_limits;
#[cfg(test)]
mod material_texture_tests;
mod memory_budget;
mod oidn_webgpu;
pub mod picking;
#[cfg(test)]
mod sample_audit;
#[cfg(test)]
mod test_support;
mod texture_budget;
#[rustfmt::skip]
pub mod layout;
mod material_properties;
mod native_completion;
mod postprocess;
mod profiling;
mod query_guard;
mod radiance_cache;
mod recovery;
mod runtime;
mod sampling_batch;
mod scene;
pub mod scene_api;
pub mod settings;
pub mod status;
pub mod submission;
mod tinybvh;
#[doc(hidden)]
pub mod viewer_math;
use status::{Status, classify, fail, rejected};
use submission::GpuQueue;

type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
enum AssetId {
    Packet(usize),
    GeometryPositions(usize),
    HardwareMap,
    HardwareShader,
    #[cfg(test)]
    Diagnostic(usize),
}
impl std::fmt::Display for AssetId {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Packet(id) => write!(f, "native-{id}"),
            Self::GeometryPositions(id) => write!(f, "native-hwrt-positions-{id}"),
            Self::HardwareMap => write!(f, "native-hwrt-map"),
            Self::HardwareShader => write!(f, "native-hwrt-shader"),
            #[cfg(test)]
            Self::Diagnostic(id) => write!(f, "diagnostic-{id}"),
        }
    }
}
impl serde::Serialize for AssetId {
    fn serialize<S: serde::Serializer>(
        &self,
        serializer: S,
    ) -> std::result::Result<S::Ok, S::Error> {
        serializer.collect_str(self)
    }
}
impl Default for AssetId {
    fn default() -> Self {
        Self::Packet(0)
    }
}
type Assets = HashMap<AssetId, Vec<u8>>;

// C callers and headless threads need not have Cocoa's event-loop pool. Drain
// temporary Metal objects per operation; persistent resources own their handles.
fn platform_scope<T>(body: impl FnOnce() -> T) -> T {
    #[cfg(target_os = "macos")]
    {
        objc2::rc::autoreleasepool(|_| body())
    }
    #[cfg(not(target_os = "macos"))]
    {
        body()
    }
}

unsafe extern "C" {
    fn mt_core_init();
    fn mt_core_reset();
    fn mt_core_collect();
    fn mt_core_frame(
        sample: f64,
        bounces: f64,
        seed: u32,
        output: *mut *const u8,
        size: *mut usize,
    );

}
// scriptc init initializes module globals on every invocation. Initialize once
// so a later GPU upload/context cannot erase another scene's rooted TS state.
fn init_core() {
    static INITIALIZED: std::sync::Once = std::sync::Once::new();
    INITIALIZED.call_once(|| unsafe { mt_core_init() });
}
// Diagnostic and blocking raw-scene operations serialize their probe state. The AOT heap
// itself is confined to runtime.rs, independently of context/GPU operations.
static ENTRY_LOCK: Mutex<()> = Mutex::new(());
pub(crate) fn entry_lock() -> std::sync::MutexGuard<'static, ()> {
    ENTRY_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}
pub(crate) fn try_entry_lock() -> std::result::Result<
    std::sync::MutexGuard<'static, ()>,
    std::sync::TryLockError<std::sync::MutexGuard<'static, ()>>,
> {
    match ENTRY_LOCK.try_lock() {
        Err(std::sync::TryLockError::Poisoned(error)) => Ok(error.into_inner()),
        result => result,
    }
}
// ABI tests share process-global AOT/registry state even on Rust's test workers.
#[cfg(test)]
static ABI_TEST_LOCK: Mutex<()> = Mutex::new(());

/// Serialize tests that access process-global ABI state. The guard only protects
/// ordering; GPU devices, engines and contexts belong to each test and are
/// dropped with it. Recovering a poisoned guard therefore permits later tests
/// to run while preserving the original failing test as a visible failure.
#[cfg(test)]
pub(crate) fn abi_test_lock() -> std::sync::MutexGuard<'static, ()> {
    ABI_TEST_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

/// Textures a retained lighting update may recreate at a new shape.
const RESIZABLE_TEXTURES: [usize; 4] = [
    layout::resource::ENVIRONMENT,
    layout::resource::ENVIRONMENT_CDF,
    layout::resource::BACKGROUND,
    layout::resource::LIGHT_SAMPLING,
];
#[derive(Clone)]
struct Scene {
    width: u32,
    height: u32,
    shader: AssetId,
    entry_point: String,
    buffers: Vec<Buffer>,
    textures: Vec<Texture>,
    samplers: Vec<usize>,
    bind_groups: Vec<Group>,
    rt_uniform: usize,
    hwrt: Option<hardware::Capture>,
    native_layout: Option<hardware::NativeLayout>,
}
/// Internal execution settings; flag4 requires authoritative HWRT.
#[derive(Clone, Copy, serde::Serialize)]
struct RenderOptions {
    pub flags: u32,
    pub samples: u32,
    pub seed: u32,
    pub bounces: f32,
}
impl Default for RenderOptions {
    fn default() -> Self {
        Self {
            flags: 0,
            samples: 0,
            seed: 12345,
            bounces: 6.0,
        }
    }
}
unsafe fn copy_core_result(pointer: *const u8, size: usize, expected: usize) -> Result<Vec<u8>> {
    if pointer.is_null() || size != expected {
        return Err("Invalid AOT command length".into());
    }
    let bytes = unsafe { std::slice::from_raw_parts(pointer, size) }.to_vec();
    unsafe {
        mt_core_reset();
    }
    Ok(bytes)
}
#[derive(Clone)]
struct Buffer {
    id: usize,
    size: u64,
    usage: u32,
    resource: AssetId,
}
#[derive(Clone)]
struct Texture {
    id: usize,
    width: u32,
    height: u32,
    depth: u32,
    format: wgpu::TextureFormat,
    usage: u32,
    writes: Vec<TextureWrite>,
}
#[derive(Clone)]
struct Group {
    layout: Vec<wgpu::BindGroupLayoutEntry>,
    entries: Vec<Binding>,
}
#[derive(Clone)]
struct Binding {
    binding: u32,
    kind: BindingKind,
    id: usize,
}

#[derive(Clone)]
struct TextureWrite {
    resource: AssetId,
    origin: wgpu::Origin3d,
    size: wgpu::Extent3d,
    layout: wgpu::TexelCopyBufferLayout,
}
#[derive(Clone, Copy)]
enum BindingKind {
    Buffer,
    Texture,
    TextureArray(usize),
    Sampler,
}
fn independent_texture_views<'a>(
    scene: &Scene,
    views: &'a HashMap<usize, wgpu::TextureView>,
) -> Vec<&'a wgpu::TextureView> {
    let actual = scene
        .textures
        .iter()
        .filter(|t| t.id >= layout::resource::MATERIAL_TEXTURE_BASE)
        .count();
    let bucket = scene
        .bind_groups
        .iter()
        .flat_map(|group| &group.entries)
        .find_map(|entry| match entry.kind {
            BindingKind::TextureArray(count) => Some(count),
            _ => None,
        })
        .unwrap_or(actual)
        .max(actual);
    let mut result = Vec::with_capacity(bucket);
    for i in 0..actual {
        result.push(&views[&(layout::resource::MATERIAL_TEXTURE_BASE + i)]);
    }
    if let Some(&fallback) = result.first() {
        result.resize(bucket, fallback);
    }
    result
}
fn scene_texture_view(scene: &Scene, texture: &wgpu::Texture, id: usize) -> wgpu::TextureView {
    // A one-layer atlas still needs a D2Array view. Captured scenes use their
    // own resource IDs, so derive the dimension from the binding contract.
    let dimension = scene.bind_groups.iter().find_map(|group| {
        let binding = group
            .entries
            .iter()
            .find(|b| b.id == id && matches!(b.kind, BindingKind::Texture))?;
        let entry = group.layout.iter().find(|e| e.binding == binding.binding)?;
        match entry.ty {
            wgpu::BindingType::Texture { view_dimension, .. } => Some(view_dimension),
            _ => None,
        }
    });
    texture.create_view(&wgpu::TextureViewDescriptor {
        dimension,
        ..Default::default()
    })
}
fn storage_layout(binding: u32, read_only: bool) -> wgpu::BindGroupLayoutEntry {
    wgpu::BindGroupLayoutEntry {
        binding,
        visibility: wgpu::ShaderStages::COMPUTE,
        ty: wgpu::BindingType::Buffer {
            ty: wgpu::BufferBindingType::Storage { read_only },
            has_dynamic_offset: false,
            min_binding_size: None,
        },
        count: None,
    }
}

fn with_error_scopes<T>(
    device: &wgpu::Device,
    operation: impl FnOnce() -> Result<T>,
    scope_error: impl FnOnce(wgpu::Error) -> Box<dyn std::error::Error>,
) -> Result<T> {
    let memory = device.push_error_scope(wgpu::ErrorFilter::OutOfMemory);
    let validation = device.push_error_scope(wgpu::ErrorFilter::Validation);
    let result = operation();
    let validation = pollster::block_on(validation.pop());
    let memory = pollster::block_on(memory.pop());
    match validation.or(memory) {
        Some(error) => Err(scope_error(error)),
        None => result,
    }
}

fn read_average(
    device: &wgpu::Device,
    queue: &GpuQueue,
    buffer: &wgpu::Buffer,
    width: u32,
    height: u32,
    samples: u32,
) -> Result<Vec<u8>> {
    let bytes = queue.read_buffer(
        device,
        buffer.slice(..u64::from(width) * u64::from(height) * 16),
    )?;
    let mut values: Vec<f32> = bytemuck::pod_collect_to_vec(&bytes);
    for value in &mut values {
        *value /= samples as f32;
        if !value.is_finite() {
            return Err("Non-finite native output".into());
        }
    }
    let values = bytemuck::cast_slice(&values).to_vec();
    Ok(values)
}

// Device-local keys compare the full source/layout as well as hashing them, so
// collisions cannot reuse an incompatible shader. Keep retained variants bounded.
#[derive(Hash, PartialEq, Eq)]
struct PipelineKey {
    source: String,
    entry: String,
    layout: Vec<Vec<wgpu::BindGroupLayoutEntry>>,
    hardware: bool,
    guard_sampling: bool,
    #[cfg(test)]
    query_window: bool,
}
#[derive(Clone)]
struct CachedPipeline {
    // Specializations share the beauty source and layout. A checkpoint can expire
    // without discarding the PSOs already compiled for its target.
    guard_pipelines: Option<query_guard::Pipelines>,
    aov_pipelines: aov::PipelineCache,
    _shader: wgpu::ShaderModule,
    layouts: Vec<wgpu::BindGroupLayout>,
    pipeline: wgpu::ComputePipeline,
}
#[derive(Clone)]
struct GpuDevice {
    /// Clones share this identity; a recreated device never accepts old frames.
    frame_device: denoiser_inputs::DeviceKey,
    sampling_admission: Arc<sampling_batch::Admission>,
    #[cfg(test)]
    recovery_test: Arc<Mutex<recovery::Injection>>,
    custom_snapshot_pipeline: Arc<std::sync::OnceLock<wgpu::ComputePipeline>>,
    loss: device_loss::DeviceLossNotifier,
    device: wgpu::Device,
    queue: GpuQueue,
    info: wgpu::AdapterInfo,
    hardware_ray_query: bool,
    adapter: wgpu::Adapter,
    pipelines: Arc<Mutex<HashMap<PipelineKey, CachedPipeline>>>,
    pipeline_cache: Option<wgpu::PipelineCache>,
    compilation: Arc<compilation::Compilation>,
}
const INDEPENDENT_TEXTURE_FEATURES: wgpu::Features = wgpu::Features::TEXTURE_BINDING_ARRAY
    .union(wgpu::Features::SAMPLED_TEXTURE_AND_STORAGE_BUFFER_ARRAY_NON_UNIFORM_INDEXING);
impl GpuDevice {
    fn release_sampling(&self, done: &Arc<std::sync::atomic::AtomicBool>) {
        if let Ok(mut pending) = self.sampling_admission.flight.try_lock() {
            if pending.as_ref().is_some_and(|batch| batch.belongs_to(done)) {
                pending.take();
            }
        }
    }
    fn retire_sampling(&self) {
        if let Ok(mut pending) = self.sampling_admission.flight.try_lock() {
            if pending.as_ref().is_some_and(|batch| batch.is_retired()) {
                pending.take();
            }
        }
    }
    fn texture_limits(&self) -> [u32; 2] {
        let limits = self.device.limits();
        let bindings = if self
            .device
            .features()
            .contains(INDEPENDENT_TEXTURE_FEATURES)
            && limits.max_storage_buffers_per_shader_stage
                >= 9 + u32::from(
                    self.device
                        .features()
                        .contains(wgpu::Features::EXPERIMENTAL_RAY_QUERY),
                ) {
            // Binding-array elements have their own limit in wgpu 30.
            limits
                .max_binding_array_elements_per_shader_stage
                .min(65536)
        } else {
            0
        };
        [limits.max_texture_dimension_2d.min(16384), bindings]
    }
    fn wait(device: &wgpu::Device) -> Result<()> {
        device.poll(wgpu::PollType::Wait {
            submission_index: None,
            timeout: Some(Duration::from_secs(30)),
        })?;
        Ok(())
    }

    /// Wraps a host-owned device without replacing its device-loss callback.
    fn on_device(
        adapter: &wgpu::Adapter,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        gate: Option<Arc<submission::SubmissionGate>>,
    ) -> Self {
        Self {
            frame_device: denoiser_inputs::DeviceKey::new(),
            sampling_admission: sampling_batch::Admission::for_device(device),
            #[cfg(test)]
            recovery_test: Default::default(),
            custom_snapshot_pipeline: Default::default(),
            loss: Default::default(),
            device: device.clone(),
            queue: GpuQueue::new(queue.clone(), gate),
            info: adapter.get_info(),
            adapter: adapter.clone(),
            hardware_ray_query: device
                .features()
                .contains(wgpu::Features::EXPERIMENTAL_RAY_QUERY),
            pipelines: Arc::new(Mutex::new(HashMap::new())),
            compilation: Default::default(),
            pipeline_cache: None,
        }
    }
    fn new(use_hwrt: bool) -> Result<Self> {
        Self::with_backend(if use_hwrt { 1 } else { 0 })
    }
    fn with_backend(mode: u32) -> Result<Self> {
        let instance =
            wgpu::Instance::new(wgpu::InstanceDescriptor::new_without_display_handle_from_env());
        let adapter = pollster::block_on(instance.request_adapter(&wgpu::RequestAdapterOptions {
            power_preference: wgpu::PowerPreference::HighPerformance,
            force_fallback_adapter: false,
            compatible_surface: None,
            ..Default::default()
        }))?;
        Self::for_adapter(&adapter, mode)
    }
    fn adapters(instance: &wgpu::Instance) -> Vec<wgpu::Adapter> {
        let mut adapters = pollster::block_on(instance.enumerate_adapters(wgpu::Backends::all()));
        adapters.sort_by_key(|adapter| {
            let info = adapter.get_info();
            (
                format!("{:?}", info.backend),
                info.vendor,
                info.device,
                info.name,
            )
        });
        adapters
    }
    fn for_adapter(adapter: &wgpu::Adapter, mode: u32) -> Result<Self> {
        let info = adapter.get_info();
        native_log!(
            "Native adapter: {} ({:?}, {:?})",
            info.name,
            info.backend,
            info.device_type
        );
        let hardware_ray_query = adapter
            .features()
            .contains(wgpu::Features::EXPERIMENTAL_RAY_QUERY);
        let use_hwrt = mode != 0 && hardware_ray_query;
        let profile_features = adapter.features() & wgpu::Features::TIMESTAMP_QUERY
            | if profiling::gpu_enabled() {
                adapter.features() & wgpu::Features::TIMESTAMP_QUERY_INSIDE_ENCODERS
            } else {
                wgpu::Features::empty()
            };
        let cache_feature = if info.backend == wgpu::Backend::Vulkan {
            adapter.features() & wgpu::Features::PIPELINE_CACHE
        } else {
            wgpu::Features::empty()
        };
        let denoise_features = oidn_webgpu::required_features()
            | oidn_webgpu::recommended_features(adapter)
            | (adapter.features() & wgpu::Features::EXPERIMENTAL_COOPERATIVE_MATRIX);
        let descriptor = wgpu::DeviceDescriptor {
            label: Some("MuTracer native feasibility"),
            required_limits: {
                let mut limits = adapter.limits();
                // wgpu 30 indirect validation addresses buffers with u32.
                limits.max_buffer_size = limits.max_buffer_size.min(u32::MAX as u64);
                limits
            },
            required_features: profile_features
                | denoise_features
                | cache_feature
                | if adapter.features().contains(INDEPENDENT_TEXTURE_FEATURES) {
                    INDEPENDENT_TEXTURE_FEATURES
                } else {
                    wgpu::Features::empty()
                }
                | if use_hwrt {
                    wgpu::Features::EXPERIMENTAL_RAY_QUERY
                } else {
                    wgpu::Features::empty()
                },
            experimental_features: if use_hwrt
                || denoise_features.contains(wgpu::Features::EXPERIMENTAL_COOPERATIVE_MATRIX)
            {
                unsafe { wgpu::ExperimentalFeatures::enabled() }
            } else {
                wgpu::ExperimentalFeatures::disabled()
            },
            ..Default::default()
        };
        let (device, queue) = native_completion::request_device(adapter, &descriptor)?;
        if profiling::gpu_enabled() {
            native_log!(
                "{}",
                json!({"nativeGpuCapabilities": {"timestampQuery": device.features().contains(wgpu::Features::TIMESTAMP_QUERY),"encoderTimestamps": device.features().contains(wgpu::Features::TIMESTAMP_QUERY_INSIDE_ENCODERS)}})
            );
        }
        // No external cache bytes are accepted; wgpu owns the cache's lifetime.
        let pipeline_cache = if cache_feature.is_empty() {
            None
        } else {
            Some(unsafe {
                device.create_pipeline_cache(&wgpu::PipelineCacheDescriptor {
                    label: Some("MuTracer device pipeline cache"),
                    data: None,
                    fallback: true,
                })
            })
        };
        let loss = device_loss::DeviceLossNotifier::default();
        let notify = loss.clone();
        device.set_device_lost_callback(move |reason, message| {
            notify.notify(format!("{reason:?}: {message}"));
        });
        Ok(Self {
            frame_device: denoiser_inputs::DeviceKey::new(),
            sampling_admission: sampling_batch::Admission::for_device(&device),
            #[cfg(test)]
            recovery_test: Default::default(),
            custom_snapshot_pipeline: Default::default(),
            loss,
            pipelines: Arc::new(Mutex::new(HashMap::new())),
            compilation: Default::default(),
            pipeline_cache,
            adapter: adapter.clone(),
            device,
            queue: GpuQueue::new(queue, None),
            info,
            hardware_ray_query,
        })
    }
}
/// Compiles (or reuses) the pipeline of `source` for the scene's group layouts.
#[cfg(test)]
pub(crate) static FAIL_GRAPH_PIPELINES: std::sync::atomic::AtomicU32 =
    std::sync::atomic::AtomicU32::new(0);
/// Returns the pipeline and whether the device cache already held it.
fn compile_pipeline(
    gpu: &GpuDevice,
    scene: &Scene,
    source: String,
    hardware: bool,
    guard_sampling: bool,
) -> Result<(CachedPipeline, bool)> {
    let protected = guard_sampling && query_guard::enabled(gpu, hardware, scene);
    let key = PipelineKey {
        source,
        entry: scene.entry_point.clone(),
        layout: scene.bind_groups.iter().map(|g| g.layout.clone()).collect(),
        hardware,
        guard_sampling: protected,
        #[cfg(test)]
        query_window: protected && gpu.recovery_test.lock().unwrap().query_window,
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
    let (compiled, warning) = if protected {
        let guarded = query_guard::instrument(source).and_then(|wgsl| {
            #[cfg(test)]
            let wgsl = query_guard::inject_misses(wgsl, key.query_window);
            build_pipeline(gpu, scene, &key, &wgsl, true)
        });
        match guarded {
            Ok(compiled) => (compiled, None),
            Err(error) => (
                build_pipeline(gpu, scene, &key, source, false)?,
                Some(error),
            ),
        }
    } else {
        (build_pipeline(gpu, scene, &key, source, false)?, None)
    };
    if cache.len() >= 32 {
        cache.clear();
    }
    cache.insert(key, compiled.clone());
    gpu.compilation
        .cached
        .store(cache.len(), std::sync::atomic::Ordering::Release);
    drop(cache);
    if let Some(error) = warning {
        native_log!(
            "Warning: Metal HWRT silent-miss protection is unavailable for this shader; rendering without protection: {error}"
        );
    }
    Ok((compiled, false))
}

fn build_pipeline(
    gpu: &GpuDevice,
    scene: &Scene,
    key: &PipelineKey,
    shader_source: &str,
    protected: bool,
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
            if protected && index == layout::group::OUTPUT {
                entries.extend(query_guard::layout_entries(
                    #[cfg(test)]
                    key.query_window,
                ));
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
            #[cfg(target_os = "macos")]
            let native_source = if protected {
                query_guard::execution_barrier_source(shader_source)
            } else {
                None
            };
            #[cfg(not(target_os = "macos"))]
            let native_source = None;
            let shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
                label: Some("MuTracer path tracer"),
                source: native_source
                    .unwrap_or_else(|| wgpu::ShaderSource::Wgsl(shader_source.into())),
            });
            let pipeline = |label, constants: &[(&str, f64)]| {
                device.create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
                    label: Some(label),
                    layout: Some(&layout),
                    module: &shader,
                    entry_point: Some(&scene.entry_point),
                    compilation_options: wgpu::PipelineCompilationOptions {
                        constants,
                        ..Default::default()
                    },
                    cache: gpu.pipeline_cache.as_ref(),
                })
            };
            Ok(CachedPipeline {
                aov_pipelines: aov::pipeline_cache(&key.source),
                pipeline: pipeline("MuTracer native path tracer", &[]),
                guard_pipelines: protected.then(|| {
                    query_guard::Pipelines::new(
                        device.clone(),
                        layout.clone(),
                        shader.clone(),
                        scene.entry_point.clone(),
                        gpu.pipeline_cache.clone(),
                    )
                }),
                _shader: shader,
                layouts,
            })
        },
        |error| format!("Shader pipeline compilation failed: {error}").into(),
    )
}
/// One render's view of a shared scene (S2): its camera and trace uniforms,
/// accumulation outputs 10..13, the FRAME/OUTPUT groups binding them, and the
/// pipeline of its pattern/bevel-sample variant when it differs from the scene's.
const REFLECTED_RADIANCE_BINDING: u32 = 14;
/// Experimental compact pixel list of a per-pixel supplement target.
const PIXEL_LIST_BINDING: u32 = 17;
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

struct SampleTargets {
    texture: wgpu::Texture,
    group: wgpu::BindGroup,
    pixels: Vec<f32>,
}

impl SampleTargets {
    fn upload(&self, queue: &GpuQueue, limit: Option<f32>) {
        let clamped;
        let pixels = if let Some(limit) = limit {
            clamped = self.pixels.iter().map(|v| v.min(limit)).collect::<Vec<_>>();
            &clamped
        } else {
            &self.pixels
        };
        queue.write_texture(
            self.texture.as_image_copy(),
            bytemuck::cast_slice(pixels),
            wgpu::TexelCopyBufferLayout {
                offset: 0,
                bytes_per_row: Some(self.texture.width() * 4),
                rows_per_image: None,
            },
            self.texture.size(),
        );
    }
}

struct Target {
    radiance_cache: Option<radiance_cache::TargetCache>,
    sample_targets: Option<SampleTargets>,
    /// `[count, x | y << 16 ...]`, bottom row first, when the target dispatches
    /// its threads over a compact list instead of the image.
    pixel_list: Option<wgpu::Buffer>,
    reflected_radiance: Option<wgpu::Buffer>,
    query_guard: Option<query_guard::Guard>,
    workgroup_size: u32,
    caustic_sequence_offset: u32,
    caustics: Option<caustics::State>,
    aov_shader: wgpu::ShaderModule,
    aov_pipelines: aov::PipelineCache,
    width: u32,
    height: u32,
    buffers: HashMap<usize, wgpu::Buffer>,
    pipeline: Option<wgpu::ComputePipeline>,
    /// FRAME and OUTPUT groups.
    groups: [wgpu::BindGroup; 2],
    samples: u32,
    frames: Vec<[u8; 16]>,
    sampling_batch: Option<Mutex<sampling_batch::State>>,
    /// Disabled targets allocate no frame guides or geometry history.
    frame_inputs: Option<Box<denoiser_inputs::GpuFrameHistory>>,
    /// Test-only marker proving a render command buffer reached its final GPU pass.
    #[cfg(test)]
    dispatch_audit: Option<DispatchAudit>,
}
#[cfg(test)]
struct DispatchAudit {
    counts: wgpu::Buffer,
    sample: wgpu::Buffer,
    pipeline: wgpu::ComputePipeline,
    group: wgpu::BindGroup,
}
#[cfg(test)]
impl DispatchAudit {
    const SAMPLES: u64 = 16384;

    fn new(device: &wgpu::Device) -> Self {
        let counts = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("test-only completed render dispatch counts"),
            size: Self::SAMPLES * 4,
            usage: wgpu::BufferUsages::STORAGE
                | wgpu::BufferUsages::COPY_SRC
                | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        let sample = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("test-only dispatch sample index"),
            size: 4,
            usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        let layout = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("test-only dispatch audit layout"),
            entries: &[
                storage_layout(0, false),
                wgpu::BindGroupLayoutEntry {
                    binding: 1,
                    visibility: wgpu::ShaderStages::COMPUTE,
                    ty: wgpu::BindingType::Buffer {
                        ty: wgpu::BufferBindingType::Uniform,
                        has_dynamic_offset: false,
                        min_binding_size: None,
                    },
                    count: None,
                },
            ],
        });
        let module = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("test-only render dispatch tail marker"),
            source: wgpu::ShaderSource::Wgsl(
                "struct Counts { values: array<atomic<u32>> };\n@group(0) @binding(0) var<storage, read_write> counts: Counts;\n@group(0) @binding(1) var<uniform> sampleIndex: u32;\n@compute @workgroup_size(1) fn main() { atomicAdd(&counts.values[sampleIndex], 1u); }".into(),
            ),
        });
        let pipeline_layout = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label: Some("test-only dispatch audit pipeline layout"),
            bind_group_layouts: &[Some(&layout)],
            immediate_size: 0,
        });
        let pipeline = device.create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
            label: Some("test-only dispatch audit pipeline"),
            layout: Some(&pipeline_layout),
            module: &module,
            entry_point: Some("main"),
            compilation_options: Default::default(),
            cache: None,
        });
        let group = device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("test-only dispatch audit bindings"),
            layout: &layout,
            entries: &[
                wgpu::BindGroupEntry {
                    binding: 0,
                    resource: counts.as_entire_binding(),
                },
                wgpu::BindGroupEntry {
                    binding: 1,
                    resource: sample.as_entire_binding(),
                },
            ],
        });
        Self {
            counts,
            sample,
            pipeline,
            group,
        }
    }
}
impl Target {
    fn cache_for_sample(&self, sample: u32) -> Option<&radiance_cache::TargetCache> {
        self.radiance_cache
            .as_ref()
            .filter(|cache| sample < cache.samples)
    }

    fn dispatches_per_buffer(&self, additional: u32) -> u32 {
        if let Some(state) = self
            .sampling_batch
            .as_ref()
            .filter(|_| self.caustics.is_none())
        {
            additional.clamp(1, state.lock().unwrap().limit())
        } else {
            1
        }
    }
    fn sampling_flight_samples(&self, additional: u32) -> u32 {
        if self.sampling_batch.is_some() && self.caustics.is_none() {
            self.dispatches_per_buffer(additional)
        } else {
            additional
        }
    }
    fn timer_pairs(&self, additional: u32) -> u32 {
        additional.div_ceil(self.dispatches_per_buffer(additional))
            * self.caustics.as_ref().map_or(1, |c| c.pass_count())
    }
    #[allow(dead_code)]
    fn enable_frame_inputs(&mut self, gpu: &GpuDevice) -> &mut denoiser_inputs::GpuFrameHistory {
        self.frame_inputs.get_or_insert_with(|| {
            Box::new(denoiser_inputs::GpuFrameHistory::new(
                gpu.frame_device,
                [self.width, self.height],
            ))
        })
    }
    fn output(&self, kind: u32) -> Result<&wgpu::Buffer> {
        let id = match kind {
            0 => layout::resource::COLOR,
            1 => layout::resource::NORMAL,
            2 => layout::resource::ALBEDO,
            3 => layout::resource::SHADOW_CATCHER,
            _ => return Err("Unknown image kind".into()),
        };
        self.buffers
            .get(&id)
            .ok_or_else(|| "Missing output buffer".into())
    }
}
struct GpuScene {
    radiance_caches: Mutex<radiance_cache::Pool>,
    aov_pipelines: aov::PipelineCache,
    depth_shader: wgpu::ShaderModule,
    depth_pipeline: Arc<std::sync::OnceLock<depth::Pipeline>>,
    display_trace: Vec<u8>,
    retained: Option<scene::PreparedState>,
    gpu: GpuDevice,
    scene: Scene,
    buffers: HashMap<usize, wgpu::Buffer>,
    pipeline: wgpu::ComputePipeline,
    /// Layouts of `pipeline`; render targets bind their frame/output groups with them.
    layouts: Vec<wgpu::BindGroupLayout>,
    /// Whether `pipeline` is the HWRT production shader.
    hwrt_shader: bool,
    groups: Vec<wgpu::BindGroup>,
    textures: HashMap<usize, wgpu::Texture>,
    samplers: HashMap<usize, wgpu::Sampler>,
    hardware: Option<hardware::Resources>,
    query_guard: Option<query_guard::Guard>,
    compile_seconds: f64,
}
impl GpuScene {
    fn new(
        scene: Scene,
        options: &RenderOptions,
        assets: &Assets,
        gpu: GpuDevice,
    ) -> Result<(Self, Target)> {
        let (scene, target) = Self::new_reusing(scene, options, assets, gpu, None, None, true)?;
        Ok((scene, target.unwrap()))
    }
    fn new_reusing(
        scene: Scene,
        options: &RenderOptions,
        assets: &Assets,
        gpu: GpuDevice,
        reusable: Option<&HashMap<usize, wgpu::Buffer>>,
        reusable_hw: Option<&HashMap<hardware::HardwareBufferId, wgpu::Buffer>>,
        own_target: bool,
    ) -> Result<(Self, Option<Target>)> {
        // Drain validation/OOM errors before making a candidate scene visible to a context.
        with_error_scopes(
            &gpu.device,
            || {
                Self::upload(
                    scene,
                    options,
                    assets,
                    gpu.clone(),
                    reusable,
                    reusable_hw,
                    own_target,
                )
            },
            |error| {
                gpu.pipelines.lock().unwrap().clear();
                gpu.compilation
                    .cached
                    .store(0, std::sync::atomic::Ordering::Release);
                error.to_string().into()
            },
        )
    }

    fn upload(
        scene: Scene,
        options: &RenderOptions,
        assets: &Assets,
        gpu: GpuDevice,
        reusable: Option<&HashMap<usize, wgpu::Buffer>>,
        reusable_hw: Option<&HashMap<hardware::HardwareBufferId, wgpu::Buffer>>,
        own_target: bool,
    ) -> Result<(Self, Option<Target>)> {
        let read = |name: &AssetId| -> Result<Cow<'_, [u8]>> {
            assets
                .get(name)
                .map(|data| Cow::Borrowed(data.as_slice()))
                .ok_or_else(|| format!("Missing native resource {name:?}").into())
        };
        if scene.width == 0 || scene.height == 0 {
            return Err("Invalid capture".into());
        }
        let use_hwrt = options.flags & 4 != 0;
        if use_hwrt
            && !scene
                .hwrt
                .as_ref()
                .is_some_and(|capture| capture.eligible && capture.authoritative)
        {
            return Err(
                "Capture is not eligible for authoritative HWRT; use the raw scene API".into(),
            );
        }
        let device = &gpu.device;
        let queue = &gpu.queue;
        crate::image_limits::validate_target([scene.width, scene.height], &device.limits())?;
        for buffer in &scene.buffers {
            let allocation = match (buffer.id, scene.native_layout.as_ref()) {
                (1, Some(layout)) => {
                    layout.bvh_capacity_bytes.unwrap_or(buffer.size as usize) as u64
                }
                (2, Some(layout)) => layout
                    .instance_capacity
                    .unwrap_or(0)
                    .saturating_mul(160)
                    .max(buffer.size as usize) as u64,
                (3, Some(layout)) => layout
                    .attribute_capacity_bytes
                    .unwrap_or(buffer.size as usize) as u64,
                _ => buffer.size,
            };
            if allocation > device.limits().max_buffer_size
                || buffer.usage & wgpu::BufferUsages::STORAGE.bits() != 0
                    && allocation > u64::from(device.limits().max_storage_buffer_binding_size)
            {
                return Err(format!("Scene buffer {} requires {} bytes; selected GPU limits: buffer {}, storage binding {}. {}", buffer.id, allocation, device.limits().max_buffer_size, device.limits().max_storage_buffer_binding_size,
                    if !use_hwrt && buffer.id == 1 { "Use HWRT for a scene whose software BVH exceeds this limit." } else { "Reduce scene size or select a device with larger limits." }).into());
            }
        }
        for texture in &scene.textures {
            if texture.width.max(texture.height) > device.limits().max_texture_dimension_2d
                || texture.depth > device.limits().max_texture_array_layers
            {
                return Err("Scene texture exceeds the selected GPU's texture limits".into());
            }
        }
        runtime::init();
        let target_ids: Vec<_> = scene.bind_groups[layout::group::FRAME..]
            .iter()
            .flat_map(|group| &group.entries)
            .filter(|entry| {
                matches!(entry.kind, BindingKind::Buffer)
                    && entry.id != layout::resource::LIGHT_UNIFORM
            })
            .map(|entry| entry.id)
            .collect();
        let has_hardware = use_hwrt
            && !scene
                .hwrt
                .as_ref()
                .is_some_and(|capture| capture.authoritative && capture.geometries.is_empty());
        let source = String::from_utf8(
            read(if use_hwrt {
                scene
                    .hwrt
                    .as_ref()
                    .unwrap()
                    .shader
                    .as_ref()
                    .ok_or("Missing HWRT shader")?
            } else {
                &scene.shader
            })?
            .into_owned(),
        )?;
        let mut buffers = HashMap::new();
        let mut reused_bytes = 0u64;
        let mut allocated_bytes = 0u64;
        let mut textures = HashMap::new();
        let mut views = HashMap::new();
        let mut samplers = HashMap::new();
        let (compiled_result, hardware_result, compile_seconds) = std::thread::scope(|scope| {
            let compile_handle = scope.spawn(|| {
                let shader_started = Instant::now();
                let result = compile_pipeline(
                    &gpu,
                    &scene,
                    source,
                    has_hardware,
                    scene.entry_point == "main",
                )
                .map_err(|e| e.to_string());
                (result, shader_started.elapsed().as_secs_f64())
            });
            let upload_result: Result<Option<hardware::Resources>> = (|| {
                for buffer in &scene.buffers {
                    if !own_target && target_ids.contains(&buffer.id) {
                        continue;
                    }
                    let data = read(&buffer.resource)?;
                    if data.len() as u64 != buffer.size {
                        return Err("Capture buffer length mismatch".into());
                    }
                    let mut usage = wgpu::BufferUsages::from_bits(buffer.usage)
                        .ok_or("Invalid buffer usage")?;
                    if use_hwrt
                        && buffer.id == 3
                        && scene.native_layout.as_ref().is_some_and(|l| l.indexed)
                    {
                        usage |= wgpu::BufferUsages::BLAS_INPUT;
                    }
                    usage |= wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::COPY_SRC;
                    let allocation = match (buffer.id, scene.native_layout.as_ref()) {
                        (1, Some(layout)) => layout.bvh_capacity_bytes.unwrap_or(data.len()) as u64,
                        (2, Some(layout)) => layout
                            .instance_capacity
                            .unwrap_or(0)
                            .saturating_mul(160)
                            .max(data.len()) as u64,
                        (3, Some(layout)) => {
                            layout.attribute_capacity_bytes.unwrap_or(data.len()) as u64
                        }
                        _ => data.len() as u64,
                    };
                    let existing = reusable
                        .and_then(|buffers| buffers.get(&buffer.id))
                        .filter(|b| b.size() == allocation && b.usage() == usage);
                    let gpu_buffer = if let Some(existing) = existing {
                        write_scene_buffer(queue, existing, &data);
                        reused_bytes += buffer.size;
                        existing.clone()
                    } else {
                        allocated_bytes += allocation;
                        create_scene_buffer_reserved(
                            device,
                            queue,
                            &format!("MuTracer {:?}", buffer.resource),
                            &data,
                            usage,
                            allocation,
                        )
                    };
                    buffers.insert(buffer.id, gpu_buffer);
                }
                for texture in &scene.textures {
                    let gpu_texture = device.create_texture(&wgpu::TextureDescriptor {
                        label: Some("MuTracer texture"),
                        size: wgpu::Extent3d {
                            width: texture.width,
                            height: texture.height,
                            depth_or_array_layers: texture.depth,
                        },
                        mip_level_count: 1,
                        sample_count: 1,
                        dimension: wgpu::TextureDimension::D2,
                        format: texture.format,
                        usage: wgpu::TextureUsages::from_bits(texture.usage)
                            .ok_or("Invalid texture usage")?,
                        view_formats: &[],
                    });
                    for write in &texture.writes {
                        queue.write_texture(
                            wgpu::TexelCopyTextureInfo {
                                texture: &gpu_texture,
                                mip_level: 0,
                                origin: write.origin,
                                aspect: wgpu::TextureAspect::All,
                            },
                            &read(&write.resource)?,
                            write.layout,
                            write.size,
                        );
                    }
                    views.insert(
                        texture.id,
                        scene_texture_view(&scene, &gpu_texture, texture.id),
                    );
                    textures.insert(texture.id, gpu_texture);
                }
                for sampler in &scene.samplers {
                    samplers.insert(
                        *sampler,
                        device.create_sampler(&wgpu::SamplerDescriptor {
                            label: Some("MuTracer maps"),
                            mag_filter: wgpu::FilterMode::Linear,
                            min_filter: wgpu::FilterMode::Linear,
                            ..Default::default()
                        }),
                    );
                }
                let hardware = if has_hardware {
                    Some(hardware::prepare_reusing(
                        &device,
                        &queue,
                        scene.hwrt.as_ref().unwrap(),
                        assets,
                        Some(&buffers),
                        reusable_hw,
                    )?)
                } else {
                    None
                };
                Ok(hardware)
            })();
            let (compiled_result, compile_seconds) = compile_handle
                .join()
                .unwrap_or_else(|_| (Err("Shader pipeline thread panicked".to_string()), 0.0));
            (compiled_result, upload_result, compile_seconds)
        });
        let hardware = hardware_result?;
        let (compiled, cache_hit) = compiled_result?;
        let CachedPipeline {
            guard_pipelines,
            aov_pipelines,
            layouts,
            pipeline,
            _shader: depth_shader,
        } = compiled;
        let query_guard = guard_pipelines.map(|p| p.bind(&gpu, None)).transpose()?;
        if std::env::var_os("MUTRACER_NATIVE_PROFILE").is_some_and(|v| v == "1") {
            native_log!(
                "{}",
                json!({"nativeReuseProfile": {"pipelineCacheHit": cache_hit,
                "reusedBufferBytes": reused_bytes,"allocatedBufferBytes": allocated_bytes}})
            );
        }
        let independent_views = independent_texture_views(&scene, &views);
        let groups: Vec<_> = scene
            .bind_groups
            .iter()
            .take(if own_target {
                scene.bind_groups.len()
            } else {
                layout::group::FRAME
            })
            .zip(layouts.iter())
            .enumerate()
            .map(|(index, (group, layout))| {
                let mut entries: Vec<_> = group
                    .entries
                    .iter()
                    .map(|entry| wgpu::BindGroupEntry {
                        binding: entry.binding,
                        resource: match entry.kind {
                            BindingKind::Buffer => buffers[&entry.id].as_entire_binding(),
                            BindingKind::TextureArray(_) => {
                                wgpu::BindingResource::TextureViewArray(&independent_views)
                            }
                            BindingKind::Texture => {
                                wgpu::BindingResource::TextureView(&views[&entry.id])
                            }
                            BindingKind::Sampler => {
                                wgpu::BindingResource::Sampler(&samplers[&entry.id])
                            }
                        },
                    })
                    .collect();
                if index == layout::group::SCENE {
                    if let Some(resources) = &hardware {
                        entries.extend([
                            wgpu::BindGroupEntry {
                                binding: layout::hwrt_binding::ACCELERATION as u32,
                                resource: resources.tlas.as_binding(),
                            },
                            wgpu::BindGroupEntry {
                                binding: layout::hwrt_binding::INDICES as u32,
                                resource: resources.mapping.as_entire_binding(),
                            },
                        ]);
                    }
                }
                if index == layout::group::OUTPUT && scene.entry_point == "main" {
                    if let Some(guard) = &query_guard {
                        entries.extend(guard.resources.entries(&guard.resources.unused_flag));
                    }
                }
                device.create_bind_group(&wgpu::BindGroupDescriptor {
                    label: Some("MuTracer capture resources"),
                    layout,
                    entries: &entries,
                })
            })
            .collect();
        let display_trace = read(&AssetId::Packet(scene.rt_uniform))?.into_owned();
        let mut groups = groups;
        let target = if own_target {
            let target_buffers = target_ids
                .into_iter()
                .filter_map(|id| buffers.remove(&id).map(|b| (id, b)))
                .collect();
            Some(Target {
                radiance_cache: None,
                sample_targets: None,
                pixel_list: None,
                query_guard: query_guard.clone(),
                workgroup_size: 8,
                caustic_sequence_offset: 0,
                caustics: None,
                aov_shader: depth_shader.clone(),
                aov_pipelines: aov_pipelines.clone(),
                width: scene.width,
                height: scene.height,
                buffers: target_buffers,
                pipeline: None,
                groups: [
                    groups[layout::group::FRAME].clone(),
                    groups[layout::group::OUTPUT].clone(),
                ],
                samples: 0,
                frames: runtime::frames(options.bounces, options.seed)?,
                sampling_batch: sampling_batch::for_target(&gpu, use_hwrt, &display_trace, false),
                frame_inputs: None,
                reflected_radiance: None,
                #[cfg(test)]
                dispatch_audit: (std::env::var_os("MUTRACER_NATIVE_DISPATCH_AUDIT").as_deref()
                    == Some(std::ffi::OsStr::new("1")))
                .then(|| DispatchAudit::new(device)),
            })
        } else {
            None
        };
        groups.truncate(layout::group::FRAME);
        Ok((
            Self {
                radiance_caches: Default::default(),
                aov_pipelines,
                depth_shader,
                depth_pipeline: Default::default(),
                display_trace,
                retained: None,
                gpu,
                scene,
                buffers,
                pipeline,
                layouts,
                hwrt_shader: use_hwrt,
                groups,
                textures,
                samplers,
                hardware,
                query_guard,
                compile_seconds,
            },
            target,
        ))
    }
    fn add_samples(&self, target: &mut Target, additional: u32) -> Result<()> {
        let end = target
            .samples
            .checked_add(additional)
            .ok_or("Sample count overflow")?;
        if additional == 0 || end > 16384 {
            return Err("Total samples must be 1..16384".into());
        }
        while target.samples < end {
            let count = target.sampling_flight_samples(end - target.samples);
            self.add_samples_flight(target, count)?;
        }
        self.verify_sampling_target(target, end)?;
        Ok(())
    }
    fn sampling_group_rows(&self, target: &Target) -> u32 {
        let height = if target.query_guard.is_some() {
            4
        } else {
            target.workgroup_size
        };
        target.height.div_ceil(height)
    }
    fn add_samples_flight(&self, target: &mut Target, additional: u32) -> Result<()> {
        let mut admission = if target.sampling_batch.is_some() {
            Some(
                self.gpu
                    .sampling_admission
                    .flight
                    .lock()
                    .map_err(|_| "Metal sampling admission is poisoned")?,
            )
        } else {
            None
        };
        if admission
            .as_ref()
            .and_then(|slot| slot.as_ref())
            .is_some_and(|batch| !batch.is_retired())
        {
            admission
                .as_ref()
                .and_then(|slot| slot.as_ref())
                .unwrap()
                .check_deadline()?;
            // This API already blocks. An asynchronous job on the same device
            // may own the previous buffer even if its caller has not polled it.
            GpuDevice::wait(&self.gpu.device)?;
            self.gpu.loss.check()?;
            if admission
                .as_ref()
                .and_then(|slot| slot.as_ref())
                .is_some_and(|batch| !batch.is_retired())
            {
                return Err("Previous Metal sampling buffer did not retire after GPU wait".into());
            }
        }
        let timer =
            profiling::GpuTimer::new(&self.gpu.device, target.timer_pairs(additional), false);
        let completion =
            self.dispatch_target(target, target.samples, additional, timer.as_ref())?;
        let sampling_done = admission
            .as_ref()
            .map(|_| Arc::new(std::sync::atomic::AtomicBool::new(false)));
        if let Some(slot) = admission.as_mut() {
            let done = sampling_done.as_ref().unwrap().clone();
            let signal = done.clone();
            self.gpu.queue.on_submitted_work_done(move || {
                signal.store(true, std::sync::atomic::Ordering::Release)
            });
            **slot = Some(sampling_batch::Pending::new(completion.clone(), done));
        }
        drop(admission);
        crate::GpuDevice::wait(&self.gpu.device)?;
        let repaired = match completion.require_success("blocking render") {
            Ok(()) => false,
            Err(error) => {
                self.repair_target(
                    target,
                    target.samples,
                    target.samples + additional,
                    &completion,
                    error,
                )?;
                true
            }
        };
        // A successful repair drains/renews the queue. Its original ignored
        // buffers need not acquire a terminal Metal status to release admission.
        if let Some(done) = &sampling_done {
            self.gpu.release_sampling(done);
        }
        let gpu_ms = timer
            .filter(|_| !repaired)
            .as_ref()
            .and_then(|t| t.optional_milliseconds(&self.gpu.device, &self.gpu.queue));
        sampling_batch::completed(target, additional, gpu_ms, &completion, repaired);
        if profiling::gpu_enabled() {
            native_log!(
                "{}",
                json!({"nativeRenderProfile": {"firstSample": target.samples, "samples": additional, "kernelGpuMs": gpu_ms}})
            );
        }
        target.samples += additional;
        Ok(())
    }
    /// L1 coverage/background conversion; L0 remains a raw average.
    fn read_hdr(&self, target: &Target) -> Result<Vec<f32>> {
        self.verify_sampling_target(target, target.samples)?;
        hdr::read(
            &self.gpu,
            [target.output(0)?, target.output(1)?, target.output(2)?],
            [target.width, target.height],
            target.samples,
            display::Metadata::from_trace(&self.display_trace).opaque_background(),
        )
    }
    fn supports_radiance_cache(&self, reflected: bool, compact: bool) -> bool {
        let storage = self.scene.bind_groups.iter().flat_map(|group| &group.layout)
            .filter(|entry| matches!(entry.ty, wgpu::BindingType::Buffer {
                ty: wgpu::BufferBindingType::Storage { .. }, ..
            }))
            .count()
            + usize::from(reflected) + usize::from(compact)
            // Hardware indices and the Metal query receipt. Leave room for the
            // diagnostic guard window when that variant is active in tests.
            + usize::from(self.hardware.is_some())
            + usize::from(self.query_guard.is_some())
            + usize::from(cfg!(test) && self.query_guard.is_some());
        radiance_cache::fits(&self.gpu.device, storage)
    }

    /// Builds a render target from its AOT packet, reusing `previous` buffers of
    /// the same size. The accumulation restarts.
    fn target(
        &self,
        packet: scene::TargetPacket,
        size: [u32; 2],
        previous: Option<Target>,
    ) -> Result<Target> {
        self.target_with_list(packet, size, previous, false, None)
    }
    /// With `pixel_list`, threads trace the entries of a compact list that
    /// [`Self::set_sample_tiles`] fills from per-pixel targets.
    fn target_with_list(
        &self,
        packet: scene::TargetPacket,
        size: [u32; 2],
        previous: Option<Target>,
        pixel_list: bool,
        cache: Option<radiance_cache::Request>,
    ) -> Result<Target> {
        with_error_scopes(
            &self.gpu.device,
            || self.build_target(packet, size, previous, pixel_list, cache),
            |error| error.to_string().into(),
        )
    }
    fn build_target(
        &self,
        packet: scene::TargetPacket,
        size: [u32; 2],
        previous: Option<Target>,
        compact: bool,
        cache: Option<radiance_cache::Request>,
    ) -> Result<Target> {
        use layout::resource as res;
        crate::image_limits::validate_target(size, &self.gpu.device.limits())?;
        if self.scene.bind_groups[layout::group::OUTPUT].entries.len() != 4 {
            return Err("Render targets do not support instrumented scene outputs".into());
        }
        let device = &self.gpu.device;
        let queue = &self.gpu.queue;
        let caustic_packet = packet.caustics;
        let workgroup_size = caustic_packet
            .as_ref()
            .map_or(8, |p| p.metadata.workgroup_size);
        let caustic_guard = match &caustic_packet {
            Some(_) => caustics::QueryCheck::for_scene(self)?,
            None => None,
        };
        let mut target_scene = caustic_packet
            .as_ref()
            .map(|p| caustics::State::extend_scene(&self.scene, p))
            .unwrap_or_else(|| self.scene.clone());
        let radiance_cache = cache.map(|cache| {
            let caustic_flags = caustic_packet.as_ref().map_or(0, |p| p.metadata.flags & 6);
            self.radiance_caches.lock().unwrap().select(
                device,
                cache,
                &packet.trace,
                caustic_flags,
                previous
                    .as_ref()
                    .and_then(|target| target.radiance_cache.as_ref()),
            )
        });
        if radiance_cache.is_some() {
            target_scene.bind_groups[layout::group::OUTPUT]
                .layout
                .extend(radiance_cache::trace_layout());
        }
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
        if caustic_guard.is_some() {
            target_scene.bind_groups[layout::group::OUTPUT]
                .layout
                .extend(query_guard::layout_entries(
                    #[cfg(test)]
                    false,
                ));
        }
        if compact {
            if packet.shader.is_none() || caustic_packet.is_some() {
                return Err("Compact pixel dispatch needs a target shader without caustics".into());
            }
            target_scene.bind_groups[layout::group::OUTPUT].layout.push(
                wgpu::BindGroupLayoutEntry {
                    binding: PIXEL_LIST_BINDING,
                    visibility: wgpu::ShaderStages::COMPUTE,
                    ty: wgpu::BindingType::Buffer {
                        ty: wgpu::BufferBindingType::Storage { read_only: true },
                        has_dynamic_offset: false,
                        min_binding_size: None,
                    },
                    count: None,
                },
            );
        }
        if packet.capture_reflections {
            target_scene.bind_groups[layout::group::OUTPUT].layout.push(
                wgpu::BindGroupLayoutEntry {
                    binding: REFLECTED_RADIANCE_BINDING,
                    visibility: wgpu::ShaderStages::COMPUTE,
                    ty: wgpu::BindingType::Buffer {
                        ty: wgpu::BufferBindingType::Storage { read_only: false },
                        has_dynamic_offset: false,
                        min_binding_size: None,
                    },
                    count: None,
                },
            );
        }
        let (pipeline, layouts, aov_shader, aov_pipelines, query_guard) = match packet.shader {
            Some(source) => {
                let source = if radiance_cache.is_some() {
                    radiance_cache::shader_for_naga(&source)?
                } else {
                    source
                };
                let (compiled, _) = compile_pipeline(
                    &self.gpu,
                    &target_scene,
                    if caustic_guard.is_some() {
                        query_guard::instrument_caustic(&source, false)?
                    } else if compact {
                        compact_dispatch_shader(&source, workgroup_size)?
                    } else {
                        source
                    },
                    self.hardware.is_some(),
                    caustic_packet.is_none(),
                )?;
                (
                    Some(compiled.pipeline),
                    compiled.layouts,
                    compiled._shader,
                    compiled.aov_pipelines,
                    compiled
                        .guard_pipelines
                        .map(|p| p.bind(&self.gpu, self.query_guard.as_ref()))
                        .transpose()?,
                )
            }
            None => (
                None,
                self.layouts.clone(),
                self.depth_shader.clone(),
                self.aov_pipelines.clone(),
                self.query_guard.clone(),
            ),
        };
        let pixels = size[0] as u64 * size[1] as u64;
        let (mut reusable, mut frame_inputs) = previous
            .map(|t| (t.buffers, t.frame_inputs))
            .unwrap_or_default();
        if let Some(history) = &mut frame_inputs {
            history.resize(size);
        }
        let mut buffers = HashMap::new();
        let mut clear = Vec::new();
        for (id, bytes) in [
            (res::CAMERA, camera_bytes),
            (res::TRACE_UNIFORM, layout::ray_uniform::BYTES as u64),
            (res::COLOR, pixels * 16),
            (res::NORMAL, pixels * 16),
            (res::ALBEDO, pixels * 16),
            (res::SHADOW_CATCHER, pixels * 48),
        ] {
            let usage = wgpu::BufferUsages::from_bits(
                self.scene
                    .buffers
                    .iter()
                    .find(|b| b.id == id)
                    .ok_or("Missing target buffer declaration")?
                    .usage,
            )
            .ok_or("Invalid target buffer usage")?
                | wgpu::BufferUsages::COPY_DST;
            let buffer = match reusable.remove(&id).filter(|b| b.size() == bytes) {
                Some(buffer) => {
                    clear.push(id);
                    buffer
                }
                None => device.create_buffer(&wgpu::BufferDescriptor {
                    label: Some("MuTracer render target"),
                    size: bytes,
                    usage,
                    mapped_at_creation: false,
                }),
            };
            buffers.insert(id, buffer);
        }
        // A discarded camera upload or reused-buffer clear would invalidate
        // both independent replays even if their images agreed.
        let caustic_setup =
            (caustic_packet.is_some() && self.hwrt_shader && queue.observed.available())
                .then(native_completion::Recording::new);
        queue.write_buffer(&buffers[&res::CAMERA], 0, &packet.camera);
        queue.write_buffer(&buffers[&res::TRACE_UNIFORM], 0, &packet.trace);
        if !clear.is_empty() {
            let mut encoder = device.create_command_encoder(&Default::default());
            for id in clear.into_iter().filter(|id| *id >= res::COLOR) {
                encoder.clear_buffer(&buffers[&id], 0, None);
            }
            queue.submit([encoder.finish()]);
        }
        let caustics = caustic_packet
            .map(|packet| {
                caustics::State::new(
                    &self.gpu,
                    packet,
                    &layouts,
                    &self.scene,
                    &self.buffers,
                    &self.textures,
                    &self.samplers,
                    &buffers,
                    size,
                    caustic_guard,
                )
            })
            .transpose()?;
        if let Some(recording) = caustic_setup {
            queue.submit([]);
            recording
                .finish()
                .verify_stage(&self.gpu, "caustic target initialization")?;
        }
        let pixel_list = compact.then(|| {
            device.create_buffer(&wgpu::BufferDescriptor {
                label: Some("Compact pixel list"),
                size: (pixels + 1) * 4,
                usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_DST,
                mapped_at_creation: false,
            })
        });
        let reflected_radiance = packet.capture_reflections.then(|| {
            device.create_buffer(&wgpu::BufferDescriptor {
                label: Some("Reflected radiance accumulation"),
                size: pixels * 16,
                usage: wgpu::BufferUsages::STORAGE
                    | wgpu::BufferUsages::COPY_SRC
                    | wgpu::BufferUsages::COPY_DST,
                mapped_at_creation: false,
            })
        });
        let group = |index: usize, entries: &[(usize, &wgpu::Buffer)]| {
            let mut entries: Vec<_> = entries
                .iter()
                .map(|(binding, buffer)| wgpu::BindGroupEntry {
                    binding: *binding as u32,
                    resource: buffer.as_entire_binding(),
                })
                .collect();
            if index == layout::group::OUTPUT {
                if let Some(cache) = &radiance_cache {
                    entries.extend(cache.entries());
                }
                if let Some(buffer) = &reflected_radiance {
                    entries.push(wgpu::BindGroupEntry {
                        binding: REFLECTED_RADIANCE_BINDING,
                        resource: buffer.as_entire_binding(),
                    });
                }
                if let Some(buffer) = &pixel_list {
                    entries.push(wgpu::BindGroupEntry {
                        binding: PIXEL_LIST_BINDING,
                        resource: buffer.as_entire_binding(),
                    });
                }
                if let Some(check) = caustics.as_ref().and_then(|c| c.query_check.as_ref()) {
                    entries.extend(check.entries());
                } else if let Some(guard) = &query_guard {
                    entries.extend(guard.resources.entries(&guard.resources.unused_flag));
                }
            }
            device.create_bind_group(&wgpu::BindGroupDescriptor {
                label: Some("MuTracer render target resources"),
                layout: &layouts[index],
                entries: &entries,
            })
        };
        let frame = group(
            layout::group::FRAME,
            &[
                (layout::frame_binding::CAMERA, &buffers[&res::CAMERA]),
                (
                    layout::frame_binding::TRACE_UNIFORM,
                    &buffers[&res::TRACE_UNIFORM],
                ),
                (
                    layout::frame_binding::LIGHT_UNIFORM,
                    &self.buffers[&res::LIGHT_UNIFORM],
                ),
            ],
        );
        let output = group(
            layout::group::OUTPUT,
            &[
                (
                    layout::output_binding::COLOR,
                    caustics
                        .as_ref()
                        .and_then(|c| c.pt_color.as_ref())
                        .unwrap_or(&buffers[&res::COLOR]),
                ),
                (layout::output_binding::NORMAL, &buffers[&res::NORMAL]),
                (layout::output_binding::ALBEDO, &buffers[&res::ALBEDO]),
                (
                    layout::output_binding::SHADOW_CATCHER,
                    &buffers[&res::SHADOW_CATCHER],
                ),
            ],
        );
        let offset = layout::ray_uniform::SAMPLE_SEQUENCE_OFFSET;
        let caustic_sequence_offset =
            u32::from_le_bytes(packet.trace[offset..offset + 4].try_into().unwrap());
        let sampling_batch = sampling_batch::for_target(
            &self.gpu,
            self.hwrt_shader,
            &packet.trace,
            caustics.is_some(),
        );
        Ok(Target {
            radiance_cache,
            sample_targets: None,
            pixel_list,
            reflected_radiance,
            query_guard,
            workgroup_size,
            caustic_sequence_offset,
            caustics,
            aov_shader,
            aov_pipelines,
            width: size[0],
            height: size[1],
            buffers,
            pipeline,
            groups: [frame, output],
            samples: 0,
            sampling_batch,
            frames: packet.frames,
            frame_inputs,
            #[cfg(test)]
            dispatch_audit: (std::env::var_os("MUTRACER_NATIVE_DISPATCH_AUDIT").as_deref()
                == Some(std::ffi::OsStr::new("1")))
            .then(|| DispatchAudit::new(device)),
        })
    }
    fn set_sample_tiles(&self, target: &mut Target, tiles: &[u32], tile: u32) -> Result<()> {
        use layout::{group::TEXTURES, ray_uniform::ADAPTIVE_SAMPLING, resource};
        with_error_scopes(
            &self.gpu.device,
            || {
                let texture = self.gpu.device.create_texture(&wgpu::TextureDescriptor {
                    label: Some("Offline sample targets"),
                    size: wgpu::Extent3d {
                        width: target.width,
                        height: target.height,
                        depth_or_array_layers: 1,
                    },
                    mip_level_count: 1,
                    sample_count: 1,
                    dimension: wgpu::TextureDimension::D2,
                    format: wgpu::TextureFormat::R32Float,
                    usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST,
                    view_formats: &[],
                });
                let group = self.texture_group(TEXTURES, Some((resource::DISPLACEMENT, &texture)));
                let tile = tile.max(1) as usize;
                let columns = (target.width as usize).div_ceil(tile);
                let mut pixels = Vec::with_capacity((target.width * target.height) as usize);
                for y in (0..target.height).rev() {
                    let row = y as usize / tile * columns;
                    for x in 0..target.width {
                        pixels.push(tiles[row + x as usize / tile] as f32);
                    }
                }
                if let Some(list) = &target.pixel_list {
                    // Order by descending target, so each pass's remaining
                    // pixels form a prefix and fill whole SIMD groups.
                    let mut entries = pixels
                        .iter()
                        .enumerate()
                        .filter(|(_, n)| **n > 0.)
                        .map(|(i, n)| {
                            let (x, y) = (i as u32 % target.width, i as u32 / target.width);
                            (std::cmp::Reverse(*n as u32), x | y << 16)
                        })
                        .collect::<Vec<_>>();
                    entries.sort_unstable();
                    let mut words = Vec::with_capacity(entries.len() + 1);
                    words.push(entries.len() as u32);
                    words.extend(entries.into_iter().map(|(_, packed)| packed));
                    self.gpu
                        .queue
                        .write_buffer(list, 0, bytemuck::cast_slice(&words));
                }
                let targets = SampleTargets {
                    texture,
                    group,
                    pixels,
                };
                targets.upload(&self.gpu.queue, None);
                self.gpu.queue.write_buffer(
                    &target.buffers[&resource::TRACE_UNIFORM],
                    ADAPTIVE_SAMPLING as u64,
                    &1i32.to_le_bytes(),
                );
                if let Some(batch) = &target.sampling_batch {
                    batch
                        .lock()
                        .unwrap()
                        .write_trace(ADAPTIVE_SAMPLING, &1i32.to_le_bytes());
                }
                target.sample_targets = Some(targets);
                Ok(())
            },
            |e| e.to_string().into(),
        )
    }

    fn sample_texture_group<'a>(&'a self, target: &'a Target) -> &'a wgpu::BindGroup {
        target
            .sample_targets
            .as_ref()
            .map_or(&self.groups[layout::group::TEXTURES], |t| &t.group)
    }

    /// Submits samples `start..start + additional` of a target without waiting.
    fn dispatch_target(
        &self,
        target: &Target,
        start: u32,
        additional: u32,
        timer: Option<&profiling::GpuTimer>,
    ) -> Result<native_completion::Batch> {
        let end = start
            .checked_add(additional)
            .ok_or("Sample count overflow")?;
        if additional == 0 || end > 16384 {
            return Err("Total samples must be 1..16384".into());
        }
        if target.dispatches_per_buffer(additional) > 1
            || (target.sampling_batch.is_some() && target.query_guard.is_some())
        {
            return self.dispatch_target_batched(target, start, additional, timer);
        }
        let checkpoint = target
            .caustics
            .as_ref()
            .filter(|_| self.hwrt_shader && self.gpu.queue.observed.available())
            .map(|caustics| recovery::CausticCheckpoint::capture(self, target, caustics, start));
        let mut batch = self.dispatch_single_samples(target, start, end, timer)?;
        batch.caustic_checkpoint = checkpoint.map(Box::new);
        Ok(batch)
    }

    fn dispatch_single_samples(
        &self,
        target: &Target,
        start: u32,
        end: u32,
        timer: Option<&profiling::GpuTimer>,
    ) -> Result<native_completion::Batch> {
        let device = &self.gpu.device;
        let queue = &self.gpu.queue;
        let samples = start..end;
        let groups = [
            &self.groups[layout::group::SCENE],
            target
                .caustics
                .as_ref()
                .map(|c| &c.textures)
                .unwrap_or_else(|| self.sample_texture_group(target)),
            &target.groups[0],
            &target.groups[1],
        ];
        let uniform = &target.buffers[&layout::resource::TRACE_UNIFORM];
        let pipeline = target.pipeline.as_ref().unwrap_or(&self.pipeline);
        let completion = native_completion::Recording::new();
        #[cfg(test)]
        let partial = {
            let mut injection = self.gpu.recovery_test.lock().unwrap();
            injection
                .partial_sample
                .filter(|s| (start..end).contains(s))
                .inspect(|_| injection.partial_sample = None)
        };
        let check = target
            .caustics
            .as_ref()
            .and_then(|c| c.query_check.as_ref());
        let mut health = None;
        for sample in samples {
            #[cfg(test)]
            if partial.is_some_and(|s| sample > s) {
                continue;
            }
            let frame = &target.frames[sample as usize];
            queue.write_buffer(
                uniform,
                layout::ray_uniform::SAMPLE_COUNT as u64,
                &frame[0..4],
            );
            queue.write_buffer(uniform, layout::ray_uniform::BOUNCES as u64, &frame[4..8]);
            queue.write_buffer(
                uniform,
                layout::ray_uniform::SEQUENCE_SEED as u64,
                &frame[8..12],
            );
            #[cfg(test)]
            if let Some(audit) = &target.dispatch_audit {
                queue.write_buffer(&audit.sample, 0, &sample.to_le_bytes());
            }
            let mut encoder = device.create_command_encoder(&wgpu::CommandEncoderDescriptor {
                label: Some("MuTracer path trace sample"),
            });
            if sample == start {
                if let Some(check) = check {
                    encoder.clear_buffer(&check.flag, 0, None);
                }
            }
            let pair = (sample - start) * target.caustics.as_ref().map_or(1, |c| c.pass_count());
            let pt_pair = pair + target.caustics.as_ref().map_or(0, |c| c.pt_pair());
            // Browser emission uses its f32 sampleCount, including the sequence offset.
            let sample_count = f32::from_le_bytes(frame[..4].try_into().unwrap()).max(0.);
            let batch = caustics::emission_batch(sample_count, target.caustic_sequence_offset);
            if let Some(c) = &target.caustics {
                c.before(
                    &self.gpu,
                    &mut encoder,
                    [groups[0], groups[1], groups[2]],
                    sample,
                    batch,
                    timer,
                    pair,
                );
            }
            let cache = target.cache_for_sample(sample);
            {
                let mut pass = encoder.begin_compute_pass(&wgpu::ComputePassDescriptor {
                    label: Some("MuTracer path trace"),
                    timestamp_writes: timer.map(|t| {
                        let mut timing = t.pass(pt_pair);
                        if cache.is_some() {
                            timing.end_of_pass_write_index = None;
                        }
                        timing
                    }),
                    ..Default::default()
                });
                pass.set_pipeline(pipeline);
                for (index, group) in groups.iter().enumerate() {
                    pass.set_bind_group(index as u32, *group, &[]);
                }
                pass.dispatch_workgroups(
                    target.width.div_ceil(target.workgroup_size),
                    {
                        let rows = self.sampling_group_rows(target);
                        #[cfg(test)]
                        let rows = if partial == Some(sample) {
                            rows / 2
                        } else {
                            rows
                        };
                        rows
                    },
                    1,
                );
            }
            if let Some(cache) = cache {
                cache.update(
                    &mut encoder,
                    timer.map(|t| {
                        let mut timing = t.pass(pt_pair);
                        timing.beginning_of_pass_write_index = None;
                        timing
                    }),
                );
            }
            if let Some(c) = &target.caustics {
                c.after(
                    &self.gpu,
                    &mut encoder,
                    [groups[0], groups[1], groups[2]],
                    batch,
                    timer,
                    pt_pair + 1,
                );
            }
            #[cfg(test)]
            if let Some(audit) = &target.dispatch_audit {
                let mut pass = encoder.begin_compute_pass(&wgpu::ComputePassDescriptor {
                    label: Some("test-only command buffer completion marker"),
                    timestamp_writes: None,
                });
                pass.set_pipeline(&audit.pipeline);
                pass.set_bind_group(0, &audit.group, &[]);
                pass.dispatch_workgroups(1, 1, 1);
            }
            if sample + 1 == end {
                health = check
                    .map(|check| query_guard::Receipt::copy(&self.gpu, &check.flag, &mut encoder));
                if let Some(t) = timer {
                    t.resolve(&mut encoder);
                }
            }
            if let Some(cache) = cache {
                cache.record_submission();
            }
            queue.submit([encoder.finish()]);
            #[cfg(test)]
            {
                self.gpu.recovery_test.lock().unwrap().submissions += 1;
            }
        }
        #[allow(unused_mut)]
        let mut batch = completion.finish();
        if let Some(receipt) = health {
            receipt.map();
            batch.health = Some(receipt);
        }
        #[cfg(test)]
        if partial.is_some() {
            batch.injected_error = Some("controlled partial flight failure".into());
            batch.injected_kind = Some(native_completion::injected_metal_errors(&[2, 1]));
        }
        Ok(batch)
    }
    fn read_target(&self, target: &Target, kind: u32) -> Result<Vec<u8>> {
        if target.samples == 0 {
            return Err("No completed samples".into());
        }
        self.verify_sampling_target(target, target.samples)?;
        read_average(
            &self.gpu.device,
            &self.gpu.queue,
            target.output(kind)?,
            target.width,
            target.height,
            target.samples,
        )
    }
    #[cfg(test)]
    pub(crate) fn read_dispatch_audit(
        &self,
        target: &Target,
        start: u32,
        end: u32,
    ) -> Result<Vec<u32>> {
        let audit = target
            .dispatch_audit
            .as_ref()
            .ok_or("Dispatch audit is not enabled")?;
        if start > end || u64::from(end) > DispatchAudit::SAMPLES {
            return Err("Dispatch audit sample range is invalid".into());
        }
        let bytes = self.gpu.queue.read_buffer(
            &self.gpu.device,
            audit.counts.slice(u64::from(start) * 4..u64::from(end) * 4),
        )?;
        Ok(bytemuck::pod_collect_to_vec(&bytes))
    }
    fn reset_target(&self, target: &mut Target) -> Result<()> {
        let proof = (target.query_guard.is_some()
            || (target.caustics.is_some()
                && self.hwrt_shader
                && self.gpu.queue.observed.available()))
        .then(native_completion::Recording::new);
        let mut encoder = self.gpu.device.create_command_encoder(&Default::default());
        for id in layout::resource::COLOR..=layout::resource::SHADOW_CATCHER {
            encoder.clear_buffer(&target.buffers[&id], 0, None);
        }
        if let Some(buffer) = &target.reflected_radiance {
            encoder.clear_buffer(buffer, 0, None);
        }
        #[cfg(test)]
        if let Some(audit) = &target.dispatch_audit {
            encoder.clear_buffer(&audit.counts, 0, None);
        }
        self.gpu.queue.submit([encoder.finish()]);
        crate::GpuDevice::wait(&self.gpu.device)?;
        if let Some(proof) = proof {
            proof
                .finish()
                .require_success("empty sampling checkpoint")?;
        }
        target.samples = 0;
        if let Some(state) = &target.sampling_batch {
            state.lock().unwrap().reset_accumulation();
        }
        Ok(())
    }
    fn validate_lighting(
        &self,
        updates: &scene::LightingUpdates,
        target: Option<&Target>,
    ) -> Result<()> {
        use layout::resource as res;
        for (id, offset, width, height, data) in updates {
            if *id < layout::resource::ATLAS {
                let size = if let Some(buffer) = self
                    .buffers
                    .get(id)
                    .or_else(|| target.and_then(|t| t.buffers.get(id)))
                {
                    buffer.size()
                } else if target.is_none() && matches!(*id, res::CAMERA | res::TRACE_UNIFORM) {
                    // Shared scenes validate declaration sizes; update_lighting
                    // then skips CAMERA/TRACE_UNIFORM writes without a target.
                    self.scene
                        .buffers
                        .iter()
                        .find(|b| b.id == *id)
                        .ok_or("Missing updated scene buffer")?
                        .size
                } else {
                    return Err("Missing updated scene buffer".into());
                };
                if *offset > size || data.len() as u64 > size - offset {
                    return Err(format!("Full scene commit required: scene write exceeds buffer (resource={id}, offset={offset}, bytes={}, capacity={size})", data.len()).into());
                }
            } else {
                let texture = self.textures.get(id).ok_or("Missing lighting texture")?;
                // A texture write's destination is its array layer.
                if *offset >= u64::from(texture.depth_or_array_layers()) {
                    return Err("Texture write layer out of range".into());
                }
                // Environment, background and light sampling textures are
                // recreated at the new shape; other textures need a full commit.
                if (texture.width() != *width || texture.height() != *height)
                    && !RESIZABLE_TEXTURES.contains(id)
                {
                    return Err("Full scene commit required: texture shape changed".into());
                }
                let bpp = texture.format().block_copy_size(None).unwrap_or(0) as usize;
                if data.len() != *width as usize * *height as usize * bpp {
                    return Err("Lighting texture size mismatch".into());
                }
            }
        }
        Ok(())
    }
    /// Grows resident scene buffers before an incremental write exceeds their allocation.
    /// The old prefix is copied on GPU and all bind groups that reference the resource are rebuilt.
    fn grow_updated_buffers(&mut self, updates: &scene::LightingUpdates) -> Result<()> {
        let mut grown = Vec::new();
        for (id, offset, _, _, data) in updates {
            if *id >= layout::resource::ATLAS {
                continue;
            }
            let Some(current) = self.buffers.get(id) else {
                continue;
            };
            let started = std::time::Instant::now();
            let required = offset.saturating_add(data.len() as u64);
            if required <= current.size() {
                continue;
            }
            let old_size = current.size();
            let size = required.max(old_size.saturating_mul(2)).div_ceil(256) * 256;
            if size > self.gpu.device.limits().max_buffer_size {
                return Err(format!(
                    "Scene buffer {id} growth to {size} bytes exceeds device limit"
                )
                .into());
            }
            let usage =
                current.usage() | wgpu::BufferUsages::COPY_SRC | wgpu::BufferUsages::COPY_DST;
            let replacement = self.gpu.device.create_buffer(&wgpu::BufferDescriptor {
                label: Some("MuTracer grown scene buffer"),
                size,
                usage,
                mapped_at_creation: false,
            });
            let mut encoder = self.gpu.device.create_command_encoder(&Default::default());
            encoder.copy_buffer_to_buffer(current, 0, &replacement, 0, old_size);
            self.gpu.queue.submit([encoder.finish()]);
            self.buffers.insert(*id, replacement);
            if let Some(record) = self.scene.buffers.iter_mut().find(|b| b.id == *id) {
                record.size = size;
            }
            if let Some(layout) = &mut self.scene.native_layout {
                match *id {
                    1 => layout.bvh_capacity_bytes = Some(size as usize),
                    2 => layout.instance_capacity = Some((size / 160) as usize),
                    3 => layout.attribute_capacity_bytes = Some(size as usize),
                    _ => {}
                }
            }
            if std::env::var_os("MUTRACER_NATIVE_PROFILE").is_some_and(|v| v == "1") {
                native_log!(
                    "{}",
                    json!({"nativeSceneBufferGrowth": {"resource": id, "oldBytes": old_size, "newBytes": size, "ms": started.elapsed().as_secs_f64()*1000.}})
                );
            }
            grown.push(*id);
        }
        if grown.is_empty() {
            return Ok(());
        }
        let views: HashMap<_, _> = self
            .textures
            .iter()
            .map(|(id, texture)| (*id, scene_texture_view(&self.scene, texture, *id)))
            .collect();
        let independent_views = independent_texture_views(&self.scene, &views);
        for (index, group) in self.scene.bind_groups.iter().enumerate() {
            if !group
                .entries
                .iter()
                .any(|entry| matches!(entry.kind, BindingKind::Buffer) && grown.contains(&entry.id))
            {
                continue;
            }
            let mut entries: Vec<_> = group
                .entries
                .iter()
                .map(|entry| wgpu::BindGroupEntry {
                    binding: entry.binding,
                    resource: match entry.kind {
                        BindingKind::Buffer => self.buffers[&entry.id].as_entire_binding(),
                        BindingKind::TextureArray(_) => {
                            wgpu::BindingResource::TextureViewArray(&independent_views)
                        }
                        BindingKind::Texture => {
                            wgpu::BindingResource::TextureView(&views[&entry.id])
                        }
                        BindingKind::Sampler => {
                            wgpu::BindingResource::Sampler(&self.samplers[&entry.id])
                        }
                    },
                })
                .collect();
            if index == layout::group::SCENE && self.scene.hwrt.is_some() {
                let hardware = self
                    .hardware
                    .as_ref()
                    .ok_or("Missing HWRT resources during buffer growth")?;
                entries.extend([
                    wgpu::BindGroupEntry {
                        binding: layout::hwrt_binding::ACCELERATION as u32,
                        resource: hardware.tlas.as_binding(),
                    },
                    wgpu::BindGroupEntry {
                        binding: layout::hwrt_binding::INDICES as u32,
                        resource: hardware.mapping.as_entire_binding(),
                    },
                ]);
            }
            self.groups[index] = self
                .gpu
                .device
                .create_bind_group(&wgpu::BindGroupDescriptor {
                    label: Some("MuTracer grown scene bindings"),
                    layout: &self.pipeline.get_bind_group_layout(index as u32),
                    entries: &entries,
                });
        }
        if profiling::enabled() {
            native_log!(
                "{}",
                json!({"nativeBufferGrowth": grown.iter().map(|id| json!({"resource":id,"bytes":self.buffers[id].size()})).collect::<Vec<_>>()})
            );
        }
        Ok(())
    }
    fn prepare_geometry_hardware(
        &self,
        updates: &scene::LightingUpdates,
    ) -> Result<
        Option<(
            hardware::Resources,
            hardware::Capture,
            wgpu::BindGroup,
            Option<wgpu::Buffer>,
        )>,
    > {
        let Some(_current) = self.scene.hwrt.as_ref().filter(|_| self.hardware.is_some()) else {
            return Ok(None);
        };
        // Geometry refits carry changed BLAS writes but no metadata packet;
        // append and transform packets can supply an updated layout.
        let mut hardware_updates = updates.clone();
        if hardware_updates.native_layout.is_none() {
            hardware_updates.native_layout = self.scene.native_layout.clone();
        }
        if updates.changed_blases.is_some() {
            let capture = if updates.native_layout.is_none() {
                // Vertex refits carry source-order dirty instance spans, not a
                // complete replacement. Preserve every unaffected instance and
                // apply each span at its destination before rebuilding the TLAS.
                let mut capture = _current.clone();
                let plan = self
                    .hardware
                    .as_ref()
                    .unwrap()
                    .transform_plan(&capture, updates)?;
                for (index, instance, _) in plan.instances {
                    capture.instances[index] = instance;
                }
                capture
            } else {
                self.retained
                    .as_ref()
                    .ok_or("Missing retained geometry")?
                    .hardware_geometry(&hardware_updates)?
                    .0
            };
            return with_error_scopes(
                &self.gpu.device,
                || -> Result<_> {
                    for (id, destination, data) in &updates.hardware_writes {
                        if *id == 3 {
                            self.gpu
                                .queue
                                .write_buffer(&self.buffers[&3], *destination, data);
                        }
                    }
                    let resources = self.hardware.as_ref().unwrap().rebuild_changed(
                        &self.gpu.device,
                        &self.gpu.queue,
                        &capture,
                        updates,
                        &self.buffers,
                    )?;
                    let entries = vec![
                        wgpu::BindGroupEntry {
                            binding: 0,
                            resource: self.buffers[&1].as_entire_binding(),
                        },
                        wgpu::BindGroupEntry {
                            binding: 1,
                            resource: self.buffers[&2].as_entire_binding(),
                        },
                        wgpu::BindGroupEntry {
                            binding: 2,
                            resource: self.buffers[&3].as_entire_binding(),
                        },
                        wgpu::BindGroupEntry {
                            binding: 3,
                            resource: self.buffers[&4].as_entire_binding(),
                        },
                        wgpu::BindGroupEntry {
                            binding: layout::hwrt_binding::ACCELERATION as u32,
                            resource: resources.tlas.as_binding(),
                        },
                        wgpu::BindGroupEntry {
                            binding: layout::hwrt_binding::INDICES as u32,
                            resource: resources.mapping.as_entire_binding(),
                        },
                    ];
                    let group = self
                        .gpu
                        .device
                        .create_bind_group(&wgpu::BindGroupDescriptor {
                            label: Some("MuTracer changed geometry bindings"),
                            layout: &self.pipeline.get_bind_group_layout(0),
                            entries: &entries,
                        });
                    Ok(Some((resources, capture, group, None)))
                },
                |error| {
                    format!("Full scene commit required: changed BLAS preparation: {error}").into()
                },
            );
        }
        let (capture, assets) = self
            .retained
            .as_ref()
            .ok_or("Missing retained geometry")?
            .hardware_geometry(&hardware_updates)
            .map_err(|error| format!("Full scene commit required: {error}"))?;
        let device = &self.gpu.device;
        with_error_scopes(
            device,
            || {
                let attributes = if capture.indexed {
                    Some(
                        device.create_buffer_init(&wgpu::util::BufferInitDescriptor {
                            label: Some("MuTracer candidate attributes"),
                            contents: assets
                                .get(&AssetId::Packet(3))
                                .ok_or("Missing updated attributes")?,
                            usage: self.buffers[&3].usage(),
                        }),
                    )
                } else {
                    None
                };
                let mut candidate_buffers = self.buffers.clone();
                if let Some(buffer) = &attributes {
                    candidate_buffers.insert(3, buffer.clone());
                }
                let result = hardware::prepare(
                    device,
                    &self.gpu.queue,
                    &capture,
                    &assets,
                    Some(&candidate_buffers),
                )
                .map(|resources| {
                    let mut entries: Vec<_> = (0..4)
                        .map(|i| wgpu::BindGroupEntry {
                            binding: i,
                            resource: candidate_buffers[&(i as usize + 1)].as_entire_binding(),
                        })
                        .collect();
                    entries.extend([
                        wgpu::BindGroupEntry {
                            binding: layout::hwrt_binding::ACCELERATION as u32,
                            resource: resources.tlas.as_binding(),
                        },
                        wgpu::BindGroupEntry {
                            binding: layout::hwrt_binding::INDICES as u32,
                            resource: resources.mapping.as_entire_binding(),
                        },
                    ]);
                    let group = device.create_bind_group(&wgpu::BindGroupDescriptor {
                        label: Some("MuTracer updated geometry"),
                        layout: &self.pipeline.get_bind_group_layout(0),
                        entries: &entries,
                    });
                    (resources, capture, group, attributes)
                });
                result.map(Some)
            },
            |error| {
                format!("Full scene commit required: hardware geometry preparation: {error}").into()
            },
        )
    }
    fn update_lighting(
        &mut self,
        updates: &scene::LightingUpdates,
        target: Option<&Target>,
    ) -> Result<()> {
        if let Some(layout) = &updates.native_layout {
            let mut layout = layout.clone();
            layout.bvh_capacity_bytes = Some(
                layout
                    .bvh_capacity_bytes
                    .unwrap_or(0)
                    .max(self.buffers.get(&1).map_or(0, |b| b.size() as usize)),
            );
            layout.instance_capacity = Some(
                layout.instance_capacity.unwrap_or(0).max(
                    self.buffers
                        .get(&2)
                        .map_or(0, |b| (b.size() / 160) as usize),
                ),
            );
            layout.attribute_capacity_bytes = Some(
                layout
                    .attribute_capacity_bytes
                    .unwrap_or(0)
                    .max(self.buffers.get(&3).map_or(0, |b| b.size() as usize)),
            );
            self.scene.native_layout = Some(layout);
        }
        if profiling::enabled() {
            native_log!(
                "{}",
                json!({"nativeUploadProfile": {"writeBytes": updates.iter().map(|(_,_,_,_,data)| data.len()).sum::<usize>(), "resources": updates.iter().map(|(id,offset,_,_,data)| json!({"id": id,"offset":offset,"bytes": data.len()})).collect::<Vec<_>>()}})
            );
        }
        let mut replaced = Vec::new();
        for (id, _, width, height, _) in updates {
            let Some(current) = self
                .textures
                .get(id)
                .filter(|t| t.width() != *width || t.height() != *height)
            else {
                continue;
            };
            let texture = self.gpu.device.create_texture(&wgpu::TextureDescriptor {
                label: Some("MuTracer texture"),
                size: wgpu::Extent3d {
                    width: *width,
                    height: *height,
                    depth_or_array_layers: 1,
                },
                mip_level_count: 1,
                sample_count: 1,
                dimension: wgpu::TextureDimension::D2,
                format: current.format(),
                usage: current.usage(),
                view_formats: &[],
            });
            if let Some(record) = self.scene.textures.iter_mut().find(|t| t.id == *id) {
                (record.width, record.height) = (*width, *height);
            }
            self.textures.insert(*id, texture);
            replaced.push(*id);
        }
        if !replaced.is_empty() {
            self.rebind_textures(&replaced)?;
        }
        for (id, offset, width, height, data) in updates {
            let started = std::time::Instant::now();
            if *id == self.scene.rt_uniform {
                let at = *offset as usize;
                self.display_trace[at..at + data.len()].copy_from_slice(data);
                // All persistent target-uniform changes pass through this upload.
                // Per-sample metadata is patched separately from Target::frames.
                if let Some(state) = target.and_then(|t| t.sampling_batch.as_ref()) {
                    state.lock().unwrap().write_trace(at, data);
                }
            }
            if *id < layout::resource::ATLAS {
                if let Some(buffer) = self
                    .buffers
                    .get(id)
                    .or_else(|| target.and_then(|t| t.buffers.get(id)))
                {
                    self.gpu.queue.write_buffer(buffer, *offset, data);
                }
            } else {
                let texture = &self.textures[id];
                self.gpu.queue.write_texture(
                    wgpu::TexelCopyTextureInfo {
                        texture,
                        mip_level: 0,
                        origin: wgpu::Origin3d {
                            x: 0,
                            y: 0,
                            z: *offset as u32,
                        },
                        aspect: wgpu::TextureAspect::All,
                    },
                    data,
                    wgpu::TexelCopyBufferLayout {
                        offset: 0,
                        bytes_per_row: Some(
                            *width * texture.format().block_copy_size(None).unwrap_or(0),
                        ),
                        rows_per_image: Some(*height),
                    },
                    wgpu::Extent3d {
                        width: *width,
                        height: *height,
                        depth_or_array_layers: 1,
                    },
                );
            }
            if profiling::enabled() {
                native_log!(
                    "{}",
                    json!({"nativeResourceUpload": {"resource": id, "bytes": data.len(), "ms": started.elapsed().as_secs_f64()*1000.}})
                );
            }
        }
        Ok(())
    }
    fn texture_group(
        &self,
        index: usize,
        replacement: Option<(usize, &wgpu::Texture)>,
    ) -> wgpu::BindGroup {
        let group = &self.scene.bind_groups[index];
        let views: HashMap<_, _> = self
            .textures
            .iter()
            .map(|(id, texture)| {
                (
                    *id,
                    scene_texture_view(
                        &self.scene,
                        replacement
                            .filter(|(key, _)| key == id)
                            .map_or(texture, |(_, value)| value),
                        *id,
                    ),
                )
            })
            .collect();
        let independent_views = independent_texture_views(&self.scene, &views);
        let entries: Vec<_> = group
            .entries
            .iter()
            .map(|entry| wgpu::BindGroupEntry {
                binding: entry.binding,
                resource: match entry.kind {
                    BindingKind::Buffer => self.buffers[&entry.id].as_entire_binding(),
                    BindingKind::TextureArray(_) => {
                        wgpu::BindingResource::TextureViewArray(&independent_views)
                    }
                    BindingKind::Texture => wgpu::BindingResource::TextureView(&views[&entry.id]),
                    BindingKind::Sampler => {
                        wgpu::BindingResource::Sampler(&self.samplers[&entry.id])
                    }
                },
            })
            .collect();
        self.gpu
            .device
            .create_bind_group(&wgpu::BindGroupDescriptor {
                label: Some("MuTracer scene textures"),
                layout: &self.pipeline.get_bind_group_layout(index as u32),
                entries: &entries,
            })
    }

    /// Rebuilds the bind groups that sample any of the `replaced` textures.
    fn rebind_textures(&mut self, replaced: &[usize]) -> Result<()> {
        for (index, group) in self.scene.bind_groups.iter().enumerate() {
            let uses = |entry: &Binding| match entry.kind {
                BindingKind::Texture => replaced.contains(&entry.id),
                BindingKind::TextureArray(count) => replaced
                    .iter()
                    .any(|id| (entry.id..entry.id + count).contains(id)),
                _ => false,
            };
            if !group.entries.iter().any(uses) {
                continue;
            }
            if index == layout::group::SCENE {
                return Err("Scene group textures cannot be resized".into());
            }
            self.groups[index] = self.texture_group(index, None);
        }
        Ok(())
    }
}

fn render_scene(
    scene: Scene,
    output: &Path,
    options: &RenderOptions,
    assets: &Assets,
) -> Result<()> {
    let samples = options.samples;
    if samples == 0 || samples > 16384 {
        return Err("Samples must be 1..16384".into());
    }
    fs::create_dir_all(output)?;
    let start = Instant::now();
    let use_hwrt = options.flags & 4 != 0;
    let gpu = GpuDevice::new(use_hwrt)?;
    let (gpu_scene, mut target) = GpuScene::new(scene, options, assets, gpu)?;
    let compile_seconds = gpu_scene.compile_seconds;
    let hardware_ray_query = gpu_scene.gpu.hardware_ray_query;
    native_log!("Native pipeline ready in {compile_seconds:.2}s; tracing {samples} samples...");
    let render_started = Instant::now();
    gpu_scene.add_samples(&mut target, samples)?;
    let scene = &gpu_scene.scene;
    let info = &gpu_scene.gpu.info;
    let averaged = gpu_scene.read_target(&target, 0)?;
    let mapped = &averaged;
    let mut aov_outputs = Vec::new();
    for (name, id) in [
        ("normal", layout::resource::NORMAL),
        ("albedo", layout::resource::ALBEDO),
    ] {
        let values = read_average(
            &gpu_scene.gpu.device,
            &gpu_scene.gpu.queue,
            target.buffers.get(&id).ok_or("Missing AOV buffer")?,
            scene.width,
            scene.height,
            samples,
        )?;
        fs::write(output.join(format!("{name}.rgba32f")), values)?;
        aov_outputs.push(name);
    }
    let hdr = mapped.clone();
    let mut rgb = Vec::with_capacity(scene.width as usize * scene.height as usize * 3);
    let mut minimum = f32::INFINITY;
    let mut maximum = f32::NEG_INFINITY;
    let mut mean = 0.0f64;
    for pixel in mapped.chunks_exact(16) {
        for channel in 0..4 {
            let v = f32::from_le_bytes(pixel[channel * 4..channel * 4 + 4].try_into()?);
            if !v.is_finite() {
                return Err("Non-finite native HDR pixel".into());
            }
            if channel < 3 {
                minimum = minimum.min(v);
                maximum = maximum.max(v);
                mean += v as f64;
                // Preview only: Reinhard plus sRGB. HDR is the comparison artifact.
                let linear = v.max(0.0) / (1.0 + v.max(0.0));
                let srgb = if linear <= 0.0031308 {
                    12.92 * linear
                } else {
                    1.055 * linear.powf(1.0 / 2.4) - 0.055
                };
                rgb.push((srgb.clamp(0.0, 1.0) * 255.0 + 0.5) as u8);
            }
        }
    }
    let render_seconds = render_started.elapsed().as_secs_f64();
    fs::write(output.join("render.rgba32f"), &hdr)?;
    // MuTracer's tracing coordinates have a bottom-left origin; PNG is top-left.
    let row_bytes = scene.width as usize * 3;
    for y in 0..scene.height as usize / 2 {
        let opposite = scene.height as usize - 1 - y;
        let (top, bottom) = rgb.split_at_mut(opposite * row_bytes);
        top[y * row_bytes..(y + 1) * row_bytes].swap_with_slice(&mut bottom[..row_bytes]);
    }
    let mut png = png::Encoder::new(
        fs::File::create(output.join("render.png"))?,
        scene.width,
        scene.height,
    );
    png.set_color(png::ColorType::Rgb);
    png.set_depth(png::BitDepth::Eight);
    png.write_header()?.write_image_data(&rgb)?;
    fs::write(
        output.join("result.json"),
        serde_json::to_vec_pretty(&json!({
            "width": scene.width, "height": scene.height, "samples": samples,
            "adapter": info.name, "backend": format!("{:?}", info.backend),
            "hardwareRayQuerySupported": hardware_ray_query, "hardwareRayTracingUsed": use_hwrt,
            "intersectionBackend": if use_hwrt { "authoritative HWRT" } else { "software BVH" },
            "shaderCompileSeconds": compile_seconds, "renderReadbackSeconds": render_seconds,
            "totalSeconds": start.elapsed().as_secs_f64(), "rgbMin": minimum, "rgbMax": maximum,
            "rgbMean": mean / (scene.width as f64 * scene.height as f64 * 3.0),
            "finitePixels": scene.width as u64 * scene.height as u64,
            "nativeSceneConstruction": true,
            "aot": "native input decoding, shared scene assembly/BLAS/TLAS/attributes/materials/atlas/lights/camera/full WGSL, sampling and frame packing",
            "nativeOptions": options,
            "buildTimeJavaScript": "none for scene construction or rendering",
            "runtime": "native Rust + scriptc machine code + wgpu; no Node/JS engine",
            "preview": "Reinhard + sRGB; compare render.rgba32f for numerical validation",
            "aovOutputs": aov_outputs,
            "hdrLayout": "little-endian f32 RGBA, bottom row first; linear sample average",
            "wholeLibraryNative": false
        }))?,
    )?;
    native_log!("Saved {}", output.join("render.png").display());
    Ok(())
}
