use super::*;
use std::collections::VecDeque;

use crate::frame_timing::MAX_PENDING_PNG_FRAMES;

struct Frame {
    index: u32,
    path: PathBuf,
    job: api::PngEncoding,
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
        job: api::PngEncoding,
        started: Instant,
        settings: Settings,
    ) -> Result<()> {
        self.pending.push_back(Frame {
            index,
            path: path.to_owned(),
            job,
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
        let result = frame.job.wait_with_timing().map_err(crate::temporal::gpu)?;
        lifetime::publish(|| {
            encode::atomic_bytes(&frame.path, |file| file.write_all(&result.bytes))
                .map_err(|e| encode::failure(e.to_string()))
        })?;
        let elapsed_ms = ms(self.last_published.unwrap_or(frame.started));
        self.last_published = Some(Instant::now());
        progress(json!({
            "event":"frame", "frame":frame.index, "t":f64::from(frame.index)/f64::from(settings.fps),
            "path":frame.path, "samples":settings.spp, "elapsedMs":elapsed_ms,
            "timing":{"totalMs":ms(frame.started),"gpuWaitMs":result.gpu_wait_ms,"encodeMs":result.encode_ms}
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
