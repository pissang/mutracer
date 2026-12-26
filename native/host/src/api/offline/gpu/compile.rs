use super::*;
impl Passes {
    pub(super) fn compile(
        &mut self,
        names: Vec<&str>,
        sources: &crate::postprocess::Sources,
        windows: &std::collections::BTreeMap<String, String>,
        off_axis: bool,
        planar_reflections: bool,
    ) -> Result<()> {
        for name in names {
            let source = sources
                .temporal
                .get(name)
                .or_else(|| windows.get(name))
                .ok_or_else(|| format!("Missing shared temporal kernel {name}"))?
                .as_str();
            let device = &self.gpu.device;
            let module = device.create_shader_module(wgpu::ShaderModuleDescriptor {
                label: Some(name),
                source: wgpu::ShaderSource::Wgsl(source.into()),
            });
            // Several shared post kernels keep optional statistics bindings even when
            // the entry point does not read them. Match the explicit browser layouts.
            let explicit = post_layout(device, name);
            let mut constants = Vec::new();
            if name == reflection_capture_kernel(off_axis) || name == compact_capture(off_axis) {
                if planar_reflections {
                    constants.push(("EXPERIMENTAL_PLANAR_REFLECTIONS", 1.0));
                }
                // Diagnostic: fix the sample count of the curved-reflection
                // alignment cost, for comparisons across sample counts.
                if let Some(samples) = std::env::var("MUTRACER_ALIGNMENT_SAMPLES")
                    .ok()
                    .and_then(|v| v.parse::<f64>().ok())
                    .filter(|v| *v > 0.)
                {
                    constants.push(("EXPERIMENTAL_ALIGNMENT_SAMPLES", samples));
                }
            }
            let pipeline = device.create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
                label: Some(name),
                layout: explicit.as_ref(),
                module: &module,
                entry_point: Some("main"),
                compilation_options: wgpu::PipelineCompilationOptions {
                    constants: &constants,
                    ..Default::default()
                },
                cache: None,
            });
            self.pipelines.insert(name.into(), pipeline);
        }
        Ok(())
    }
}

fn post_layout(device: &wgpu::Device, name: &str) -> Option<wgpu::PipelineLayout> {
    use wgpu::BufferBindingType::{Storage, Uniform};
    let buffer = |ty| wgpu::BindingType::Buffer {
        ty,
        has_dynamic_offset: false,
        min_binding_size: None,
    };
    let tex = |sample_type| wgpu::BindingType::Texture {
        sample_type,
        view_dimension: wgpu::TextureViewDimension::D2Array,
        multisampled: false,
    };
    let uniform = buffer(Uniform);
    let read = buffer(Storage { read_only: true });
    let write = buffer(Storage { read_only: false });
    let float = tex(wgpu::TextureSampleType::Float { filterable: false });
    let ids = tex(wgpu::TextureSampleType::Uint);
    let types = match name {
        "reproject" => vec![uniform, float, ids, read, write, write, ids],
        "match" => vec![uniform, float, read, read, write],
        "combine" | "combineCompact" => vec![
            uniform, float, float, read, read, read, write, write, read, ids, read,
        ],
        _ => return None,
    };
    let entries = types
        .into_iter()
        .enumerate()
        .map(|(i, ty)| wgpu::BindGroupLayoutEntry {
            binding: i as u32,
            visibility: wgpu::ShaderStages::COMPUTE,
            ty,
            count: None,
        })
        .collect::<Vec<_>>();
    let layout = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
        label: Some(name),
        entries: &entries,
    });
    Some(
        device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label: Some(name),
            bind_group_layouts: &[Some(&layout)],
            ..Default::default()
        }),
    )
}
