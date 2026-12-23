//! AOV compute pipeline creation and display-storage WGSL selection.
use super::Pipelines;
use crate::{GpuDevice, Result};

const OUTPUT_BINDINGS: [(u32, wgpu::BufferBindingType); 5] = [
    (5, wgpu::BufferBindingType::Storage { read_only: false }),
    (6, wgpu::BufferBindingType::Storage { read_only: false }),
    (7, wgpu::BufferBindingType::Storage { read_only: true }),
    (8, wgpu::BufferBindingType::Uniform),
    (9, wgpu::BufferBindingType::Storage { read_only: true }),
];

pub(super) fn create_pipelines(
    gpu: &GpuDevice,
    layouts: &[wgpu::BindGroupLayout],
    module: &wgpu::ShaderModule,
    checked: bool,
    constants: &[(&str, f64)],
) -> Result<Pipelines> {
    let device = &gpu.device;
    let validation = device.push_error_scope(wgpu::ErrorFilter::Validation);
    // Driver pipeline failures are internal errors, outside validation's
    // scope. Return them to the render without an uncaptured-error panic.
    let internal = device.push_error_scope(wgpu::ErrorFilter::Internal);
    let mut entries = OUTPUT_BINDINGS
        .map(|(binding, ty)| wgpu::BindGroupLayoutEntry {
            binding,
            visibility: wgpu::ShaderStages::COMPUTE,
            ty: wgpu::BindingType::Buffer {
                ty,
                has_dynamic_offset: false,
                min_binding_size: None,
            },
            count: None,
        })
        .to_vec();
    if checked {
        entries.extend(crate::probe::layout_entries());
    }
    let layout = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
        label: Some("AOV output"),
        entries: &entries,
    });
    let pipeline_layout = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
        label: Some("AOV layout"),
        bind_group_layouts: &[
            Some(&layouts[0]),
            Some(&layouts[1]),
            Some(&layouts[2]),
            Some(&layout),
        ],
        ..Default::default()
    });
    let pipeline = |entry| {
        device.create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
            label: Some(entry),
            layout: Some(&pipeline_layout),
            module,
            entry_point: Some(entry),
            compilation_options: wgpu::PipelineCompilationOptions {
                constants,
                ..Default::default()
            },
            cache: gpu.pipeline_cache.as_ref(),
        })
    };
    let trace = pipeline(if checked { "mtAov" } else { "aovTrace" });
    let center = pipeline(if checked {
        "mtAovCenter"
    } else {
        "aovTraceCenter"
    });
    let internal_error = pollster::block_on(internal.pop());
    let validation_error = pollster::block_on(validation.pop());
    if let Some(error) = internal_error {
        return Err(format!("AOV pipeline creation failed: {error}").into());
    }
    if let Some(error) = validation_error {
        return Err(error.to_string().into());
    }
    Ok(Pipelines {
        layout,
        trace,
        center,
    })
}

/// The path tracer source with its AOV entry points replaced by the shared
/// display-resolution storage variant.
pub(super) fn display_source(source: &str) -> Result<String> {
    let sources = crate::postprocess::sources()?;
    let [default, display] = if source.contains("fn mtIndices(") {
        &sources.aov_trace_hwrt
    } else {
        &sources.aov_trace
    };
    // Material graphs specialize aovSurface's material call alongside the
    // beauty shader. Keep that function verbatim when changing AOV storage;
    // the surrounding shared template must still match exactly.
    let surface = |template: &str| -> Result<(usize, usize)> {
        let start = template
            .find("fn aovSurface(")
            .ok_or("The shared AOV template has no surface function")?;
        let end = start
            + template[start..]
                .find("\n@compute")
                .ok_or("The shared AOV template has no trace entry point")?;
        Ok((start, end))
    };
    let (surface_start, surface_end) = surface(default)?;
    let (display_start, display_end) = surface(display)?;
    let start = source
        .rfind(&default[..surface_start])
        .ok_or("The path tracer source has no shared AOV entry points")?;
    let specialized_surface = source[start + surface_start..]
        .strip_suffix(&default[surface_end..])
        .filter(|s| s.starts_with("fn aovSurface("))
        .ok_or("The path tracer source has incompatible AOV entry points")?;
    Ok(format!(
        "{}{}{}{}",
        &source[..start],
        &display[..display_start],
        specialized_surface,
        &display[display_end..]
    ))
}

impl super::Output {
    pub(super) fn outputs(&self, query: &super::Query, params: &wgpu::Buffer) -> wgpu::BindGroup {
        let buffers = [
            &self.accumulated,
            &self.center,
            &self.scene,
            params,
            &self.previous_center,
        ];
        let mut entries: Vec<_> = buffers
            .iter()
            .zip(OUTPUT_BINDINGS)
            .map(|(b, (binding, _))| wgpu::BindGroupEntry {
                binding,
                resource: b.as_entire_binding(),
            })
            .collect();
        if let Some(probe) = &query.probe {
            entries.extend(probe.entries());
        }
        self.gpu
            .device
            .create_bind_group(&wgpu::BindGroupDescriptor {
                label: None,
                layout: &self.pipelines.layout,
                entries: &entries,
            })
    }
}
