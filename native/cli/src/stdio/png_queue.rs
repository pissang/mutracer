use super::*;
use mutracer_native::api::PngEncoding;
use std::collections::VecDeque;

use crate::frame_timing::MAX_PENDING_PNG_FRAMES;

#[derive(Default)]
pub(super) struct PngQueue {
    frames: VecDeque<(PngEncoding, Value)>,
}

impl PngQueue {
    pub fn is_empty(&self) -> bool {
        self.frames.is_empty()
    }

    pub fn enqueue(&mut self, job: PngEncoding, frame: Value) {
        self.frames.push_back((job, frame));
    }

    pub fn respond(
        &mut self,
        writer: &mut impl Write,
        mut header: Value,
        draining: bool,
    ) -> Result<()> {
        let ready = draining
            || self.frames.len() >= MAX_PENDING_PNG_FRAMES
            || self
                .frames
                .front()
                .is_some_and(|(job, _)| job.is_finished());
        if ready {
            if let Some((job, mut frame)) = self.frames.pop_front() {
                let result = job.wait_with_timing().map_err(crate::temporal::gpu)?;
                let bytes = result.bytes;
                frame["timing"]["gpuWaitMs"] = json!(result.gpu_wait_ms);
                frame["timing"]["encodeMs"] = json!(result.encode_ms);
                if bytes.len() > MAX_PAYLOAD {
                    return Err(Error::budget("PNG frame exceeds the stdio payload limit"));
                }
                frame["offset"] = json!(0);
                frame["bytes"] = json!(bytes.len());
                frame["format"] = json!("png");
                header["frames"] = json!([frame]);
                header["bytes"] = json!(bytes.len());
                return reply(writer, header, Some(&bytes));
            }
        }
        reply(writer, header, None)
    }
}

pub(super) fn batch(id: u32, latency: u32) -> Value {
    json!({"type":"frames","id":id,"done":false,"latency":latency,"frames":[]})
}
