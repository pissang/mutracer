//! Unified GPU workload scheduling, adaptive strip/photon budgeting, hang
//! backoff memory, and device-wide queue pacing across all native render paths.
use crate::{GpuDevice, Mutex, native_completion, sampling_batch};
use std::sync::{
    Arc, Weak,
    atomic::{AtomicU64, Ordering},
};

/// Maximum rays or photons in one dispatch once measurements prove the
/// scene fast. Multiple of the 64-lane emission workgroup and 8x8 raster tile.
pub(crate) const BEAUTY_RAYS: u32 = 256 * 1024;
pub(crate) const FRAGMENT_MIN: u32 = 256 * 1024;
/// Conservative cold-start ray/photon cap used before reliable GPU timing
/// exists for a scene and workload class.
pub(crate) const FINE_RAYS: u32 = 80 * 1024;
const VIEWPORT_RAYS: u32 = FINE_RAYS / 2;
// Keep the conservative classification of cheap guides
// independent of the duration allowed for heavier compute work.
const LIGHT_AOV_MS: f64 = 2.;
const FULL_AOV_PROJECTION_MS: f64 = 5.;
/// Reduced work unit for slow scenes and first post-hang recovery.
pub(crate) const REPLAY_SUBDIVISIONS: u32 = 4;
pub(crate) const REPLAY_RAYS: u32 = FINE_RAYS / REPLAY_SUBDIVISIONS;
/// Floor after repeated recoverable hangs on an extreme scene.
pub(crate) const MIN_RAYS: u32 = REPLAY_RAYS / 2;
pub(crate) const GUIDE_STRIPS: u32 = 32;
pub(crate) const REPLAY_STRIPS: u32 = GUIDE_STRIPS * REPLAY_SUBDIVISIONS;

/// Shared compute target for preview and offline strips and sample batches.
/// A slow workgroup can exceed the target even at the minimum strip height.
pub(crate) const COMPUTE_TARGET_MS: f64 = 100.;
/// External contention still calls for prompt throttling on a busy device.
const QUEUE_BACKOFF_MS: f64 = 16.;
pub(crate) const TEMPORAL_BEAUTY: &str = "MuTracer temporal beauty sample";
pub(crate) const TEMPORAL_CENTER: &str = "MuTracer temporal AOV center";
pub(crate) const TEMPORAL_AOV: &str = "MuTracer temporal AOV";
pub(crate) const STRIP_GROWTH_MS: f64 = COMPUTE_TARGET_MS * 0.625;
/// Maximum compute command buffers kept in flight concurrently on Metal.
pub(crate) const STRIPS_AHEAD: usize = 2;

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
    /// Current dispatch budget, initially lower for surface guides.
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
    fn cold(kind: WorkloadKind) -> Self {
        let mut profile = Self::default();
        if kind == WorkloadKind::SurfaceAov {
            profile.current_rays = VIEWPORT_RAYS;
        }
        profile
    }

    fn sample_ms(&self, pixels: u64) -> Option<f64> {
        if self.hangs != 0 || pixels == 0 || pixels > u64::from(self.current_rays) {
            return None;
        }
        Some(self.ms_per_mray? * pixels as f64 / 1_000_000.)
    }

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
        // Leave headroom when the view changes abruptly.
        let target = if gpu_ms > COMPUTE_TARGET_MS {
            STRIP_GROWTH_MS
        } else {
            COMPUTE_TARGET_MS
        };
        let safe_rays = ((target / estimate) * 1_000_000.0)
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

