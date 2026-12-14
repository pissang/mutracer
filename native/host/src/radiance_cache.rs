//! Engine scene resources for the shared WebGPU radiance cache.
use super::*;
use std::sync::{Arc, OnceLock, Weak};

use layout::radiance_cache as wire;

pub(crate) const MAX_SAMPLES: u32 = 16_384;
pub(crate) const DEFAULT_SAMPLES: u32 = 8;
const TABLE_BYTES: u64 = (wire::CAPACITY * wire::CELL_BYTES) as u64;
const TABLE_BINDING: u32 = wire::TRACE_TABLE_BINDING as u32;
const LIMIT_BINDING: u32 = wire::TRACE_LIMIT_BINDING as u32;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct Options {
    pub samples: u32,
    pub shared: bool,
}

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
struct Key {
    clamp: u32,
    bevel_samples: u32,
    caustics: u32,
    photon_radius: u32,
}

pub(super) struct Request {
    pub options: Options,
    pub bevel_samples: u32,
    pub photon_radius: f32,
    pub source: Arc<str>,
}

unsafe extern "C" {
    fn mt_core_radiance_cache_update(output: *mut *const u8, size: *mut usize);
}

pub(super) fn source(loss: &device_loss::DeviceLossNotifier) -> Result<Arc<str>> {
    static SOURCE: OnceLock<Arc<str>> = OnceLock::new();
    if let Some(source) = SOURCE.get() {
        return Ok(source.clone());
    }
    let source = runtime::call_with_loss(loss, || {
        let mut pointer = std::ptr::null();
        let mut size = 0;
        unsafe { mt_core_radiance_cache_update(&mut pointer, &mut size) };
        if size == 0 || size > 256 * 1024 {
            return Err("Invalid AOT radiance cache shader length".into());
        }
        let bytes = unsafe { copy_core_result(pointer, size, size)? };
        Ok(Arc::from(String::from_utf8(bytes)?))
    })?;
    Ok(SOURCE.get_or_init(|| source).clone())
}

pub(super) fn fits(device: &wgpu::Device, storage_bindings: usize) -> bool {
    let limits = device.limits();
    storage_bindings + 1 <= limits.max_storage_buffers_per_shader_stage as usize
        && TABLE_BYTES <= u64::from(limits.max_storage_buffer_binding_size)
        && TABLE_BYTES <= limits.max_buffer_size
}

// Naga requires an explicit return after this non-breaking WGSL loop.
pub(super) fn shader_for_naga(source: &str) -> Result<String> {
    let exit = "if (claim.exchanged || claim.old_value == key) { return empty; }\n  }\n}";
    if source.matches(exit).count() != 1 {
        return Err("Unexpected radiance cache claim loop".into());
    }
    Ok(source.replace(exit, "if (claim.exchanged || claim.old_value == key) { return empty; }\n  }\n  return CACHE_INVALID;\n}"))
}

pub(super) fn trace_layout() -> [wgpu::BindGroupLayoutEntry; 2] {
    [
        storage_layout(TABLE_BINDING, false),
        wgpu::BindGroupLayoutEntry {
            binding: LIMIT_BINDING,
            visibility: wgpu::ShaderStages::COMPUTE,
            ty: wgpu::BindingType::Buffer {
                ty: wgpu::BufferBindingType::Uniform,
                has_dynamic_offset: false,
                min_binding_size: wgpu::BufferSize::new(wire::TRACE_LIMIT_BYTES as u64),
            },
            count: None,
        },
    ]
}

#[derive(Default)]
struct Writer {
    owner: Weak<()>,
    epoch: u64,
}

struct Table {
    buffer: wgpu::Buffer,
    update: wgpu::BindGroup,
    writer: Mutex<Writer>,
}

pub(super) struct Snapshot {
    buffer: wgpu::Buffer,
    epoch: u64,
}

struct SharedTable {
    table: Arc<Table>,
    users: usize,
}

