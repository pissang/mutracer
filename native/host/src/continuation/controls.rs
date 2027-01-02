//! GPU argument generation for indirect dispatch and draw.
use super::*;

impl Controls {
    pub(super) fn new(
        device: &wgpu::Device,
        fragment: bool,
        material: bool,
        scene: Option<&wgpu::BindGroupLayout>,
    ) -> Result<Self> {
        let source = if scene.is_some() {
            include_str!("../material_compute_dispatch.wgsl")
        } else if material {
            include_str!("../material_dispatch.wgsl")
        } else {
            include_str!("../continuation.wgsl")
        };
        let module = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("Volume queue dispatch"),
            source: wgpu::ShaderSource::Wgsl(source.into()),
        });
        // Keep group zero compatible across prepare, evaluation and resume.
        // Rebinding it makes wgpu walk every TLAS dependency on every wave.
        let layout = scene.map(|scene| {
            let controls = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
                label: Some("Material control buffers"),
                entries: &[storage_layout(0, false), storage_layout(1, false)],
            });
            device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
                label: Some("Material controls"),
                bind_group_layouts: &[Some(scene), Some(&controls)],
                ..Default::default()
            })
        });
        let pipeline = |name| {
            device.create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
                label: Some(name),
                layout: layout.as_ref(),
                module: &module,
                entry_point: Some(name),
                compilation_options: Default::default(),
                cache: None,
            })
        };
        let (reset, prepare) = compilation::pair(
            device,
            || Ok(pipeline("reset")),
            || Ok(pipeline(if fragment { "prepareDraw" } else { "prepare" })),
        )?;
        Ok(Self { reset, prepare })
    }
    pub(super) fn bind(
        self,
        device: &wgpu::Device,
        paths: &wgpu::Buffer,
        args: &wgpu::Buffer,
        keep_scene: bool,
    ) -> (Stage, Stage) {
        let index = if keep_scene {
            layout::group::TEXTURES as u32
        } else {
            0
        };
        let stage = |pipeline: wgpu::ComputePipeline, buffers: &[&wgpu::Buffer]| {
            let entries = buffers
                .iter()
                .enumerate()
                .map(|(binding, buffer)| wgpu::BindGroupEntry {
                    binding: binding as u32,
                    resource: buffer.as_entire_binding(),
                })
                .collect::<Vec<_>>();
            let group = device.create_bind_group(&wgpu::BindGroupDescriptor {
                label: Some("Continuation dispatch"),
                layout: &pipeline.get_bind_group_layout(index),
                entries: &entries,
            });
            Stage {
                pipeline,
                group,
                index,
            }
        };
        let reset = if keep_scene {
            stage(self.reset, &[paths, args])
        } else {
            stage(self.reset, &[paths])
        };
        let prepare = stage(self.prepare, &[paths, args]);
        (reset, prepare)
    }
}
