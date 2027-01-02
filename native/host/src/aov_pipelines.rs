//! AOV pipeline creation and display-storage WGSL selection.
use super::Pipelines;
use crate::{GpuDevice, Result};

const OUTPUT_BINDINGS: [(u32, wgpu::BufferBindingType); 5] = [
    (5, wgpu::BufferBindingType::Storage { read_only: false }),
    (6, wgpu::BufferBindingType::Storage { read_only: false }),
    (7, wgpu::BufferBindingType::Storage { read_only: true }),
    (8, wgpu::BufferBindingType::Uniform),
    (9, wgpu::BufferBindingType::Storage { read_only: true }),
];

fn guide_module(
    device: &wgpu::Device,
    shader: std::borrow::Cow<'_, str>,
) -> Result<wgpu::ShaderModule> {
    crate::with_error_scopes(
        device,
        || {
            let internal = device.push_error_scope(wgpu::ErrorFilter::Internal);
            let module = device.create_shader_module(wgpu::ShaderModuleDescriptor {
                label: Some("Inline guide queries"),
                source: wgpu::ShaderSource::Wgsl(shader),
            });
            if let Some(error) = pollster::block_on(internal.pop()) {
                return Err(error.to_string().into());
            }
            Ok(module)
        },
        |error| format!("Inline guide module creation failed: {error}").into(),
    )
}

pub(crate) fn create_pipelines(
    gpu: &GpuDevice,
    layouts: &[wgpu::BindGroupLayout],
    module: &wgpu::ShaderModule,
    checked: bool,
    fragment: bool,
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
    if fragment {
        for entry in &mut entries {
            entry.visibility |= wgpu::ShaderStages::FRAGMENT;
        }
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
    let pipeline =
        |entry| crate::RayPipeline::new(gpu, &pipeline_layout, module, entry, constants, fragment);
    let probe = checked && !fragment;
    let pair = crate::compilation::pair(
        device,
        || Ok(pipeline(if probe { "mtAov" } else { "aovTrace" })),
        || {
            Ok(pipeline(if probe {
                "mtAovCenter"
            } else {
                "aovTraceCenter"
            }))
        },
    );
    let internal_error = pollster::block_on(internal.pop());
    let validation_error = pollster::block_on(validation.pop());
    if let Some(error) = internal_error {
        return Err(format!("AOV pipeline creation failed: {error}").into());
    }
    if let Some(error) = validation_error {
        return Err(error.to_string().into());
    }
    let (trace, center) = pair?;
    Ok(Pipelines {
        layout,
        trace,
        center,
    })
}

/// A viewport may restart many times on the same scene. Retain only the
/// last inline query variant and compile outside the cache lock.
pub(crate) fn viewport_guides(
    gpu: &GpuDevice,
    trace: &crate::CachedPipeline,
    inline: Option<String>,
    checked: bool,
) -> Result<std::sync::Arc<Pipelines>> {
    let fragment = trace.pipeline.fragment();
    let original = {
        let state = trace.aov_pipelines.lock().unwrap();
        if let Some((source, pipelines)) = &state.viewport
            && *source == inline
        {
            return Ok(pipelines.clone());
        }
        state.source.clone()
    };
    // Checked raster entries reference the beauty canary. The guide pass
    // has its own output layout and uses the unchecked AOV entries.
    let source = inline
        .as_deref()
        .or_else(|| (checked && fragment).then_some(original.as_ref()));
    let query = source
        .map(|source| {
            let shader = if fragment {
                crate::fragment_hwrt::augment_wgsl(
                    source,
                    &["aovTrace", "aovTraceCenter"],
                    crate::fragment_hwrt::Launch::Raster { checked: false },
                )
                .0
                .into()
            } else {
                source.into()
            };
            guide_module(&gpu.device, shader)
        })
        .transpose()?;
    let pipelines = std::sync::Arc::new(create_pipelines(
        gpu,
        &trace.layouts,
        query.as_ref().unwrap_or(&trace._shader),
        false,
        fragment,
        &[
            ("DEPTH_QUERY_MODE", 1.),
            ("AOV_PRIMARY", 1.),
            ("AOV_TILE_OFFSET", 1.),
        ],
    )?);
    trace.aov_pipelines.lock().unwrap().viewport = Some((inline, pipelines.clone()));
    Ok(pipelines)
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
            &self.body.buffer,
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

#[test]
#[ignore = "requires a GPU"]
fn invalid_inline_guide_module_returns_a_scoped_error() {
    let gpu = GpuDevice::with_fragment_request(1, false).unwrap();
    let outer = gpu.device.push_error_scope(wgpu::ErrorFilter::Validation);
    let result = guide_module(&gpu.device, "fn broken(".into());
    let escaped = pollster::block_on(outer.pop());
    assert!(result.is_err());
    assert!(escaped.is_none(), "{escaped:?}");
}
