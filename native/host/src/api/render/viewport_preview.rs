//! Single-sample previews use the same jittered input as an OIDN 3
//! sequence. The ordinary target remains available during pipeline preparation.
use super::*;
use crate::api::{GpuDenoiseInput, Selection};

impl Render {
    /// Advance an interactive preview without waiting for GPU completion.
    /// With OIDN 3 Temporal and one full-frame sample, HDR and reconstruction
    /// share a jittered sample. Extra AOVs, caustics or JNLM use ordinary refinement.
    /// During preparation a pose may finish with raw HDR only. Calling
    /// [Self::refine] afterwards restarts a shared sample as ordinary HDR.
    pub fn refine_preview(&self) -> Result<RenderStatus> {
        self.refine_with_options_internal(RefineOptions::default(), Some(Selection::Preview))
    }

    pub(in crate::api) fn uses_oidn3(&self) -> bool {
        self.get(|_, r| r.denoise.oidn3.is_some() && r.sequence.is_none())
            .unwrap_or(false)
    }
}

impl RenderState {
    pub(super) fn can_share_preview(&self) -> bool {
        self.settings.max_samples == 1 && self.can_capture_viewport()
    }
}

// A fallback may already have an ordinary sample. Keep it for this pose, as
// during compilation. Filtering it would force a second trace on the same pose.
pub(super) fn prepare_refinement(state: &mut State, id: u64, preview: bool) -> Result<bool> {
    let r = state.renders.get_mut(&id).unwrap();
    if r.sequence.is_some() || r.denoise.oidn3.is_none() {
        return Ok(true);
    }
    if !preview || !r.can_share_preview() {
        if r.viewport_direct {
            cancel_denoise(r);
        }
        return Ok(true);
    }
    if r.samples != 0 || r.job.is_some() || r.denoise.failed {
        return Ok(r.viewport_direct || r.denoise.worker.is_some());
    }
    let started = Instant::now();
    if !temporal_backend::capture_viewport_frame(state, id, 1, true)? {
        return Ok(false);
    }
    let r = state.renders.get_mut(&id).unwrap();
    r.denoise.oidn3.as_mut().unwrap().started = Some(started);
    r.gpu_sample_ms = None;
    Ok(true)
}

pub(super) fn discard(render: &mut RenderState) {
    if render.sequence.is_none()
        && let Some(preview) = &mut render.denoise.oidn3
    {
        preview.cancel(render.denoise.frame_status.as_ref());
        // The ordinary target has no accumulated samples for a direct frame.
        if render.viewport_direct {
            render.viewport_direct = false;
            render.samples = 0;
            render.captured = 0;
            render.first_frame = true;
            render.needs_capture = false;
            render.adaptive.frame = None;
            render.capture_key = None;
        }
    }
}

// Encode on the calling thread so GPU timestamps cover all preview passes.
// Report completion asynchronously so the application can process input.
pub(super) fn submit(
    render: &mut RenderState,
    gpu: &crate::GpuDevice,
    input: GpuDenoiseInput,
    cancel: CancelToken,
) -> Result<()> {
    let start = Instant::now();
    let status = input.status();
    let output = render
        .denoise
        .oidn3
        .as_ref()
        .unwrap()
        .filter
        .submit(input, cancel)
        .map(DenoisedImage::Resident)
        .map_err(|e| format!("{e:#}"));
    status.close();
    if output.is_err() {
        status.reject();
    }
    let (send, receive) = mpsc::channel();
    // Keep coalescing input while the GPU finishes this camera pose.
    gpu.queue.on_submitted_work_done(move || {
        let _ = send.send((
            output,
            crate::api::oidn3_temporal::BACKEND_NAME.into(),
            start.elapsed().as_secs_f64() * 1e3,
        ));
    });
    render.denoise.worker = Some((render.samples, receive));
    Ok(())
}

pub(super) fn complete(render: &mut RenderState, gpu: &crate::GpuDevice) -> Result<SampleEvent> {
    context_result(std::mem::take(&mut render.completion).verify(gpu, "OIDN 3 preview"))?;
    let started = render
        .denoise
        .oidn3
        .as_mut()
        .and_then(|p| p.started.take())
        .ok_or_else(|| error(Status::InvalidState, "Missing OIDN 3 preview start"))?;
    let elapsed = started.elapsed().as_secs_f64() * 1000.;
    render.adaptive.frame = Some(AdaptiveFrame {
        started,
        elapsed_ms: elapsed,
        scale: render.adaptive.scale.min(render.adaptive.configured),
    });
    render.adapt_resolution();
    render.sample_ms = Some(elapsed);
    render.first_frame = false;
    Ok(SampleEvent {
        samples: render.samples,
        is_first_frame: true,
        frame_time_ms: elapsed,
    })
}
