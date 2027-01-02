//! Stream independent temporal sweeps. Previously submitted strips retain
//! their own row count even if the next dispatch shrinks.
use super::ProducerScene;
use crate::{
    gpu_schedule::{StripPressure, WorkloadKind},
    native_completion::pace_current_recording,
    sampling_batch::dispatch::Raster,
};

// Charge the peak to the strip that produced it. After contention, a later
// sweep may run entirely at the minimum budget. On failure use the size
// submitted most recently, even if no timing was available.
#[derive(Default, Clone, Copy)]
struct SweepStats {
    last_rays: u32,
    peak_ms: f64,
    peak_rays: u32,
}
#[derive(Default, Clone, Copy)]
pub(crate) struct Dispatch {
    beauty: SweepStats,
    aov: SweepStats,
}
impl Dispatch {
    fn stats(&mut self, kind: WorkloadKind) -> &mut SweepStats {
        match kind {
            WorkloadKind::Beauty => &mut self.beauty,
            WorkloadKind::SurfaceAov => &mut self.aov,
            WorkloadKind::CausticGather | WorkloadKind::CausticEmission => unreachable!(),
        }
    }

    pub fn observe(
        self,
        gpu: &crate::GpuDevice,
        scene: u64,
        beauty: Option<f64>,
        aov: Option<f64>,
    ) {
        for (kind, stats, peak) in [
            (WorkloadKind::Beauty, self.beauty, beauty),
            (WorkloadKind::SurfaceAov, self.aov, aov),
        ] {
            // Slow strips already backed off during retirement. Only grow
            // once, after the whole frame has been verified.
            if let Some(ms) = peak
                && ms <= crate::gpu_schedule::COMPUTE_TARGET_MS
                && stats.peak_rays != 0
            {
                gpu.schedule
                    .observe(kind, scene, u64::from(stats.peak_rays), Some(ms));
            }
        }
    }

    pub fn record_hang(self, gpu: &crate::GpuDevice, scene: u64) {
        for (kind, stats) in [
            (WorkloadKind::Beauty, self.beauty),
            (WorkloadKind::SurfaceAov, self.aov),
        ] {
            if stats.last_rays > 0 {
                gpu.schedule.record_hang(kind, scene, stats.last_rays);
            }
        }
    }
}

pub(super) struct FrameStrips<'a> {
    scene: &'a ProducerScene,
    viewport: bool,
    raster: Raster,
    group: &'a mut dyn FnMut(u32) -> wgpu::BindGroup,
    pressure: StripPressure,
    pub dispatch: Dispatch,
    pub material_query: Option<crate::aov::queue::MaterialQuery>,
    kind: WorkloadKind,
}

impl<'a> FrameStrips<'a> {
    pub fn new(
        scene: &'a ProducerScene,
        raster: Raster,
        viewport: bool,
        group: &'a mut dyn FnMut(u32) -> wgpu::BindGroup,
    ) -> Self {
        Self {
            scene,
            raster,
            viewport,
            group,
            pressure: StripPressure::default(),
            dispatch: Dispatch::default(),
            material_query: None,
            kind: WorkloadKind::Beauty,
        }
    }

    pub fn begin_queries(&mut self) -> Option<crate::aov::queue::MaterialQuery> {
        let query = self.material_query.take();
        self.raster = self
            .raster
            .with_query_slots(query.as_ref().map(|q| q.slots()));
        query
    }

    pub fn streaming(&self) -> bool {
        self.scene.gpu.queue.observed.available()
    }

    // Before publishing any history, check the same canary as ordinary sampling.
    pub fn retry_probe(
        &self,
        probe: Option<&crate::probe::Probe>,
        commands: &mut Vec<wgpu::CommandBuffer>,
    ) -> crate::Result<bool> {
        let Some(probe) = probe else { return Ok(false) };
        let gpu = &self.scene.gpu;
        if !self.streaming() {
            gpu.queue.submit(std::mem::take(commands));
        }
        if !self.streaming() || !crate::native_completion::recording() {
            crate::GpuDevice::wait(&gpu.device)?;
        }
        let missed = probe.canary.missed(gpu)?;
        if missed && self.scene.recovering {
            return Err("Metal HWRT missed the temporal sampling probe on retry".into());
        }
        Ok(missed)
    }

    fn pace(&mut self, limit: usize) -> bool {
        let scene = self.scene;
        let kind = self.kind;
        pace_current_recording(limit, |timing| {
            self.pressure.retire(timing, |rays, ms| {
                let stats = self.dispatch.stats(kind);
                if ms > stats.peak_ms {
                    stats.peak_ms = ms;
                    stats.peak_rays = rays;
                }
                if ms > crate::gpu_schedule::COMPUTE_TARGET_MS {
                    scene
                        .gpu
                        .schedule
                        .observe(kind, scene.scene_id, u64::from(rays), Some(ms));
                }
            });
        })
    }

    pub fn drain(&mut self) -> bool {
        self.streaming() && self.pace(0)
    }

    pub fn sweep(
        &mut self,
        kind: WorkloadKind,
        mut encode: impl FnMut(
            &wgpu::BindGroup,
            crate::sampling_batch::dispatch::Grid,
        ) -> Option<wgpu::CommandBuffer>,
        commands: &mut Vec<wgpu::CommandBuffer>,
    ) -> bool {
        self.kind = kind;
        let scene = self.scene;
        let gpu = &scene.gpu;
        self.pressure
            .begin_sweep(self.viewport && kind == WorkloadKind::SurfaceAov);
        let mut y = 0;
        loop {
            let limit = self.raster.ahead().min(self.pressure.ahead());
            if self.streaming()
                && (self.pace(limit) || (limit > self.pressure.ahead() && self.drain()))
            {
                return true;
            }
            let budget = if self.raster.queued_sweep(kind) {
                gpu.schedule.material_budget(
                    kind,
                    scene.scene_id,
                    scene.recovering,
                    Some(&self.pressure),
                )
            } else if self.raster.fragment {
                gpu.schedule
                    .fragment_budget(kind, scene.scene_id, scene.recovering)
            } else {
                gpu.schedule.temporal_budget(
                    kind,
                    scene.scene_id,
                    scene.recovering,
                    self.viewport,
                    &self.pressure,
                )
            };
            let Some((row, grid, rays)) = self.raster.next_strip(&mut y, budget) else {
                break;
            };
            if !self.raster.fragment
                && let Some(interval) = self.pressure.yield_interval()
            {
                crate::profiling::frame::sleep(
                    crate::profiling::frame::Reason::Completion,
                    interval,
                );
            }
            let Some(command) = encode(&(self.group)(row), grid) else {
                // This pass was appended to the caller's resolve encoder.
                debug_assert!(!self.streaming());
                continue;
            };
            if self.streaming() {
                self.dispatch.stats(kind).last_rays = rays;
                self.pressure.submit(rays);
                gpu.queue.submit([command]);
            } else {
                commands.push(command);
            }
        }
        false
    }
}
