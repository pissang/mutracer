//! Unified GPU workload scheduling, adaptive strip/photon budgeting, hang
//! backoff memory, and device-wide queue pacing across all native render paths.
use crate::{GpuDevice, Mutex, native_completion, sampling_batch};
use std::sync::{
    Arc, Weak,
    atomic::{AtomicU64, Ordering},
};

/// Maximum rays or photons in one Metal dispatch once measurements prove the
/// scene fast. Multiple of the 64-lane emission workgroup and 8x8 raster tile.
pub(crate) const BEAUTY_RAYS: u32 = 256 * 1024;
/// Conservative cold-start ray/photon cap used before reliable GPU timing
/// exists for a scene and workload class.
pub(crate) const FINE_RAYS: u32 = 80 * 1024;
/// Reduced work unit for slow scenes and first post-hang recovery.
pub(crate) const REPLAY_SUBDIVISIONS: u32 = 4;
pub(crate) const REPLAY_RAYS: u32 = FINE_RAYS / REPLAY_SUBDIVISIONS;
/// Floor after repeated recoverable hangs on an extreme scene.
pub(crate) const MIN_RAYS: u32 = REPLAY_RAYS / 2;
pub(crate) const GUIDE_STRIPS: u32 = 32;
pub(crate) const REPLAY_STRIPS: u32 = GUIDE_STRIPS * REPLAY_SUBDIVISIONS;

/// Target single-flight GPU duration for multi-sample batching on Metal (ms).
pub(crate) const FLIGHT_MS: f64 = 16.0;
/// Upshift margin for multi-sample batching (ms).
pub(crate) const GROWTH_MS: f64 = FLIGHT_MS * 0.75;
/// Target single-strip command-buffer GPU duration on Metal (ms): safely below
/// interactivity and watchdog limits while avoiding excessive strip overhead.
const STRIP_BACKOFF_MS: f64 = 16.0;
const STRIP_GROWTH_MS: f64 = 10.0;
/// Maximum compute command buffers queued ahead for interactive multi-strip feeds.
pub(crate) const STRIPS_AHEAD: usize = 2;
/// Maximum compute command buffers kept in flight during synchronous multi-strip
/// producer/AOV bursts before pacing on the oldest submitted buffer.
pub(crate) const MAX_SYNC_INFLIGHT: usize = 2;
/// Maximum compute command buffers kept in flight during preview producer bursts.
pub(crate) const MAX_PREVIEW_INFLIGHT: usize = 2;

const MAX_PROFILES: usize = 32;

/// Distinct ray-tracing / heavy-compute workload classes tracked per scene.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Hash)]
pub(crate) enum WorkloadKind {
    /// Ordinary, batched, and independent temporal path tracing.
    Beauty,
    /// Camera path tracing with caustic photon gather or light tracing.
    CausticGather,
    /// Caustic photon map and light tracing emission passes.
    CausticEmission,
    /// Ordinary AOV, display AOV, merged AOV, and temporal viewport AOV passes.
    SurfaceAov,
}

pub(crate) fn next_scene_id() -> u64 {
    static NEXT: AtomicU64 = AtomicU64::new(1);
    NEXT.fetch_add(1, Ordering::Relaxed)
}

#[derive(Clone, Copy, Debug)]
struct Profile {
    /// Sticky upper bound on rays/photons per dispatch for this (kind, scene).
    /// Starts at `BEAUTY_RAYS` and only shrinks when a recoverable hang occurs.
    max_rays: u32,
    /// Current dispatch budget. Starts conservatively at `FINE_RAYS`.
    current_rays: u32,
    /// Conservative EMA of milliseconds per million rays/photons.
    ms_per_mray: Option<f64>,
    /// Consecutive fast observations before growing `current_rays`.
    upshift_streak: u8,
    hangs: u32,
}

impl Default for Profile {
    fn default() -> Self {
        Self {
            max_rays: BEAUTY_RAYS,
            current_rays: FINE_RAYS,
            ms_per_mray: None,
            upshift_streak: 0,
            hangs: 0,
        }
    }
}

impl Profile {
    fn observe(&mut self, rays: u64, gpu_ms: f64) {
        if rays == 0 || !gpu_ms.is_finite() || gpu_ms <= 0.0 {
            return;
        }
        let observed = gpu_ms / (rays as f64 / 1_000_000.0);
        if !observed.is_finite() || observed <= 0.0 {
            return;
        }
        // Immediate rise on slower work, gradual decay on faster work.
        let estimate = self
            .ms_per_mray
            .map_or(observed, |old| observed.max(old * 0.75 + observed * 0.25));
        self.ms_per_mray = Some(estimate);
        let safe_rays = ((STRIP_BACKOFF_MS / estimate) * 1_000_000.0)
            .floor()
            .clamp(MIN_RAYS as f64, self.max_rays as f64) as u32;
        if safe_rays < self.current_rays {
            self.current_rays = safe_rays;
            self.upshift_streak = 0;
            return;
        }
        let growth_rays = ((STRIP_GROWTH_MS / estimate) * 1_000_000.0)
            .floor()
            .clamp(MIN_RAYS as f64, self.max_rays as f64) as u32;
        if growth_rays > self.current_rays {
            self.upshift_streak = self.upshift_streak.saturating_add(1);
            if self.upshift_streak >= 2 {
                // Grow at most 2x per step so cold-start scenes ramp cleanly.
                let next = self
                    .current_rays
                    .saturating_mul(2)
                    .min(growth_rays)
                    .min(self.max_rays);
                self.current_rays = next.max(MIN_RAYS);
                self.upshift_streak = 0;
            }
        } else {
            self.upshift_streak = 0;
        }
    }

