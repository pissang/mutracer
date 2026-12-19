//! Normalizes wire temporal requests (`strength`, `reflectionMotion: "auto"`) into
//! [`TemporalOptions`]. Mirrors `src/temporal/options.ts` and `strength.ts`;
//! `tests/fixtures/temporal-offline.json` checks both.
use super::plan::{HistoryInvalidation, HistoryRadius, TemporalOptions};
use crate::layout::{extension as ext, header as h, material as mat};
use serde::{Deserialize, Serialize};

/// Default strength, the settings before `strength` existed.
pub const DEFAULT_TEMPORAL_STRENGTH: f64 = 0.5;
/// Roughness at or below which a specular or coat lobe counts as a smooth reflector.
pub const REFLECTION_MOTION_ROUGHNESS: f32 = 0.2;
const LOW: (u32, u32, u32) = (2, 5, 2);
const MEDIUM: (u32, u32, u32) = (8, 16, 3);
const MAX_STABILIZATION: u32 = 16;

/// Reflection motion request: on, off or decided from the scene.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub enum ReflectionMotionRequest {
    Off,
    On,
    #[default]
    Auto,
}
impl Serialize for ReflectionMotionRequest {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match self {
            Self::Auto => serializer.serialize_str("auto"),
            Self::On => serializer.serialize_bool(true),
            Self::Off => serializer.serialize_bool(false),
        }
    }
}
impl<'de> Deserialize<'de> for ReflectionMotionRequest {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(untagged)]
        enum Raw {
            Flag(bool),
            Name(String),
        }
        match Raw::deserialize(d)? {
            Raw::Flag(true) => Ok(Self::On),
            Raw::Flag(false) => Ok(Self::Off),
            Raw::Name(name) if name == "auto" => Ok(Self::Auto),
            Raw::Name(_) => Err(serde::de::Error::custom(
                "reflectionMotion must be a boolean or \"auto\"",
            )),
        }
    }
}

/// Offline temporal options as JSON callers send them. `strength` selects the
/// history and stabilization windows. Persist the request and call
/// [`Self::resolve_for`] once per shot after committing its first scene.
#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct TemporalRequest {
    /// History to trust, 0 through 1. Higher values flicker less on still surfaces and
    /// add latency, GPU memory and possible trails on moving content. Default 0.5.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub strength: Option<f64>,
    /// Default `"auto"`: on when the committed scene has a smooth reflector.
    pub reflection_motion: ReflectionMotionRequest,
    /// Default Auto. Light edits and abrupt mesh emission changes can reduce history locally.
    /// Manual uses explicit cuts and frame gaps only.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub history_invalidation: Option<HistoryInvalidation>,
    /// Maximum temporal GPU bytes. Default None selects the full plan.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub memory_budget: Option<u64>,
}

/// Explicit windows that replace the ones `strength` selects. Internal: for
/// tests and experiments only; not part of the public options.
#[doc(hidden)]
#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct TemporalWindows {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub history_radius: Option<HistoryRadius>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub post_radius: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stabilization_radius: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stabilize_sparkle: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub accumulate_guides: Option<bool>,
}

/// Windows for a strength: history `{min, max}`, post radius, stabilization radius.
pub fn strength_windows(strength: f64) -> Result<(u32, u32, u32, u32), String> {
    if !(0. ..=1.).contains(&strength) {
        return Err("strength must be a number from 0 through 1".into());
    }
    let lerp =
        |from: u32, to: u32, t: f64| (from as f64 + (to as f64 - from as f64) * t).round() as u32;
    if strength <= DEFAULT_TEMPORAL_STRENGTH {
        let t = strength / DEFAULT_TEMPORAL_STRENGTH;
        return Ok((
            lerp(LOW.0, MEDIUM.0, t),
            lerp(LOW.1, MEDIUM.1, t),
            lerp(LOW.2, MEDIUM.2, t),
            0,
        ));
    }
    let t = (strength - DEFAULT_TEMPORAL_STRENGTH) / (1. - DEFAULT_TEMPORAL_STRENGTH);
    Ok((MEDIUM.0, MEDIUM.1, MEDIUM.2, lerp(0, MAX_STABILIZATION, t)))
}

