// The same versioned table is bundled with the JavaScript consumers.
use crate::{
    error::{Error, Result},
    run::Overrides,
    shot::{Denoise, Output},
};
use serde::Deserialize;
use std::{collections::BTreeMap, sync::LazyLock};

#[derive(Deserialize)]
struct Profiles {
    version: u32,
    profiles: BTreeMap<String, Profile>,
}

#[derive(Deserialize)]
struct Profile {
    spp: u32,
    denoise: Denoise,
}

static TABLE: LazyLock<Profiles> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../../../src/video/presets.json")).expect("video presets")
});

pub fn version() -> u32 {
    TABLE.version
}

fn profile(name: &str) -> Result<&'static Profile> {
    TABLE.profiles.get(name).ok_or_else(|| {
        Error::validation(
            "/output/preset",
            format!("Unknown video preset {name:?}"),
            format!("Choose one of {:?}.", TABLE.profiles.keys()),
        )
    })
}

pub fn shot(output: &mut Output, fields: &serde_json::Value) -> Result<()> {
    if let Some(name) = &output.preset {
        let preset = profile(name)?;
        if fields.get("spp").is_none() {
            output.spp = preset.spp;
        }
        if fields.get("denoise").is_none() {
            output.denoise = preset.denoise;
        }
    }
    Ok(())
}

#[derive(clap::Args, Debug, Default)]
pub struct Video {
    #[arg(long)]
    /// Source rate from 1 to 240 fps. Defaults to shot fps. Preview plays at half this rate.
    pub fps: Option<u32>,
    #[arg(long, value_name = "N|A-B", value_parser = crate::run::parse_range)]
    /// One zero-based frame index or an inclusive range at the effective fps. Defaults to the whole shot.
    pub frames: Option<[u32; 2]>,
    /// Select draft, fast, balanced, high or final before explicit overrides.
    #[arg(long)]
    pub preset: Option<String>,
    /// Initial OIDN 3 warmup iterations, 0 through 64.
    #[arg(long)]
    pub warmup_frames: Option<u32>,
}

impl Video {
    pub fn range(&self, count: u32) -> Result<[u32; 2]> {
        let [first, last] = self.frames.unwrap_or([0, count - 1]);
        if first > last || last >= count {
            return Err(Error::validation(
                "/frames",
                format!("Expected an inclusive frame range inside 0-{}", count - 1),
                "Check the shot duration and effective fps.",
            ));
        }
        Ok([first, last])
    }

    pub fn apply(&self, output: &mut Output, options: &Overrides, preview: bool) -> Result<()> {
        if preview && (self.preset.is_some() || self.warmup_frames.is_some()) {
            return Err(Error::validation(
                "/preset",
                "Preview skips frames",
                "Use render for a complete draft.",
            ));
        }
        if let Some(name) = &self.preset {
            let preset = profile(name)?;
            output.preset = Some(name.clone());
            output.spp = preset.spp;
            output.denoise = preset.denoise;
            output.sample_sequence = None;
            output.upscale = None;
            output.temporal = crate::temporal::Config {
                cuts: std::mem::take(&mut output.temporal.cuts),
                motion_blur: if preset.denoise == Denoise::Temporal {
                    output.temporal.motion_blur
                } else {
                    Default::default()
                },
                ..Default::default()
            };
        }
        if let Some(count) = self.warmup_frames {
            output.temporal.warmup_frames = Some(count);
        }
        if (output.preset.is_some() || self.warmup_frames.is_some())
            && output.temporal.warmup_frames.is_some_and(|n| {
                n > 64 || options.denoise.unwrap_or(output.denoise) != Denoise::Oidn3Temporal
            })
        {
            return Err(Error::validation(
                "/output/temporal/warmupFrames",
                "Invalid OIDN 3 warmup",
                "Choose 0–64 with OIDN 3 Temporal or omit warmupFrames.",
            ));
        }
        Ok(())
    }
}