    fn record_hang(&mut self, dispatched_rays: u32) {
        let basis = dispatched_rays.clamp(MIN_RAYS, BEAUTY_RAYS);
        let next = if basis > FINE_RAYS {
            FINE_RAYS
        } else if basis > REPLAY_RAYS {
            REPLAY_RAYS
        } else {
            (basis / 2).max(MIN_RAYS)
        };
        self.max_rays = self.max_rays.min(next).max(MIN_RAYS);
        self.current_rays = self.current_rays.min(self.max_rays);
        self.upshift_streak = 0;
        self.hangs = self.hangs.saturating_add(1);
    }

    fn effective_rays(&self, recovering: bool) -> u32 {
        let cap = self.current_rays.min(self.max_rays);
        if recovering {
            cap.min(REPLAY_RAYS).max(MIN_RAYS)
        } else {
            cap.max(MIN_RAYS)
        }
    }
}

/// Device-wide GPU scheduler combining Metal sampling admission with adaptive
/// per-(workload, scene) ray budgeting and sticky hang backoff.
pub(crate) struct Governor {
    device: wgpu::Device,
    pub(crate) flight: Mutex<Option<sampling_batch::Pending>>,
    profiles: Mutex<Vec<((WorkloadKind, u64), Profile)>>,
}

impl Governor {
    pub(crate) fn for_device(device: &wgpu::Device) -> Arc<Self> {
        static DEVICES: Mutex<Vec<Weak<Governor>>> = Mutex::new(Vec::new());
        let mut devices = DEVICES.lock().unwrap_or_else(|e| e.into_inner());
        devices.retain(|d| d.strong_count() != 0);
        if let Some(existing) = devices
            .iter()
            .filter_map(Weak::upgrade)
            .find(|g| g.device == *device)
        {
            return existing;
        }
        let governor = Arc::new(Self {
            device: device.clone(),
            flight: Mutex::new(None),
            profiles: Mutex::new(Vec::new()),
        });
        devices.push(Arc::downgrade(&governor));
        governor
    }

    fn profile_copy(&self, kind: WorkloadKind, scene_id: u64) -> Profile {
        let profiles = self.profiles.lock().unwrap_or_else(|e| e.into_inner());
        profiles
            .iter()
            .find(|(k, _)| *k == (kind, scene_id))
            .map(|(_, p)| *p)
            .unwrap_or_default()
    }

    fn update_profile(&self, kind: WorkloadKind, scene_id: u64, update: impl FnOnce(&mut Profile)) {
        let mut profiles = self.profiles.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(pos) = profiles.iter().position(|(k, _)| *k == (kind, scene_id)) {
            let mut entry = profiles.remove(pos);
            update(&mut entry.1);
            profiles.push(entry);
        } else {
            if profiles.len() >= MAX_PROFILES {
                profiles.remove(0);
            }
            let mut profile = Profile::default();
            update(&mut profile);
            profiles.push(((kind, scene_id), profile));
        }
    }

    /// Returns the allowed rays/photons per dispatch for `(kind, scene_id)`.
    pub(crate) fn ray_budget(&self, kind: WorkloadKind, scene_id: u64, recovering: bool) -> u32 {
        self.profile_copy(kind, scene_id).effective_rays(recovering)
    }

    /// Returns the strip sweep for a raster dispatch on this device.
    pub(crate) fn sweep(
        &self,
        kind: WorkloadKind,
        scene_id: u64,
        recovering: bool,
    ) -> sampling_batch::dispatch::Sweep {
        sampling_batch::dispatch::Sweep::Rays(self.ray_budget(kind, scene_id, recovering))
    }

    /// Returns the strip sweep for a raster dispatch, capping interactive
    /// previews at `FINE_RAYS` so panning from a fast angle onto dense
    /// sunlit/glass geometry never submits an oversized strip.
    pub(crate) fn raster_sweep(
        &self,
        kind: WorkloadKind,
        scene_id: u64,
        recovering: bool,
        preview: bool,
    ) -> sampling_batch::dispatch::Sweep {
        let rays = self.ray_budget(kind, scene_id, recovering);
        let rays = if preview { rays.min(FINE_RAYS) } else { rays };
        sampling_batch::dispatch::Sweep::Rays(rays.max(MIN_RAYS))
    }

