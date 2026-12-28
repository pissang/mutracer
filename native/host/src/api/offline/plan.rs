use serde::{Deserialize, Serialize};

/// Neighbors in each direction. Offline defaults to adaptive 8 through 16.
#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq)]
#[serde(untagged, deny_unknown_fields)]
pub enum HistoryRadius {
    Fixed(u32),
    Adaptive { min: u32, max: u32 },
}

impl Default for HistoryRadius {
    fn default() -> Self {
        Self::Adaptive { min: 8, max: 16 }
    }
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum HistoryInvalidation {
    #[default]
    Auto,
    Manual,
}

/// Screen-space blur of the finished temporal image. Disabled by default.
#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MotionBlur {
    /// Centered shutter angle in degrees, 0 through 360. Zero disables blur.
    pub shutter_angle: f64,
}
impl MotionBlur {
    const TURN: f64 = 360.;
    /// Whether the shutter spans a nonzero fraction of a frame.
    pub fn enabled(self) -> bool {
        self.shutter_angle > 0.
    }
    /// Whether the configured angle disables blur.
    pub fn disabled(&self) -> bool {
        self.shutter_angle == 0.
    }
    pub(super) fn half_frames(self) -> f32 {
        (self.shutter_angle / (2. * Self::TURN)) as f32
    }
}

