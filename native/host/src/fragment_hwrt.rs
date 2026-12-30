//! Metal ray queries run on the render pipeline to avoid compute preemption
//! hangs. Only the raster launch changes. The generated pixel functions still
//! apply the frame's scaleOffset.w (strip origin) exactly once.
use crate::{GpuDevice, Mutex, profiling, sampling_batch::dispatch::Grid};
use std::sync::Arc;

pub(crate) const TILE: u32 = 32;
const PROBE_PITCH: u32 = 4 * TILE;
pub(crate) const PHOTON_WIDTH: u32 = 1024;
const FORMAT: wgpu::TextureFormat = wgpu::TextureFormat::R8Unorm;
const VERTEX: &str = "mt_frag_vs";

#[derive(Default)]
struct Targets {
    views: Vec<([u32; 2], wgpu::TextureView)>,
}

#[derive(Clone, Default)]
pub(crate) struct DummyTarget(Arc<Mutex<Targets>>);

pub(crate) fn requested() -> bool {
    std::env::var_os("MUTRACER_METAL_FRAGMENT_HWRT").as_deref() != Some("0".as_ref())
}

impl DummyTarget {
    pub fn for_adapter(adapter: &wgpu::Adapter, requested: bool) -> Option<Self> {
        // In wgpu 30 writable fragment storage is a downlevel requirement,
        // not a Features bit in DeviceDescriptor. Check imported devices too.
        (adapter.get_info().backend == wgpu::Backend::Metal
            && requested
            && adapter
                .get_downlevel_capabilities()
                .flags
                .contains(wgpu::DownlevelFlags::FRAGMENT_WRITABLE_STORAGE))
        .then(Self::default)
    }

    fn view(&self, device: &wgpu::Device, [width, rows]: [u32; 2]) -> wgpu::TextureView {
        let height = rows
            .next_multiple_of(TILE)
            .min(device.limits().max_texture_dimension_2d);
        let mut targets = self.0.lock().unwrap_or_else(|e| e.into_inner());
        let key = [width, height];
        if let Some(index) = targets.views.iter().position(|(size, _)| *size == key) {
            let cached = targets.views.remove(index);
            let view = cached.1.clone();
            targets.views.push(cached);
            return view;
        }
        let view = device
            .create_texture(&wgpu::TextureDescriptor {
                label: Some("MuTracer fragment HWRT dummy target"),
                size: wgpu::Extent3d {
                    width,
                    height,
                    depth_or_array_layers: 1,
                },
                mip_level_count: 1,
                sample_count: 1,
                dimension: wgpu::TextureDimension::D2,
                format: FORMAT,
                usage: wgpu::TextureUsages::RENDER_ATTACHMENT,
                view_formats: &[],
            })
            .create_view(&Default::default());
        // Bound memory across arbitrary tail heights and repeated resizes.
        if targets.views.len() == 8 {
            targets.views.remove(0);
        }
        targets.views.push((key, view.clone()));
        view
    }
}

#[derive(Clone, Copy)]
pub(crate) enum Launch {
    Raster { checked: bool },
    Photons,
}

fn balanced(source: &str, open: char, close: char) -> Option<usize> {
    let mut depth = 0usize;
    for (i, c) in source.char_indices() {
        if c == open {
            depth += 1;
        }
        if c == close {
            depth = depth.checked_sub(1)?;
            if depth == 0 {
                return Some(i);
            }
        }
    }
    None
}

