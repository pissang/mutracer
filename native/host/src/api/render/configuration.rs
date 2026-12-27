use super::*;
use crate::layout::volume_light;

#[derive(Clone, Copy, PartialEq)]
pub(in crate::api) struct SamplingOverrides {
    auto_candidates: bool,
    volume_samples: u32,
}

impl Default for SamplingOverrides {
    fn default() -> Self {
        Self {
            auto_candidates: false,
            volume_samples: volume_light::DEFAULT as u32,
        }
    }
}

impl SamplingOverrides {
    pub(super) fn flags(self) -> u32 {
        // Reserve zero for SDK callers with zero-initialized settings.
        let mut flags = match self.volume_samples {
            0 => volume_light::MASK as u32,
            n => n << volume_light::SHIFT,
        };
        if self.auto_candidates {
            flags |= crate::settings::AUTO_DIRECT_LIGHT_CANDIDATES;
        }
        flags
    }
}

impl RenderSettings {
    /// Fixed output in pixels with all other settings at their defaults.
    /// Both dimensions must be positive. [Render::new] and [Render::set_settings]
    /// validate the completed settings.
    pub fn fixed(width: u32, height: u32) -> Self {
        Self {
            size: RenderSize::Fixed { width, height },
            ..Default::default()
        }
    }
}

impl Render {
    /// Selects 1, 4 or 8 direct-light candidates from the sampled lights and
    /// reselects after lighting edits. The mode persists across [`Render::set_settings`].
    /// Default false. Pass false to resume
    /// [`RenderSettings::direct_light_candidates`]. Applies at the next update or render.
    pub fn set_auto_direct_light_candidates(&self, enabled: bool) -> Result<()> {
        self.update_configuration(|_, sampling| sampling.auto_candidates = enabled)
    }
    /// Whether this render selects direct-light candidates automatically. Default false.
    pub fn auto_direct_light_candidates(&self) -> Result<bool> {
        self.with(|state, id| Ok(state.renders[&id].sampling.auto_candidates))
    }
    /// Direct fog lighting samples per camera ray, clamped to 1–4. Default 2.
    /// Pass 0 for one or two based on optical thickness. Higher counts cost more
    /// shadow rays without increasing camera samples. Applies at the next update
    /// or render. Requires Sobol or ZSobol, RGB, disabled caustics and an opaque
    /// background or an opaque, non-transmitting standard or unlit surface.
    pub fn set_volume_light_samples(&self, samples: u32) -> Result<()> {
        self.update_configuration(|_, sampling| {
            sampling.volume_samples = samples.min(volume_light::MAX as u32);
        })
    }
    /// Configured fog lighting samples (1–4, default 2), or 0 for adaptive sampling.
    pub fn volume_light_samples(&self) -> Result<u32> {
        self.with(|state, id| Ok(state.renders[&id].sampling.volume_samples))
    }
    /// Current settings. Query [Self::auto_direct_light_candidates] and
    /// [Self::volume_light_samples] separately for lighting overrides.
    pub fn settings(&self) -> Result<RenderSettings> {
        self.with(|state, id| Ok(state.renders[&id].settings.clone()))
    }
    /// Validated, then applied at the next refine or engine update.
    /// Preserves lighting overrides. Use [Self::reset_settings] to clear them.
    pub fn set_settings(&self, settings: RenderSettings) -> Result<()> {
        self.update_configuration(|current, _| *current = settings)
    }

    /// Restore [RenderSettings] defaults and reset lighting overrides on the next
    /// update or render. Preserves the denoiser and fallback. An incompatible
    /// temporal preview returns [Status::InvalidArgument] without changing settings.
    pub fn reset_settings(&self) -> Result<()> {
        self.update_configuration(|current, sampling| {
            *current = RenderSettings::default();
            *sampling = Default::default();
        })
    }

