use super::{Channel, Deserialize, Error, Result, at};

#[derive(Clone, Copy, Debug, Default, PartialEq, Deserialize, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Tonemap {
    #[default]
    Agx,
    Aces,
    Cineon,
    Linear,
    Reinhard,
    None,
}

#[derive(Default, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Display {
    #[serde(default)]
    #[serde(alias = "toneMapping")]
    pub tonemap: Tonemap,
    pub exposure: Option<Channel<f32>>,
    pub auto_exposure: Option<mutracer_native::api::AutoExposure>,
    pub tone_mapping_exposure: Option<Channel<f32>>,
    pub agx_contrast: Option<Channel<f32>>,
    pub contrast: Option<Channel<f32>>,
    pub saturation: Option<Channel<f32>>,
    pub temperature: Option<Channel<f32>>,
    pub tint: Option<Channel<f32>>,
    pub vignette: Option<Channel<f32>>,
    pub bloom_intensity: Option<Channel<f32>>,
    pub bloom_threshold: Option<Channel<f32>>,
    pub bloom_radius: Option<Channel<f32>>,
}

impl Display {
    pub fn editable(field: &str) -> bool {
        matches!(
            field,
            "exposure"
                | "toneMappingExposure"
                | "agxContrast"
                | "contrast"
                | "saturation"
                | "temperature"
                | "tint"
                | "vignette"
                | "bloomIntensity"
                | "bloomThreshold"
                | "bloomRadius"
        )
    }

    pub fn check(&self, duration: f64, pointer: &str) -> Result<()> {
        if self.auto_exposure.is_some_and(|o| !o.is_valid()) {
            return Err(Error::validation(
                pointer,
                "Invalid automatic exposure",
                "Check limits, speeds, focus point and highlight protection.",
            ));
        }
        if self.exposure.is_some() && self.tone_mapping_exposure.is_some() {
            return Err(Error::validation(
                pointer,
                "Two exposure fields were supplied",
                "Use exposure in stops or toneMappingExposure as a linear multiplier.",
            ));
        }
        for (field, channel) in [
            ("exposure", &self.exposure),
            ("toneMappingExposure", &self.tone_mapping_exposure),
        ] {
            if let Some(channel) = channel {
                channel.check(
                    &format!("{pointer}/{field}"),
                    duration,
                    "a finite exposure",
                    |value| {
                        if field == "exposure" {
                            value.exp2().is_finite() && value.exp2() > 0.
                        } else {
                            value.is_finite() && value >= 0.
                        }
                    },
                )?;
            }
        }
        if let Some(channel) = &self.agx_contrast {
            channel.check(
                &format!("{pointer}/agxContrast"),
                duration,
                "a finite contrast",
                f32::is_finite,
            )?;
        }
        for (field, channel, min, max) in [
            ("contrast", &self.contrast, 0., f32::MAX),
            ("saturation", &self.saturation, 0., f32::MAX),
            ("temperature", &self.temperature, -1., 1.),
            ("tint", &self.tint, -1., 1.),
            ("vignette", &self.vignette, 0., 1.),
            ("bloomIntensity", &self.bloom_intensity, 0., f32::MAX),
            ("bloomThreshold", &self.bloom_threshold, 0., f32::MAX),
            ("bloomRadius", &self.bloom_radius, 0., 1.),
        ] {
            if let Some(channel) = channel {
                channel.check(
                    &format!("{pointer}/{field}"),
                    duration,
                    if max == f32::MAX {
                        "a nonnegative value"
                    } else if min < 0. {
                        "a value in [-1, 1]"
                    } else {
                        "a value in [0, 1]"
                    },
                    |value| (min..=max).contains(&value),
                )?;
            }
        }
        Ok(())
    }

    pub fn at(&self, t: f64) -> mutracer_native::api::DisplaySettings {
        use mutracer_native::api::{DisplaySettings, ToneMapping};
        let defaults = DisplaySettings::default();
        DisplaySettings {
            auto_exposure: self.auto_exposure.map(|mut o| {
                o.time = Some(t);
                o
            }),
            tone_mapping: match self.tonemap {
                Tonemap::Agx => ToneMapping::Agx,
                Tonemap::Aces => ToneMapping::Aces,
                Tonemap::Cineon => ToneMapping::Cineon,
                Tonemap::Reinhard => ToneMapping::Reinhard,
                Tonemap::Linear | Tonemap::None => ToneMapping::Linear,
            },
            agx_contrast: at(&self.agx_contrast, defaults.agx_contrast, t),
            tone_mapping_exposure: self
                .tone_mapping_exposure
                .as_ref()
                .map_or_else(|| at(&self.exposure, 0., t).exp2(), |channel| channel.at(t)),
            contrast: at(&self.contrast, defaults.contrast, t),
            saturation: at(&self.saturation, defaults.saturation, t),
            temperature: at(&self.temperature, defaults.temperature, t),
            tint: at(&self.tint, defaults.tint, t),
            vignette: at(&self.vignette, defaults.vignette, t),
            bloom_intensity: at(&self.bloom_intensity, defaults.bloom_intensity, t),
            bloom_threshold: at(&self.bloom_threshold, defaults.bloom_threshold, t),
            bloom_radius: at(&self.bloom_radius, defaults.bloom_radius, t),
            ..defaults
        }
    }
}