#[derive(Default)]
struct SharedTables {
    tables: HashMap<Key, SharedTable>,
    idle: Option<Key>,
}

#[derive(Default)]
pub(super) struct Pool {
    update: Option<wgpu::ComputePipeline>,
    tables: Arc<Mutex<SharedTables>>,
}

impl Pool {
    pub(super) fn invalidate(&mut self) {
        self.tables = Default::default();
    }

    pub(super) fn select(
        &mut self,
        device: &wgpu::Device,
        request: Request,
        trace: &[u8],
        caustics: u32,
        previous: Option<&TargetCache>,
    ) -> TargetCache {
        let clamp = f32::from_le_bytes(
            trace[layout::ray_uniform::CLAMPING..][..4]
                .try_into()
                .unwrap(),
        );
        let key = Key {
            clamp: if clamp == 0. { 0 } else { clamp.to_bits() },
            bevel_samples: request.bevel_samples,
            caustics,
            photon_radius: if caustics & 4 != 0 && request.photon_radius > 0. {
                request.photon_radius.to_bits()
            } else {
                0
            },
        };
        let pipeline = self.update.get_or_insert_with(|| {
            let module = device.create_shader_module(wgpu::ShaderModuleDescriptor {
                label: Some("Radiance cache update"),
                source: wgpu::ShaderSource::Wgsl(request.source.as_ref().into()),
            });
            device.create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
                label: Some("Radiance cache update"),
                layout: None,
                module: &module,
                entry_point: Some("updateRadianceCache"),
                compilation_options: Default::default(),
                cache: None,
            })
        });
        let generation = Arc::downgrade(&self.tables);
        let create_table = || {
            let buffer = device.create_buffer(&wgpu::BufferDescriptor {
                label: Some("Radiance cache cells"),
                size: TABLE_BYTES,
                usage: wgpu::BufferUsages::STORAGE
                    | wgpu::BufferUsages::COPY_DST
                    | wgpu::BufferUsages::COPY_SRC,
                mapped_at_creation: false,
            });
            let update = device.create_bind_group(&wgpu::BindGroupDescriptor {
                label: Some("Radiance cache update"),
                layout: &pipeline.get_bind_group_layout(0),
                entries: &[wgpu::BindGroupEntry {
                    binding: wire::UPDATE_TABLE_BINDING as u32,
                    resource: buffer.as_entire_binding(),
                }],
            });
            Arc::new(Table {
                buffer,
                update,
                writer: Default::default(),
            })
        };
        let table = if request.options.shared {
            let mut shared = self.tables.lock().unwrap();
            if shared.idle == Some(key) {
                shared.idle = None;
            }
            let entry = shared.tables.entry(key).or_insert_with(|| SharedTable {
                table: create_table(),
                users: 0,
            });
            entry.users += 1;
            entry.table.clone()
        } else {
            previous
                .filter(|cache| {
                    !cache.shared && cache.key == key && cache.generation.ptr_eq(&generation)
                })
                .map_or_else(create_table, |cache| cache.table.clone())
        };
        let limit = device.create_buffer_init(&wgpu::util::BufferInitDescriptor {
            label: Some("Radiance cache sample limit"),
            contents: &request.options.samples.to_le_bytes(),
            usage: wgpu::BufferUsages::UNIFORM,
        });
        TargetCache {
            pipeline: pipeline.clone(),
            generation,
            table,
            writer: Arc::new(()),
            limit,
            samples: request.options.samples,
            shared: request.options.shared,
            key,
        }
    }
}

pub(super) struct TargetCache {
    pipeline: wgpu::ComputePipeline,
    generation: Weak<Mutex<SharedTables>>,
    table: Arc<Table>,
    writer: Arc<()>,
    limit: wgpu::Buffer,
    pub samples: u32,
    shared: bool,
    key: Key,
}

