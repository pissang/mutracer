//! Native stage timings reported with each rendered frame.
use crate::{
    error::Result,
    run::{Renderer, Settings},
};
use serde_json::{Value, json};
use std::time::Instant;

fn ms(since: Instant) -> f64 {
    since.elapsed().as_secs_f64() * 1000.
}

impl Renderer {
    /// Converges and encodes one frame. `convergeMs` covers target preparation,
    /// tracing and denoising; `encodeMs` the readback and image encoding.
    pub fn timed_capture(
        &mut self,
        settings: Settings,
        frame: u32,
        prepare_ms: f64,
    ) -> Result<(Vec<u8>, Value)> {
        let started = Instant::now();
        self.converge(settings, frame)?;
        let converge_ms = ms(started);
        let encoding = Instant::now();
        let image = self.encode(settings)?;
        let timing =
            json!({"prepareMs":prepare_ms,"convergeMs":converge_ms,"encodeMs":ms(encoding)});
        Ok((image, timing))
    }
}
