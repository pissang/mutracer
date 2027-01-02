//! Each query owns its hits, but can borrow the beauty queue between sweeps.
//! Finish every wave before another strip, sample or beauty pass resets it.
use crate::layout::group::{FRAME, OUTPUT, SCENE, TEXTURES};
use crate::{
    RayPipeline, continuation, fragment_hwrt, layout::continuation as wire, profiling::viewer,
    sampling_batch::dispatch::Grid,
};
use wgpu::util::DeviceExt;

#[derive(Clone)]
pub(crate) struct MaterialQuery {
    paths: wgpu::Buffer,
    fragment: bool,
    dispatch: continuation::Dispatch,
    graphs: Vec<wgpu::ComputePipeline>,
    output: wgpu::BindGroup,
}

impl MaterialQuery {
    pub(crate) fn new(
        queue: Option<&continuation::Queue>,
        trace: &RayPipeline,
        output: &wgpu::BindGroup,
    ) -> Option<Self> {
        let queue = queue.filter(|q| q.mode() == wire::MATERIAL)?;
        let graphs = match trace {
            RayPipeline::Compute(_, graphs) => graphs,
            RayPipeline::Fragment(pipeline) => &pipeline.graphs,
            RayPipeline::InlineSource(..) => unreachable!(),
        };
        assert!(!graphs.is_empty());
        Some(Self {
            fragment: trace.fragment(),
            paths: queue.paths.clone(),
            dispatch: queue.dispatch().unwrap().clone(),
            graphs: graphs.clone(),
            output: output.clone(),
        })
    }

    pub(crate) fn slots(&self) -> u32 {
        self.dispatch.slots
    }

    pub(super) fn binding_key(&self) -> (wgpu::Buffer, u32) {
        (self.paths.clone(), self.dispatch.slots)
    }

    fn evaluate(
        &self,
        pass: &mut wgpu::ComputePass<'_>,
        groups: [&wgpu::BindGroup; 3],
        offset: u64,
    ) {
        #[cfg(test)]
        QUERY_PASSES.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        self.dispatch.prepare(pass);
        // Fragment queries start a fresh compute pass. Compute queries
        // retain the scene and frame across all graph and resume waves.
        if self.fragment {
            pass.set_bind_group(SCENE as u32, groups[SCENE], &[]);
            pass.set_bind_group(FRAME as u32, groups[FRAME], &[]);
        }
        pass.set_bind_group(TEXTURES as u32, groups[TEXTURES], &[]);
        pass.set_bind_group(OUTPUT as u32, &self.output, &[]);
        for graph in &self.graphs {
            pass.set_pipeline(graph);
            pass.dispatch_workgroups_indirect(&self.dispatch.args, offset);
        }
    }
}

// A display AOV can exceed the trace resolution. Even a single scheduler
// strip can have more live hits than physical slots. Never use the beauty
// path's speculative sparse limit here, as queries have no receipt retry.
fn tile_shape([w, h]: [u32; 2], slots: u32, fragment: bool) -> [u32; 2] {
    let edge = if fragment { 1 } else { wire::EDGE as u32 };
    let blocks = slots / (edge * edge);
    let columns = w.div_ceil(edge).min(blocks);
    [
        columns * edge,
        (blocks / columns).min(h.div_ceil(edge)) * edge,
    ]
}

#[derive(Clone)]
pub(crate) struct Groups {
    shape: [u32; 2],
    tiles: std::sync::Arc<Vec<([u32; 2], wgpu::BindGroup)>>,
}

