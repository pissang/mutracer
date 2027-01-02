// The WebGPU material detail pass operates on top-first model images.
use oidn_webgpu::PreparedViewport;
use wgpu::util::DeviceExt;

pub(super) struct History {
    pipeline: wgpu::ComputePipeline,
    history: wgpu::Buffer,
    output: wgpu::Buffer,
    frames: u32,
}

impl History {
    pub(super) fn get<'a>(
        slot: &'a mut Option<Self>,
        device: &wgpu::Device,
        size: [u32; 2],
    ) -> crate::Result<&'a mut Self> {
        if slot.is_none() {
            let shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
                label: Some("OIDN 3 material detail"),
                source: wgpu::ShaderSource::Wgsl(
                    crate::postprocess::sources()?
                        .viewport_history_detail
                        .as_str()
                        .into(),
                ),
            });
            let pipeline = device.create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
                label: Some("OIDN 3 material detail"),
                layout: None,
                module: &shader,
                entry_point: Some("main"),
                compilation_options: Default::default(),
                cache: None,
            });
            let allocate = |label, bytes| {
                device.create_buffer(&wgpu::BufferDescriptor {
                    label: Some(label),
                    size: u64::from(size[0]) * u64::from(size[1]) * bytes,
                    usage: wgpu::BufferUsages::STORAGE,
                    mapped_at_creation: false,
                })
            };
            *slot = Some(Self {
                pipeline,
                history: allocate("OIDN 3 material history", 8),
                output: allocate("OIDN 3 material reconstruction", 16),
                frames: 0,
            });
        }
        Ok(slot.as_mut().unwrap())
    }

    pub(super) fn encode(
        &mut self,
        device: &wgpu::Device,
        encoder: &mut wgpu::CommandEncoder,
        model: &PreparedViewport,
        samples: u32,
        reset: bool,
        size: [u32; 2],
    ) -> &wgpu::Buffer {
        if reset {
            self.frames = 0;
        }
        let params = device.create_buffer_init(&wgpu::util::BufferInitDescriptor {
            label: Some("OIDN 3 material detail parameters"),
            contents: bytemuck::cast_slice(&[size[0], size[1], 0, 0, 0, samples, self.frames, 0]),
            usage: wgpu::BufferUsages::UNIFORM,
        });
        let bindings = [model.output_buffer(), &self.output]
            .into_iter()
            .chain(model.input_buffers().skip(1))
            .chain([&params, &self.history]);
        let group = device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("OIDN 3 material detail inputs"),
            layout: &self.pipeline.get_bind_group_layout(0),
            entries: &bindings
                .enumerate()
                .map(|(binding, buffer)| wgpu::BindGroupEntry {
                    binding: binding as u32,
                    resource: buffer.as_entire_binding(),
                })
                .collect::<Vec<_>>(),
        });
        super::dispatch(encoder, &self.pipeline, &group, size);
        self.frames = self.frames.saturating_add(1);
        &self.output
    }
}
