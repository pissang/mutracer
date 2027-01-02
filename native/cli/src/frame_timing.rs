//! Native stage timings reported with each rendered frame.
use crate::{
    error::{Error, Result},
    run::{Format, Renderer, Settings},
    shot::Denoise,
};
use mutracer_native::api::{self, PngCompression, PngEncoding};
use mutracer_native::scene_api::viewer_support::{PendingFrame, profile_frame};
use serde_json::{Value, json};
use std::time::Instant;

// Metal readback retires before the OIDN 3 job returns. Keep CPU encoding bounded.
#[cfg(target_os = "macos")]
pub(crate) const MAX_PENDING_PNG_FRAMES: usize = 2;
#[cfg(not(target_os = "macos"))]
pub(crate) const MAX_PENDING_PNG_FRAMES: usize = 3;

fn ms(since: Instant) -> f64 {
    since.elapsed().as_secs_f64() * 1000.
}

pub enum Capture {
    Ready(Vec<u8>, Value),
    Encoding(TimedPng, Value),
}

pub struct TimedPng {
    job: PngEncoding,
    profile: Option<PendingFrame>,
}

impl From<PngEncoding> for TimedPng {
    fn from(job: PngEncoding) -> Self {
        Self { job, profile: None }
    }
}

impl TimedPng {
    pub fn is_finished(&self) -> bool {
        self.job.is_finished()
    }

    pub fn finish(self, timing: &mut Value) -> Result<Vec<u8>> {
        let start = Instant::now();
        let result = self.job.wait_with_timing().map_err(crate::temporal::gpu)?;
        let join_ms = ms(start);
        timing["gpuWaitMs"] = json!(result.gpu_wait_ms);
        timing["encodeMs"] = json!(result.encode_ms);
        if let Some(profile) = self.profile {
            timing["profile"] = profile.finish();
            timing["profile"]["pngJoinMs"] = json!(join_ms);
        }
        Ok(result.bytes)
    }
}

impl Renderer {
    fn frame_permit(&self) -> Result<Option<std::fs::File>> {
        if self.oidn3.is_some() {
            // OIDN 3 owns admission from the first input through flush.
            Ok(None)
        } else {
            crate::run::gpu_permit()
        }
    }

    pub fn converge(&mut self, settings: Settings, frame: u32) -> Result<()> {
        self.converge_with_tiles(settings, frame, None)
    }
    pub fn converge_with_tiles(
        &mut self,
        settings: Settings,
        frame: u32,
        tiles: Option<Vec<u32>>,
    ) -> Result<()> {
        let converge = self.convergence_options(settings, frame)?;
        let _permit = self.frame_permit()?;
        match (&mut self.oidn3, tiles) {
            (Some(sequence), None) => {
                crate::temporal::watched_gpu("OIDN 3 input", || sequence.render_frame(converge))?;
            }
            (Some(_), Some(_)) => return Err(Error::gpu("OIDN 3 does not support sample tiles")),
            (None, Some(tiles)) => {
                self.render
                    .experimental_converge_tiles(converge, tiles)
                    .map_err(crate::temporal::gpu)?;
            }
            (None, None) => {
                self.render
                    .converge(converge)
                    .map_err(crate::temporal::gpu)?;
            }
        }
        self.converged(settings)
    }

    fn convergence_options(&self, settings: Settings, frame: u32) -> Result<api::ConvergeOptions> {
        let mut options = self
            .render
            .settings()
            .map_err(|e| Error::gpu(e.to_string()))?;
        let seed = settings.seed(frame);
        if options.seed != seed {
            options.seed = seed;
            self.render
                .set_settings(options)
                .map_err(|e| Error::gpu(e.to_string()))?;
        }
        let mut converge = api::ConvergeOptions::new(settings.spp);
        converge.sample_sequence_offset =
            crate::temporal::oidn3_sample_offset(settings, frame, self.oidn3.as_ref())?;
        converge.on_progress = self.tracker.as_ref().map(|t| t.begin(frame));
        Ok(converge)
    }

    fn converged(&self, settings: Settings) -> Result<()> {
        if let Some(tracker) = &self.tracker {
            tracker.converged(&self.render, &settings);
        }
        if matches!(
            settings.denoise,
            Denoise::Oidn | Denoise::CleanAuxLarge | Denoise::Oidn3Temporal
        ) {
            match self.render.denoise_report() {
                Some(report) if report.samples == settings.spp && report.error.is_none() => {}
                Some(report) => {
                    return Err(Error::gpu(report.error.unwrap_or_else(|| {
                        "OIDN did not finish the requested samples".into()
                    })));
                }
                None => return Err(Error::gpu("OIDN did not return a result")),
            }
        }
        Ok(())
    }

    pub fn render_png_frame(
        &mut self,
        settings: Settings,
        frame: u32,
        compression: PngCompression,
    ) -> Result<TimedPng> {
        self.profile_png(|renderer| renderer.submit_png(settings, frame, compression))
    }

    pub fn profile_png(
        &mut self,
        submit: impl FnOnce(&mut Self) -> Result<PngEncoding>,
    ) -> Result<TimedPng> {
        let (job, profile) = profile_frame(&self.engine.clone(), || submit(self))?;
        Ok(TimedPng { job, profile })
    }

    fn submit_png(
        &mut self,
        settings: Settings,
        frame: u32,
        compression: PngCompression,
    ) -> Result<PngEncoding> {
        let options = self.convergence_options(settings, frame)?;
        let _permit = self.frame_permit()?;
        let job = match &mut self.oidn3 {
            Some(sequence) => crate::temporal::watched_gpu("OIDN 3 input", || {
                sequence.render_frame_png(options, compression)
            })?,
            None => {
                self.render
                    .converge(options)
                    .map_err(crate::temporal::gpu)?;
                #[cfg(target_os = "macos")]
                {
                    let (w, h, rgba) = self
                        .engine
                        .display()
                        .read_rgba8(&self.render)
                        .map_err(crate::temporal::gpu)?;
                    PngEncoding::from_rgba8(w, h, rgba, compression)
                        .map_err(crate::temporal::gpu)?
                }
                #[cfg(not(target_os = "macos"))]
                self.engine
                    .display()
                    .encode_png_async(&self.render, compression)
                    .map_err(crate::temporal::gpu)?
            }
        };
        self.converged(settings)?;
        Ok(job)
    }

    /// Converges and encodes one frame. `convergeMs` covers target preparation,
    /// tracing and denoising; `encodeMs` the readback and image encoding.
    pub fn timed_capture(
        &mut self,
        settings: Settings,
        frame: u32,
        prepare_ms: f64,
        compression: Option<PngCompression>,
    ) -> Result<Capture> {
        let started = Instant::now();
        if let Some(compression) = compression.filter(|_| settings.format == Format::Png) {
            let job = self.render_png_frame(settings, frame, compression)?;
            let timing = json!({"prepareMs":prepare_ms,"submitMs":ms(started)});
            return Ok(Capture::Encoding(job, timing));
        }
        let ((image, mut timing), profile) = profile_frame(
            &self.engine.clone(),
            || -> Result<_> {
                self.converge(settings, frame)?;
                let converge_ms = ms(started);
                let encoding = Instant::now();
                let image = self.encode(settings)?;
                Ok((
                    image,
                    json!({"prepareMs":prepare_ms,"convergeMs":converge_ms,"encodeMs":ms(encoding)}),
                ))
            },
        )?;
        if let Some(profile) = profile {
            timing["profile"] = profile.finish();
        }
        Ok(Capture::Ready(image, timing))
    }
}