// Accept only the generated global-id ABI. Keep the original module intact
// (including checked compute entries and the display AOV template).
fn pixel_function(source: &str, entry: &str) -> Option<String> {
    let name = format!("fn {entry}(");
    let (prefix, _) = source.split_once(&name)?;
    let attrs = prefix.rsplit_once("@compute")?.1;
    if !attrs.contains("@workgroup_size") || attrs.contains([';', '{', '}']) {
        return None;
    }
    let signature = &source[prefix.len() + name.len() - 1..];
    let end = balanced(signature, '(', ')')?;
    let param = signature[1..end]
        .trim()
        .strip_prefix("@builtin(global_invocation_id)")?
        .trim()
        .trim_end_matches(',')
        .trim();
    if param.contains(',') || !param.contains(':') {
        return None;
    }
    let body = signature[end + 1..].trim_start();
    if !body.starts_with('{') {
        return None;
    }
    let body = &body[..=balanced(body, '{', '}')?];
    if body.contains("workgroupBarrier") {
        return None;
    }
    Some(format!("fn mt_pixel_{entry}({param}) {body}"))
}

pub(crate) fn augment_wgsl(
    source: &str,
    entries: &[&str],
    launch: Launch,
) -> (String, Vec<String>) {
    use std::fmt::Write;
    let mut out = source.to_owned();
    let mut generated = Vec::new();
    for &entry in entries {
        let Some(helper) = pixel_function(source, entry) else {
            continue;
        };
        if generated.is_empty() {
            writeln!(
                out,
                "
@vertex fn {VERTEX}(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {{
  // Direct draws use 0..3. prepareDraw encodes the capacity and active
  // row counts in firstVertex so a resume shades only the live rectangle.
  if i >= 6u {{
    let packed = i / 6u;
    let v = i % 6u;
    let bottom = 1. - 2. * f32(packed & 65535u) / f32(packed >> 16u);
    return vec4f(select(-1., 1., v == 1u || v == 4u || v == 5u),
                 select(1., bottom, v == 2u || v == 3u || v == 5u), 0., 1.);
  }}
  return vec4f(select(-1., 3., i == 1u), select(-1., 3., i == 2u), 0., 1.);
}}"
            )
            .unwrap();
        }
        let id = match launch {
            Launch::Raster { .. } => "vec3u(pixel, 0u)".to_owned(),
            Launch::Photons => format!(
                "vec3u(pixel.x + pixel.y * {PHOTON_WIDTH}u + u32(rtUniform.scaleOffset.z), 0u, 0u)"
            ),
        };
        // A fragment has no workgroup rendezvous. Probe the same known hit
        // at the origin of each sparse block, including short strips.
        let check = if entry != "depthQuery" && !matches!(launch, Launch::Raster { checked: false })
        {
            format!("if all(pixel % vec2u({PROBE_PITCH}u) == vec2u(0u)) {{ mtCheckHit(); }}")
        } else {
            String::new()
        };
        writeln!(
            out,
            "
{helper}
@fragment fn mt_frag_{entry}(@builtin(position) pos: vec4f) -> @location(0) vec4f {{
  let pixel = vec2u(pos.xy);
  {check}
  mt_pixel_{entry}({id});
  {check}
  return vec4f(0.);
}}"
        )
        .unwrap();
        generated.push(entry.to_owned());
    }
    (out, generated)
}

#[derive(Clone)]
pub(crate) enum RayPipeline {
    // Only valid on a scene without its own target. Publication resolves the
    // default via the normal target cache if a specialized target is unavailable.
    InlineSource(Arc<str>, bool),
    Compute(wgpu::ComputePipeline, Vec<wgpu::ComputePipeline>),
    Fragment(Fragment),
}

#[derive(Clone)]
pub(crate) struct Fragment {
    pub(super) graphs: Vec<wgpu::ComputePipeline>,
    pipeline: wgpu::RenderPipeline,
    target: DummyTarget,
    device: wgpu::Device,
}

impl RayPipeline {
    pub fn new(
        gpu: &GpuDevice,
        layout: &wgpu::PipelineLayout,
        module: &wgpu::ShaderModule,
        entry: &str,
        constants: &[(&str, f64)],
        fragment: bool,
    ) -> Self {
        let options = wgpu::PipelineCompilationOptions {
            constants,
            ..Default::default()
        };
        if !fragment {
            return Self::Compute(
                gpu.device
                    .create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
                        label: Some(entry),
                        layout: Some(layout),
                        module,
                        entry_point: Some(entry),
                        compilation_options: options,
                        cache: gpu.pipeline_cache.as_ref(),
                    }),
                Vec::new(),
            );
        }
        let pipeline = gpu
            .device
            .create_render_pipeline(&wgpu::RenderPipelineDescriptor {
                label: Some(entry),
                layout: Some(layout),
                vertex: wgpu::VertexState {
                    module,
                    entry_point: Some(VERTEX),
                    compilation_options: Default::default(),
                    buffers: &[],
                },
                primitive: Default::default(),
                depth_stencil: None,
                multisample: Default::default(),
                fragment: Some(wgpu::FragmentState {
                    module,
                    entry_point: Some(&format!("mt_frag_{entry}")),
                    compilation_options: options,
                    targets: &[Some(wgpu::ColorTargetState {
                        format: FORMAT,
                        blend: None,
                        write_mask: wgpu::ColorWrites::empty(),
                    })],
                }),
                multiview_mask: None,
                cache: gpu.pipeline_cache.as_ref(),
            });
        Self::Fragment(Fragment {
            graphs: Vec::new(),
            pipeline,
            target: gpu.fragment_target.clone().unwrap(),
            device: gpu.device.clone(),
        })
    }

    pub fn into_compute(self) -> wgpu::ComputePipeline {
        let Self::Compute(pipeline, _) = self else {
            unreachable!("compute-only kernel")
        };
        pipeline
    }

    pub fn fragment(&self) -> bool {
        matches!(self, Self::Fragment(_) | Self::InlineSource(_, true))
    }

    pub fn get_bind_group_layout(&self, index: u32) -> wgpu::BindGroupLayout {
        match self {
            Self::Compute(p, _) => p.get_bind_group_layout(index),
            Self::Fragment(p) => p.pipeline.get_bind_group_layout(index),
            Self::InlineSource(..) => unreachable!("unpublished target"),
        }
    }

    pub fn encode(
        &self,
        encoder: &mut wgpu::CommandEncoder,
        groups: [&wgpu::BindGroup; 4],
        grid: Grid,
        stage: profiling::viewer::Stage,
        label: &str,
    ) {
        profiling::viewer::record(stage, |writes| match self {
            Self::InlineSource(..) => unreachable!("unpublished target"),
            Self::Fragment(p) => p.draw(encoder, groups, grid.extent, label, writes),
            Self::Compute(p, _) => {
                let mut pass = encoder.begin_compute_pass(&wgpu::ComputePassDescriptor {
                    label: Some(label),
                    timestamp_writes: writes,
                });
                pass.set_pipeline(p);
                for (i, group) in groups.into_iter().enumerate() {
                    pass.set_bind_group(i as u32, group, &[]);
                }
                grid.dispatch(&mut pass);
            }
        })
    }
}

