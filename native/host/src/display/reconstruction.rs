//! Companion buffers for a reconstructed scene-linear temporal image.
use super::Display;
use crate::Result;
use wgpu::util::DeviceExt;

const RESIZE: &str = r#"
struct Params { inputSize: vec2u, outputSize: vec2u, stride: u32, padding: vec3u }
@group(0) @binding(0) var<storage, read> source: array<vec4f>;
@group(0) @binding(1) var<storage, read_write> resized: array<vec4f>;
@group(0) @binding(2) var<uniform> params: Params;
@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3u) {
    if any(id.xy >= params.outputSize) { return; }
    let position = (vec2f(id.xy)+0.5) * vec2f(params.inputSize) / vec2f(params.outputSize) - 0.5;
    let first = vec2i(floor(position));
    let t = fract(position);
    let limit = vec2i(params.inputSize)-1;
    let a = vec2u(clamp(first, vec2i(0), limit));
    let b = vec2u(clamp(first+1, vec2i(0), limit));
    let index = (id.x + id.y * params.outputSize.x) * params.stride;
    for (var i = 0u; i < params.stride; i++) {
        let p = source[(a.x + a.y * params.inputSize.x)*params.stride+i];
        let q = source[(b.x + a.y * params.inputSize.x)*params.stride+i];
        let r = source[(a.x + b.y * params.inputSize.x)*params.stride+i];
        let s = source[(b.x + b.y * params.inputSize.x)*params.stride+i];
        resized[index+i] = mix(mix(p,q,t.x),mix(r,s,t.x),t.y);
    }
}
"#;
impl Display {
    /// Construct a display of the reconstructed extent, retaining the raw
    /// input render and resampling only the companion composition layers.
    pub(crate) fn reconstructed(
        &self,
        output: &wgpu::Buffer,
        size: [u32; 2],
        previous: Option<Box<Display>>,
    ) -> Result<Box<Display>> {
        let gpu = &self.gpu;
        let mut image = previous
            .filter(|target| target.size == size)
            .unwrap_or_else(|| Box::new(Display::new(gpu.clone(), size)));
        let pipeline = gpu
            .device
            .create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
                label: Some("Reconstructed HDR companion layers"),
                layout: None,
                module: &gpu
                    .device
                    .create_shader_module(wgpu::ShaderModuleDescriptor {
                        label: None,
                        source: wgpu::ShaderSource::Wgsl(RESIZE.into()),
                    }),
                entry_point: Some("main"),
                compilation_options: Default::default(),
                cache: None,
            });
        let mut encoder = gpu.device.create_command_encoder(&Default::default());
        let mut resize = |source: &wgpu::Buffer, target: &wgpu::Buffer, stride: u32| {
            let params = gpu
                .device
                .create_buffer_init(&wgpu::util::BufferInitDescriptor {
                    label: None,
                    contents: bytemuck::cast_slice(&[
                        self.size[0],
                        self.size[1],
                        size[0],
                        size[1],
                        stride,
                        0,
                        0,
                        0,
                        0,
                        0,
                        0,
                        0,
                    ]),
                    usage: wgpu::BufferUsages::UNIFORM,
                });
            let group = gpu.device.create_bind_group(&wgpu::BindGroupDescriptor {
                label: None,
                layout: &pipeline.get_bind_group_layout(0),
                entries: &[
                    wgpu::BindGroupEntry {
                        binding: 0,
                        resource: source.as_entire_binding(),
                    },
                    wgpu::BindGroupEntry {
                        binding: 1,
                        resource: target.as_entire_binding(),
                    },
                    wgpu::BindGroupEntry {
                        binding: 2,
                        resource: params.as_entire_binding(),
                    },
                ],
            });
            let mut pass = encoder.begin_compute_pass(&Default::default());
            pass.set_pipeline(&pipeline);
            pass.set_bind_group(0, &group, &[]);
            pass.dispatch_workgroups(size[0].div_ceil(8), size[1].div_ceil(8), 1);
        };
        resize(&self.raw, &image.raw, 1);
        resize(&self.albedo, &image.albedo, 1);
        resize(&self.normal, &image.normal, 1);
        if let Some(shadow) = &self.shadow {
            let stride = shadow.size() / (self.size[0] as u64 * self.size[1] as u64 * 16);
            let target = image.shadow.get_or_insert_with(|| {
                gpu.device.create_buffer(&wgpu::BufferDescriptor {
                    label: Some("Reconstructed shadow catcher layers"),
                    size: size[0] as u64 * size[1] as u64 * 16 * stride,
                    usage: wgpu::BufferUsages::STORAGE
                        | wgpu::BufferUsages::COPY_DST
                        | wgpu::BufferUsages::COPY_SRC,
                    mapped_at_creation: false,
                })
            });
            resize(shadow, target, stride as u32);
        } else {
            image.shadow = None;
        }
        gpu.queue.submit([encoder.finish()]);
        image.metadata = self.metadata;
        image.original_samples = self.original_samples;
        image.image_revision += 1;
        image.upload_gpu(output)?;
        Ok(image)
    }
}
