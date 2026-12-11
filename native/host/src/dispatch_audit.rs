//! Test-only GPU dispatch audit marker proving a command buffer reached its final pass.

pub(crate) struct DispatchAudit {
    pub(crate) counts: wgpu::Buffer,
    pub(crate) sample: wgpu::Buffer,
    pub(crate) pipeline: wgpu::ComputePipeline,
    pub(crate) group: wgpu::BindGroup,
}

impl DispatchAudit {
    pub(crate) const SAMPLES: u64 = 16384;

    pub(crate) fn new(device: &wgpu::Device) -> Self {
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
                crate::storage_layout(0, false),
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
