//! An independent triangle checks Metal ray queries per compute workgroup
//! or at a sparse grid of fragment pixels.
use super::*;
use layout::hwrt_binding as binding;
use std::sync::atomic::{AtomicBool, Ordering};
use wgpu::util::DeviceExt;

pub(super) const ENTRY: &str = "mtChecked";

fn triangle(gpu: &GpuDevice) -> Result<wgpu::Tlas> {
    let device = &gpu.device;
    let queue = &gpu.queue;
    let vertices: [f32; 9] = [-2., -2., 0., 4., -2., 0., -2., 4., 0.];
    let vertices = device.create_buffer_init(&wgpu::util::BufferInitDescriptor {
        label: Some("Query canary triangle"),
        contents: bytemuck::cast_slice(&vertices),
        usage: wgpu::BufferUsages::BLAS_INPUT,
    });
    let size = wgpu::BlasTriangleGeometrySizeDescriptor {
        vertex_format: wgpu::VertexFormat::Float32x3,
        vertex_count: 3,
        index_format: None,
        index_count: None,
        flags: wgpu::AccelerationStructureGeometryFlags::OPAQUE,
    };
    let blas = device.create_blas(
        &wgpu::CreateBlasDescriptor {
            label: Some("Query canary BLAS"),
            flags: wgpu::AccelerationStructureFlags::PREFER_FAST_TRACE,
            update_mode: wgpu::AccelerationStructureUpdateMode::Build,
        },
        wgpu::BlasGeometrySizeDescriptors::Triangles {
            descriptors: vec![size.clone()],
        },
    );
    let mut encoder = device.create_command_encoder(&Default::default());
    encoder.build_acceleration_structures(
        [&wgpu::BlasBuildEntry {
            blas: &blas,
            geometry: wgpu::BlasGeometries::TriangleGeometries(vec![wgpu::BlasTriangleGeometry {
                size: &size,
                vertex_buffer: &vertices,
                first_vertex: 0,
                vertex_stride: 12,
                index_buffer: None,
                first_index: None,
                transform_buffer: None,
                transform_buffer_offset: None,
            }]),
        }],
        std::iter::empty(),
    );
    let submission = queue.submit([encoder.finish()]);
    hardware::wait_for_as(device, submission)?;
    let mut tlas = device.create_tlas(&wgpu::CreateTlasDescriptor {
        label: Some("Query canary TLAS"),
        max_instances: 1,
        flags: wgpu::AccelerationStructureFlags::PREFER_FAST_TRACE,
        update_mode: wgpu::AccelerationStructureUpdateMode::Build,
    });
    tlas[0] = Some(wgpu::TlasInstance::new(
        &blas,
        [1., 0., 0., 0., 0., 1., 0., 0., 0., 0., 1., 0.],
        0,
        255,
    ));
    let mut encoder = device.create_command_encoder(&Default::default());
    encoder.build_acceleration_structures(std::iter::empty(), [&tlas]);
    let submission = queue.submit([encoder.finish()]);
    hardware::wait_for_as(device, submission)?;

    Ok(tlas)
}

pub(super) fn layout_entries() -> [wgpu::BindGroupLayoutEntry; 2] {
    [
        wgpu::BindGroupLayoutEntry {
            binding: binding::PROBE as u32,
            visibility: wgpu::ShaderStages::COMPUTE,
            ty: wgpu::BindingType::AccelerationStructure {
                vertex_return: false,
            },
            count: None,
        },
        storage_layout(binding::MISS as u32, false),
    ]
}

// A reported Metal hang can be followed by a separate interruption after
// the queue has resumed. A failed replay never opens a new retry window.
#[derive(Default, PartialEq)]
enum HangRecovery {
    #[default]
    Fresh,
    Verifying,
    Resumed,
}

pub(super) struct Probe {
    hang: HangRecovery,
    checkpoint: std::sync::OnceLock<Vec<(wgpu::Buffer, wgpu::Buffer)>>,
    pub(super) canary: Arc<Canary>,
}

// The target owns its checkpoints. Surface queries share only the hit test
// and the current retry allowance.
pub(super) struct Canary {
    tlas: wgpu::Tlas,
    pub(super) flag: wgpu::Buffer,
    #[cfg(target_os = "macos")]
    shared: Option<sampling_batch::SharedBuffer>,
    retried: AtomicBool,
}

