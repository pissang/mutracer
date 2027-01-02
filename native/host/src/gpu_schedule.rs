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
// Each material sweep pays for the entire indirect graph and resume chain.
pub(crate) const MATERIAL_RAYS: u32 = 4 * 1024 * 1024;
pub(crate) const FRAGMENT_MIN: u32 = 256 * 1024;
pub(crate) const FRAGMENT_COLD: u32 = 2 * FRAGMENT_MIN;
pub(crate) const FRAGMENT_STEP: u32 = FRAGMENT_COLD / 4;
pub(crate) const FRAGMENT_MAX: u32 = 2 * FRAGMENT_COLD;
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

    // Avoid paying for another chain on a mostly empty tail. Leave the
    // normal backoff in control after a slow observation or device hang.
    fn material_rays(&self, kind: WorkloadKind, recovering: bool) -> u32 {
        let base = self.effective_rays(recovering);
        if recovering || self.hangs != 0 {
            return base;
        }
        if kind == WorkloadKind::Beauty {
            return if base < FINE_RAYS {
                base
            } else {
                MATERIAL_RAYS
            };
        }
        // Surface guides start below FINE_RAYS. A cold or fast measurement
        // must not multiply chains. Limit measured work by the time target.
        self.ms_per_mray.map_or(MATERIAL_RAYS, |ms| {
            ((STRIP_GROWTH_MS * 1e6 / ms) as u32).clamp(base, MATERIAL_RAYS)
        })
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
        const TARGET_MS: f64 = 44.;
        let cold = if kind == WorkloadKind::SurfaceAov {
            FRAGMENT_MAX
        } else {
            FRAGMENT_COLD
        };
        profile.ms_per_mray.map_or(cold, |ms| {
            let pixels = (TARGET_MS * 1e6 / ms) as u32;
            // Quantize to keep prepared batches reusable under timing noise.
            pixels
                .clamp(FRAGMENT_MIN, FRAGMENT_MAX)
                .next_multiple_of(FRAGMENT_STEP)
        })
    }

    pub(crate) fn material_budget(
        &self,
        kind: WorkloadKind,
        scene_id: u64,
        recovering: bool,
        pressure: Option<&StripPressure>,
    ) -> u32 {
        if pressure.is_some_and(|p| p.contended) {
            return MIN_RAYS;
        }
        self.profile_copy(kind, scene_id)
            .material_rays(kind, recovering)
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
mod tests;
