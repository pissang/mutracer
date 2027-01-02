//! One path-tracing dispatch, shared by ordinary, batched, AOV and temporal
//! sampling. Scheduling and submission belong to the caller. A continuation
//! must resume before another tile or sample can reuse its scratch.
use crate::gpu_schedule::{BEAUTY_RAYS, FINE_RAYS, GUIDE_STRIPS, MIN_RAYS, REPLAY_STRIPS};
use crate::{GpuScene, Target, continuation, layout};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) struct Grid {
    pub(crate) extent: [u32; 2],
    x: u32,
    y: u32,
}

impl Grid {
    pub(crate) fn dispatch(self, pass: &mut wgpu::ComputePass<'_>) {
        pass.dispatch_workgroups(self.x, self.y, 1);
    }
    pub(crate) fn full(size: [u32; 2], edge: u32) -> Self {
        Self {
            extent: size,
            x: size[0].div_ceil(edge),
            y: size[1].div_ceil(edge),
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[cfg_attr(not(test), allow(dead_code))]
pub(crate) enum Sweep {
    Beauty,
    Rays(u32),
    Timed(u32),
}

impl Sweep {
    pub(super) fn compute(governed: u32, long_flight: bool, material_queue: bool) -> Self {
        // Each material strip pays for a full set of continuation passes.
        // Long flights already limit samples per submission. Keep the governed
        // ray budget here and let Raster::aligned_rows enforce queue capacity.
        if long_flight && !material_queue {
            Self::Rays(governed.min(FINE_RAYS))
        } else {
            Self::Rays(governed)
        }
    }
}

/// Photon frames advance in whole workgroups. Balance the tail so that a
/// count just over the limit does not submit a nearly empty final command.
pub(super) fn photon_step(photons: u32, max_photons: u32, width: u32) -> u32 {
    let width = width.max(1);
    let limit = (max_photons / width).max(1) * width;
    let chunks = photons.div_ceil(limit).max(1);
    photons.max(1).div_ceil(chunks).next_multiple_of(width)
}

/// All raster-addressed path traces use this geometry. Only the compact
/// pixel list addresses lanes by invocation index instead of raster offset.
#[derive(Clone, Copy)]
pub(crate) struct Raster {
    size: [u32; 2],
    edge: u32,
    pub(crate) fragment: bool,
    capacity: Option<u32>,
}

impl Raster {
    pub(crate) fn new(size: [u32; 2], edge: u32) -> Self {
        Self {
            size,
            edge,
            fragment: false,
            capacity: None,
        }
    }

    pub(crate) fn sampling_batch(self, trace: &[u8]) -> crate::Mutex<super::State> {
        crate::Mutex::new(super::State::new(trace, self.fragment))
    }

    pub(crate) fn ahead(self) -> usize {
        if self.fragment {
            1
        } else {
            crate::gpu_schedule::STRIPS_AHEAD
        }
    }

    pub(crate) fn with_fragment(mut self, fragment: bool) -> Self {
        self.fragment = fragment;
        self
    }

    pub(crate) fn with_trace(
        mut self,
        pipeline: &crate::RayPipeline,
        queue: Option<&continuation::Queue>,
    ) -> Self {
        self.fragment = pipeline.fragment();
        self.with_queue(queue)
    }

    pub(crate) fn with_queue(mut self, queue: Option<&continuation::Queue>) -> Self {
        // Scissored raster draws subdivide independently. Compute grids
        // must include the padded workgroups even after a queue rollback.
        self.capacity = queue
            .filter(|q| q.mode() == layout::continuation::MATERIAL)
            .and_then(continuation::Queue::dispatch)
            .map(continuation::Dispatch::tile_limit);
        self
    }

    // AOVs have no sparse retry. Padded primary lanes must fit real
    // storage. Groups::each also tiles columns wider than the queue.
    pub(crate) fn with_query_slots(mut self, slots: Option<u32>) -> Self {
        self.capacity = slots;
        self
    }

    pub(crate) fn material_queue(self) -> bool {
        self.capacity.is_some()
    }

    pub(crate) fn queued_sweep(self, kind: crate::gpu_schedule::WorkloadKind) -> bool {
        use crate::gpu_schedule::WorkloadKind::*;
        self.material_queue() && (kind == Beauty || (kind == SurfaceAov && !self.fragment))
    }

    pub(crate) fn sweep(
        self,
        gpu: &crate::GpuDevice,
        kind: crate::gpu_schedule::WorkloadKind,
        scene: u64,
        recovering: bool,
    ) -> Sweep {
        Sweep::Rays(self.ray_budget(gpu, kind, scene, recovering))
    }

    pub(super) fn ray_budget(
        self,
        gpu: &crate::GpuDevice,
        kind: crate::gpu_schedule::WorkloadKind,
        scene: u64,
        recovering: bool,
    ) -> u32 {
        if self.queued_sweep(kind) {
            gpu.schedule.material_budget(kind, scene, recovering, None)
        } else if self.fragment {
            gpu.schedule.fragment_budget(kind, scene, recovering)
        } else {
            gpu.schedule.ray_budget(kind, scene, recovering)
        }
    }

    pub(crate) fn strips(self, sweep: Sweep) -> impl ExactSizeIterator<Item = (u32, Grid)> {
        self.rows(sweep, false)
    }

    // Streaming producers never preallocate every encoder, so the batch
    // encoder-count floor must not inflate their adaptive ray budget.
    pub(crate) fn next_strip(self, y: &mut u32, rays: u32) -> Option<(u32, Grid, u32)> {
        let [width, height] = self.size;
        let start = *y;
        if start >= height {
            return None;
        }
        let step = if self.fragment {
            self.fragment_rows(height - start, rays)
        } else {
            self.aligned_rows(rays)
        };
        let rows = step.min(height - start);
        *y += rows;
        Some((
            start,
            Grid::full([width, rows], self.edge),
            width.saturating_mul(rows),
        ))
    }

    fn fragment_tile_limit(self, pixels: u32) -> u32 {
        use crate::fragment_hwrt::TILE;
        use crate::gpu_schedule::{FRAGMENT_COLD, FRAGMENT_MAX, FRAGMENT_STEP};
        let width = self.size[0].max(1);
        let limit = ((pixels / width).saturating_add(TILE / 2) / TILE).max(1);
        // Absorb a lone trailing tile row within one warm budget step.
        // Use the whole raster so the strip iterator and streaming producer
        // agree even when replanning the remaining rows.
        if pixels > FRAGMENT_COLD
            && pixels < FRAGMENT_MAX
            && self.size[1].div_ceil(TILE) % limit == 1
            && (limit + 1) * TILE <= (pixels + FRAGMENT_STEP) / width
        {
            limit + 1
        } else {
            limit
        }
    }

    // Distribute whole tile rows as evenly as possible.
    fn fragment_rows(self, height: u32, pixels: u32) -> u32 {
        use crate::fragment_hwrt::TILE;
        let tiles = height.div_ceil(TILE);
        let strips = tiles.div_ceil(self.fragment_tile_limit(pixels));
        tiles.div_ceil(strips) * TILE
    }

    fn aligned_rows(self, pixels: u32) -> u32 {
        let width = self.size[0].max(1);
        let rows = pixels / width;
        let limit = self.capacity.unwrap_or(u32::MAX) / width.next_multiple_of(self.edge);
        (rows.min(limit) / self.edge).max(1) * self.edge
    }

    /// Maximum pixels dispatched in any single strip for `sweep`.
    pub(crate) fn max_strip_rays(self, sweep: Sweep) -> u32 {
        self.strips(sweep)
            .map(|(y, grid)| {
                let rows = (self.size[1] - y).min(grid.y * self.edge);
                self.size[0].saturating_mul(rows)
            })
            .max()
            .unwrap_or(0)
    }

    fn rows(self, sweep: Sweep, compact: bool) -> impl ExactSizeIterator<Item = (u32, Grid)> {
        let [width, height] = self.size;
        let edge = self.edge;
        let rows = |pixels| self.aligned_rows(pixels);
        let beauty = rows(BEAUTY_RAYS);
        // Limit the number of encoders built before a single queue submit.
        // Very tall targets still need at least the ordinary beauty strips.
        let bounded = |pixels: u32, strips: u32| {
            let minimum = height.div_ceil(strips * edge) * edge;
            rows(pixels).max(minimum).min(beauty)
        };
        let step = match sweep {
            _ if compact => height,
            Sweep::Rays(pixels) if self.fragment => self.fragment_rows(height, pixels),
            Sweep::Rays(pixels) if self.material_queue() && pixels > BEAUTY_RAYS => rows(pixels),
            Sweep::Beauty => beauty,
            Sweep::Rays(rays) => {
                let rays = rays.clamp(MIN_RAYS, BEAUTY_RAYS);
                if rays >= BEAUTY_RAYS {
                    beauty
                } else if rays >= FINE_RAYS {
                    bounded(rays, GUIDE_STRIPS)
                } else {
                    bounded(rays, REPLAY_STRIPS)
                }
            }
            Sweep::Timed(strips) => {
                let strips = strips.max(height.div_ceil(beauty));
                let balanced = height.div_ceil(edge).div_ceil(strips) * edge;
                balanced.clamp(bounded(MIN_RAYS, REPLAY_STRIPS), beauty)
            }
        };
        let mut y = 0;
        (0..height.div_ceil(step)).map(move |_| {
            let start = y;
            let rows = match sweep {
                Sweep::Rays(pixels) if self.fragment && !compact => {
                    self.fragment_rows(height - y, pixels)
                }
                _ => step,
            };
            y += rows.min(height - y);
            let mut grid = Grid::full([width, y - start], edge);
            // Compact lists index every lane, including workgroup padding.
            if compact && self.fragment {
                grid.extent = [grid.x * edge, grid.y * edge];
            }
            (start, grid)
        })
    }
}

impl Target {
    pub(super) fn sample_strips(&self, sweep: Sweep) -> impl ExactSizeIterator<Item = (u32, Grid)> {
        self.raster.rows(sweep, self.pixel_list.is_some())
    }
}

pub(super) const PHOTON_X: usize = layout::ray_uniform::SCALE_OFFSET + 8;
pub(crate) const STRIP_Y: usize = PHOTON_X + 4;

pub(crate) fn set_strip_y(trace: &mut [u8], y: u32) {
    trace[STRIP_Y..STRIP_Y + 4].copy_from_slice(&(y as f32).to_le_bytes());
}

#[derive(Clone, Copy)]
pub(crate) struct Trace<'a> {
    pub pipeline: &'a crate::RayPipeline,
    pub scene: &'a wgpu::BindGroup,
    pub textures: &'a wgpu::BindGroup,
    pub output: &'a wgpu::BindGroup,
    pub queue: Option<&'a continuation::Queue>,
}

impl<'a> Trace<'a> {
    pub fn target(scene: &'a GpuScene, target: &'a Target) -> Self {
        Self {
            pipeline: target.pipeline.as_ref().unwrap_or(&scene.pipeline),
            scene: &scene.groups[layout::group::SCENE],
            textures: target
                .caustics
                .as_ref()
                .map(|c| &c.textures)
                .unwrap_or_else(|| scene.sample_texture_group(target)),
            output: &target.groups[1],
            queue: target.continuation.as_ref(),
        }
    }

    pub fn groups(&self, frame: &'a wgpu::BindGroup) -> [&'a wgpu::BindGroup; 4] {
        [self.scene, self.textures, frame, self.output]
    }

    fn bind(&self, pass: &mut wgpu::ComputePass<'_>, keep_scene: bool) {
        let crate::RayPipeline::Compute(pipeline, _) = self.pipeline else {
            unreachable!()
        };
        pass.set_pipeline(pipeline);
        if !keep_scene {
            pass.set_bind_group(layout::group::SCENE as u32, self.scene, &[]);
        }
        pass.set_bind_group(layout::group::TEXTURES as u32, self.textures, &[]);
        pass.set_bind_group(layout::group::OUTPUT as u32, self.output, &[]);
    }

    pub fn encode(&self, pass: &mut wgpu::ComputePass<'_>, grid: Grid, frames: &[wgpu::BindGroup]) {
        let dispatch = self.queue.and_then(continuation::Queue::dispatch);
        let keep_scene = dispatch.is_some_and(continuation::Dispatch::keeps_scene);
        if keep_scene {
            pass.set_bind_group(layout::group::SCENE as u32, self.scene, &[]);
        } else if dispatch.is_none() {
            self.bind(pass, false);
        }
        for frame in frames {
            if let Some(queue) = dispatch {
                queue.reset(pass);
                self.bind(pass, keep_scene);
            }
            pass.set_bind_group(layout::group::FRAME as u32, frame, &[]);
            grid.dispatch(pass);
            if let Some(queue) = dispatch {
                let crate::RayPipeline::Compute(main, graphs) = self.pipeline else {
                    unreachable!()
                };
                let waves = queue.waves(graphs.len());
                for _ in 0..waves {
                    queue.prepare(pass);
                    // Prepare borrows the texture slot for material compute
                    // and the scene slot for the older volume controls.
                    if !keep_scene {
                        pass.set_bind_group(layout::group::SCENE as u32, self.scene, &[]);
                    } else {
                        pass.set_bind_group(layout::group::TEXTURES as u32, self.textures, &[]);
                    }
                    for graph in graphs {
                        pass.set_pipeline(graph);
                        pass.dispatch_workgroups_indirect(&queue.args, 0);
                    }
                    pass.set_pipeline(main);
                    pass.dispatch_workgroups_indirect(&queue.args, 0);
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::gpu_schedule::REPLAY_RAYS;

    #[test]
    fn photon_chunks_cover_uneven_tails_and_bound_replay_work() {
        for count in [1, 63, 64, 65, FINE_RAYS, BEAUTY_RAYS + 1, 524291, 4194240] {
            for cap in [BEAUTY_RAYS, FINE_RAYS, REPLAY_RAYS, MIN_RAYS] {
                let step = photon_step(count, cap, 64);
                assert_eq!(step % 64, 0);
                assert!(step <= cap);
                assert_eq!(count.div_ceil(step), count.div_ceil(cap));
            }
        }
    }

    #[test]
    fn long_material_flights_keep_the_measured_budget_and_recovery_limits() {
        let raster = Raster::new([1920, 1080], layout::continuation::EDGE as u32);
        let ordinary = Sweep::compute(BEAUTY_RAYS, true, false);
        let queued = Sweep::compute(BEAUTY_RAYS, true, true);
        assert_eq!(ordinary, Sweep::Rays(FINE_RAYS));
        assert!(raster.strips(queued).len() < raster.strips(ordinary).len());
        for budget in [MIN_RAYS, REPLAY_RAYS, FINE_RAYS, BEAUTY_RAYS] {
            assert_eq!(Sweep::compute(budget, true, true), Sweep::Rays(budget));
            assert_eq!(Sweep::compute(budget, false, false), Sweep::Rays(budget));
        }
    }

    #[test]
    fn compute_strips_fit_material_capacity_even_with_padded_workgroups() {
        let (_, wire_capacity) = continuation::material_slots(
            layout::continuation::GRAPH_MIB * 1024 * 1024 - layout::continuation::ARGS,
        );
        assert_eq!(wire_capacity % layout::continuation::GRAPH_BLOCK, 0);
        for size in [[512, 512], [1023, 901], [1920, 1080]] {
            let mut raster = Raster::new(size, layout::continuation::EDGE as u32);
            raster.capacity = Some(wire_capacity as u32);
            let mut y = 0;
            for (start, grid) in raster.strips(Sweep::compute(BEAUTY_RAYS * 2, true, true)) {
                assert_eq!(start, y);
                assert!(grid.x * grid.y * raster.edge.pow(2) <= wire_capacity as u32);
                assert_eq!(raster.next_strip(&mut y, BEAUTY_RAYS * 2).unwrap().1, grid);
            }
            assert_eq!(y, size[1]);
        }
    }

    #[test]
    fn bounded_sweeps_cover_each_raster_row_once() {
        for size in [
            [1, 1],
            [96, 54],
            [1080, 1920],
            [1280, 720],
            [1920, 1080],
            [16384, 16384],
            [513, 1043],
        ] {
            for edge in [1, 2, 4, 8] {
                for sweep in [
                    Sweep::Beauty,
                    Sweep::Rays(MIN_RAYS),
                    Sweep::Rays(REPLAY_RAYS),
                    Sweep::Rays(FINE_RAYS),
                    Sweep::Rays(BEAUTY_RAYS),
                    Sweep::Timed(3),
                    Sweep::Timed(80),
                ] {
                    let full = Grid::full(size, edge);
                    let raster = Raster::new(size, edge);
                    let limit = raster
                        .strips(Sweep::Beauty)
                        .len()
                        .max(REPLAY_STRIPS as usize);
                    assert!(raster.strips(sweep).len() <= limit);
                    let mut next = 0;
                    for (y, grid) in raster.strips(sweep) {
                        assert_eq!(y, next);
                        assert_eq!(grid.x, full.x);
                        assert!(grid.y > 0);
                        next += grid.y * edge;
                    }
                    assert_eq!(next, full.y * edge);
                }
            }
        }
    }

    #[test]
    fn streaming_and_prepared_sweeps_use_the_same_raster_offsets() {
        for size in [[63, 17], [961, 541], [1920, 1081]] {
            let raster = Raster::new(size, 8);
            let sweep = Sweep::Rays(FINE_RAYS);
            let mut y = 0;
            for (row, grid) in raster.strips(sweep) {
                let rays = grid.extent[0] * grid.extent[1];
                assert_eq!(
                    raster.next_strip(&mut y, FINE_RAYS),
                    Some((row, grid, rays))
                );
            }
            assert_eq!(y, size[1]);
            assert_eq!(raster.next_strip(&mut y, FINE_RAYS), None);
            assert_eq!(
                raster.rows(sweep, true).collect::<Vec<_>>(),
                [(0, Grid::full(size, 8))]
            );
        }
    }

    #[test]
    fn slow_caustic_samples_can_split_below_fine_granularity() {
        let raster = Raster::new([956, 795], 8);
        let initial = raster.strips(Sweep::Rays(FINE_RAYS)).len();
        let timed = raster.strips(Sweep::Timed(16)).len();
        let replay = raster.strips(Sweep::Rays(REPLAY_RAYS)).len();
        let min = raster.strips(Sweep::Rays(MIN_RAYS)).len();
        assert!(timed > initial);
        assert!(replay > timed);
        assert!(min >= replay);
        assert_eq!(
            raster.strips(Sweep::Timed(1)).len(),
            raster.strips(Sweep::Beauty).len()
        );
    }

    #[test]
    fn conservative_fine_sweep_bounds_medium_rasters_without_changing_beauty() {
        let counts = |size| {
            [Sweep::Beauty, Sweep::Rays(FINE_RAYS)].map(|s| Raster::new(size, 8).strips(s).count())
        };
        assert_eq!(counts([640, 360]), [1, 3]);
        assert_eq!(counts([1280, 720]), [4, 12]);
        assert_eq!(counts([1920, 1080]), [8, 27]);
        assert_eq!(counts([3840, 2160]), [34, 34]);
        assert_eq!(counts([16384, 16384]), [1024, 1024]);
        assert_eq!(
            Raster::new([1280, 720], 8)
                .strips(Sweep::Beauty)
                .map(|(y, _)| y)
                .collect::<Vec<_>>(),
            [0, 200, 400, 600]
        );
    }

    #[test]
    fn warm_fragment_strips_cover_tall_targets_without_replanning_the_limit() {
        use crate::fragment_hwrt::TILE;
        use crate::gpu_schedule::{FRAGMENT_COLD, FRAGMENT_STEP};
        let budget = FRAGMENT_COLD + FRAGMENT_STEP;
        for width in [960, 1920, 3840, 10240] {
            for rows in 1..=512 {
                let height = rows * TILE - 1;
                let raster = Raster::new([width, height], 8).with_fragment(true);
                let mut next = 0;
                for (y, grid) in raster.strips(Sweep::Rays(budget)) {
                    assert_eq!(next, y);
                    assert!(grid.extent[1] > 0);
                    assert!(width * grid.extent[1] <= budget + FRAGMENT_STEP);
                    let (_, streamed, _) = raster.next_strip(&mut next, budget).unwrap();
                    assert_eq!(streamed, grid);
                }
                assert_eq!(next, height);
            }
        }
    }

    #[test]
    fn fragment_strips_align_to_tiles_and_clip_only_the_tail() {
        for (width, height, budget, expected) in [
            (961, 541, 524288, vec![541]),
            (960, 540, 262144, vec![288, 252]),
            (1920, 1080, 524288, vec![288, 288, 256, 248]),
            (1920, 1080, 655360, vec![384, 352, 344]),
            (10240, 288, 655360, vec![64, 64, 64, 64, 32]),
            (1920, 1080, 1048576, vec![544, 536]),
            (3840, 97, MIN_RAYS, vec![32, 32, 32, 1]),
        ] {
            let raster = Raster::new([width, height], 8).with_fragment(true);
            let mut next = 0;
            let strips = raster.strips(Sweep::Rays(budget));
            assert_eq!(strips.len(), expected.len());
            for ((y, grid), rows) in strips.zip(expected) {
                assert_eq!(y, next);
                assert_eq!(grid.extent, [width, rows]);
                let (_, streamed, _) = raster.next_strip(&mut next, budget).unwrap();
                assert_eq!(streamed, grid);
            }
            assert_eq!(next, height);
        }
    }
}