enum Draw<'a> {
    Rows(std::ops::Range<u32>),
    Resume(&'a wgpu::Buffer),
}

// Every pixel can own at most one live record. Keep the enclosing strip and
// its origin intact, splitting only the primary draw when its worst case exceeds capacity.
fn material_batches(
    [width, height]: [u32; 2],
    slots: u32,
) -> impl Iterator<Item = std::ops::Range<u32>> {
    // If even one row cannot fit, let verification request inline shading
    // once instead of encoding a full set of waves per row.
    let rows = if slots < width { height } else { slots / width };
    (0..height)
        .step_by(rows as usize)
        .map(move |start| start..start.saturating_add(rows).min(height))
}

impl Fragment {
    pub fn draw(
        &self,
        encoder: &mut wgpu::CommandEncoder,
        groups: [&wgpu::BindGroup; 4],
        extent: [u32; 2],
        label: &str,
        writes: Option<wgpu::ComputePassTimestampWrites<'_>>,
    ) {
        self.pass(
            encoder,
            groups,
            extent,
            label,
            writes,
            Draw::Rows(0..extent[1]),
        );
    }

    pub fn trace(
        &self,
        encoder: &mut wgpu::CommandEncoder,
        groups: [&wgpu::BindGroup; 4],
        extent: [u32; 2],
        label: &str,
        writes: Option<wgpu::ComputePassTimestampWrites<'_>>,
        queue: Option<&crate::continuation::Queue>,
    ) {
        let Some(dispatch) = queue.and_then(crate::continuation::Queue::dispatch) else {
            return self.draw(encoder, groups, extent, label, writes);
        };
        // Separate passes make the queue writes visible before prepare and
        // the argument writes visible before resuming. Preserve the enclosing
        // sample's timing across both draws, even when the queue is empty.
        // The temporal scheduler retires exactly one timing per strip.
        // Only the primary draw represents its raster pixel count. The
        // other buffers still participate in pacing and fault detection.
        let auxiliary = if label == crate::gpu_schedule::TEMPORAL_BEAUTY {
            "MuTracer temporal continuation"
        } else {
            label
        };
        let control = |encoder: &mut wgpu::CommandEncoder, reset: bool| {
            let mut pass = encoder.begin_compute_pass(&wgpu::ComputePassDescriptor {
                label: Some(auxiliary),
                timestamp_writes: None,
            });
            if reset {
                dispatch.reset(&mut pass);
            } else {
                dispatch.prepare(&mut pass);
            }
        };
        let mut begin = writes.clone();
        if let Some(w) = &mut begin {
            w.end_of_pass_write_index = None;
        }
        let mut end = writes;
        if let Some(w) = &mut end {
            w.beginning_of_pass_write_index = None;
        }
        let slots = if self.graphs.is_empty() {
            u32::MAX
        } else {
            dispatch.slots
        };
        for rows in material_batches(extent, slots) {
            let last = rows.end == extent[1];
            control(encoder, true);
            self.pass(
                encoder,
                groups,
                extent,
                label,
                begin
                    .clone()
                    .filter(|w| rows.start == 0 && w.beginning_of_pass_write_index.is_some()),
                Draw::Rows(rows),
            );
            let waves = if !self.graphs.is_empty() {
                crate::layout::continuation::GRAPH_WAVES
            } else {
                1
            };
            for wave in 0..waves {
                control(encoder, false);
                let resume = [
                    crate::layout::continuation::RESUME_WIDTH as u32,
                    dispatch.height,
                ];
                if !self.graphs.is_empty() {
                    // Only the trace and resume stages issue ray queries. The material
                    // pass consumes the same compact range using the compute grid
                    // appended to the indirect draw arguments by prepareDraw.
                    let mut pass = encoder.begin_compute_pass(&wgpu::ComputePassDescriptor {
                        label: Some(auxiliary),
                        timestamp_writes: None,
                    });
                    for (i, group) in groups.into_iter().enumerate() {
                        pass.set_bind_group(i as u32, group, &[]);
                    }
                    for graph in &self.graphs {
                        pass.set_pipeline(graph);
                        pass.dispatch_workgroups_indirect(
                            &dispatch.args,
                            crate::layout::continuation::DRAW_ARGS as u64,
                        );
                    }
                }
                self.pass(
                    encoder,
                    groups,
                    resume,
                    auxiliary,
                    end.clone().filter(|w| {
                        last && wave + 1 == waves && w.end_of_pass_write_index.is_some()
                    }),
                    Draw::Resume(&dispatch.args),
                );
            }
            if let Some(q) = queue {
                q.capture_material(&self.device, encoder);
            }
        }
    }