impl Probe {
    pub(super) fn new(gpu: &GpuDevice, enabled: bool) -> Result<Option<Self>> {
        if !enabled {
            return Ok(None);
        }
        let cache = &gpu.probe_triangle;
        if cache.get().is_none() {
            let _ = cache.set(triangle(gpu)?);
        }
        let desc = wgpu::BufferDescriptor {
            label: Some("HWRT missed intersection"),
            size: 4,
            mapped_at_creation: false,
            usage: wgpu::BufferUsages::STORAGE
                | wgpu::BufferUsages::COPY_SRC
                | wgpu::BufferUsages::COPY_DST,
        };
        #[cfg(target_os = "macos")]
        let (flag, shared) = sampling_batch::SharedBuffer::allocate(&gpu.device, &desc)
            .map_or_else(
                || (gpu.device.create_buffer(&desc), None),
                |(b, s)| (b, Some(s)),
            );
        Ok(Some(Self {
            checkpoint: Default::default(),
            hang: HangRecovery::Fresh,
            canary: Arc::new(Canary {
                tlas: cache.get().unwrap().clone(),
                #[cfg(not(target_os = "macos"))]
                flag: gpu.device.create_buffer(&desc),
                #[cfg(target_os = "macos")]
                flag,
                #[cfg(target_os = "macos")]
                shared,
                retried: Default::default(),
            }),
        }))
    }

    pub(super) fn entries(&self) -> [wgpu::BindGroupEntry<'_>; 2] {
        self.canary.entries()
    }
}

impl Canary {
    pub(super) fn entries(&self) -> [wgpu::BindGroupEntry<'_>; 2] {
        [
            wgpu::BindGroupEntry {
                binding: binding::PROBE as u32,
                resource: self.tlas.as_binding(),
            },
            wgpu::BindGroupEntry {
                binding: binding::MISS as u32,
                resource: self.flag.as_entire_binding(),
            },
        ]
    }

    // Merged passes already retire with the sampling flight.
    pub(super) fn check_aov(
        &self,
        gpu: &GpuDevice,
        mut batch: native_completion::Batch,
    ) -> Result<bool> {
        if !gpu.queue.observed.available() {
            GpuDevice::wait(&gpu.device)?;
        }
        let result = batch.verify_stage(gpu, "surface AOV");
        let retry = self.retry(gpu, &batch, result, "surface AOV")?;
        if retry {
            gpu.queue.write_buffer(&self.flag, 0, &[0; 4]);
        }
        Ok(retry)
    }

    fn retry(
        &self,
        gpu: &GpuDevice,
        batch: &native_completion::Batch,
        result: Result<()>,
        stage: &str,
    ) -> Result<bool> {
        if let Err(error) = result {
            gpu.loss.check()?;
            if !batch.claim_hang_replay(Some(&self.retried)) {
                return Err(error);
            }
            native_log!("{error}; retrying {stage}");
        } else if !self.missed(gpu)? {
            return Ok(false);
        } else if self.retried.swap(true, Ordering::Relaxed) {
            return Err(fail(
                Status::ContextFailed,
                format!("Metal HWRT missed the probe again after retry ({stage})"),
            ));
        } else {
            native_log!("Metal HWRT missed the probe; retrying {stage}");
        }
        Ok(true)
    }

    pub(super) fn missed(&self, gpu: &GpuDevice) -> Result<bool> {
        #[cfg(target_os = "macos")]
        if let Some(shared) = &self.shared {
            return Ok(shared.flag());
        }
        Ok(gpu.queue.read_buffer(&gpu.device, self.flag.slice(..))? != [0; 4])
    }
}

impl Target {
    fn sums(&self) -> impl Iterator<Item = &wgpu::Buffer> {
        (layout::resource::COLOR..=layout::resource::SHADOW_CATCHER)
            .map(|id| &self.buffers[&id])
            .chain(self.reflected_radiance.as_ref())
    }

    pub(super) fn recovering(&self) -> bool {
        self.probe.as_ref().is_some_and(|p| {
            p.hang != HangRecovery::Fresh || p.canary.retried.load(Ordering::Relaxed)
        })
    }

    pub(super) fn can_checkpoint(&self, gpu: &GpuDevice) -> bool {
        gpu.queue.observed.available()
            && self
                .probe
                .as_ref()
                .is_some_and(|p| !p.canary.retried.load(Ordering::Relaxed))
    }

    fn checkpoint(&self, gpu: &GpuDevice, start: u32) -> Option<wgpu::CommandBuffer> {
        // A caustic flight submits several samples. Save its prefix only once.
        if start == 0 || start != self.samples || !self.can_checkpoint(gpu) {
            return None;
        }
        let probe = self.probe.as_ref()?;
        let copies = probe.checkpoint.get_or_init(|| {
            self.sums()
                .chain(self.caustics.iter().flat_map(|c| c.light_sums()))
                .map(|original| {
                    let copy = gpu.device.create_buffer(&wgpu::BufferDescriptor {
                        label: Some("Sampling checkpoint"),
                        size: original.size(),
                        usage: wgpu::BufferUsages::COPY_SRC | wgpu::BufferUsages::COPY_DST,
                        mapped_at_creation: false,
                    });
                    (original.clone(), copy)
                })
                .collect()
        });
        let mut encoder = gpu
            .device
            .create_command_encoder(&wgpu::CommandEncoderDescriptor {
                label: Some("Sampling checkpoint"),
            });
        for (original, copy) in copies {
            encoder.copy_buffer_to_buffer(original, 0, copy, 0, original.size());
        }
        Some(encoder.finish())
    }

