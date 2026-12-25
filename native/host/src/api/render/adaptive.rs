use super::{AdaptiveFrame, AdaptiveResolution, RenderSettings, RenderSize};

/// Browser adaptive-resolution state of one render.
pub(super) struct Adaptive {
    /// Current scale; the image uses min(scale, the configured scale).
    pub(super) scale: f64,
    /// The configured scale it was reset to.
    pub(super) configured: f64,
    times: [f64; 5],
    count: usize,
    display: [u32; 2],
    /// Last observed batch, extended through inference completion before use.
    pub(super) frame: Option<AdaptiveFrame>,
}
impl Adaptive {
    pub(super) fn new(settings: &RenderSettings) -> Self {
        let configured = match settings.size {
            RenderSize::Scale(scale) => scale,
            RenderSize::Fixed { .. } => 1.,
        };
        Self {
            scale: configured,
            configured,
            times: [0.; 5],
            count: 0,
            display: [0; 2],
            frame: None,
        }
    }

    pub(super) fn retarget(&mut self, options: Option<AdaptiveResolution>) {
        self.frame = None;
        self.count = 0;
        if let Some(options) = options {
            self.scale = self.scale.max(options.min_scale);
        }
    }

    // Match the Web scale-based preview. Preserve history through camera
    // commits, but never combine timings for different raster sizes.
    pub(super) fn record(
        &mut self,
        frame: AdaptiveFrame,
        options: AdaptiveResolution,
        max: f64,
        display: [u32; 2],
    ) {
        if frame.scale != self.scale || !frame.elapsed_ms.is_finite() || frame.elapsed_ms <= 0. {
            return;
        }
        if self.display != display {
            self.display = display;
            self.count = 0;
        }
        self.times.rotate_right(1);
        self.times[0] = frame.elapsed_ms;
        self.count = (self.count + 1).min(self.times.len());
        let mut recent = self.times;
        let sorted = &mut recent[..self.count];
        sorted.sort_unstable_by(f64::total_cmp);
        let next = next_preview_scale(
            frame.scale,
            sorted[sorted.len() / 2],
            options.target_frame_ms,
            max,
            self.scale,
            options.min_scale,
        );
        if next == self.scale || (next > self.scale && sorted.len() < 4) {
            return;
        }
        self.scale = next.min(self.scale * 1.25);
        self.count = 0;
    }
}
/// Browser `nextPreviewScale`: the scale whose frame time would meet the target,
/// rounded to 1/16 (1/128 below 0.25), kept unless it differs by at least 15%.
pub(in crate::api) fn next_preview_scale(
    measured_scale: f64,
    frame_ms: f64,
    target_ms: f64,
    max_scale: f64,
    current_scale: f64,
    min_scale: f64,
) -> f64 {
    let raw = measured_scale * (target_ms / frame_ms.max(0.1)).sqrt();
    let steps = if raw < 0.25 { 128. } else { 16. };
    let next = ((raw * steps).round() / steps)
        .max(min_scale)
        .min(min_scale.max(max_scale));
    if (next / current_scale).ln().abs() >= 1.15f64.ln() {
        next
    } else {
        current_scale
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Instant;

    #[test]
    fn settled_preview_filters_stalls_and_relearns_after_resize_or_retarget() {
        let mut state = Adaptive::new(&RenderSettings::default());
        let mut options = AdaptiveResolution {
            target_frame_ms: 20.,
            min_scale: 0.125,
        };
        let record = |state: &mut Adaptive, elapsed_ms, options, display| {
            state.record(
                AdaptiveFrame {
                    started: Instant::now(),
                    elapsed_ms,
                    scale: state.scale,
                },
                options,
                1.,
                display,
            );
            state.scale
        };
        let size = [800, 600];
        for ms in [
            20., 20., 20., 20., 20., 400., 20., 20., 20., 20., 20., 80., 80.,
        ] {
            assert_eq!(record(&mut state, ms, options, size), 1.);
        }
        assert_eq!(record(&mut state, 80., options, size), 0.5);
        for _ in 0..3 {
            assert_eq!(record(&mut state, 5., options, size), 0.5);
        }
        assert_eq!(record(&mut state, 5., options, size), 0.625);
        for _ in 0..5 {
            record(&mut state, 20., options, size);
        }
        assert!(record(&mut state, 80., options, [1600, 1200]) < 0.5);
        options.min_scale = 0.75;
        state.retarget(Some(options));
        assert_eq!(state.scale, 0.75);
    }
}
