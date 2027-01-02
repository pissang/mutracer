use serde::Deserialize;

#[derive(
    Clone, Copy, Debug, Default, Deserialize, serde::Serialize, clap::ValueEnum, PartialEq, Eq,
)]
#[serde(rename_all = "camelCase")]
pub enum Denoise {
    #[default]
    Oidn,
    #[value(name = "cleanAuxLarge", alias = "clean-aux-large")]
    CleanAuxLarge,
    Temporal,
    #[value(name = "oidn3-temporal")]
    Oidn3Temporal,
    None,
}