    fn pass(
        &self,
        encoder: &mut wgpu::CommandEncoder,
        groups: [&wgpu::BindGroup; 4],
        extent: [u32; 2],
        label: &str,
        writes: Option<wgpu::ComputePassTimestampWrites<'_>>,
        draw: Draw<'_>,
    ) {
        let [width, rows] = extent;
        let view = self.target.view(&self.device, extent);
        let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
            label: Some(label),
            color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                view: &view,
                depth_slice: None,
                resolve_target: None,
                ops: wgpu::Operations {
                    // SAFETY: no blending, reads or stores. All results use storage.
                    load: wgpu::LoadOp::DontCare(unsafe { wgpu::LoadOpDontCare::enabled() }),
                    store: wgpu::StoreOp::Discard,
                },
            })],
            timestamp_writes: writes.map(|w| wgpu::RenderPassTimestampWrites {
                query_set: w.query_set,
                beginning_of_pass_write_index: w.beginning_of_pass_write_index,
                end_of_pass_write_index: w.end_of_pass_write_index,
            }),
            ..Default::default()
        });
        pass.set_viewport(0., 0., width as f32, rows as f32, 0., 1.);
        pass.set_pipeline(&self.pipeline);
        for (i, group) in groups.into_iter().enumerate() {
            pass.set_bind_group(i as u32, group, &[]);
        }
        match draw {
            Draw::Resume(args) => pass.draw_indirect(args, 0),
            Draw::Rows(range) => {
                pass.set_scissor_rect(0, range.start, width, range.end - range.start);
                pass.draw(0..3, 0..1);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn material_batches_cover_the_strip_once_without_exceeding_capacity() {
        use crate::layout::continuation as wire;
        let slots =
            ((wire::GRAPH_MIB * 1024 * 1024 - wire::GRAPH_HEADER - wire::DRAW_ARGS - wire::ARGS)
                / wire::GRAPH_STRIDE) as u32;
        for [width, height] in [[960, 540], [2560, 1440], [3840, 2160], [1919, 113]] {
            let mut next = 0;
            for rows in material_batches([width, height], slots) {
                assert_eq!(rows.start, next);
                assert!(!rows.is_empty());
                assert!((rows.end - rows.start) * width <= slots);
                next = rows.end;
            }
            assert_eq!(next, height);
        }
        assert_eq!(material_batches([8, 4], 32).count(), 1);
        assert_eq!(material_batches([960, 540], 512).count(), 1);
        assert_eq!(
            material_batches([8, 5], 32).collect::<Vec<_>>(),
            [0..4, 4..5]
        );
    }

    #[test]
    fn augment_wgsl_keeps_compute_and_skips_workgroup_entries() {
        let source = "
@compute @workgroup_size(8, 8) fn first(@builtin(global_invocation_id) id: vec3u) {
  if id.x == 0u { return; }
}
@compute @workgroup_size(8) fn multi(@builtin(global_invocation_id) id: vec3u, @builtin(local_invocation_index) lane: u32) {}
@compute @workgroup_size(8) fn syncWork(@builtin(global_invocation_id) id: vec3u) { workgroupBarrier(); }
@compute @workgroup_size(1)
fn last(
    @builtin(global_invocation_id) pos: vec3<u32>,
) {}
fn helper(id: vec3u) {}";
        let (wgsl, entries) = augment_wgsl(
            source,
            &["first", "multi", "syncWork", "last", "helper", "absent"],
            Launch::Raster { checked: false },
        );
        assert_eq!(entries, ["first", "last"]);
        let module = naga::front::wgsl::parse_str(&wgsl).unwrap();
        naga::valid::Validator::new(
            naga::valid::ValidationFlags::all(),
            naga::valid::Capabilities::all(),
        )
        .validate(&module)
        .unwrap();
        for (stage, n) in [
            (naga::ShaderStage::Vertex, 1),
            (naga::ShaderStage::Fragment, 2),
            (naga::ShaderStage::Compute, 4),
        ] {
            assert_eq!(
                module
                    .entry_points
                    .iter()
                    .filter(|e| e.stage == stage)
                    .count(),
                n
            );
        }
    }
}