    /// True if this `(kind, scene_id)` has experienced at least one recoverable hang.
    pub(crate) fn has_hang(&self, kind: WorkloadKind, scene_id: u64) -> bool {
        self.profile_copy(kind, scene_id).hangs > 0
    }

    /// Conservative cold-start sample count so an uncalibrated flight never
    /// exceeds `FINE_RAYS` total rays in one command buffer.
    pub(crate) fn cold_start_samples(pixels: u64, max_default: u32) -> u32 {
        if pixels == 0 {
            return 1;
        }
        ((u64::from(FINE_RAYS) / pixels) as u32).clamp(1, max_default.max(1))
    }

    /// Record completed GPU work so the governor can safely scale up fast
    /// scenes and immediately back off slow ones.
    pub(crate) fn observe(
        &self,
        kind: WorkloadKind,
        scene_id: u64,
        rays: u64,
        gpu_ms: Option<f64>,
    ) {
        let Some(ms) = gpu_ms else {
            return;
        };
        self.update_profile(kind, scene_id, |profile| profile.observe(rays, ms));
    }

    /// Record a recoverable GPU hang and permanently cap `(kind, scene_id)`
    /// below the failing granularity for subsequent camera moves and targets.
    pub(crate) fn record_hang(&self, kind: WorkloadKind, scene_id: u64, dispatched_rays: u32) {
        self.update_profile(kind, scene_id, |profile| {
            profile.record_hang(dispatched_rays)
        });
    }
}

/// Submit a sequence of strip command buffers with a strict upper bound on
/// concurrent Metal compute command buffers in flight. Stops early and returns
/// `true` if an earlier command buffer in this recording already failed on the GPU.
pub(crate) fn submit_paced_strips(
    gpu: &GpuDevice,
    commands: Vec<wgpu::CommandBuffer>,
    max_in_flight: usize,
) -> bool {
    if commands.is_empty() {
        return native_completion::current_recording_has_error();
    }
    let pace = gpu.info.backend == wgpu::Backend::Metal
        && gpu.queue.observed.available()
        && max_in_flight > 0;
    if !pace {
        gpu.queue.submit(commands);
        return false;
    }
    for command in commands {
        if native_completion::pace_current_recording(max_in_flight) {
            // An earlier strip in this recording already errored; stop feeding
            // more strips into the reset GPU queue so completion can recover.
            return true;
        }
        gpu.queue.submit([command]);
    }
    native_completion::current_recording_has_error()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cold_start_is_conservative_and_scales_up_with_hysteresis() {
        let mut p = Profile::default();
        assert_eq!(p.effective_rays(false), FINE_RAYS);
        assert_eq!(p.effective_rays(true), REPLAY_RAYS);
        // First fast observation starts hysteresis streak without growing yet.
        p.observe(80_000, 0.5);
        assert_eq!(p.effective_rays(false), FINE_RAYS);
        // Second fast observation doubles up toward BEAUTY_RAYS.
        p.observe(80_000, 0.5);
        assert_eq!(p.effective_rays(false), FINE_RAYS * 2);
        // Two more fast observations reach BEAUTY_RAYS.
        p.observe(160_000, 1.0);
        p.observe(160_000, 1.0);
        assert_eq!(p.effective_rays(false), BEAUTY_RAYS);
    }

    #[test]
    fn slow_observations_back_off_immediately() {
        let mut p = Profile::default();
        // 500 ms / Mray -> 24 ms fits ~48,000 rays.
        p.observe(80_000, 40.0);
        let budget = p.effective_rays(false);
        assert!(budget < FINE_RAYS && budget >= MIN_RAYS, "budget={budget}");
    }

    #[test]
    fn recoverable_hang_imposes_sticky_ceiling_below_failing_granularity() {
        let mut p = Profile::default();
        p.record_hang(FINE_RAYS);
        assert_eq!(p.effective_rays(false), REPLAY_RAYS);
        assert_eq!(p.effective_rays(true), REPLAY_RAYS);
        // Even after many fast observations, the sticky hang cap must hold.
        for _ in 0..10 {
            p.observe(20_000, 0.1);
        }
        assert_eq!(p.effective_rays(false), REPLAY_RAYS);
        // A second hang at REPLAY_RAYS drops to MIN_RAYS.
        p.record_hang(REPLAY_RAYS);
        assert_eq!(p.effective_rays(false), MIN_RAYS);
    }

    #[test]
    fn cold_start_sample_budget_bounds_total_rays() {
        assert_eq!(Governor::cold_start_samples(32 * 32, 4), 4);
        assert_eq!(Governor::cold_start_samples(256 * 256, 4), 1);
        assert_eq!(Governor::cold_start_samples(640 * 360, 4), 1);
        assert_eq!(Governor::cold_start_samples(1920 * 1080, 4), 1);
    }
}
