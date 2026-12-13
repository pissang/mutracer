/// Display-only settings. Tone modes: AgX/ACES/Cineon/Reinhard/Linear (0–4).
/// Output modes: final/normal/albedo/shadow/shadow-catcher (0–4). Shadow aliases
/// final; shadow-catcher shows the raw mask. Exposure is a linear multiplier.
#[derive(Clone, Copy, PartialEq)]
pub struct Settings {
    pub tone_mapping: u32,
    /// SDR AgX contrast with automatic saturation compensation. Clamped to 0.5–2. Default 1.
    pub agx_contrast: f32,
    pub exposure: f32,
    pub contrast: f32,
    pub saturation: f32,
    pub temperature: f32,
    pub tint: f32,
    pub output: u32,
    pub preserve_alpha: bool,
    /// Vignette strength in 0..1. Default 0.
    pub vignette: f32,
    /// Nonnegative bloom intensity; 0 disables it. Default 0.
    pub bloom_intensity: f32,
    /// Nonnegative bloom luminance threshold. Default 1.
    pub bloom_threshold: f32,
    /// Bloom radius in 0..1. Default 0.6.
    pub bloom_radius: f32,
    /// Nonnegative linear RGB shadow-catcher color. Default black.
    pub shadow_catcher_color: [f32; 3],
    /// Shadow-catcher opacity in 0..1. Default 1.
    pub shadow_catcher_alpha: f32,
}
impl Default for Settings {
    fn default() -> Self {
        Self {
            tone_mapping: 0,
            agx_contrast: 1.,
            exposure: 1.,
            contrast: 1.,
            saturation: 1.,
            temperature: 0.,
            tint: 0.,
            output: 0,
            preserve_alpha: true,
            vignette: 0.,
            bloom_intensity: 0.,
            bloom_threshold: 1.,
            bloom_radius: 0.6,
            shadow_catcher_color: [0.; 3],
            shadow_catcher_alpha: 1.,
        }
    }
}

include!("agx_constants.rs");

pub(crate) fn normalize_agx_contrast(value: f32) -> f32 {
    if value.is_finite() {
        value.clamp(RANGE[0], RANGE[1])
    } else {
        1.
    }
}

impl Settings {
    pub(crate) fn agx_params(&self) -> [f32; 2] {
        let contrast = normalize_agx_contrast(self.agx_contrast);
        for pair in COMPENSATION.windows(2) {
            let (start, from) = pair[0];
            let (end, to) = pair[1];
            if contrast <= end {
                let t = ((contrast - start) / (end - start)).max(0.);
                return [contrast, from + (to - from) * t];
            }
        }
        [contrast, COMPENSATION.last().unwrap().1]
    }
}

#[test]
fn agx_contrast_range_and_compensation() {
    let params = |agx_contrast| {
        Settings {
            agx_contrast,
            ..Default::default()
        }
        .agx_params()
    };
    for value in [f32::NAN, f32::INFINITY, f32::NEG_INFINITY] {
        assert_eq!(params(value), [1.; 2]);
    }
    assert_eq!(params(-1.), [0.5, 1.15]);
    assert_eq!(params(3.), [2., 0.9]);
    assert!((params(1.3)[1] - 0.975).abs() < 1e-6);
    assert_eq!(params(1.), [1., 1.]);
}