impl Groups {
    pub(crate) fn new(
        device: &wgpu::Device,
        layout: &wgpu::BindGroupLayout,
        query: Option<&MaterialQuery>,
        words: [u32; 4],
        params: &wgpu::Buffer,
        entries: &[wgpu::BindGroupEntry<'_>],
    ) -> Self {
        let [w, h, sample, mask] = words;
        let shape = query.map_or([w, h], |q| tile_shape([w, h], q.dispatch.slots, q.fragment));
        let mut tiles = Vec::new();
        for y in (0..h).step_by(shape[1] as usize) {
            for x in (0..w).step_by(shape[0] as usize) {
                let mut entries = entries.to_vec();
                if let Some(q) = query {
                    entries.push(wgpu::BindGroupEntry {
                        binding: wire::BINDING as u32,
                        resource: q.paths.as_entire_binding(),
                    });
                }
                let tile;
                let uniform = if x == 0 && y == 0 {
                    params
                } else {
                    super::counters::record_aov_buffer_create();
                    super::counters::record_aov_upload_bytes(32);
                    tile = device.create_buffer_init(&wgpu::util::BufferInitDescriptor {
                        label: Some("AOV tile parameters"),
                        contents: bytemuck::cast_slice(&[w, h, sample, mask, x, y, 0, 0]),
                        usage: wgpu::BufferUsages::UNIFORM,
                    });
                    &tile
                };
                entries.push(wgpu::BindGroupEntry {
                    binding: 8,
                    resource: uniform.as_entire_binding(),
                });
                let group = device.create_bind_group(&wgpu::BindGroupDescriptor {
                    label: Some("AOV output"),
                    layout,
                    entries: &entries,
                });
                tiles.push(([x, y], group));
            }
        }
        Self {
            shape,
            tiles: std::sync::Arc::new(tiles),
        }
    }

    pub(crate) fn tiled(&self) -> bool {
        self.tiles.len() > 1
    }

    pub(crate) fn each(&self, grid: Grid, mut run: impl FnMut(Grid, &wgpu::BindGroup)) {
        if !self.tiled() {
            return run(grid, &self.tiles[0].1);
        }
        let [w, h] = grid.extent;
        for &([x, y], ref group) in self.tiles.iter() {
            if y >= h {
                break;
            }
            let size = [self.shape[0].min(w - x), self.shape[1].min(h - y)];
            run(Grid::full(size, wire::EDGE as u32), group);
        }
    }

    pub(crate) fn compute(
        &self,
        pass: &mut wgpu::ComputePass<'_>,
        pipeline: &wgpu::ComputePipeline,
        groups: [&wgpu::BindGroup; 3],
        grid: Grid,
        query: Option<&MaterialQuery>,
    ) {
        // The scene layout is a common prefix of all compute pipelines.
        // Bind it once even when a larger display needs several queue tiles.
        #[cfg(test)]
        QUERY_SCENE_BINDS.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        pass.set_bind_group(SCENE as u32, groups[SCENE], &[]);
        pass.set_bind_group(FRAME as u32, groups[FRAME], &[]);
        self.each(grid, |tile, out| {
            if let Some(q) = query {
                q.dispatch.reset(pass);
            }
            pass.set_pipeline(pipeline);
            pass.set_bind_group(TEXTURES as u32, groups[TEXTURES], &[]);
            pass.set_bind_group(OUTPUT as u32, out, &[]);
            tile.dispatch(pass);
            if let Some(q) = query {
                for _ in 0..q.dispatch.query_waves {
                    q.evaluate(pass, groups, 0);
                    pass.set_pipeline(pipeline);
                    pass.set_bind_group(OUTPUT as u32, out, &[]);
                    pass.dispatch_workgroups_indirect(&q.dispatch.args, 0);
                }
            }
        });
    }

    pub(crate) fn encode(
        &self,
        encoder: &mut wgpu::CommandEncoder,
        pipeline: &RayPipeline,
        groups: [&wgpu::BindGroup; 3],
        grid: Grid,
        query: Option<&MaterialQuery>,
        stage: viewer::Stage,
        label: &str,
    ) {
        let Some(q) = query else {
            return pipeline.encode(
                encoder,
                [groups[0], groups[1], groups[2], &self.tiles[0].1],
                grid,
                stage,
                label,
            );
        };
        if let RayPipeline::Fragment(p) = pipeline {
            return self.each(grid, |tile, out| {
                Self::fragment_tile(encoder, p, groups, tile, out, q, stage, label)
            });
        }
        viewer::record(stage, |writes| match pipeline {
            RayPipeline::Compute(p, _) => {
                let mut pass = encoder.begin_compute_pass(&wgpu::ComputePassDescriptor {
                    label: Some(label),
                    timestamp_writes: writes,
                });
                self.compute(&mut pass, p, groups, grid, query);
            }
            RayPipeline::Fragment(_) => unreachable!(),
            RayPipeline::InlineSource(..) => unreachable!(),
        });
    }

    pub(crate) fn fragment_tile(
        encoder: &mut wgpu::CommandEncoder,
        p: &fragment_hwrt::Fragment,
        groups: [&wgpu::BindGroup; 3],
        tile: Grid,
        out: &wgpu::BindGroup,
        q: &MaterialQuery,
        stage: viewer::Stage,
        label: &str,
    ) {
        viewer::record(stage, |writes| {
            let mut begin = writes.clone();
            if let Some(w) = &mut begin {
                w.end_of_pass_write_index = None;
            }
            let mut end = writes;
            if let Some(w) = &mut end {
                w.beginning_of_pass_write_index = None;
            }
            let bindings = [groups[0], groups[1], groups[2], out];
            q.dispatch
                .reset(&mut encoder.begin_compute_pass(&Default::default()));
            p.draw(encoder, bindings, tile.extent, label, begin);
            for wave in 0..q.dispatch.query_waves {
                q.evaluate(
                    &mut encoder.begin_compute_pass(&Default::default()),
                    groups,
                    wire::DRAW_ARGS as u64,
                );
                p.pass(
                    encoder,
                    bindings,
                    [wire::RESUME_WIDTH as u32, q.dispatch.height],
                    "AOV material resume",
                    end.clone().filter(|_| wave + 1 == q.dispatch.query_waves),
                    fragment_hwrt::Draw::Resume(&q.dispatch.args),
                );
            }
        });
    }
}

#[cfg(test)]
pub(crate) static QUERY_SCENE_BINDS: std::sync::atomic::AtomicUsize =
    std::sync::atomic::AtomicUsize::new(0);

#[cfg(test)]
pub(crate) static QUERY_PASSES: std::sync::atomic::AtomicUsize =
    std::sync::atomic::AtomicUsize::new(0);

#[test]
fn query_tiles_bound_every_primary_wave() {
    for size in [[1, 1], [71, 39], [1280, 720], [4097, 17]] {
        for slots in [64, 192, 4096, 921600] {
            for fragment in [true, false] {
                let [w, h] = tile_shape(size, slots, fragment);
                assert!(w > 0 && h > 0 && w * h <= slots);
                if !fragment {
                    assert_eq!([w % wire::EDGE as u32, h % wire::EDGE as u32], [0, 0]);
                }
                if size == [1280, 720] && slots == 921600 {
                    assert_eq!([w, h], size);
                }
            }
        }
    }
}
