//! Test-only dispatch audit bindings extracted from sampling_batch.rs.
use super::Bindings;
use crate::{GpuScene, Target};

pub(super) struct AuditBindings {
    indices: wgpu::Buffer,
    bytes: Vec<u8>,
    stride: usize,
    pub(super) groups: Vec<wgpu::BindGroup>,
}

impl Bindings {
    pub(super) fn prepare_audit(&mut self, scene: &GpuScene, target: &Target) {
        let Some(audit) = &target.dispatch_audit else {
            return;
        };
        if self.audit.is_some() {
            return;
        }
        let device = &scene.gpu.device;
        let stride = device.limits().min_uniform_buffer_offset_alignment as usize;
        let capacity = self.groups.len();
        let bytes = vec![0; stride * capacity];
        let indices = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("test-only batch sample indices"),
            size: bytes.len() as u64,
            usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        let group_layout = audit.pipeline.get_bind_group_layout(0);
        let groups = (0..capacity)
            .map(|index| {
                device.create_bind_group(&wgpu::BindGroupDescriptor {
                    label: Some("test-only batch tail marker"),
                    layout: &group_layout,
                    entries: &[
                        wgpu::BindGroupEntry {
                            binding: 0,
                            resource: audit.counts.as_entire_binding(),
                        },
                        wgpu::BindGroupEntry {
                            binding: 1,
                            resource: wgpu::BindingResource::Buffer(wgpu::BufferBinding {
                                buffer: &indices,
                                offset: index as u64 * stride as u64,
                                size: std::num::NonZeroU64::new(4),
                            }),
                        },
                    ],
                })
            })
            .collect();
        self.audit = Some(AuditBindings {
            indices,
            bytes,
            stride,
            groups,
        });
    }

    pub(super) fn upload_audit(&mut self, scene: &GpuScene, first: u32, until: u32) {
        let Some(audit) = &mut self.audit else {
            return;
        };
        for (slot, sample) in (first..until).enumerate() {
            audit.bytes[slot * audit.stride..slot * audit.stride + 4]
                .copy_from_slice(&sample.to_le_bytes());
        }
        scene.gpu.queue.write_buffer(
            &audit.indices,
            0,
            &audit.bytes[..(until - first) as usize * audit.stride],
        );
    }
}
