//! Report intervals at presentation, and GPU results when the maps complete.
use super::*;
use mutracer_native::scene_api::viewer_support::{Capture, Pending, Times};
use std::collections::VecDeque;

#[derive(Default)]
pub(crate) struct Timing {
    pub enabled: bool,
    pub temporal: bool,
    pub preview_revision: Option<String>,
    last: Option<(&'static str, Instant)>,
    temporal_frame: Option<u64>,
    capture: Option<Capture>,
    free: Vec<Capture>,
    pending: VecDeque<(Frame, Pending)>,
    trace: [Trace; 2],
}

#[derive(Default)]
struct Trace {
    samples: u32,
    initialized: bool,
    elapsed: f64,
    missing: bool,
}

impl Trace {
    fn observe(&mut self, samples: u32, sample_ms: Option<f64>) {
        if samples < self.samples {
            *self = Self::default();
        }
        if samples > self.samples {
            if let Some(ms) = sample_ms {
                self.elapsed += ms * f64::from(samples - self.samples);
            } else {
                self.missing = true;
            }
        }
        self.samples = samples;
        self.initialized = true;
    }
}

struct Frame {
    source: &'static str,
    sample: Option<f64>,
    trace: Option<f64>,
}

impl Frame {
    fn message(&self, times: Option<Times>) -> Value {
        let mut data = json!({"source": self.source});
        if let Some(ms) = self.sample {
            data["traceSampleMs"] = json!(ms);
        }
        if let Some(t) = times
            && let Some(trace) = self.trace.or_else(|| (t.trace > 0.).then_some(t.trace))
        {
            if self.sample.is_none() && t.trace > 0. {
                data["traceSampleMs"] = json!(t.trace);
            }
            data["gpu"] = json!({
                "totalMs": trace + t.temporal + t.denoise + t.present + t.auxiliary,
                "pathTraceMs": trace, "temporalMs": t.temporal,
                "denoiseMs": t.denoise, "presentMs": t.present
            });
        }
        data
    }
}

impl Timing {
    pub fn reset(&mut self) {
        self.last = None;
        self.temporal_frame = None;
        self.capture = None;
        self.trace = Default::default();
    }

    pub fn pending(&self) -> bool {
        !self.pending.is_empty()
    }

    pub fn run<T>(
        &mut self,
        gpu: &gpu::Gpu,
        loop_: &mut api::RenderLoop,
        run: impl FnOnce(&mut api::RenderLoop) -> T,
    ) -> T {
        if !self.enabled {
            return run(loop_);
        }
        // Expanding Debug during convergence must not charge past samples
        // to the first measured frame.
        if !self.trace[0].initialized {
            self.trace[0].samples = loop_.final_render().samples();
        }
        if self.capture.is_none() && self.pending.len() < 3 {
            self.capture = self.free.pop().or_else(|| Capture::new(&gpu.device));
        }
        let result = match &mut self.capture {
            Some(capture) => capture.during(|| run(loop_)),
            None => run(loop_),
        };
        for (i, render) in [Some(loop_.final_render()), loop_.preview()]
            .into_iter()
            .enumerate()
        {
            if let Some(r) = render {
                self.trace[i].observe(r.samples(), r.gpu_sample_time_ms());
            }
        }
        result
    }

    fn presented(
        &mut self,
        gpu: &gpu::Gpu,
        loop_: &api::RenderLoop,
    ) -> Option<(Value, Option<Value>)> {
        let render = loop_.presented_render()?;
        let preview = loop_.preview().is_some_and(|p| Arc::ptr_eq(p, render));
        let frame = if preview && self.temporal {
            render.viewer_temporal_frame()
        } else {
            None
        };
        // A held pointer can present the same image repeatedly. These intervals
        // do not measure temporal rendering cost or predict the next resolution.
        if frame.is_some() && self.temporal_frame == frame {
            self.last = None;
            self.capture = None;
            return None;
        }
        self.temporal_frame = frame;
        let source = if !preview {
            "final"
        } else if frame.is_some() {
            "temporal"
        } else {
            "preview"
        };
        let now = Instant::now();
        let mut event = json!({"source": source});
        if preview && let Some(revision) = &self.preview_revision {
            event["previewRevision"] = json!(revision);
        }
        if let Some((previous, time)) = self.last.replace((source, now)) {
            if source == previous {
                event["intervalMs"] = json!((now - time).as_secs_f64() * 1000.);
            }
        }
        if !self.enabled {
            return Some((event, None));
        }
        let trace = &mut self.trace[usize::from(preview)];
        let sample = render.gpu_sample_time_ms();
        let frame = Frame {
            source,
            sample,
            trace: if preview {
                sample
            } else {
                (!trace.missing).then_some(trace.elapsed)
            },
        };
        trace.elapsed = 0.;
        trace.missing = false;
        let pending = self
            .capture
            .take()
            .and_then(|c| c.resolve(&gpu.device, &gpu.queue));
        let immediate = if let Some(pending) = pending {
            self.pending.push_back((frame, pending));
            None
        } else {
            Some(frame.message(None))
        };
        Some((event, immediate))
    }
}

impl Host {
    pub(crate) fn publish_timing(&mut self, presented: bool) -> Result<()> {
        if self.timing.pending() {
            let _ = self.gpu.device.poll(wgpu::PollType::Poll);
            while let Some((frame, pending)) = self.timing.pending.front() {
                let Some(times) = pending.read() else {
                    break;
                };
                self.event("timing", frame.message(times.ok()))?;
                let (_, done) = self.timing.pending.pop_front().unwrap();
                self.timing.free.push(done.recycle());
            }
        }
        if presented
            && let Some(loop_) = self.render_loop.as_ref()
            && let Some((event, timing)) = self.timing.presented(&self.gpu, loop_)
        {
            self.event("frame", event)?;
            if let Some(timing) = timing {
                self.event("timing", timing)?;
            }
        }
        if self.paused
            || self.export.is_some()
            || !self
                .render_loop
                .as_ref()
                .is_some_and(api::RenderLoop::needs_tick)
        {
            self.timing.reset();
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn viewport_trace_replaces_missing_ordinary_sample() {
        let frame = Frame {
            source: "temporal",
            sample: None,
            trace: None,
        };
        let message = frame.message(Some(Times {
            trace: 2.5,
            temporal: 1.,
            denoise: 4.,
            present: 0.5,
            ..Default::default()
        }));
        assert_eq!(message["traceSampleMs"], 2.5);
        assert_eq!(message["gpu"]["pathTraceMs"], 2.5);
        assert_eq!(message["gpu"]["totalMs"], 8.);
    }

    #[test]
    fn total_counts_only_new_samples_and_gpu_passes() {
        let mut trace = Trace::default();
        trace.observe(2, Some(3.));
        trace.observe(2, Some(3.));
        trace.observe(5, Some(2.));
        let frame = Frame {
            source: "final",
            sample: Some(2.),
            trace: Some(trace.elapsed),
        };
        let message = frame.message(Some(Times {
            present: 1.,
            ..Default::default()
        }));
        assert_eq!(message["traceSampleMs"], 2.);
        assert_eq!(message["gpu"]["totalMs"], 13.);
        assert!(frame.message(None).get("gpu").is_none());
        trace.observe(1, None);
        assert!(trace.missing);
        assert_eq!(trace.elapsed, 0.);
    }
}