/// Device-wide GPU scheduler combining sampling admission with adaptive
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
            .unwrap_or_else(|| Profile::cold(kind))
    }

    #[cfg(all(test, target_os = "macos"))]
    pub(crate) fn observed_budget(&self, kind: WorkloadKind, scene_id: u64) -> Option<(f64, u32)> {
        let profile = self.profile_copy(kind, scene_id);
        Some((profile.ms_per_mray?, profile.current_rays))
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
            let mut profile = Profile::cold(kind);
            update(&mut profile);
            profiles.push(((kind, scene_id), profile));
        }
    }

    /// Returns the allowed rays/photons per dispatch for `(kind, scene_id)`.
    pub(crate) fn ray_budget(&self, kind: WorkloadKind, scene_id: u64, recovering: bool) -> u32 {
        self.profile_copy(kind, scene_id).effective_rays(recovering)
    }

    /// Returns the strip sweep for a non-preview raster dispatch on this device.
    pub(crate) fn sweep(
        &self,
        kind: WorkloadKind,
        scene_id: u64,
        recovering: bool,
    ) -> sampling_batch::dispatch::Sweep {
        sampling_batch::dispatch::Sweep::Rays(self.ray_budget(kind, scene_id, recovering))
    }

    // Start with enough work for a full 540p raster. Expensive passes can
    // back off below the cold budget without changing the recovery floor.
    pub(crate) fn fragment_budget(
        &self,
        kind: WorkloadKind,
        scene_id: u64,
        recovering: bool,
    ) -> u32 {
        let profile = self.profile_copy(kind, scene_id);
        if recovering || profile.hangs > 0 {
            return MIN_RAYS;
        }
        const COLD: u32 = 512 * 1024;
        const MAX: u32 = 2 * COLD;
        const TARGET_MS: f64 = 44.;
        let cold = if kind == WorkloadKind::SurfaceAov {
            MAX
        } else {
            COLD
        };
        profile.ms_per_mray.map_or(cold, |ms| {
            let pixels = (TARGET_MS * 1e6 / ms) as u32;
            // Quantize to keep prepared batches reusable under timing noise.
            pixels.clamp(FRAGMENT_MIN, MAX).next_multiple_of(COLD / 4)
        })
    }

    pub(crate) fn temporal_budget(
        &self,
        kind: WorkloadKind,
        scene_id: u64,
        recovering: bool,
        viewport: bool,
        pressure: &StripPressure,
    ) -> u32 {
        let profile = self.profile_copy(kind, scene_id);
        pressure.temporal_budget(kind, profile, recovering, viewport)
    }

    /// True if this `(kind, scene_id)` has experienced at least one recoverable hang.
    pub(crate) fn has_hang(&self, kind: WorkloadKind, scene_id: u64) -> bool {
        self.profile_copy(kind, scene_id).hangs > 0
    }

    /// Estimate a single dispatch only after the scene has earned its full raster budget.
    pub(crate) fn beauty_sample_ms(&self, scene_id: u64, pixels: u64) -> Option<f64> {
        self.profile_copy(WorkloadKind::Beauty, scene_id)
            .sample_ms(pixels)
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

impl native_completion::StripTiming {
    fn queued(self) -> bool {
        self.queue_ms.is_some_and(|delay| delay > QUEUE_BACKOFF_MS)
    }

    #[cfg(all(test, target_os = "macos"))]
    pub(crate) fn may_reduce_budget(self) -> bool {
        self.queued() || self.gpu_ms.is_some_and(|ms| ms > COMPUTE_TARGET_MS)
    }
}

#[derive(Default)]
struct GuideProbe {
    peak_ms: f64,
    projected_peak_ms: f64,
}

impl GuideProbe {
    fn observe(&mut self, rays: u32, ms: f64) {
        // A cheap small strip can cost more per ray than a later, wider one.
        // Keep both maxima, rather than scaling the peak by the last size.
        self.peak_ms = self.peak_ms.max(ms);
        let projected = ms * f64::from(BEAUTY_RAYS) / f64::from(rays);
        self.projected_peak_ms = self.projected_peak_ms.max(projected);
    }

    fn limit(&self, contended: bool) -> Option<u32> {
        if self.peak_ms > 0. && self.peak_ms < LIGHT_AOV_MS {
            return Some(
                if !contended && self.projected_peak_ms < FULL_AOV_PROJECTION_MS {
                    BEAUTY_RAYS
                } else {
                    FINE_RAYS
                },
            );
        }
        // A wider guide can exceed the small-probe threshold and still
        // have headroom. Under pressure keep one strip in flight and
        // project this sweep's worst cost per ray to the growth target.
        if contended && self.peak_ms < STRIP_GROWTH_MS && self.projected_peak_ms > 0. {
            let projected = f64::from(BEAUTY_RAYS) * STRIP_GROWTH_MS / self.projected_peak_ms;
            return Some((projected as u32).clamp(MIN_RAYS, VIEWPORT_RAYS));
        }
        None
    }
}

#[derive(Default)]
pub(crate) struct StripPressure {
    contended: bool,
    pending: std::collections::VecDeque<u32>,
    previous_pending: usize,
    guide_probe: Option<GuideProbe>,
}

impl StripPressure {
    // Center and material traces can cost very different amounts. Probe
    // each independently without waiting for the previous sweep to drain.
    pub(crate) fn begin_sweep(&mut self, guides: bool) {
        self.previous_pending = self.pending.len();
        self.guide_probe = guides.then(GuideProbe::default);
    }

    pub(crate) fn ahead(&self) -> usize {
        if self.contended { 1 } else { STRIPS_AHEAD }
    }

    pub(crate) fn submit(&mut self, rays: u32) {
        self.pending.push_back(rays);
    }

    fn temporal_budget(
        &self,
        kind: WorkloadKind,
        profile: Profile,
        recovering: bool,
        viewport: bool,
    ) -> u32 {
        let rays = profile.effective_rays(recovering);
        if let Some(probe) = &self.guide_probe
            && let Some(limit) = probe.limit(self.contended)
        {
            return rays.min(limit);
        }
        if self.contended {
            return MIN_RAYS;
        }
        let limit = if viewport && profile.ms_per_mray.is_none() {
            REPLAY_RAYS
        } else if viewport && kind == WorkloadKind::SurfaceAov {
            VIEWPORT_RAYS
        } else {
            FINE_RAYS
        };
        rays.min(limit)
    }

    pub(crate) fn yield_interval(&self) -> Option<std::time::Duration> {
        self.contended
            .then_some(std::time::Duration::from_millis(1))
    }

    pub(crate) fn retire(
        &mut self,
        timing: native_completion::StripTiming,
        mut measured: impl FnMut(u32, f64),
    ) {
        let Some(rays) = self.pending.pop_front() else {
            return;
        };
        let current = self.previous_pending == 0;
        self.previous_pending = self.previous_pending.saturating_sub(1);
        let Some(ms) = timing.gpu_ms else { return };
        if current && let Some(probe) = &mut self.guide_probe {
            probe.observe(rays, ms);
        }
        self.contended |= timing.queued();
        measured(rays, ms);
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
    let pace = gpu.queue.observed.available() && max_in_flight > 0;
    if !pace {
        gpu.queue.submit(commands);
        return false;
    }
    for command in commands {
        if native_completion::pace_current_recording(max_in_flight, |_| {}) {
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
    fn slow_in_flight_strip_shrinks_unsubmitted_rows_without_gaps() {
        use sampling_batch::dispatch::Raster;
        let raster = Raster::new([1920, 1083], 8);
        let mut pressure = StripPressure::default();
        let kind = WorkloadKind::Beauty;
        let mut profile = Profile::cold(kind);
        assert_eq!(
            pressure.temporal_budget(kind, profile, false, true),
            REPLAY_RAYS
        );
        profile.observe(1920 * 8, 0.3);
        let budget = |q: &StripPressure, p| q.temporal_budget(kind, p, false, true);
        let mut y = 0;
        for expected in [0, 40] {
            let (row, _, rays) = raster
                .next_strip(&mut y, budget(&pressure, profile))
                .unwrap();
            assert_eq!((row, rays), (expected, 1920 * 40));
            pressure.submit(rays);
        }
        pressure.retire(
            native_completion::StripTiming {
                gpu_ms: Some(COMPUTE_TARGET_MS * 1.5),
                queue_ms: Some(2.),
            },
            |rays, ms| profile.observe(u64::from(rays), ms),
        );
        assert_eq!(pressure.ahead(), STRIPS_AHEAD);
        let (row, _, rays) = raster
            .next_strip(&mut y, budget(&pressure, profile))
            .unwrap();
        assert_eq!((row, rays, y), (80, 1920 * 16, 96));
        pressure.submit(rays);
        // The second already-submitted strip still carries the original size.
        pressure.retire(
            native_completion::StripTiming {
                gpu_ms: Some(COMPUTE_TARGET_MS * 2.5),
                queue_ms: Some(2.),
            },
            |rays, ms| {
                assert_eq!(rays, 1920 * 40);
                profile.observe(u64::from(rays), ms);
            },
        );
        let mut covered = y;
        while let Some((row, _, rays)) = raster.next_strip(&mut y, budget(&pressure, profile)) {
            assert_eq!(row, covered);
            assert_eq!(rays, 1920 * (1083 - row).min(8));
            covered += rays / 1920;
        }
        assert_eq!(covered, 1083);
    }

    #[test]
    fn external_queue_delay_limits_only_the_current_frame() {
        let mut pressure = StripPressure::default();
        let mut profile = Profile::cold(WorkloadKind::Beauty);
        profile.observe(1920 * 8, 0.3);
        let budget =
            |p: &StripPressure| p.temporal_budget(WorkloadKind::Beauty, profile, false, true);
        assert_eq!(budget(&pressure), FINE_RAYS);
        pressure.submit(FINE_RAYS);
        pressure.retire(
            native_completion::StripTiming {
                gpu_ms: Some(4.),
                queue_ms: Some(20.),
            },
            |_, ms| assert_eq!(ms, 4.),
        );
        assert_eq!(pressure.ahead(), 1);
        assert_eq!(budget(&pressure), MIN_RAYS);
        assert!((1..=2).contains(&pressure.yield_interval().unwrap().as_millis()));
        let fresh = StripPressure::default();
        assert_eq!(fresh.ahead(), STRIPS_AHEAD);
        assert_eq!(budget(&fresh), FINE_RAYS);
        assert!(fresh.yield_interval().is_none());
        assert!(Profile::cold(WorkloadKind::SurfaceAov).effective_rays(false) < FINE_RAYS);
    }

    #[test]
    fn guide_budget_tracks_actual_probe_size_and_backs_off_in_sweep() {
        let kind = WorkloadKind::SurfaceAov;
        let mut profile = Profile::cold(kind);
        for _ in 0..6 {
            profile.observe(1920 * 16, 0.4);
        }
        let mut pressure = StripPressure::default();
        let budget = |p: &StripPressure| p.temporal_budget(kind, profile, false, true);
        let sample = |p: &mut StripPressure, rays, ms, wall_ms| {
            p.submit(rays);
            p.retire(
                native_completion::StripTiming {
                    gpu_ms: Some(ms),
                    queue_ms: Some(wall_ms - ms),
                },
                |_, _| {},
            );
        };
        pressure.begin_sweep(true);
        assert_eq!(budget(&pressure), VIEWPORT_RAYS);
        sample(&mut pressure, 1920 * 8, 0.23, 1.);
        assert_eq!(budget(&pressure), BEAUTY_RAYS);
        let raster = sampling_batch::dispatch::Raster::new([1920, 1080], 8);
        let mut y = 8;
        let mut count = 1;
        while let Some((_, _, rays)) = raster.next_strip(&mut y, budget(&pressure)) {
            count += 1;
            sample(&mut pressure, rays, 1.7, 2.);
        }
        assert_eq!((count, y), (9, 1080));
        assert_eq!(budget(&pressure), BEAUTY_RAYS);
        assert_eq!(
            pressure.temporal_budget(kind, profile, true, true),
            REPLAY_RAYS
        );
        sample(&mut pressure, 1920 * 136, 18., 19.);
        assert_eq!(budget(&pressure), VIEWPORT_RAYS);

        // The same elapsed time on a smaller probe leaves too little headroom.
        pressure.begin_sweep(true);
        sample(&mut pressure, 1920 * 8, 0.5, 1.);
        sample(&mut pressure, 1920 * 40, 0.6, 1.);
        assert_eq!(budget(&pressure), FINE_RAYS);
        pressure.begin_sweep(true);
        sample(&mut pressure, 1920 * 16, 0.5, 1.);
        assert_eq!(budget(&pressure), BEAUTY_RAYS);
        sample(&mut pressure, 1920 * 136, 1., 30.);
        assert_eq!(budget(&pressure), FINE_RAYS);
        assert_eq!(pressure.ahead(), 1);
    }

    #[test]
    fn cheap_guides_coalesce_under_pressure_without_lifting_replay_caps() {
        use sampling_batch::dispatch::Raster;
        let mut pressure = StripPressure::default();
        let kind = WorkloadKind::SurfaceAov;
        let mut profile = Profile::cold(kind);
        // A queued beauty strip limits concurrency for the rest of this frame.
        pressure.submit(VIEWPORT_RAYS);
        pressure.retire(
            native_completion::StripTiming {
                gpu_ms: Some(7.),
                queue_ms: Some(23.),
            },
            |_, _| {},
        );
        let fast = native_completion::StripTiming {
            gpu_ms: Some(0.23),
            queue_ms: Some(0.77),
        };
        let budget = |p: &StripPressure, profile| p.temporal_budget(kind, profile, false, true);
        assert_eq!(budget(&pressure, profile), MIN_RAYS);
        pressure.begin_sweep(true);
        pressure.submit(MIN_RAYS);
        pressure.retire(fast, |_, _| {});
        assert_eq!(budget(&pressure, profile), VIEWPORT_RAYS);
        // A late center completion must not qualify the material pass.
        pressure.submit(VIEWPORT_RAYS);
        pressure.begin_sweep(true);
        pressure.retire(fast, |_, _| {});
        assert_eq!(budget(&pressure, profile), MIN_RAYS);
        for _ in 0..2 {
            profile.observe(1920 * 16, 0.4);
        }
        let raster = Raster::new([1920, 1080], 8);
        let mut y = 0;
        let mut count = 0;
        while let Some((_, _, rays)) = raster.next_strip(&mut y, budget(&pressure, profile)) {
            count += 1;
            pressure.submit(rays);
            pressure.retire(fast, |_, _| {});
        }
        assert_eq!((count, y), (28, 1080));
        assert_eq!(pressure.ahead(), 1);
        assert!(pressure.yield_interval().is_some());
        assert_eq!(
            pressure.temporal_budget(kind, profile, true, true),
            REPLAY_RAYS
        );
        let mut capped = profile;
        capped.record_hang(REPLAY_RAYS);
        assert_eq!(budget(&pressure, capped), MIN_RAYS);
        pressure.submit(FINE_RAYS);
        pressure.retire(
            native_completion::StripTiming {
                gpu_ms: Some(STRIP_GROWTH_MS),
                ..fast
            },
            |_, _| {},
        );
        assert_eq!(budget(&pressure, profile), MIN_RAYS);
        pressure.begin_sweep(false);
        pressure.submit(MIN_RAYS);
        pressure.retire(fast, |_, _| {});
        assert_eq!(budget(&pressure, profile), MIN_RAYS);
    }

    #[test]
    fn contended_guides_project_each_sweep_without_relaxing_queue_or_recovery_limits() {
        let kind = WorkloadKind::SurfaceAov;
        let profile = Profile::cold(kind);
        let mut pressure = StripPressure::default();
        let budget = |p: &StripPressure| p.temporal_budget(kind, profile, false, true);
        let sample = |p: &mut StripPressure, rays, ms| {
            p.submit(rays);
            p.retire(
                native_completion::StripTiming {
                    gpu_ms: Some(ms),
                    queue_ms: Some(QUEUE_BACKOFF_MS + 1.),
                },
                |_, _| {},
            );
        };
        sample(&mut pressure, MIN_RAYS, 1.);
        pressure.begin_sweep(true);
        assert_eq!(budget(&pressure), MIN_RAYS);
        sample(&mut pressure, MIN_RAYS, LIGHT_AOV_MS);
        assert_eq!(budget(&pressure), VIEWPORT_RAYS);
        sample(&mut pressure, VIEWPORT_RAYS, STRIP_GROWTH_MS * 0.75);
        assert_eq!(budget(&pressure), VIEWPORT_RAYS);
        assert_eq!(
            pressure.temporal_budget(kind, profile, true, true),
            REPLAY_RAYS
        );
        let mut capped = profile;
        capped.record_hang(REPLAY_RAYS);
        assert_eq!(
            pressure.temporal_budget(kind, capped, false, true),
            MIN_RAYS
        );

        pressure.begin_sweep(true);
        assert_eq!(budget(&pressure), MIN_RAYS);
        sample(&mut pressure, MIN_RAYS, STRIP_GROWTH_MS / 2.);
        assert_eq!(budget(&pressure), MIN_RAYS * 2);
        sample(&mut pressure, MIN_RAYS * 2, STRIP_GROWTH_MS / 4.);
        assert_eq!(budget(&pressure), MIN_RAYS * 2);
        sample(&mut pressure, MIN_RAYS * 2, STRIP_GROWTH_MS);
        assert_eq!(budget(&pressure), MIN_RAYS);
        assert_eq!(pressure.ahead(), 1);
        assert!(pressure.yield_interval().is_some());
    }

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
        p.observe(80_000, COMPUTE_TARGET_MS * 2.5);
        let budget = p.effective_rays(false);
        assert_eq!(budget, 20_000);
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
    fn reuse_only_measured_single_strip_costs_until_a_hang() {
        let mut p = Profile::default();
        assert_eq!(p.sample_ms(32_000), None);
        p.observe(80_000, 4.);
        assert_eq!(p.sample_ms(40_000), Some(2.));
        assert_eq!(p.sample_ms(100_000), None);
        p.observe(80_000, 20.);
        assert_eq!(p.sample_ms(40_000), Some(10.));
        p.record_hang(80_000);
        p.observe(20_000, 1.);
        assert_eq!(p.sample_ms(10_000), None);
    }

    #[test]
    fn cold_start_sample_budget_bounds_total_rays() {
        assert_eq!(Governor::cold_start_samples(32 * 32, 4), 4);
        assert_eq!(Governor::cold_start_samples(256 * 256, 4), 1);
        assert_eq!(Governor::cold_start_samples(640 * 360, 4), 1);
        assert_eq!(Governor::cold_start_samples(1920 * 1080, 4), 1);
    }
}