    // Capture at submit time, since preparation overlaps the previous flight.
    // A failed checkpoint is a separate, non-replayable copy in the same batch.
    pub(super) fn submit_sampling(
        &self,
        gpu: &GpuDevice,
        start: u32,
        commands: impl IntoIterator<Item = wgpu::CommandBuffer>,
    ) {
        let checkpoint = self.checkpoint(gpu, start);
        gpu.queue.submit(checkpoint.into_iter().chain(commands));
    }

    pub(super) fn restart_sampling(
        &mut self,
        gpu: &GpuDevice,
        batch: &native_completion::Batch,
        result: Result<()>,
    ) -> Result<bool> {
        let kind = self.workload_kind();
        let has_caustics = self.caustics.is_some();
        let scene_id = self.scene_id;
        let Some(probe) = &mut self.probe else {
            return result.map(|_| false);
        };
        let completed = result.is_ok();
        let retry = probe.canary.retry(gpu, batch, result, "sampling");
        if !completed && matches!(&retry, Ok(true)) {
            let current = gpu.schedule.ray_budget(kind, scene_id, false);
            gpu.schedule.record_hang(kind, scene_id, current);
            if has_caustics {
                let emit_cap = gpu.schedule.ray_budget(
                    gpu_schedule::WorkloadKind::CausticEmission,
                    scene_id,
                    false,
                );
                gpu.schedule.record_hang(
                    gpu_schedule::WorkloadKind::CausticEmission,
                    scene_id,
                    emit_cap,
                );
            }
        }
        match (&probe.hang, &retry) {
            (HangRecovery::Fresh, Ok(true)) if !completed => {
                probe.hang = HangRecovery::Verifying;
            }
            (HangRecovery::Verifying, Ok(false)) => {
                // A verified sample makes a new checkpoint possible. Keep the
                // smaller dispatches even after rearming the shared allowance.
                probe.hang = HangRecovery::Resumed;
                probe.canary.retried.store(false, Ordering::Relaxed);
            }
            _ => {}
        }
        // Discard a completed batch even on a second miss. Never touch the
        // buffers of a failed submission unless it was cleared for replay.
        if matches!(retry, Ok(true)) || (completed && retry.is_err()) {
            self.reset_accumulation(gpu, true)?;
        }
        retry
    }

    pub(super) fn reset_accumulation(&mut self, gpu: &GpuDevice, retry: bool) -> Result<()> {
        if retry && let Some(queue) = &mut self.continuation {
            queue.discard_material(gpu)?;
        }
        self.restore_sums(gpu, retry, retry)
    }

    pub(super) fn abandon_strips(&mut self, gpu: &GpuDevice) -> Result<()> {
        // An incomplete sample did not fail. Roll back without consuming
        // the canary's retry or crediting any of the partial raster.
        if let Some(queue) = &mut self.continuation {
            queue.discard_material(gpu)?;
        }
        self.rollback_wave(gpu)
    }

    // A verified material retry already consumed its receipt and retained
    // useful coverage and wave history. Roll back only the accumulation.
    pub(super) fn rollback_wave(&mut self, gpu: &GpuDevice) -> Result<()> {
        self.restore_sums(gpu, true, false)
    }

    fn restore_sums(&mut self, gpu: &GpuDevice, restore: bool, retry: bool) -> Result<()> {
        let recording = native_completion::Recording::new();
        let mut encoder = gpu.device.create_command_encoder(&Default::default());
        let saved = self
            .probe
            .as_mut()
            .filter(|_| restore && self.samples > 0)
            .and_then(|p| p.checkpoint.take());
        if let Some(copies) = &saved {
            for (original, copy) in copies {
                encoder.copy_buffer_to_buffer(copy, 0, original, 0, original.size());
            }
            sampling_batch::Uploads::mirror(gpu, self);
        } else {
            for buffer in self.sums() {
                encoder.clear_buffer(buffer, 0, None);
            }
        }
        if let Some(probe) = &mut self.probe {
            if !retry {
                probe.hang = HangRecovery::Fresh;
            }
            encoder.clear_buffer(&probe.canary.flag, 0, None);
            probe.canary.retried.store(retry, Ordering::Relaxed);
        }
        // The caustic passes already clear their light sums at sample zero.
        gpu.queue.submit([encoder.finish()]);
        GpuDevice::wait(&gpu.device)?;
        recording.finish().require_success("render target reset")?;
        if saved.is_none() {
            self.samples = 0;
        }
        self.plan_material(self.samples == 0 && !retry);
        self.batch().reset_accumulation();
        Ok(())
    }
}
