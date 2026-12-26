//! One path-tracing dispatch, shared by ordinary, batched and temporal sampling.
//! Scheduling and submission belong to the caller. A continuation must resume
//! before another tile or sample can reuse its scratch.
use crate::{GpuScene, Target, continuation, layout};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) struct Grid {
    pub x: u32,
    pub y: u32,
}

impl Grid {
    pub fn full(size: [u32; 2], edge: u32) -> Self {
        Self {
            x: size[0].div_ceil(edge),
            y: size[1].div_ceil(edge),
        }
    }

    // Use whole workgroup rows. A bounded Metal ray query pass lets other
    // queues progress without changing full-raster coordinates or RNG streams.
    pub fn strips(size: [u32; 2], edge: u32, bounded: bool) -> impl Iterator<Item = (u32, Self)> {
        const PIXELS_PER_DISPATCH: u32 = 256 * 1024;
        let height = if bounded {
            (PIXELS_PER_DISPATCH / size[0] / edge).max(1) * edge
        } else {
            size[1]
        };
        (0..size[1])
            .step_by(height as usize)
            .map(move |y| (y, Self::full([size[0], (size[1] - y).min(height)], edge)))
    }
}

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
            pass.dispatch_workgroups(grid.x, grid.y, 1);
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
                let full = Grid::full(size, edge);
                assert_eq!(
                    Grid::strips(size, edge, false).collect::<Vec<_>>(),
                    [(0, full)]
                );
                let mut next = 0;
                for (y, grid) in Grid::strips(size, edge, true) {
                    assert_eq!(y, next);
                    assert_eq!(grid.x, full.x);
                    assert!(grid.y > 0);
                    next += grid.y * edge;
                }
                assert_eq!(next, full.y * edge);
            }
        }
        assert_eq!(
            Grid::strips([1280, 720], 8, true)
                .map(|(y, _)| y)
                .collect::<Vec<_>>(),
            [0, 200, 400, 600]
        );
    }
}
