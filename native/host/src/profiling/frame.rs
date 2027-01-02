//! Export timings follow the frame through asynchronous PNG completion.
//! Only the submitting thread contributes to its explicit CPU waits.
use std::{
    cell::Cell,
    time::{Duration, Instant},
};

#[derive(Default, Clone, Copy)]
struct Stats {
    waiting: bool,
    completion: Duration,
    scene: Duration,
    aot: Duration,
    filter: Duration,
    sampling_ms: f64,
    sampling_batches: u32,
    missing_sampling: bool,
    merged_aov: bool,
}

thread_local! {
    static CURRENT: Cell<Option<Stats>> = const { Cell::new(None) };
}

pub(crate) fn sampling(measured: Option<f64>, merged_aov: bool) {
    if let Some(mut stats) = CURRENT.get() {
        stats.sampling_batches += 1;
        stats.sampling_ms += measured.unwrap_or_default();
        stats.missing_sampling |= measured.is_none();
        stats.merged_aov |= merged_aov;
        CURRENT.set(Some(stats));
    }
}

pub(crate) enum Reason {
    Completion,
    Scene,
    Aot,
    Filter,
}

pub(crate) struct Wait(Instant, Reason);

pub(crate) fn wait() -> Option<Wait> {
    waiting(Reason::Completion)
}

pub(crate) fn waiting(reason: Reason) -> Option<Wait> {
    let mut stats = CURRENT.get()?;
    if stats.waiting {
        return None;
    }
    stats.waiting = true;
    CURRENT.set(Some(stats));
    Some(Wait(Instant::now(), reason))
}

impl Drop for Wait {
    fn drop(&mut self) {
        if let Some(mut stats) = CURRENT.get() {
            let counter = match self.1 {
                Reason::Completion => &mut stats.completion,
                Reason::Scene => &mut stats.scene,
                Reason::Aot => &mut stats.aot,
                Reason::Filter => &mut stats.filter,
            };
            *counter += self.0.elapsed();
            stats.waiting = false;
            CURRENT.set(Some(stats));
        }
    }
}

pub(crate) fn sleep(reason: Reason, duration: Duration) {
    let _wait = waiting(reason);
    std::thread::sleep(duration);
}

#[cfg(test)]
pub(crate) use export::capture_frame;

#[cfg(feature = "viewer-support")]
pub use export::{PendingFrame, profile_frame};

#[cfg(any(test, feature = "viewer-support"))]
mod export {
    use super::*;
    use crate::profiling::viewer::{Capture, Pending, Times};
    use serde_json::{Value, json};

    struct Scope(Option<Stats>);
    impl Drop for Scope {
        fn drop(&mut self) {
            CURRENT.set(self.0);
        }
    }

    /// Wrap one synchronous export submission when GPU timestamps are enabled.
    /// Read its results after the associated output job, even if later frames
    /// have already started. Never drain unrelated work on the device.
    #[cfg(feature = "viewer-support")]
    pub fn profile_frame<T, E>(
        engine: &crate::api::Engine,
        run: impl FnOnce() -> Result<T, E>,
    ) -> Result<(T, Option<PendingFrame>), E> {
        if !crate::profiling::gpu_enabled() {
            return Ok((run()?, None));
        }
        let (result, profile) = capture_frame(engine, run)?;
        Ok((result, Some(profile)))
    }

    pub(crate) fn capture_frame<T, E>(
        engine: &crate::api::Engine,
        run: impl FnOnce() -> Result<T, E>,
    ) -> Result<(T, PendingFrame), E> {
        let gpu = crate::api::profile_device(engine);
        let mut capture = Capture::for_export(&gpu.device);
        let scope = Scope(CURRENT.replace(Some(Stats::default())));
        let result = match &mut capture {
            Some(capture) => capture.during(run),
            None => run(),
        }?;
        let stats = CURRENT.get().unwrap();
        drop(scope);
        let passes = capture.as_ref().map(Capture::passes);
        let pending = capture.and_then(|capture| {
            capture.submit(&gpu.device, &gpu.queue, |cmd| {
                gpu.queue.submit([cmd]);
            })
        });
        Ok((
            result,
            PendingFrame {
                device: gpu.device.clone(),
                stats,
                pending,
                passes,
            },
        ))
    }

    /// GPU query readback owned by a single output frame.
    pub struct PendingFrame {
        device: wgpu::Device,
        stats: Stats,
        pending: Option<Pending>,
        passes: Option<usize>,
    }

    impl PendingFrame {
        fn collect(&self, started: Instant) -> Result<Times, &'static str> {
            let Some(pending) = &self.pending else {
                // A plain convergence can consist entirely of separately
                // timed sampling batches, without a display pass.
                if self.passes == Some(0) && self.stats.sampling_batches > 0 {
                    return Ok(Times::default());
                }
                return Err(match self.passes {
                    None => "unsupported",
                    Some(0) => "noPasses",
                    Some(_) => "queryLimit",
                });
            };
            if let Some(result) = pending.read() {
                return result.map_err(|_| "invalidTimestamps");
            }
            loop {
                if started.elapsed() >= Duration::from_secs(2) {
                    return Err("timeout");
                }
                self.device
                    .poll(wgpu::PollType::Poll)
                    .map_err(|_| "pollError")?;
                if let Some(result) = pending.read() {
                    return result.map_err(|_| "invalidTimestamps");
                }
                std::thread::sleep(Duration::from_millis(1));
            }
        }

        /// Milliseconds for recorded GPU stages and explicit CPU waits. Missing
        /// timestamps stay null so failures cannot look like instantaneous work.
        pub fn finish(self) -> Value {
            let start = Instant::now();
            let times = self.collect(start);
            let wait = start.elapsed();
            let trace = times
                .as_ref()
                .ok()
                .map(|t| t.trace + self.stats.sampling_ms)
                .filter(|v| !self.stats.missing_sampling && *v > 0.);
            let status = match &times {
                Err(reason) => *reason,
                Ok(_) if trace.is_none() => "missingRender",
                Ok(_) => "ok",
            };
            let times = times.ok();
            let stats = self.stats;
            let ms = |d: Duration| d.as_secs_f64() * 1000.;
            json!({
                "status": status, "passes": self.passes, "samplingBatches": stats.sampling_batches,
                "gpuRenderMs": trace, "aovMerged": self.stats.merged_aov,
                "gpuAovMs": times.as_ref().map(|t| t.auxiliary),
                "gpuDenoiseMs": times.as_ref().map(|t| t.denoise),
                "gpuTemporalMs": times.as_ref().map(|t| t.temporal),
                "gpuDisplayMs": times.as_ref().map(|t| t.present),
                "cpuWaitMs": ms(stats.completion + stats.filter + stats.scene + stats.aot),
                "cpuWait": {
                    "completionMs": ms(stats.completion),
                    "filterMs": ms(stats.filter),
                    "sceneMs": ms(stats.scene),
                    "aotMs": ms(stats.aot),
                },
                "profileWaitMs": ms(wait),
            })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn waits_are_exclusive_scoped_and_thread_local() {
        assert!(wait().is_none());
        CURRENT.set(Some(Stats::default()));
        let outer = waiting(Reason::Scene).unwrap();
        assert!(wait().is_none());
        std::thread::spawn(|| assert!(wait().is_none()))
            .join()
            .unwrap();
        drop(outer);
        let stats = CURRENT.take().unwrap();
        assert!(!stats.waiting);
        assert_eq!(stats.completion, Duration::ZERO);
        assert!(stats.scene > Duration::ZERO);
        assert!(wait().is_none());
    }
}
