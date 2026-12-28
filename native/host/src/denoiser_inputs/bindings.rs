//! Bind-group and tile-uniform helpers for independent temporal producers.
use crate::sampling_batch::dispatch::set_strip_y;
use crate::{CachedPipeline, GpuDevice, layout};
use wgpu::util::DeviceExt;

pub(super) struct FrameBindings<'a> {
    pub(super) gpu: &'a GpuDevice,
    pub(super) trace: &'a CachedPipeline,
    pub(super) queue: &'a Option<crate::continuation::Queue>,
}

impl FrameBindings<'_> {
    pub(super) fn uniform(&self, label: &str, data: &[u8]) -> wgpu::Buffer {
        self.gpu
            .device
            .create_buffer_init(&wgpu::util::BufferInitDescriptor {
                label: Some(label),
                contents: data,
                usage: wgpu::BufferUsages::UNIFORM,
            })
    }

    pub(super) fn tile_group(
        &self,
        y: u32,
        trace: &[u8],
        camera: &wgpu::Buffer,
        light: &wgpu::Buffer,
        uniforms: &mut Vec<wgpu::Buffer>,
    ) -> wgpu::BindGroup {
        let mut words = trace.to_vec();
        set_strip_y(&mut words, y);
        let parameters = self.uniform("Frame immutable tile parameters", &words);
        let group = self.bind(layout::group::FRAME, &[camera, &parameters, light]);
        uniforms.push(parameters);
        group
    }

    pub(super) fn bind(&self, group: usize, buffers: &[&wgpu::Buffer]) -> wgpu::BindGroup {
        self.bind_with_color(group, buffers, None)
    }

    pub(super) fn bind_with_color(
        &self,
        group: usize,
        buffers: &[&wgpu::Buffer],
        color: Option<&wgpu::TextureView>,
    ) -> wgpu::BindGroup {
        let mut entries = buffers
            .iter()
            .enumerate()
            .map(|(binding, buffer)| wgpu::BindGroupEntry {
                binding: binding as u32,
                resource: buffer.as_entire_binding(),
            })
            .collect::<Vec<_>>();
        if let Some(view) = color {
            entries.push(wgpu::BindGroupEntry {
                binding: layout::frame_input_binding::PIXELS as u32,
                resource: wgpu::BindingResource::TextureView(view),
            });
        }
        if group == layout::group::OUTPUT {
            crate::continuation::append_outputs(&mut entries, self.queue, &None, &None);
        }
        self.gpu
            .device
            .create_bind_group(&wgpu::BindGroupDescriptor {
                label: Some("Frame independent trace bindings"),
                layout: &self.trace.layouts[group],
                entries: &entries,
            })
    }
}