/// Strength whose windows reuse no more history than an effective plan.
pub fn effective_strength(max: u32, post_radius: u32, stabilization_radius: u32) -> f64 {
    if stabilization_radius > 0 && max >= MEDIUM.1 && post_radius >= MEDIUM.2 {
        let t = (stabilization_radius as f64 / MAX_STABILIZATION as f64).min(1.);
        return DEFAULT_TEMPORAL_STRENGTH + (1. - DEFAULT_TEMPORAL_STRENGTH) * t;
    }
    let t = (max as f64 - LOW.1 as f64) / (MEDIUM.1 - LOW.1) as f64;
    DEFAULT_TEMPORAL_STRENGTH * t.clamp(0., 1.)
}

impl TemporalRequest {
    /// Expands `strength`. With `reflectionMotion: "auto"`, `smooth_reflectors`
    /// decides it and the memory plan may drop it first.
    pub fn resolve(self, smooth_reflectors: bool) -> Result<TemporalOptions, String> {
        self.resolve_with_windows(smooth_reflectors, TemporalWindows::default())
    }
    #[doc(hidden)]
    pub fn resolve_with_windows(
        self,
        smooth_reflectors: bool,
        windows: TemporalWindows,
    ) -> Result<TemporalOptions, String> {
        let strength = self.strength.unwrap_or(DEFAULT_TEMPORAL_STRENGTH);
        let (min, max, post, stabilization) = strength_windows(strength)?;
        let defaults = TemporalOptions::default();
        let options = TemporalOptions {
            history_radius: windows
                .history_radius
                .unwrap_or(HistoryRadius::Adaptive { min, max }),
            post_radius: windows.post_radius.unwrap_or(post),
            stabilization_radius: windows.stabilization_radius.unwrap_or(stabilization),
            stabilize_sparkle: windows
                .stabilize_sparkle
                .unwrap_or(defaults.stabilize_sparkle),
            accumulate_guides: windows
                .accumulate_guides
                .unwrap_or(defaults.accumulate_guides),
            reflection_motion: match self.reflection_motion {
                ReflectionMotionRequest::On => true,
                ReflectionMotionRequest::Off => false,
                ReflectionMotionRequest::Auto => smooth_reflectors,
            },
            reflection_motion_optional: self.reflection_motion == ReflectionMotionRequest::Auto,
            history_invalidation: self.history_invalidation.unwrap_or_default(),
            memory_budget: self.memory_budget,
        };
        if windows.stabilization_radius.is_none() && stabilization > 0 {
            options.validate().map_err(|_| {
                format!("strength {strength} requires automatic history invalidation; use 0.5 or less otherwise")
            })?;
        }
        options.validate()?;
        Ok(options)
    }
    /// Resolves against the scene last committed by [`super::super::Engine::update`].
    pub fn resolve_for(
        self,
        engine: &super::super::Engine,
    ) -> super::super::Result<TemporalOptions> {
        self.resolve_for_with_windows(engine, TemporalWindows::default())
    }

    #[doc(hidden)]
    pub fn resolve_for_with_windows(
        self,
        engine: &super::super::Engine,
        windows: TemporalWindows,
    ) -> super::super::Result<TemporalOptions> {
        let smooth = self.reflection_motion == ReflectionMotionRequest::Auto && {
            let state = engine.live()?;
            state
                .scene
                .as_deref()
                .is_some_and(|scene| has_smooth_reflectors(scene))
        };
        self.resolve_with_windows(smooth, windows)
            .map_err(|message| super::super::error(super::super::Status::InvalidArgument, message))
    }
}

