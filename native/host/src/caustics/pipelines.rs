//! Request every independent kernel before joining any compilation worker.
use super::*;
use crate::pipeline_cache::queue_caustic;

pub(super) struct Pipelines {
    pub photons: Option<PhotonPipelines>,
    pub light: Option<LightPipelines>,
}

pub(super) struct PhotonPipelines {
    pub emit: CausticPipeline,
    pub grid: [CausticPipeline; 4],
}

pub(super) struct LightPipelines {
    pub emit: CausticPipeline,
    pub scatter: Option<Scatter>,
    pub splats: wgpu::Buffer,
    pub count: u32,
    pub resolve: wgpu::ComputePipeline,
    pub compose: wgpu::ComputePipeline,
}

pub(super) fn compile<'scope>(
    scope: &'scope std::thread::Scope<'scope, '_>,
    gpu: &'scope GpuDevice,
    m: &Metadata,
    layouts: &[wgpu::BindGroupLayout],
    checked: bool,
    pixels: u32,
) -> Result<Pipelines> {
    let fragment = checked && gpu.fragment_target.is_some();
    let emit = |source: &str, photons: bool| {
        let entry = if fragment && !photons {
            LIGHT_RECORDS
        } else if checked {
            probe::ENTRY
        } else {
            "main"
        };
        queue_caustic(
            scope,
            gpu,
            source,
            entry,
            &layouts[..3],
            Some(emission_layout(photons, checked, fragment)),
            "Caustic emission",
        )
    };
    let photons = (m.flags & 4 != 0).then(|| {
        let emitter = emit(&m.photon_shader, true);
        let grid = ["count", "scanBlocks", "scanSums", "scatter"].map(|entry| {
            queue_caustic(
                scope,
                gpu,
                &m.grid_shader,
                entry,
                &[],
                Some(grid_layout()),
                "Photon grid",
            )
        });
        (emitter, grid)
    });
    let light = if m.flags & 2 != 0 {
        let emitter = emit(&m.light_shader, false);
        let resolve = queue_caustic(
            scope,
            gpu,
            &m.accumulate_shader,
            "main",
            &[],
            None,
            "Caustic resolve",
        );
        let compose = queue_caustic(
            scope,
            gpu,
            &m.compose_shader,
            "main",
            &[],
            None,
            "Caustic compose",
        );
        // The calling thread prepares scatter while the other kernels build.
        let count = m.light_photons.min(4_194_240);
        let splats = buffer(&gpu.device, u64::from(pixels) * 12, false);
        let scatter = Scatter::new(gpu, m, &splats, count, checked)?;
        Some(LightPipelines {
            emit: emitter.finish(),
            scatter,
            splats,
            count,
            resolve: resolve.finish().pipeline.into_compute(),
            compose: compose.finish().pipeline.into_compute(),
        })
    } else {
        None
    };
    Ok(Pipelines {
        photons: photons.map(|(emit, grid)| PhotonPipelines {
            emit: emit.finish(),
            grid: grid.map(|p| p.finish()),
        }),
        light,
    })
}

fn emission_layout(
    photons: bool,
    checked: bool,
    fragment: bool,
) -> Vec<wgpu::BindGroupLayoutEntry> {
    let mut layout_entries = vec![
        wgpu::BindGroupLayoutEntry {
            binding: 0,
            visibility: wgpu::ShaderStages::COMPUTE,
            ty: wgpu::BindingType::Buffer {
                ty: wgpu::BufferBindingType::Uniform,
                has_dynamic_offset: false,
                min_binding_size: None,
            },
            count: None,
        },
        if photons {
            wgpu::BindGroupLayoutEntry {
                binding: 1,
                visibility: wgpu::ShaderStages::COMPUTE,
                ty: wgpu::BindingType::StorageTexture {
                    access: wgpu::StorageTextureAccess::WriteOnly,
                    format: wgpu::TextureFormat::Rgba32Uint,
                    view_dimension: wgpu::TextureViewDimension::D2,
                },
                count: None,
            }
        } else {
            storage_layout(1, false)
        },
        wgpu::BindGroupLayoutEntry {
            binding: 2,
            visibility: wgpu::ShaderStages::COMPUTE,
            ty: wgpu::BindingType::Texture {
                sample_type: wgpu::TextureSampleType::Float { filterable: false },
                view_dimension: wgpu::TextureViewDimension::D2,
                multisampled: false,
            },
            count: None,
        },
    ];
    if photons {
        layout_entries.push(wgpu::BindGroupLayoutEntry {
            binding: 3,
            visibility: wgpu::ShaderStages::COMPUTE,
            ty: wgpu::BindingType::StorageTexture {
                access: wgpu::StorageTextureAccess::WriteOnly,
                format: wgpu::TextureFormat::R32Uint,
                view_dimension: wgpu::TextureViewDimension::D2,
            },
            count: None,
        });
    }
    if checked {
        layout_entries.extend(probe::layout_entries());
        if fragment {
            for entry in &mut layout_entries {
                entry.visibility |= wgpu::ShaderStages::FRAGMENT;
            }
        }
    }
    layout_entries
}

fn grid_layout() -> Vec<wgpu::BindGroupLayoutEntry> {
    vec![
        wgpu::BindGroupLayoutEntry {
            binding: 0,
            visibility: wgpu::ShaderStages::COMPUTE,
            ty: wgpu::BindingType::Texture {
                sample_type: wgpu::TextureSampleType::Uint,
                view_dimension: wgpu::TextureViewDimension::D2,
                multisampled: false,
            },
            count: None,
        },
        storage_layout(1, false),
        wgpu::BindGroupLayoutEntry {
            binding: 2,
            visibility: wgpu::ShaderStages::COMPUTE,
            ty: wgpu::BindingType::Buffer {
                ty: wgpu::BufferBindingType::Uniform,
                has_dynamic_offset: false,
                min_binding_size: None,
            },
            count: None,
        },
        wgpu::BindGroupLayoutEntry {
            binding: 4,
            visibility: wgpu::ShaderStages::COMPUTE,
            ty: wgpu::BindingType::StorageTexture {
                access: wgpu::StorageTextureAccess::WriteOnly,
                format: wgpu::TextureFormat::R32Uint,
                view_dimension: wgpu::TextureViewDimension::D2,
            },
            count: None,
        },
    ]
}