    // Keep read, validation and publication under one lock. No caller callbacks here.
    pub(in crate::api) fn update_configuration(
        &self,
        edit: impl FnOnce(&mut RenderSettings, &mut SamplingOverrides),
    ) -> Result<()> {
        self.with(|state, id| {
            let render = state.renders.get_mut(&id).unwrap();
            let mut settings = render.settings.clone();
            let mut sampling = render.sampling;
            edit(&mut settings, &mut sampling);
            settings.validate()?;
            if settings.aov_resolution == AovResolution::Display && render.denoise.custom_aovs != 0
            {
                return Err(error(
                    Status::InvalidArgument,
                    "Custom denoiser AOV inputs require aov_resolution Render",
                ));
            }
            if render.denoise.interactive.is_some()
                && (settings.max_samples != 1
                    || settings.region.is_some()
                    || settings.aov_resolution != AovResolution::Render)
            {
                return Err(error(
                    Status::InvalidArgument,
                    "Temporal preview requires one full-frame sample",
                ));
            }
            // As in the browser, only a new configured scale resets the adaptive one;
            // a new controller drops the batch not yet evaluated.
            if Adaptive::new(&settings).configured != render.adaptive.configured {
                render.adaptive = Adaptive::new(&settings);
            } else if settings.adaptive_resolution != render.settings.adaptive_resolution {
                render.adaptive.retarget(settings.adaptive_resolution);
            }
            if settings.aov_samples < render.settings.aov_samples
                || settings.aov_resolution != render.settings.aov_resolution
            {
                render.aov = None;
            }
            if (sampling != render.sampling
                || render.settings.l0(1, 0) != settings.l0(1, 0)
                || render.settings.quality() != settings.quality())
                && let Some(preview) = &mut render.denoise.interactive
            {
                preview.invalidate();
            }
            render.sampling = sampling;
            render.settings = settings;
            let mask = render.aov_mask();
            if mask == 0 {
                render.aov = None;
            }
            Ok(())
        })
    }

    /// Replaces the denoiser. `None` disables denoising (the default). A loaded
    /// OIDN device is kept while the library and backend stay the same.
    /// oidn-webgpu reuses its resources while weights, tiling and size stay the same.
    /// Entering or leaving OIDN restarts accumulation at the next update or render.
    pub fn set_denoiser(&self, options: Option<DenoiserOptions>) -> Result<()> {
        if let Some(options) = options
            .as_ref()
            .filter(|o| o.backend == DENOISE_OIDN3_TEMPORAL)
        {
            return self.set_oidn3_temporal(
                Some(crate::api::Oidn3TemporalOptions {
                    weights: options.library.clone(),
                    ..Default::default()
                }),
                options.schedule,
            );
        }
        self.set_denoiser_domain(options, DenoiseDomain::SceneLinear)
    }

    pub(super) fn set_custom_denoiser_inner(
        &self,
        filter: Option<Arc<dyn crate::api::CustomDenoiser>>,
        schedule: DenoiseSchedule,
        oidn3: Option<Box<crate::api::temporal::Oidn3>>,
    ) -> Result<()> {
        let filter = crate::api::custom_denoise::Filter(filter);
        let (requested_aovs, input_mode, reproject_edits) = filter.requirements()?;
        if requested_aovs & !127 != 0 {
            return Err(error(Status::InvalidArgument, "Unknown custom AOV mask"));
        }
        self.with(|state, id| {
            let render = state.renders.get_mut(&id).unwrap();
            if render.sequence.is_some() && (oidn3.is_none() || render.denoise.options.is_some()) {
                return Err(error(
                    Status::InvalidState,
                    "End the temporal sequence before replacing the filter",
                ));
            }
            if requested_aovs != 0 && render.settings.aov_resolution == AovResolution::Display {
                return Err(error(
                    Status::InvalidArgument,
                    "Custom denoiser AOV inputs require aov_resolution Render",
                ));
            }
            cancel_denoise(render);
            render.denoiser_revision += 1;
            if render.denoise.custom_aovs != requested_aovs || render.denoise.interactive.is_some()
            {
                render.aov = None;
            }
            render.denoise = Denoise {
                options: filter.0.as_ref().map(|_| DenoiserOptions {
                    schedule,
                    backend: if oidn3.is_some() {
                        DENOISE_OIDN3_TEMPORAL
                    } else {
                        Default::default()
                    },
                    ..Default::default()
                }),
                oidn3,
                custom: filter,
                custom_aovs: requested_aovs,
                custom_mode: input_mode,
                reproject_edits,
                ..Default::default()
            };
            Ok(())
        })
    }
}
