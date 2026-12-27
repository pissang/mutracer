//! Single-sample viewer previews use the same jittered input as an OIDN 3
//! sequence. The ordinary target remains available during pipeline preparation.
use super::*;
use crate::api::{GpuDenoiseInput, Oidn3TemporalDenoiser};

fn enabled(r: &RenderState) -> bool {
    r.denoise.preview.is_some()
        && r.settings.max_samples == 1
        && r.sequence.is_none()
        && r.can_capture_viewport()
}

// During preparation, or when a final render has already traced its fallback,
// keep the ordinary sample. Filtering it would block on the cold pipeline and
// run a second trace for the very same camera pose.
pub(super) fn uses_ordinary_sample(r: &RenderState) -> bool {
    !r.busy && !r.viewport_direct && enabled(r)
}

pub(super) fn begin(state: &mut State, id: u64) -> Result<()> {
    let r = &state.renders[&id];
    if !enabled(r) || r.samples != 0 || r.job.is_some() || r.denoise.failed {
        return Ok(());
    }
    let started = Instant::now();
    if temporal_backend::capture_viewport_frame(state, id, 1, true)? {
        let r = state.renders.get_mut(&id).unwrap();
        r.denoise.preview.as_mut().unwrap().started = Some(started);
        r.gpu_sample_ms = None;
    }
    Ok(())
}

pub(super) fn discard(render: &mut RenderState) {
    if let Some(preview) = &mut render.denoise.preview {
        preview.cancel(render.denoise.frame_status.as_ref());
        // The ordinary target has no accumulated samples for a direct frame.
        if render.viewport_direct {
            render.viewport_direct = false;
            render.samples = 0;
            render.captured = 0;
            render.capture_key = None;
        }
    }
}

// Encoding after preparation is inexpensive and keeps all measured passes
// in the viewer's capture. Leave the loop free to accept newer camera poses.
pub(super) fn submit(
    render: &mut RenderState,
    gpu: &crate::GpuDevice,
    filter: Arc<Oidn3TemporalDenoiser>,
    input: GpuDenoiseInput,
    cancel: CancelToken,
) -> Result<()> {
    let start = Instant::now();
    let status = input.status();
    let output = filter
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
        .preview
        .as_mut()
        .and_then(|p| p.started.take())
        .ok_or_else(|| error(Status::InvalidState, "Missing OIDN 3 preview start"))?;
    let elapsed = started.elapsed().as_secs_f64() * 1000.;
    render.sample_ms = Some(elapsed);
    render.first_frame = false;
    Ok(SampleEvent {
        samples: render.samples,
        is_first_frame: true,
        frame_time_ms: elapsed,
    })
}
