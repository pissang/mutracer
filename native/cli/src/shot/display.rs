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
#[serde(deny_unknown_fields)]
pub struct Display {
    #[serde(default)]
    #[serde(alias = "toneMapping")]
    pub tonemap: Tonemap,
    pub exposure: Option<Channel<f32>>,
    #[serde(rename = "toneMappingExposure")]
    pub tone_mapping_exposure: Option<Channel<f32>>,
    #[serde(rename = "agxContrast")]
    pub agx_contrast: Option<Channel<f32>>,
}

impl Display {
    pub fn check(&self, duration: f64, pointer: &str) -> Result<()> {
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
        Ok(())
    }

    pub fn at(&self, t: f64) -> mutracer_native::api::DisplaySettings {
        use mutracer_native::api::{DisplaySettings, ToneMapping};
        DisplaySettings {
            tone_mapping: match self.tonemap {
                Tonemap::Agx => ToneMapping::Agx,
                Tonemap::Aces => ToneMapping::Aces,
                Tonemap::Cineon => ToneMapping::Cineon,
                Tonemap::Reinhard => ToneMapping::Reinhard,
                Tonemap::Linear | Tonemap::None => ToneMapping::Linear,
            },
            agx_contrast: at(&self.agx_contrast, 1., t),
            tone_mapping_exposure: self
                .tone_mapping_exposure
                .as_ref()
                .map_or_else(|| at(&self.exposure, 0., t).exp2(), |channel| channel.at(t)),
            ..Default::default()
        }
    }
}
