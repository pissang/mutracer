use super::*;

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
        self.update_configuration(|_, auto| *auto = enabled)
    }
    /// Whether this render selects direct-light candidates automatically. Default false.
    pub fn auto_direct_light_candidates(&self) -> Result<bool> {
        self.with(|state, id| Ok(state.renders[&id].auto_direct_light_candidates))
    }
    /// Current settings. Query [Self::auto_direct_light_candidates] separately for the light selection mode.
    pub fn settings(&self) -> Result<RenderSettings> {
        self.with(|state, id| Ok(state.renders[&id].settings.clone()))
    }
    /// Validated, then applied at the next refine or engine update.
    /// Preserves automatic light selection. Use [Self::reset_settings] to clear it.
    pub fn set_settings(&self, settings: RenderSettings) -> Result<()> {
        self.update_configuration(|current, _| *current = settings)
    }

    /// Restore all [RenderSettings] defaults and fixed light selection on the next
    /// update or render. Preserves the denoiser and fallback. An incompatible
    /// temporal preview returns [Status::InvalidArgument] without changing settings.
    pub fn reset_settings(&self) -> Result<()> {
        self.update_configuration(|current, auto| {
            *current = RenderSettings::default();
            *auto = false;
        })
    }

    // Keep read, validation and publication under one lock. No caller callbacks here.
    pub(in crate::api) fn update_configuration(
        &self,
        edit: impl FnOnce(&mut RenderSettings, &mut bool),
    ) -> Result<()> {
        self.with(|state, id| {
            let render = state.renders.get_mut(&id).unwrap();
            let mut settings = render.settings.clone();
            let mut auto = render.auto_direct_light_candidates;
            edit(&mut settings, &mut auto);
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
                render.adaptive.frame = None;
                render.adaptive.fast_frames = 0;
            }
            if settings.aov_samples < render.settings.aov_samples
                || settings.aov_resolution != render.settings.aov_resolution
            {
                render.aov = None;
            }
            if (auto != render.auto_direct_light_candidates
                || render.settings.l0(1, 0) != settings.l0(1, 0)
                || render.settings.quality() != settings.quality()
                || render.settings.radiance_cache_samples != settings.radiance_cache_samples)
                && let Some(preview) = &mut render.denoise.interactive
            {
                preview.invalidate();
            }
            render.auto_direct_light_candidates = auto;
            render.settings = settings;
            let mask = render.aov_mask();
            if mask == 0 {
                render.aov = None;
            }
            Ok(())
        })
    }
}
