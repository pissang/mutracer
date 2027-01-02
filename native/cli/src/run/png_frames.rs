use super::*;
use std::collections::VecDeque;

use crate::frame_timing::{MAX_PENDING_PNG_FRAMES, TimedPng};

struct Frame {
    index: u32,
    path: PathBuf,
    job: TimedPng,
    started: Instant,
}

#[derive(Default)]
pub(super) struct PngFrames {
    pending: VecDeque<Frame>,
    last_published: Option<Instant>,
}

impl PngFrames {
    pub fn submit(
        &mut self,
        index: u32,
        path: &Path,
        job: impl Into<TimedPng>,
        started: Instant,
        settings: Settings,
    ) -> Result<()> {
        self.pending.push_back(Frame {
            index,
            path: path.to_owned(),
            job: job.into(),
            started,
        });
        if self.pending.len() >= MAX_PENDING_PNG_FRAMES
            || self
                .pending
                .front()
                .is_some_and(|frame| frame.job.is_finished())
        {
            self.publish(settings)?;
        }
        Ok(())
    }

    pub fn flush(&mut self, settings: Settings) -> Result<()> {
        while !self.pending.is_empty() {
            self.publish(settings)?;
        }
        Ok(())
    }

    fn publish(&mut self, settings: Settings) -> Result<()> {
        let frame = self.pending.pop_front().unwrap();
        let mut timing = json!({});
        let bytes = frame.job.finish(&mut timing)?;
        lifetime::publish(|| {
            encode::atomic_bytes(&frame.path, |file| file.write_all(&bytes))
                .map_err(|e| encode::failure(e.to_string()))
        })?;
        let elapsed_ms = ms(self.last_published.unwrap_or(frame.started));
        self.last_published = Some(Instant::now());
        timing["totalMs"] = json!(ms(frame.started));
        progress(json!({
            "event":"frame", "frame":frame.index, "t":f64::from(frame.index)/f64::from(settings.fps),
            "path":frame.path, "samples":settings.spp, "elapsedMs":elapsed_ms,
            "timing":timing
        }));
        Ok(())
    }
}

pub(super) fn parse_compression(value: &str) -> std::result::Result<api::PngCompression, String> {
    match value {
        "fast" => Ok(api::PngCompression::Fast),
        "balanced" => Ok(api::PngCompression::Balanced),
        "high" => Ok(api::PngCompression::High),
        "none" => Ok(api::PngCompression::None),
        _ => Err("expected fast, balanced, high, or none".into()),
    }
}

pub(super) fn with_exr(
    renderer: &mut Renderer,
    settings: Settings,
    frame: u32,
    exr: &Path,
    compression: api::PngCompression,
) -> Result<TimedPng> {
    renderer.profile_png(|r| {
        r.converge(settings, frame)?;
        let image = r.encode(settings)?;
        lifetime::publish(|| {
            encode::atomic_bytes(exr, |file| file.write_all(&image))
                .map_err(|e| encode::failure(e.to_string()))
        })?;
        r.engine
            .display()
            .encode_png_async(&r.render, compression)
            .map_err(crate::temporal::gpu)
    })
}
