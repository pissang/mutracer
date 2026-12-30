//! Each light path writes one independent camera connection. Only this
//! ray-free compute pass uses floating-point compare/exchange. Fragment
//! helper invocations cannot reliably make progress in that retry loop.
use super::*;

pub(super) struct Scatter {
    pub(super) records: wgpu::Buffer,
    pub(super) pipeline: wgpu::ComputePipeline,
    pub(super) group: wgpu::BindGroup,
    pub(super) workgroups: u32,
}

impl Scatter {
    pub(super) fn new(
        gpu: &GpuDevice,
        m: &Metadata,
        splats: &wgpu::Buffer,
        count: u32,
        checked: bool,
    ) -> Result<Option<Self>> {
        if !checked || gpu.fragment_target.is_none() {
            return Ok(None);
        }
        let edge = m
            .emission_workgroup_size
            .ok_or("Missing light emission workgroup size")?;
        let device = &gpu.device;
        let records = buffer(device, u64::from(count) * 16, false);
        let pipeline = pipeline(
            gpu,
            &m.accumulate_shader,
            "mtScatter",
            &[],
            None,
            "Caustic scatter",
        )
        .pipeline
        .into_compute();
        let group = device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("Caustic scatter"),
            layout: &pipeline.get_bind_group_layout(0),
            entries: &[
                wgpu::BindGroupEntry {
                    binding: 0,
                    resource: splats.as_entire_binding(),
                },
                wgpu::BindGroupEntry {
                    binding: 2,
                    resource: records.as_entire_binding(),
                },
            ],
        });
        Ok(Some(Self {
            records,
            pipeline,
            group,
            workgroups: count.div_ceil(edge.get()),
        }))
    }
}
