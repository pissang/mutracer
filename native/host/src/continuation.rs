//! Internal opt-in for a guarded Metal beauty target. AOT confirms eligibility
//! from the packed volume, sampler and baked shader features.
use super::*;
use layout::continuation as wire;

fn mode(name: Option<&str>) -> usize {
    match name {
        Some("box") => wire::BOX,
        Some("compact") => wire::COMPACT,
        Some("count") => wire::COUNT,
        _ => 0,
    }
}

fn fits(limits: &wgpu::Limits, storage: usize) -> bool {
    storage < limits.max_storage_buffers_per_shader_stage as usize
        && wire::BINDING < limits.max_bindings_per_bind_group as usize
        && wire::BYTES <= limits.max_storage_buffer_binding_size as usize
        && wire::BYTES as u64 <= limits.max_buffer_size
        && wire::CAPACITY.div_ceil(wire::EDGE * wire::EDGE)
            <= limits.max_compute_workgroups_per_dimension as usize
}

pub(super) fn request(
    scene: &GpuScene,
    options: &context::TargetOptions<'_>,
    reflected: bool,
) -> usize {
    let requested = mode(
        std::env::var("MUTRACER_NATIVE_VOLUME_CONTINUATION")
            .ok()
            .as_deref(),
    );
    if requested != 0 && eligible(scene, options, reflected) {
        requested
    } else {
        0
    }
}

fn eligible(scene: &GpuScene, options: &context::TargetOptions<'_>, reflected: bool) -> bool {
    scene.hwrt_shader
        && scene.hardware.is_some()
        && scene.gpu.info.backend == wgpu::Backend::Metal
        && scene.query_guard.is_some()
        && !reflected
        && options.window.is_none()
        && !options.pixel_list
        && !options.center_material
        && options.radiance_cache.samples == 0
        && fits(
            &scene.gpu.device.limits(),
            scene.storage_count(false, false),
        )
}

pub(super) fn extend(scene: &mut Scene, volume: usize) -> bool {
    let queued = matches!(volume, wire::COMPACT | wire::COUNT);
    if queued {
        scene.bind_groups[layout::group::OUTPUT]
            .layout
            .push(storage_layout(wire::BINDING as u32, false));
    }
    queued
}

struct Stage {
    pipeline: wgpu::ComputePipeline,
    group: wgpu::BindGroup,
}
impl Stage {
    fn run(&self, pass: &mut wgpu::ComputePass<'_>) {
        pass.set_pipeline(&self.pipeline);
        pass.set_bind_group(0, &self.group, &[]);
        pass.dispatch_workgroups(1, 1, 1);
    }
}

pub(super) struct Queue {
    paths: wgpu::Buffer,
    pub(super) args: wgpu::Buffer,
    reset: Stage,
    prepare: Stage,
    mode: usize,
}

impl Queue {
    fn new(device: &wgpu::Device, mode: usize) -> Self {
        let buffer = |label, bytes, extra| {
            let mut usage = wgpu::BufferUsages::STORAGE | extra;
            if mode == wire::COUNT {
                usage |= wgpu::BufferUsages::COPY_SRC;
            }
            device.create_buffer(&wgpu::BufferDescriptor {
                label: Some(label),
                size: bytes as u64,
                usage,
                mapped_at_creation: false,
            })
        };
        let paths = buffer(
            "Volume continuation",
            wire::BYTES,
            wgpu::BufferUsages::empty(),
        );
        let args = buffer(
            "Volume continuation arguments",
            wire::ARGS,
            wgpu::BufferUsages::INDIRECT,
        );
        let module = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("Volume queue dispatch"),
            source: wgpu::ShaderSource::Wgsl(include_str!("continuation.wgsl").into()),
        });
        let stage = |name, buffers: &[&wgpu::Buffer]| {
            let pipeline = device.create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
                label: Some(name),
                layout: None,
                module: &module,
                entry_point: Some(name),
                compilation_options: Default::default(),
                cache: None,
            });
            let entries = buffers
                .iter()
                .enumerate()
                .map(|(binding, buffer)| wgpu::BindGroupEntry {
                    binding: binding as u32,
                    resource: buffer.as_entire_binding(),
                })
                .collect::<Vec<_>>();
            let group = device.create_bind_group(&wgpu::BindGroupDescriptor {
                label: Some(name),
                layout: &pipeline.get_bind_group_layout(0),
                entries: &entries,
            });
            Stage { pipeline, group }
        };
        let reset = stage("reset", &[&paths]);
        let prepare = stage("prepare", &[&paths, &args]);
        Self {
            paths,
            args,
            reset,
            prepare,
            mode,
        }
    }
    pub(super) fn reset(&self, pass: &mut wgpu::ComputePass<'_>) {
        self.reset.run(pass);
    }
    pub(super) fn prepare(&self, pass: &mut wgpu::ComputePass<'_>) {
        self.prepare.run(pass);
    }
}

pub(super) fn prepare(
    device: &wgpu::Device,
    queued: bool,
    volume: usize,
    guard: Option<&query_guard::Guard>,
    previous: &mut Option<Target>,
) -> Result<Option<Queue>> {
    if volume != 0 && guard.is_none() {
        return Err("Volume experiment requires a guarded Metal pipeline".into());
    }
    if !queued {
        return Ok(None);
    }
    Ok(Some(
        previous
            .as_mut()
            .and_then(|t| t.continuation.take())
            .filter(|q| q.mode == volume)
            .unwrap_or_else(|| Queue::new(device, volume)),
    ))
}

// Both the ordinary output group and the checkpoint rebind these same resources.
// Queue contents are sample-local scratch, never part of the saved prefix.
pub(super) fn append_outputs<'a>(
    entries: &mut Vec<wgpu::BindGroupEntry<'a>>,
    queue: &'a Option<Queue>,
    cache: &'a Option<radiance_cache::TargetCache>,
    reflected: &'a Option<wgpu::Buffer>,
    pixels: &'a Option<wgpu::Buffer>,
) {
    if let Some(cache) = cache {
        entries.extend(cache.entries());
    }
    for (binding, buffer) in [
        (REFLECTED_RADIANCE_BINDING, reflected.as_ref()),
        (PIXEL_LIST_BINDING, pixels.as_ref()),
        (wire::BINDING as u32, queue.as_ref().map(|q| &q.paths)),
    ] {
        if let Some(buffer) = buffer {
            entries.push(wgpu::BindGroupEntry {
                binding,
                resource: buffer.as_entire_binding(),
            });
        }
    }
}

#[cfg(test)]
mod tests;
