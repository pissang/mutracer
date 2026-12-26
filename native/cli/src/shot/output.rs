use super::{Denoise, Display, Seed, Tracer};
use crate::render_settings::{RenderOptions, SampleSequence};
use serde::Deserialize;

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Output {
    pub preset: Option<String>,
    pub duration: f64,
    #[serde(default = "default_size")]
    pub size: [u32; 2],
    #[serde(default = "default_fps")]
    pub fps: u32,
    #[serde(default = "default_spp")]
    pub spp: u32,
    #[serde(default)]
    pub upscale: Option<f32>,
    #[serde(default)]
    pub seed: Seed,
    #[serde(default = "default_seed")]
    pub seed_value: u32,
    #[serde(default)]
    pub sample_sequence_offset: u32,
    #[serde(default)]
    pub sample_sequence: Option<SampleSequence>,
    #[serde(default)]
    pub render: RenderOptions,
    #[serde(default)]
    pub denoise: Denoise,
    #[serde(default)]
    pub temporal: crate::temporal::Config,
    #[serde(default)]
    pub tracer: Tracer,
    #[serde(default)]
    pub display: Display,
}

fn default_size() -> [u32; 2] {
    [1280, 720]
}
fn default_fps() -> u32 {
    24
}
fn default_spp() -> u32 {
    32
}
fn default_seed() -> u32 {
    12345
}
