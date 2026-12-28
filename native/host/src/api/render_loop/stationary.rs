//! Opt-in native viewer policy. The regular SDK loop always hands off to final.
//! Count new presented OIDN frames at the settled pose, never warm-up images,
//! moving frames or a redraw of an already counted image.
use super::*;

#[derive(Default)]
pub(super) struct Stationary {
    enabled: bool,
    samples: Option<u32>,
    limit: u32,
    previous: Option<u64>,
    input: Option<(RenderSettings, [u32; 2], u64, u64)>,
}

impl Stationary {
    pub(super) fn reset(&mut self) {
        self.samples = None;
        self.previous = None;
        self.input = None;
    }
    pub(super) fn finished(&self) -> bool {
        self.samples.is_some_and(|n| n >= self.limit)
    }
    fn count(&mut self, frame: Option<u64>) {
        if let Some(samples) = &mut self.samples
            && frame.is_some()
            && self.previous != frame
        {
            self.previous = frame;
            *samples = samples.saturating_add(1);
        }
    }
}

impl RenderLoop {
    #[cfg(any(feature = "viewer-support", test))]
    #[doc(hidden)]
    pub fn set_keep_temporal_preview(&mut self, enabled: bool) {
        if self.stationary.enabled != enabled {
            self.stationary.enabled = enabled;
            self.stationary.reset();
            self.finished_image = None;
            self.cancel_refill();
        }
    }

    #[cfg(any(feature = "viewer-support", test))]
    #[doc(hidden)]
    pub fn stationary_preview_samples(&self) -> Option<u32> {
        self.stationary.samples
    }

    pub(super) fn choose_render(
        &mut self,
        selected: Selection,
        changed: bool,
    ) -> Result<Selection> {
        let changing = self.policy.changing;
        if !self.stationary.enabled {
            return Ok(selected);
        }
        let Some((preview, input)) = self
            .preview
            .as_ref()
            .filter(|_| {
                !changing
                    && selected == Selection::Final
                    && self.display.settings().channel == super::super::Channel::Final
            })
            .and_then(|p| Some((p, p.stationary_input()?)))
        else {
            self.stationary.reset();
            return Ok(selected);
        };
        // A resize, cut or render-setting edit need not change the engine's
        // camera/scene revision. A change to the final limit alone may resume.
        if changed || self.stationary.input.as_ref() != Some(&input) {
            self.stationary.reset();
            self.stationary.input = Some(input);
        }
        self.stationary.limit = self.final_render.settings()?.max_samples;
        self.stationary.samples.get_or_insert(0);
        if !self.stationary.finished() {
            preview.advance_temporal_sample()?;
        }
        Ok(Selection::Preview)
    }

    pub(super) fn preview_presented(&mut self, id: u64) {
        if self.stationary.samples.is_some()
            && let Some(preview) = &self.preview
            && preview.id() == id
        {
            self.stationary.count(preview.temporal_frame_id());
        }
    }

    pub(super) fn finished_render(&self) -> &Render {
        if self.stationary.finished() {
            self.preview.as_deref().unwrap()
        } else {
            &self.final_render
        }
    }

    pub(super) fn finish_tick(&mut self, status: RenderLoopStatus) -> Result<RenderLoopStatus> {
        if status == RenderLoopStatus::Previewing && self.stationary.finished() {
            self.finished_image = Some(image_state(self.finished_render(), &self.display)?);
            return Ok(self.set_status(RenderLoopStatus::Finished));
        }
        Ok(self.set_status(status))
    }

    pub(super) fn idle_image(&self) -> bool {
        self.status() == RenderLoopStatus::Finished
            && (self.stationary.finished() || self.final_render.display_finished())
            && !self.policy.changing
            && self.preview_frame_owner.is_none()
            && self.motion.is_none_or(|m| m.phase == MotionPhase::Settled)
            && !self.engine.inputs_pending()
            && !self.syncs_active()
            && !self.display.passes_pending()
            && image_state(self.finished_render(), &self.display).ok() == self.finished_image
    }
}
