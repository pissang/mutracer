//! Handoff from the temporal preview to the final render, matching the web
//! viewer and the `temporalHandoff` rows of `tests/fixtures/display-schedule.json`.
//! The last filtered temporal image stays on the display while the final render
//! starts, until the final image is ready to replace it.
use super::{Channel, Render, RenderStatus};
use std::time::{Duration, Instant};

/// Final rendering time after which a complete multi-sample image may replace
/// the temporal preview.
pub(super) const HANDOFF_DEADLINE: Duration = Duration::from_millis(350);
/// Raw samples that replace the temporal preview when nothing waits for denoising.
pub(super) const HANDOFF_RAW_SAMPLES: u32 = 4;

/// What the final render offers for the handoff decision.
#[derive(Clone, Copy, Debug, Default)]
pub(super) struct HandoffInput {
    /// The render has a complete, presentable image.
    pub(super) complete: bool,
    pub(super) samples: u32,
    pub(super) max_samples: u32,
    /// A filter replaces the raw samples: a progressive denoiser, or one that
    /// runs after the single configured sample.
    pub(super) wait_for_denoise: bool,
    /// A filtered image is available.
    pub(super) filtered: bool,
    /// The render reached its terminal state.
    pub(super) finished: bool,
}
impl HandoffInput {
    /// Whether the final image may replace the temporal preview. A single raw
    /// sample stays off the display even after the deadline while a filter is due.
    pub(super) fn ready(&self, expired: bool) -> bool {
        self.complete
            && (self.filtered
                || (!self.wait_for_denoise
                    && self.samples >= self.max_samples.min(HANDOFF_RAW_SAMPLES))
                || (expired && (self.samples >= 2 || self.finished)))
    }
}

/// Handoff state of a [`super::RenderLoop`].
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(super) enum TemporalHandoff {
    /// No temporal image to hold.
    #[default]
    Idle,
    /// A filtered temporal preview is on the display.
    Preview,
    /// The final render is selected; hold the preview until it is ready.
    Waiting { deadline: Instant },
}
/// The preview's temporal image on the final channel: `Some(filtered)` while
/// temporal preview is active.
fn temporal_image(preview: Option<&Render>, channel: Channel) -> Option<bool> {
    if channel != Channel::Final {
        return None;
    }
    preview?.temporal_preview_image()
}
impl TemporalHandoff {
    /// State after presenting the render `shown`.
    pub(super) fn presented(preview: Option<&Render>, shown: u64, channel: Channel) -> Self {
        if preview.is_some_and(|p| p.id() == shown)
            && temporal_image(preview, channel) == Some(true)
        {
            Self::Preview
        } else {
            Self::Idle
        }
    }
    /// Advances once the tick has selected its render.
    pub(super) fn select(
        &mut self,
        preview: Option<&Render>,
        channel: Channel,
        final_selected: bool,
        now: Instant,
    ) {
        *self = match *self {
            Self::Idle => Self::Idle,
            _ if temporal_image(preview, channel).is_none() => Self::Idle,
            _ if !final_selected => Self::Preview,
            Self::Preview => Self::Waiting {
                deadline: now + HANDOFF_DEADLINE,
            },
            waiting => waiting,
        };
    }
    /// Whether the display keeps the temporal preview instead of `final_render`
    /// after a refine that returned `status`. A failed refine ends the handoff so
    /// that the next presentation shows the error state.
    pub(super) fn hold(
        &mut self,
        final_render: &Render,
        status: RenderStatus,
        now: Instant,
    ) -> bool {
        let hold = matches!(*self, Self::Waiting { deadline }
            if !final_render.temporal_handoff_input().ready(now >= deadline));
        if status == RenderStatus::Error {
            *self = Self::Idle;
        }
        hold
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn display_schedule() -> serde_json::Value {
        serde_json::from_str(include_str!(
            "../../../../tests/fixtures/display-schedule.json"
        ))
        .unwrap()
    }

    #[test]
    fn temporal_handoff_constants_match_display_schedule_contract() {
        let contract = &display_schedule()["temporalContract"];
        assert_eq!(
            HANDOFF_DEADLINE,
            Duration::from_millis(contract["handoffDeadlineMs"].as_u64().unwrap())
        );
        assert_eq!(
            u64::from(HANDOFF_RAW_SAMPLES),
            contract["handoffRawSamples"].as_u64().unwrap()
        );
    }

    #[test]
    fn temporal_handoff_matches_display_schedule() {
        for row in display_schedule()["temporalHandoff"].as_array().unwrap() {
            let max_samples = row["maxSamples"].as_u64().unwrap() as u32;
            let mut input = HandoffInput {
                complete: true,
                samples: 1,
                max_samples,
                wait_for_denoise: row["denoise"].as_bool().unwrap_or(true)
                    && (row["filter"] == true || max_samples == 1),
                filtered: false,
                finished: false,
            };
            let mut expired = false;
            let mut presented = Vec::new();
            for event in row["events"].as_array().unwrap() {
                match event.as_str().unwrap() {
                    "raw" | "preview" => {}
                    "filtered" => input.filtered = true,
                    "two" => input.samples = 2,
                    "three" => input.samples = 3,
                    "four" => input.samples = 4,
                    "timeout" => expired = true,
                    "finished" => input.finished = true,
                    "staleTimeout" => {
                        expired = true;
                        input.complete = false;
                    }
                    "complete" => input.complete = true,
                    _ => panic!("Unknown temporal handoff event: {event}"),
                }
                presented.push(event != "preview" && input.ready(expired));
            }
            assert_eq!(
                serde_json::json!(presented),
                row["presented"],
                "{}",
                row["name"]
            );
        }
    }
}
