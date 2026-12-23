//! A known hit on an independent triangle brackets each Metal HWRT workgroup.
use super::*;
use layout::hwrt_binding as binding;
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

pub(super) struct Probe {
    tlas: wgpu::Tlas,
    flag: wgpu::Buffer,
    #[cfg(target_os = "macos")]
    shared: Option<sampling_batch::SharedBuffer>,
    retried: bool,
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
            tlas: cache.get().unwrap().clone(),
            #[cfg(not(target_os = "macos"))]
            flag: gpu.device.create_buffer(&desc),
            #[cfg(target_os = "macos")]
            flag,
            #[cfg(target_os = "macos")]
            shared,
            retried: false,
        }))
    }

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

    fn missed(&self, gpu: &GpuDevice) -> Result<bool> {
        #[cfg(target_os = "macos")]
        if let Some(shared) = &self.shared {
            return Ok(shared.flag());
        }
        Ok(gpu.queue.read_buffer(&gpu.device, self.flag.slice(..))? != [0; 4])
    }
}

impl Target {
    // The target outlives individual jobs, refine calls and batch boundaries.
    // A failed dispatch never earns credit. The normal sampling path repopulates
    // the entire prefix using the original frame records and sequence offset.
    pub(super) fn restart_if_missed(&mut self, gpu: &GpuDevice) -> Result<bool> {
        let Some(probe) = &self.probe else {
            return Ok(false);
        };
        if !probe.missed(gpu)? {
            return Ok(false);
        }
        // Even a terminal miss must not leave bad estimates for another target.
        let retried = probe.retried;
        self.clear_accumulation(gpu, true)?;
        if retried {
            return Err(fail(
                Status::ContextFailed,
                "Metal HWRT missed the probe again after restarting the frame",
            ));
        }
        native_log!("Metal HWRT missed the probe; restarting the frame from sample zero");
        Ok(true)
    }

    pub(super) fn clear_accumulation(&mut self, gpu: &GpuDevice, retry: bool) -> Result<()> {
        let recording = native_completion::Recording::new();
        let mut encoder = gpu.device.create_command_encoder(&Default::default());
        for id in layout::resource::COLOR..=layout::resource::SHADOW_CATCHER {
            encoder.clear_buffer(&self.buffers[&id], 0, None);
        }
        if let Some(buffer) = &self.reflected_radiance {
            encoder.clear_buffer(buffer, 0, None);
        }
        if let Some(probe) = &mut self.probe {
            encoder.clear_buffer(&probe.flag, 0, None);
            probe.retried = retry;
        }
        // A missed path may have trained a shared table. Drop those estimates.
        if retry && let Some(cache) = &self.radiance_cache {
            encoder.clear_buffer(cache.buffer(), 0, None);
        }
        // The caustic passes already clear their light sums at sample zero.
        gpu.queue.submit([encoder.finish()]);
        GpuDevice::wait(&gpu.device)?;
        recording.finish().require_success("render target reset")?;
        self.samples = 0;
        if let Some(state) = &self.sampling_batch {
            state.lock().unwrap().reset_accumulation();
        }
        Ok(())
    }
}