/// Whether a lobe with these parameters counts as a smooth reflector.
pub fn smooth_reflector(
    specular_weight: f32,
    specular_roughness: f32,
    coat_weight: f32,
    coat_roughness: f32,
) -> bool {
    specular_weight > 0. && specular_roughness <= REFLECTION_MOTION_ROUGHNESS
        || coat_weight > 0. && coat_roughness <= REFLECTION_MOTION_ROUGHNESS
}

/// Header-only query of a validated scene descriptor. Material graphs count as
/// possible reflectors. Invalid spans return false.
pub(crate) fn has_smooth_reflectors(bytes: &[u8]) -> bool {
    let word = |i: usize| {
        bytes
            .get(i * 4..i * 4 + 4)
            .map(|b| u32::from_le_bytes(b.try_into().unwrap()))
    };
    let float = |i: usize| word(i).map(f32::from_bits);
    let (Some(count), Some(offset)) = (word(h::MATERIAL_COUNT), word(h::MATERIAL_OFFSET)) else {
        return false;
    };
    let (count, offset) = (count as usize, offset as usize);
    if count
        .checked_mul(mat::WORDS)
        .and_then(|n| offset.checked_add(n))
        .is_none_or(|end| end > bytes.len() / 4)
    {
        return false;
    }
    let graphs = word(h::VERSION).is_some_and(|version| version >= 8);
    (0..count).any(|i| {
        let o = offset + i * mat::WORDS;
        if graphs && word(o + mat::GRAPH).is_some_and(|at| at != 0) {
            return true;
        }
        let (mut specular_weight, mut specular_roughness) =
            (1., float(o + mat::ROUGHNESS).unwrap_or(1.));
        let (mut coat_weight, mut coat_roughness) = (
            float(o + mat::COAT_WEIGHT).unwrap_or(0.),
            float(o + mat::COAT_ROUGHNESS).unwrap_or(1.),
        );
        let extensions = word(o + mat::EXTENSION_COUNT).unwrap_or(0) as usize;
        let at = word(o + mat::EXTENSION_OFFSET).unwrap_or(0) as usize;
        for e in 0..extensions {
            let entry = at + e * ext::WORDS;
            let Some(value) = float(entry + ext::X) else {
                break;
            };
            match word(entry + ext::ID) {
                Some(5) => specular_weight = value,
                Some(7) => specular_roughness = value,
                Some(25) => coat_weight = value,
                Some(27) => coat_roughness = value,
                _ => {}
            }
        }
        smooth_reflector(
            specular_weight,
            specular_roughness,
            coat_weight,
            coat_roughness,
        )
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture() -> serde_json::Value {
        serde_json::from_str(include_str!(
            "../../../../../tests/fixtures/temporal-offline.json"
        ))
        .unwrap()
    }

    #[test]
    fn requests_round_trip_without_exposing_resolved_windows() {
        for motion in [
            serde_json::json!(true),
            serde_json::json!(false),
            serde_json::json!("auto"),
        ] {
            let json = serde_json::json!({"strength":0.5, "reflectionMotion":motion, "memoryBudget":4294967296_u64});
            let request: TemporalRequest = serde_json::from_value(json.clone()).unwrap();
            assert_eq!(serde_json::to_value(request).unwrap(), json);
            let rough = request.resolve(false).unwrap();
            let smooth = request.resolve(true).unwrap();
            assert_eq!(rough.reflection_motion, motion == true);
            assert_eq!(smooth.reflection_motion, motion != false);
        }
        assert_eq!(
            serde_json::to_value(TemporalRequest::default()).unwrap(),
            serde_json::json!({"reflectionMotion":"auto"})
        );
    }

    #[test]
    fn shared_strength_curve_and_reflector_rule() {
        let f = fixture();
        for row in f["strength"].as_array().unwrap() {
            let strength = row["strength"].as_f64().unwrap();
            let options = TemporalRequest {
                strength: Some(strength),
                ..Default::default()
            }
            .resolve(false)
            .unwrap();
            let plan = options.requested();
            assert_eq!(
                serde_json::json!({"min": plan.min, "max": plan.max}),
                row["historyRadius"],
                "strength {strength}"
            );
            assert_eq!(
                u64::from(plan.post_radius),
                row["postRadius"].as_u64().unwrap()
            );
            assert_eq!(
                u64::from(plan.stabilization_radius),
                row["stabilizationRadius"].as_u64().unwrap()
            );
            assert_eq!(u64::from(plan.latency()), row["latency"].as_u64().unwrap());
            assert!((plan.strength() - row["effective"].as_f64().unwrap()).abs() < 1e-12);
        }
        for row in f["reflectors"].as_array().unwrap() {
            let value = |key: &str| row[key].as_f64().unwrap() as f32;
            assert_eq!(
                smooth_reflector(
                    value("specularWeight"),
                    value("specularRoughness"),
                    value("coatWeight"),
                    value("coatRoughness")
                ),
                row["smooth"].as_bool().unwrap(),
                "{row}"
            );
        }
    }

    #[test]
    fn explicit_windows_override_strength_and_auto_follows_the_scene() {
        let request: TemporalRequest =
            serde_json::from_value(serde_json::json!({"strength": 1})).unwrap();
        let windows: TemporalWindows = serde_json::from_value(
            serde_json::json!({"historyRadius": 4, "stabilizationRadius": 0}),
        )
        .unwrap();
        let options = request.resolve_with_windows(true, windows).unwrap();
        assert_eq!(
            (options.requested().max, options.stabilization_radius),
            (4, 0)
        );
        assert!(options.reflection_motion && options.reflection_motion_optional);
        for key in [
            "historyRadius",
            "postRadius",
            "stabilizationRadius",
            "stabilizeSparkle",
            "accumulateGuides",
        ] {
            assert!(
                serde_json::from_value::<TemporalRequest>(serde_json::json!({key: 1})).is_err(),
                "{key}"
            );
        }
        let off: TemporalRequest =
            serde_json::from_value(serde_json::json!({"reflectionMotion": false})).unwrap();
        assert!(!off.resolve(true).unwrap().reflection_motion);
        let on: TemporalRequest =
            serde_json::from_value(serde_json::json!({"reflectionMotion": true})).unwrap();
        let on = on.resolve(false).unwrap();
        assert!(on.reflection_motion && !on.reflection_motion_optional);
        assert!(
            serde_json::from_value::<TemporalRequest>(
                serde_json::json!({"reflectionMotion": "on"})
            )
            .is_err()
        );
        assert!(
            TemporalRequest {
                strength: Some(1.5),
                ..Default::default()
            }
            .resolve(false)
            .is_err()
        );
        let manual = TemporalRequest {
            strength: Some(0.75),
            history_invalidation: Some(HistoryInvalidation::Manual),
            ..Default::default()
        };
        assert!(manual.resolve(false).unwrap_err().contains("strength 0.75"));
    }

    #[test]
    fn automatic_reflection_motion_drops_before_any_window() {
        let auto = TemporalRequest::default().resolve(true).unwrap();
        let size = [1280, 720];
        let without = TemporalOptions {
            reflection_motion: false,
            ..auto
        }
        .estimate(size, 0)
        .unwrap();
        let budgeted = TemporalOptions {
            memory_budget: Some(without.bytes),
            ..auto
        }
        .estimate(size, 0)
        .unwrap();
        assert_eq!(
            (
                budgeted.reflection_motion,
                budgeted.max,
                budgeted.post_radius
            ),
            (false, 16, 3)
        );
        let explicit = TemporalOptions {
            reflection_motion_optional: false,
            memory_budget: Some(without.bytes),
            ..auto
        };
        let kept = explicit.estimate(size, 0).unwrap();
        assert!(kept.reflection_motion && kept.max < 16);
    }
}