/// Resolved offline options. Create them with [super::TemporalRequest::resolve_for];
/// the window fields are internal and follow `strength`.
#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct TemporalOptions {
    // Keep the exact request because several strengths round to the same radii.
    #[doc(hidden)]
    #[serde(skip)]
    pub requested_strength: Option<f64>,
    #[doc(hidden)]
    pub history_radius: HistoryRadius,
    #[doc(hidden)]
    pub post_radius: u32,
    #[doc(hidden)]
    pub stabilization_radius: u32,
    #[doc(hidden)]
    pub stabilize_sparkle: bool,
    #[doc(hidden)]
    pub accumulate_guides: bool,
    /// Follow apparent reflection motion, with curvature correction in perspective
    /// views. Changing reflections and uncertain motion can leave more noise.
    /// Default false.
    /// Enable [crate::api::RenderSettings::capture_reflections] on input renders.
    pub reflection_motion: bool,
    /// Vector blur applied only to finished frames. Default off.
    #[serde(skip_serializing_if = "super::MotionBlur::disabled")]
    pub motion_blur: MotionBlur,
    /// Set when `reflection_motion` was chosen automatically: the memory plan then
    /// drops it after removing extra stationary history. See [super::TemporalRequest]. Default false.
    #[serde(skip)]
    pub reflection_motion_optional: bool,
    /// Default Auto. Light edits and abrupt mesh emission changes can reduce history locally.
    /// Manual uses explicit cuts and frame gaps only.
    pub history_invalidation: HistoryInvalidation,
    /// Maximum temporal GPU bytes. Default None selects the full plan.
    pub memory_budget: Option<u64>,
}
impl Default for TemporalOptions {
    fn default() -> Self {
        Self {
            requested_strength: None,
            history_radius: Default::default(),
            post_radius: 3,
            stabilization_radius: 0,
            stabilize_sparkle: true,
            accumulate_guides: false,
            reflection_motion: false,
            motion_blur: Default::default(),
            reflection_motion_optional: false,
            history_invalidation: HistoryInvalidation::Auto,
            memory_budget: None,
        }
    }
}
/// Effective radii and estimated temporal GPU memory in bytes.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct TemporalPlan {
    #[doc(hidden)]
    pub requested_strength: Option<f64>,
    pub min: u32,
    pub max: u32,
    pub post_radius: u32,
    /// Selected stationary-surface radius per side. Zero disables the long window.
    pub stabilization_radius: u32,
    /// Whether the window follows reflection motion.
    pub reflection_motion: bool,
    /// Vector blur applied only to finished frames. Default off.
    pub motion_blur: MotionBlur,
    pub bytes: u64,
}
impl TemporalPlan {
    /// Whether budgeting or device limits changed the requested windows or reflection motion.
    pub fn is_reduced(self, options: TemporalOptions) -> bool {
        Self { bytes: 0, ..self } != options.requested()
    }
    /// Requested strength if all its windows fit. A shorter or unavailable
    /// window can lower this value even when the main history stays full.
    pub fn strength(self) -> f64 {
        super::request::effective_strength(self)
    }
    /// Number of future inputs required before an output is ready.
    pub fn latency(self) -> u32 {
        self.max + self.post_radius + self.stabilization_radius
    }
    pub(super) fn stability_slots(self) -> u32 {
        if self.stabilization_radius == 0 {
            0
        } else {
            self.stabilization_radius * 2 + 1
        }
    }
    pub(super) fn tap_bytes(self) -> u64 {
        u64::from(self.stability_slots()) * std::mem::size_of::<[f32; 20]>() as u64
    }
    pub(super) fn ready_count(self, count: u32, flush: bool) -> u32 {
        if flush {
            count
        } else {
            count.saturating_sub(self.latency())
        }
    }
    pub(super) fn slots(self) -> u32 {
        // Publication may outlive both history windows. Retain the center
        // motion layer until the stationary window has finished with it.
        let delay = if self.motion_blur.enabled() {
            self.latency()
        } else {
            0
        };
        (2 * self.max)
            .max(self.max + 2 * self.post_radius)
            .max(delay)
            + 1
    }
    pub(super) fn guide_slots(self, accumulate_guides: bool) -> u32 {
        if accumulate_guides {
            self.slots()
        } else {
            self.max + 1
        }
    }
    pub(super) fn post_slots(self) -> u32 {
        if self.post_radius == 0 {
            0
        } else {
            2 * self.post_radius + 1
        }
    }
}
#[derive(Clone, Copy)]
pub(super) enum SpatialCost {
    Oidn,
    None,
    Custom,
}
impl TemporalOptions {
    /// Returns an error for invalid radii, incompatible filters or an invalid budget.
    pub fn validate(self) -> std::result::Result<(), String> {
        let (min, max) = self.range();
        if !(0. ..=MotionBlur::TURN).contains(&self.motion_blur.shutter_angle) {
            return Err("motionBlur.shutterAngle must be between 0 and 360 degrees".into());
        }
        if min > max || max > 32 {
            return Err("historyRadius requires 0 <= min <= max <= 32".into());
        }
        if self.stabilization_radius > 32
            || (self.stabilization_radius > 0
                && (self.post_radius == 0
                    || self.history_invalidation != HistoryInvalidation::Auto))
        {
            return Err("stabilizationRadius must be 0 through 32 and requires positive postRadius and automatic history invalidation when enabled".into());
        }
        if self.post_radius > 3 || self.post_radius == 0 && self.stabilize_sparkle {
            return Err(
                "postRadius must be 0 through 3; set stabilizeSparkle to false for radius 0".into(),
            );
        }
        if self
            .memory_budget
            .is_some_and(|n| n > 9_007_199_254_740_991)
        {
            return Err("memoryBudget must be a non-negative safe integer".into());
        }
        Ok(())
    }
    fn range(self) -> (u32, u32) {
        match self.history_radius {
            HistoryRadius::Fixed(n) => (n, n),
            HistoryRadius::Adaptive { min, max } => (min, max),
        }
    }
    pub(super) fn requested(self) -> TemporalPlan {
        let (min, max) = self.range();
        TemporalPlan {
            requested_strength: self.requested_strength,
            min,
            max,
            post_radius: self.post_radius,
            stabilization_radius: self.stabilization_radius,
            reflection_motion: self.reflection_motion,
            motion_blur: self.motion_blur,
            bytes: 0,
        }
    }
    pub(super) fn guide_window(self, spatial: SpatialCost, max: u32) -> bool {
        self.accumulate_guides && matches!(spatial, SpatialCost::Oidn) && max > 0
    }
    pub(super) fn plans(
        self,
        size: [u32; 2],
        materials: usize,
        meshes: usize,
        spatial: SpatialCost,
        limits: &wgpu::Limits,
    ) -> crate::Result<Vec<TemporalPlan>> {
        self.storage_plans(size, materials, meshes, spatial, limits, None)
    }
    pub(super) fn storage_plans(
        self,
        size: [u32; 2],
        materials: usize,
        meshes: usize,
        spatial: SpatialCost,
        limits: &wgpu::Limits,
        storage: Option<super::Storage>,
    ) -> crate::Result<Vec<TemporalPlan>> {
        self.validate()?;
        let [w, h] = size.map(u64::from);
        if w == 0 || h == 0 || size.into_iter().max().unwrap() > limits.max_texture_dimension_2d {
            return Err("Invalid temporal dimensions".into());
        }
        let (mut min, mut max) = self.range();
        let post = self.post_radius;
        let mut radius = self.stabilization_radius;
        let mut tracking = self.reflection_motion;
        let mut tiers = vec![(min, max, post, radius, tracking)];
        while radius > 0 {
            radius /= 2;
            tiers.push((min, max, post, radius, tracking));
        }
        // Never keep a long history after losing the reflection motion guard.
        if tracking && self.reflection_motion_optional {
            tracking = false;
            tiers.push((min, max, post, 0, tracking));
        }
        for n in [8, 4, 2] {
            if max > n {
                max = n;
                min = min.min(n);
                tiers.push((min, max, post, 0, tracking));
            }
        }
        for p in [2, 1] {
            if post > p {
                tiers.push((min, max, p, 0, tracking));
            }
        }
        if max > 1 || post > 0 {
            tiers.push((max.min(1), max.min(1), 0, 0, tracking));
        }
        let mut out = Vec::new();
        for (min, max, post_radius, stabilization_radius, reflection_motion) in tiers {
            let mut plan = TemporalPlan {
                requested_strength: self.requested_strength,
                min,
                max,
                post_radius,
                stabilization_radius,
                reflection_motion,
                motion_blur: self.motion_blur,
                bytes: 0,
            };
            let layout = storage.unwrap_or_default();
            let history = u64::from(layout.cap(plan.slots()));
            let post = u64::from(layout.cap(plan.post_slots()));
            let accumulate_guides = self.guide_window(spatial, max);
            let repack = !accumulate_guides && !matches!(spatial, SpatialCost::Custom);
            let pending = if repack { 16 } else { 64 };
            let wait = post_radius + stabilization_radius;
            let guides = u64::from(layout.cap(
                plan.guide_slots(accumulate_guides)
                    + if repack && storage.is_none() { wait } else { 0 },
            ));
            let wait_count = u64::from(layout.count.map_or(wait, |n| wait.min(n - 1)));
            let px = w * h;
            let layer = |scale| w.div_ceil(scale) * h.div_ceil(scale) * 8;
            let pyramid = layer(2) + layer(4) + layer(8);
            let grid = 4 * layer(6) + 2 * layer(12) + 2 * layer(24);
            let revisions = (materials as u64 * 8).max(8);
            let changed = post * ((materials as u64 + 1) * 4).max(8);
            let overflow = history * 4096 * 32;
            let max_buffer = limits
                .max_buffer_size
                .min(limits.max_storage_buffer_binding_size as u64);
            let slots = u64::from(layout.cap(plan.stability_slots()));
            let intervals = if slots > 0 {
                meshes.max(1) as u64 * 8
            } else {
                0
            };
            if slots > limits.max_texture_array_layers as u64
                || post > limits.max_texture_array_layers as u64
                || history > limits.max_texture_array_layers as u64
                || guides > limits.max_texture_array_layers as u64
                || (reflection_motion && px * 96 > max_buffer)
                || [
                    px * 16,
                    overflow,
                    history * 80,
                    revisions,
                    changed,
                    intervals,
                    plan.tap_bytes(),
                ]
                .into_iter()
                .any(|bytes| bytes > max_buffer)
            {
                continue;
            }
            // The device-independent estimate retains the shared queue contract.
            // A running Native filter keeps HDR while waiting for post, and
            // publishes owned output buffers. Keep room for the internal queue.
            let frames = if storage.is_some() {
                4 * px * 32 + px * 48
            } else if repack {
                4 * px * (32 + 8) + px * 48
            } else {
                4 * px * 80
            };
            let material = if storage.is_some() {
                u64::from(layout.cap(max + 1))
            } else {
                history
            };
            let ids = super::Storage::key_bytes(layout.ids);
            let endpoints = super::Storage::key_bytes(layout.endpoints);
            let borrowed = if storage.is_none() {
                0
            } else if reflection_motion {
                48
            } else {
                32
            };
            plan.bytes = history * (px * (24 + ids) + 80)
                + material * px * 4
                + overflow
                + if reflection_motion {
                    px * ((8 + endpoints) * history + 64)
                } else {
                    0
                }
                + guides * px * 8
                + 32
                + px * if accumulate_guides { 64 } else { 32 }
                + 112
                + post * (px * 16 + pyramid)
                + if post > 0 {
                    px * (76 - borrowed) + grid + 120
                } else {
                    0
                }
                + px.div_ceil(64) * 4
                + 16
                + if self.stabilize_sparkle && post > 0 {
                    32
                } else {
                    0
                }
                + frames
                + px * (wait_count * pending + 32)
                + revisions
                + changed
                + if matches!(spatial, SpatialCost::Custom) {
                    guides * px * 32
                } else {
                    0
                };
            if plan.motion_blur.enabled() {
                // Two packed vector pairs, RGBA scratch and shader parameters.
                plan.bytes += 32 * px + 32;
            }
            if slots > 0 {
                plan.bytes += slots * 32 * px
                    + plan.tap_bytes()
                    + intervals
                    + 16
                    + if storage.is_none() { 16 * px } else { 0 };
            }
            if self.memory_budget.is_none_or(|b| plan.bytes <= b) {
                out.push(plan);
            }
        }
        if out.is_empty() {
            return Err("Temporal budget or device limits cannot fit the minimum plan".into());
        }
        Ok(out)
    }
    /// Estimates offline OIDN memory before device selection. For a nonzero stabilization
    /// radius this assumes one mesh. Use [`Self::estimate_scene`] for larger scenes.
    pub fn estimate(self, size: [u32; 2], materials: usize) -> crate::Result<TemporalPlan> {
        self.estimate_scene(size, materials, 0)
    }
    /// Estimates offline OIDN memory including the stationary mesh table.
    pub fn estimate_scene(
        self,
        size: [u32; 2],
        materials: usize,
        meshes: usize,
    ) -> crate::Result<TemporalPlan> {
        Ok(self.plans(
            size,
            materials,
            meshes,
            SpatialCost::Oidn,
            &wgpu::Limits {
                max_texture_dimension_2d: 16384,
                max_buffer_size: u64::MAX,
                max_storage_buffer_binding_size: u32::MAX as _,
                ..Default::default()
            },
        )?[0])
    }
    /// Estimates the first offline OIDN plan that fits the supplied limits and budget.
    /// Assumes one mesh for stabilization. Check the effective plan after the first push.
    pub fn plan(
        self,
        size: [u32; 2],
        materials: usize,
        limits: &wgpu::Limits,
    ) -> crate::Result<TemporalPlan> {
        Ok(self.plans(size, materials, 0, SpatialCost::Oidn, limits)?[0])
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn guide_window_budget_reduces_the_enabled_plan_first() {
        let disabled = TemporalOptions::default();
        let enabled = TemporalOptions {
            accumulate_guides: true,
            ..disabled
        };
        let size = [1280, 720];
        let enabled_plan = enabled.estimate(size, 0).unwrap();
        let disabled_plan = disabled.estimate(size, 0).unwrap();
        // 13 more guide slots, the second window image and packed inputs for three waiting and
        // four finished frames instead of one guide layer each and a shared packed set.
        assert_eq!(
            enabled_plan.bytes - disabled_plan.bytes,
            1280 * 720 * (13 * 8 + 32 + 3 * 48 + 4 * 80 - (4 * (32 + 8) + 48))
        );
        let constrained = TemporalOptions {
            memory_budget: Some(disabled_plan.bytes),
            ..enabled
        };
        let plans = constrained
            .plans(size, 0, 0, SpatialCost::Oidn, &wgpu::Limits::default())
            .unwrap();
        assert_eq!((plans[0].max, plans[1].max), (8, 4));
    }

    #[test]
    fn reflection_motion_is_opt_in_and_counts_the_history_allocation() {
        let legacy = TemporalOptions::default();
        assert!(!legacy.reflection_motion);
        let options = TemporalOptions {
            reflection_motion: true,
            ..legacy
        };
        let size = [1280, 720];
        let original = legacy.estimate(size, 0).unwrap();
        let reflected = options.estimate(size, 0).unwrap();
        assert_eq!(reflected.max, 16);
        assert_eq!(reflected.bytes - original.bytes, 788_889_600);
        let constrained = TemporalOptions {
            memory_budget: Some(original.bytes),
            ..options
        };
        assert!(constrained.estimate(size, 0).unwrap().max < 16);
    }

    #[test]
    fn shared_memory_contract() {
        let f: serde_json::Value = serde_json::from_str(include_str!(
            "../../../../../tests/fixtures/temporal-offline.json"
        ))
        .unwrap();
        for case in f["options"].as_array().unwrap() {
            let mut input = case["input"].clone();
            input.as_object_mut().unwrap().remove("denoiser");
            let request = super::super::TemporalRequest {
                reflection_motion: input
                    .as_object_mut()
                    .unwrap()
                    .remove("reflectionMotion")
                    .map(|v| serde_json::from_value(v).unwrap())
                    .unwrap_or_default(),
                history_invalidation: input
                    .as_object_mut()
                    .unwrap()
                    .remove("historyInvalidation")
                    .map(|v| serde_json::from_value(v).unwrap()),
                memory_budget: input
                    .as_object_mut()
                    .unwrap()
                    .remove("memoryBudget")
                    .map(|v| v.as_u64().unwrap()),
                ..Default::default()
            };
            let opts = request
                .resolve_with_windows(false, serde_json::from_value(input).unwrap())
                .unwrap();
            let expected = &case["expected"];
            let (min, max) = opts.range();
            assert_eq!(
                serde_json::json!({"min":min,"max":max}),
                expected["historyRadius"]
            );
            let fields = serde_json::to_value(opts).unwrap();
            assert_eq!(
                opts.stabilization_radius as u64,
                expected["stabilizationRadius"].as_u64().unwrap_or_default()
            );
            for field in [
                "postRadius",
                "stabilizeSparkle",
                "accumulateGuides",
                "reflectionMotion",
                "historyInvalidation",
                "memoryBudget",
            ] {
                assert_eq!(fields[field], expected[field]);
            }
        }
        for case in f["schedule"].as_array().unwrap() {
            let opts: TemporalOptions = serde_json::from_value(case["input"].clone()).unwrap();
            let plan = opts.plan([16, 16], 0, &Default::default()).unwrap();
            assert_eq!(u64::from(plan.latency()), case["latency"].as_u64().unwrap());
            let count = case["pushed"].as_u64().unwrap() as u32;
            assert_eq!(
                i64::from(plan.ready_count(count, case["flush"].as_bool().unwrap())) - 1,
                case["ready"].as_i64().unwrap()
            );
        }
        for c in f["memory"].as_array().unwrap() {
            let mut raw = c["input"].clone();
            let cost = if raw.as_object_mut().unwrap().remove("denoiser").is_some() {
                SpatialCost::None
            } else {
                SpatialCost::Oidn
            };
            let options: TemporalOptions = serde_json::from_value(raw).unwrap();
            let limits = wgpu::Limits {
                max_texture_dimension_2d: 16384,
                max_texture_array_layers: c["overrides"]["maxTextureArrayLayers"]
                    .as_u64()
                    .unwrap_or(256) as u32,
                max_storage_buffer_binding_size: 134217728,
                max_buffer_size: 268435456,
                ..Default::default()
            };
            let plan = options
                .plans(
                    [
                        c["width"].as_u64().unwrap() as u32,
                        c["height"].as_u64().unwrap() as u32,
                    ],
                    c["materials"].as_u64().unwrap() as usize,
                    0,
                    cost,
                    &limits,
                )
                .unwrap()[0];
            let e = &c["expected"];
            assert_eq!(
                plan.stabilization_radius as u64,
                e["stabilizationRadius"].as_u64().unwrap_or_default()
            );
            assert_eq!(plan.bytes, e["bytes"].as_u64().unwrap());
            assert_eq!(plan.strength(), e["strength"].as_f64().unwrap());
            assert_eq!(
                (plan.min, plan.max, plan.post_radius),
                (
                    e["historyRadius"]["min"].as_u64().unwrap() as u32,
                    e["historyRadius"]["max"].as_u64().unwrap() as u32,
                    e["postRadius"].as_u64().unwrap() as u32
                )
            );
        }
        for c in f["invalid"].as_array().unwrap() {
            assert!(
                serde_json::from_value::<TemporalOptions>(c.clone())
                    .map_or(true, |o| o.validate().is_err())
            );
        }
    }
}
