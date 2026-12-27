//! One path-tracing dispatch, shared by ordinary, batched and temporal sampling.
//! Scheduling and submission belong to the caller. A continuation must resume
//! before another tile or sample can reuse its scratch.
use crate::{GpuScene, Target, continuation, layout};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) struct Grid {
    x: u32,
    y: u32,
}

impl Grid {
    pub(crate) fn dispatch(self, pass: &mut wgpu::ComputePass<'_>) {
        pass.dispatch_workgroups(self.x, self.y, 1);
    }
    fn full(size: [u32; 2], edge: u32) -> Self {
        Self {
            x: size[0].div_ceil(edge),
            y: size[1].div_ceil(edge),
        }
    }
}

#[derive(Clone, Copy, PartialEq)]
pub(crate) enum Sweep {
    Beauty,
    Guides,
    Fine,
}

/// All raster-addressed path traces use this geometry. Only the compact
/// pixel list addresses lanes by invocation index instead of raster offset.
#[derive(Clone, Copy)]
pub(crate) struct Raster {
    size: [u32; 2],
    edge: u32,
    backend: wgpu::Backend,
}

impl Raster {
    pub(crate) fn new(backend: wgpu::Backend, size: [u32; 2], edge: u32) -> Self {
        Self {
            size,
            edge,
            backend,
        }
    }

    pub(crate) fn strips(self, sweep: Sweep) -> impl ExactSizeIterator<Item = (u32, Grid)> {
        self.rows(sweep, false)
    }

    fn rows(self, sweep: Sweep, compact: bool) -> impl ExactSizeIterator<Item = (u32, Grid)> {
        let Self {
            size,
            edge,
            backend,
        } = self;
        // Keep strip boundaries on whole workgroups. Guide passes share the
        // single-strip fast path, slow and recovering samples can split sooner.
        const BEAUTY_PIXELS: u32 = 256 * 1024;
        const GUIDE_PIXELS: u32 = 80 * 1024;
        const GUIDE_STRIPS: u32 = 32;
        let [width, height] = size;
        let rows = |pixels: u32| (pixels / width / edge).max(1) * edge;
        let beauty = rows(BEAUTY_PIXELS);
        let step = match sweep {
            _ if compact || backend != wgpu::Backend::Metal => height,
            Sweep::Guides if height <= beauty => height,
            Sweep::Beauty => beauty,
            Sweep::Guides | Sweep::Fine => {
                let minimum = height.div_ceil(GUIDE_STRIPS * edge) * edge;
                rows(GUIDE_PIXELS).max(minimum).min(beauty)
            }
        };
        (0..height)
            .step_by(step as usize)
            .map(move |y| (y, Grid::full([width, (height - y).min(step)], edge)))
    }
}

impl Target {
    pub(super) fn sample_strips(&self, sweep: Sweep) -> impl ExactSizeIterator<Item = (u32, Grid)> {
        self.raster.rows(sweep, self.pixel_list.is_some())
    }
}

pub(crate) const STRIP_Y: usize = layout::ray_uniform::SCALE_OFFSET + 12;

pub(crate) fn set_strip_y(trace: &mut [u8], y: u32) {
    trace[STRIP_Y..STRIP_Y + 4].copy_from_slice(&(y as f32).to_le_bytes());
}

#[derive(Clone, Copy)]
pub(crate) struct Trace<'a> {
    pub pipeline: &'a wgpu::ComputePipeline,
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

    fn bind(&self, pass: &mut wgpu::ComputePass<'_>) {
        pass.set_pipeline(self.pipeline);
        pass.set_bind_group(layout::group::SCENE as u32, self.scene, &[]);
        pass.set_bind_group(layout::group::TEXTURES as u32, self.textures, &[]);
        pass.set_bind_group(layout::group::OUTPUT as u32, self.output, &[]);
    }

    pub fn encode(&self, pass: &mut wgpu::ComputePass<'_>, grid: Grid, frames: &[wgpu::BindGroup]) {
        let dispatch = self.queue.and_then(continuation::Queue::dispatch);
        if dispatch.is_none() {
            self.bind(pass);
        }
        for frame in frames {
            if let Some(queue) = dispatch {
                queue.reset(pass);
                self.bind(pass);
            }
            pass.set_bind_group(layout::group::FRAME as u32, frame, &[]);
            grid.dispatch(pass);
            if let Some(queue) = dispatch {
                queue.prepare(pass);
                self.bind(pass);
                pass.set_bind_group(layout::group::FRAME as u32, frame, &[]);
                pass.dispatch_workgroups_indirect(&queue.args, 0);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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
                for sweep in [Sweep::Beauty, Sweep::Guides, Sweep::Fine] {
                    let full = Grid::full(size, edge);
                    assert_eq!(
                        Raster::new(wgpu::Backend::Vulkan, size, edge)
                            .strips(sweep)
                            .collect::<Vec<_>>(),
                        [(0, full)]
                    );
                    let mut next = 0;
                    for (y, grid) in Raster::new(wgpu::Backend::Metal, size, edge).strips(sweep) {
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
    fn metal_guide_granularity_scales_without_changing_beauty() {
        let counts = |size| {
            [Sweep::Beauty, Sweep::Guides]
                .map(|s| Raster::new(wgpu::Backend::Metal, size, 8).strips(s).count())
        };
        assert_eq!(counts([640, 360]), [1, 1]);
        assert_eq!(counts([1280, 720]), [4, 12]);
        assert_eq!(counts([1920, 1080]), [8, 27]);
        assert_eq!(counts([3840, 2160]), [34, 34]);
        assert_eq!(counts([16384, 16384]), [1024, 1024]);
        assert_eq!(
            Raster::new(wgpu::Backend::Metal, [1280, 720], 8)
                .strips(Sweep::Beauty)
                .map(|(y, _)| y)
                .collect::<Vec<_>>(),
            [0, 200, 400, 600]
        );
    }
}