impl Drop for TargetCache {
    fn drop(&mut self) {
        if !self.shared {
            return;
        }
        let Some(generation) = self.generation.upgrade() else {
            return;
        };
        let mut shared = generation.lock().unwrap();
        let entry = shared.tables.get_mut(&self.key).unwrap();
        entry.users -= 1;
        if entry.users == 0 {
            // Keep the last released shared table warm for a later render.
            if let Some(previous) = shared.idle.replace(self.key) {
                shared.tables.remove(&previous);
            }
        }
    }
}

impl TargetCache {
    #[cfg(test)]
    pub(super) fn buffer(&self) -> &wgpu::Buffer {
        &self.table.buffer
    }

    pub(super) fn entries(&self) -> [wgpu::BindGroupEntry<'_>; 2] {
        [
            wgpu::BindGroupEntry {
                binding: TABLE_BINDING,
                resource: self.table.buffer.as_entire_binding(),
            },
            wgpu::BindGroupEntry {
                binding: LIMIT_BINDING,
                resource: self.limit.as_entire_binding(),
            },
        ]
    }

    pub(super) fn update(
        &self,
        encoder: &mut wgpu::CommandEncoder,
        timestamp_writes: Option<wgpu::ComputePassTimestampWrites<'_>>,
    ) {
        let mut pass = encoder.begin_compute_pass(&wgpu::ComputePassDescriptor {
            label: Some("Radiance cache update"),
            timestamp_writes,
        });
        pass.set_pipeline(&self.pipeline);
        pass.set_bind_group(0, &self.table.update, &[]);
        pass.dispatch_workgroups((wire::CAPACITY / wire::UPDATE_WORKGROUP_SIZE) as u32, 1, 1);
    }

    // Track ownership at submission because a speculative command can be
    // encoded before other renders use the shared table.
    pub(super) fn record_submission(&self) -> u64 {
        let mut writer = self.table.writer.lock().unwrap();
        let owner = Arc::downgrade(&self.writer);
        if !writer.owner.ptr_eq(&owner) {
            writer.owner = owner;
            writer.epoch += 1;
        }
        writer.epoch
    }

    pub(super) fn snapshot(
        &self,
        device: &wgpu::Device,
        encoder: &mut wgpu::CommandEncoder,
    ) -> Snapshot {
        let epoch = self.record_submission();
        let buffer = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("Radiance cache checkpoint"),
            size: TABLE_BYTES,
            usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::COPY_SRC,
            mapped_at_creation: false,
        });
        encoder.copy_buffer_to_buffer(&self.table.buffer, 0, &buffer, 0, TABLE_BYTES);
        Snapshot { buffer, epoch }
    }

    pub(super) fn restore(&self, snapshot: &Snapshot, encoder: &mut wgpu::CommandEncoder) {
        if self.record_submission() == snapshot.epoch {
            encoder.copy_buffer_to_buffer(&snapshot.buffer, 0, &self.table.buffer, 0, TABLE_BYTES);
        } else {
            // Interleaved writes make the snapshot stale. The failed flight
            // may also have changed the current table, so discard it.
            encoder.clear_buffer(&self.table.buffer, 0, None);
        }
    }

    pub(super) fn clear(&self, gpu: &GpuDevice) {
        self.record_submission();
        let mut encoder = gpu
            .device
            .create_command_encoder(&wgpu::CommandEncoderDescriptor {
                label: Some("Clear radiance cache after failed samples"),
            });
        encoder.clear_buffer(&self.table.buffer, 0, None);
        gpu.queue.submit([encoder.finish()]);
    }
}

impl GpuScene {
    pub(super) fn bevel_samples(&self, quality: u32, settings: &settings::RenderSettings) -> u32 {
        if quality & 1 != 0
            && self
                .scene
                .native_layout
                .as_ref()
                .is_some_and(|layout| layout.bevel)
        {
            settings.bevel_samples.clamp(1, 32)
        } else {
            0
        }
    }
}
