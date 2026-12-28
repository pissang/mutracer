//! Single-sample previews use the same jittered input as an OIDN 3
//! sequence. The ordinary target remains available during pipeline preparation.
use super::*;
use crate::api::{GpuDenoiseInput, Selection};

impl Render {
    /// Advance an interactive preview without waiting for GPU completion.
    /// With OIDN 3 Temporal and one full-frame sample, HDR and reconstruction
    /// share a jittered sample. Extra AOVs, caustics or JNLM use ordinary refinement.
    /// One-sample temporal caustic previews advance the sampling sequence
    /// when the camera or scene changes. Polling the same view keeps its sample.
    /// The first preview of a scene may finish with raw HDR. After a filtered
    /// preview, keep displaying it and poll again if a resize returns
    /// [RenderStatus::Preparing]. Calling [Self::refine] afterwards restarts
    /// a shared sample as ordinary HDR.
    pub fn refine_preview(&self) -> Result<RenderStatus> {
        self.refine_with_options_internal(RefineOptions::default(), Some(Selection::Preview))
    }

    pub(in crate::api) fn uses_oidn3(&self) -> bool {
        self.get(|_, r| r.denoise.oidn3.is_some() && r.sequence.is_none())
            .unwrap_or(false)
    }
}

impl RenderState {
    pub(super) fn select_preview_sample(
        &mut self,
        selection: Option<Selection>,
        scene: u64,
        camera: u64,
    ) {
        if selection.is_some()
            && (self.status == RenderStatus::Finished
                || (self.denoise.worker.is_none() && self.denoise.denoised.is_some()))
            && self.current(scene, camera)
        {
            let size = self.published_size();
            if let Some(preview) = self
                .denoise
                .interactive
                .as_mut()
                .filter(|p| p.available(size))
            {
                preview.repeats = preview.repeats.wrapping_add(1);
            }
        }
        // Caustics use the beauty sample's offset, outside the jittered
        // viewport sequence. Replaying sample zero locks bright paths in place.
        let caustics = self.sequence.is_none() && self.capture_viewport_guides();
        if let Some(oidn) = &mut self.denoise.oidn3 {
            if selection != Some(Selection::Preview) {
                oidn.last_preview = None;
                oidn.repeats = 0;
            } else if caustics {
                let pose = (scene, camera);
                if oidn
                    .last_preview
                    .replace(pose)
                    .is_some_and(|last| last != pose)
                {
                    oidn.repeats = oidn.repeats.wrapping_add(1);
                }
            }
        }
    }

    pub(super) fn preview_offset(&self, state: &State) -> u32 {
        if let Some(preview) = &self.denoise.interactive {
            (state.scene_revision as u32)
                .wrapping_add(state.camera_revision as u32)
                .wrapping_add(preview.repeats)
        } else {
            self.denoise.oidn3.as_ref().map_or(0, |p| p.repeats)
        }
    }

    pub(super) fn can_share_preview(&self) -> bool {
        self.settings.max_samples == 1 && self.can_capture_viewport()
    }
}

pub(super) enum Refinement {
    Filter,
    Raw,
    Preparing,
}

pub(super) fn prepare_refinement(state: &mut State, id: u64, preview: bool) -> Result<Refinement> {
    use Refinement::*;
    let r = state.renders.get_mut(&id).unwrap();
    if r.sequence.is_some() || r.denoise.oidn3.is_none() {
        return Ok(Filter);
    }
    if !preview || !r.can_share_preview() {
        // Ordinary previews do not call Preview::Capture. Collect speculative
        // preparation here so take_input can reuse the producer after checking
        // its shader, without compiling a second copy on the caller's thread.
        if preview
            && let Some(temporal) = r.temporal.as_mut()
            && !context_result(r.denoise.oidn3.as_mut().unwrap().poll(temporal))?
        {
            r.status = RenderStatus::Preparing;
            return Ok(Preparing);
        }
        if r.viewport_direct {
            cancel_denoise(r);
        }
        return Ok(Filter);
    }
    // Filtering an ordinary fallback sample would trace the same pose twice.
    if r.samples != 0 || r.job.is_some() || r.denoise.failed {
        return Ok(if r.viewport_direct || r.denoise.worker.is_some() {
            Filter
        } else {
            Raw
        });
    }
    let started = Instant::now();
    if !temporal_backend::capture_viewport_frame(state, id, 1, true)? {
        // A raw sample would finish this pose and prevent a retry after resize.
        // Keep polling the producer, without blocking new camera commits.
        let r = state.renders.get_mut(&id).unwrap();
        if r.temporal
            .as_ref()
            .is_some_and(|t| t.has_viewport_history(state.scene_revision))
        {
            r.status = RenderStatus::Preparing;
            return Ok(Preparing);
        }
        return Ok(Raw);
    }
    let r = state.renders.get_mut(&id).unwrap();
    r.denoise.oidn3.as_mut().unwrap().started = Some(started);
    r.gpu_sample_ms = None;
    Ok(Filter)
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

// Start interactive temporal preview or spatial OIDN WebGPU filtering under
// native completion recording so Metal hangs are caught before publication.
pub(super) fn start_gpu_denoise(
    state: &mut State,
    id: u64,
    options: &DenoiserOptions,
) -> Result<bool> {
    let render = state.renders.get_mut(&id).unwrap();
    if let Some(preview) = &render.denoise.interactive {
        let size = render.published_size();
        if render.aov_pending || !preview.available(size) {
            return Ok(true);
        }
        let started = Instant::now();
        let recording = crate::native_completion::Recording::new();
        let filtered =
            interactive_filter(&state.gpu, state.scene.as_ref().unwrap(), render, options);
        render.completion.finish(recording);
        match filtered {
            Ok(image) => {
                let (send, receive) = mpsc::channel();
                state.gpu.queue.on_submitted_work_done(move || {
                    let _ = send.send((
                        Ok(image),
                        "temporal-preview".into(),
                        started.elapsed().as_secs_f64() * 1e3,
                    ));
                });
                render.denoise.worker = Some((render.samples, receive));
            }
            Err(message) => {
                render.denoise.interactive.as_mut().unwrap().failed(size);
                state.report(format!(
                    "Temporal preview fell back to ordinary preview: {message}"
                ));
            }
        }
        return Ok(true);
    }
    if options.backend == crate::oidn_webgpu::BACKEND && render.denoise.custom.0.is_none() {
        let started = Instant::now();
        let recording = crate::native_completion::Recording::new();
        let outcome = (|| -> std::result::Result<_, String> {
            let (sources, size, flat) =
                context::denoise_buffers(render.context).map_err(|e| e.to_string())?;
            crate::oidn_webgpu::Denoiser::fit(
                &mut render.denoise.gpu_filter,
                &state.gpu,
                size,
                options.library.as_deref(),
            )
            .map_err(|e| format!("{e:#}"))?;
            if render.denoise.domain == DenoiseDomain::Display {
                let settings = state.display.settings.composition();
                let capture = render.capture.as_mut().ok_or("Missing display snapshot")?;
                let inputs = capture
                    .oidn_display_inputs(&settings)
                    .map_err(|e| e.to_string())?;
                let pixels = render
                    .denoise
                    .gpu_filter
                    .as_mut()
                    .unwrap()
                    .submit_display(
                        &state.gpu,
                        &inputs[0],
                        &inputs[1],
                        capture.oidn_normal(),
                        render.samples,
                        false,
                    )
                    .map_err(|e| e.to_string())?;
                return Ok(DenoisedImage::DisplayGpu { pixels, settings });
            }
            let (pixels, preview) = render
                .denoise
                .gpu_filter
                .as_mut()
                .unwrap()
                .submit_scene(
                    &state.gpu,
                    [&sources[0], &sources[1], &sources[2]],
                    render.samples,
                    flat,
                    render.denoise.domain == DenoiseDomain::GuardedSceneLinear,
                )
                .map_err(|e| format!("{e:#}"))?;
            Ok(DenoisedImage::Gpu { pixels, preview })
        })();
        render.completion.finish(recording);
        let (send, receive) = mpsc::channel();
        state.gpu.queue.on_submitted_work_done(move || {
            let _ = send.send((
                outcome,
                "oidn-webgpu".into(),
                started.elapsed().as_secs_f64() * 1e3,
            ));
        });
        render.denoise.worker = Some((render.samples, receive));
        return Ok(true);
    }
    Ok(false)
}

// Unified GPU completion verification and single-retry recovery for all
// denoiser paths (OIDN 3 preview, OIDN 3 sequence, paired OIDN 3 guides,
// spatial OIDN WebGPU, and interactive temporal preview). Runs BEFORE any
// denoised image or temporal history is accepted or published.
//
// Returns `Ok(true)` to accept and publish `outcome`, `Ok(false)` when a
// recoverable Metal hang triggered a clean replay, or `Err` on fatal /
// exhausted failure.
pub(super) fn finish_denoise(
    state: &mut State,
    id: u64,
    outcome: &mut std::result::Result<DenoisedImage, String>,
    options: DenoiserOptions,
) -> Result<bool> {
    let render = state.renders.get_mut(&id).unwrap();
    let reconstruction = match outcome {
        Ok(DenoisedImage::Resident(output)) => output.completion.take(),
        _ => None,
    };
    if render.sequence.as_ref().is_some_and(|s| s.deferred()) {
        render.completion.include(reconstruction);
        return Ok(true);
    }
    if render.viewport_direct {
        let is_sequence = render.sequence.is_some();
        let stage = if is_sequence {
            "OIDN 3 frame"
        } else {
            "OIDN 3 preview"
        };
        let allow_retry = reconstruction.is_some() && !render.denoise.retrying;
        let samples = render.samples;
        let verified = std::mem::take(&mut render.completion).verify_independent(
            &state.gpu,
            stage,
            reconstruction,
            "OIDN 3 reconstruction",
            allow_retry,
        );
        match verified {
            Ok(Some((beauty_ms, aov_ms))) => {
                render.denoise.retrying = false;
                if let Some(temporal) = render.temporal.as_mut() {
                    temporal.observe_completed(&state.gpu, beauty_ms, aov_ms);
                }
                if !is_sequence {
                    state.sample_events.push((id, complete(render)?));
                }
                return Ok(true);
            }
            Ok(None) => {
                if let Some(temporal) = render.temporal.as_mut() {
                    temporal.record_hang_and_reset(&state.gpu);
                }
                cancel_denoise(render);
                render.denoise.retrying = true;
                if is_sequence {
                    temporal_backend::capture_viewport_frame(state, id, samples, false)?;
                } else if !matches!(prepare_refinement(state, id, true)?, Refinement::Filter) {
                    return Err(error(
                        Status::ContextFailed,
                        "Preview inputs changed during GPU recovery",
                    ));
                }
                start_denoise(state, id, options)?;
                return Ok(false);
            }
            Err(err) => {
                cancel_denoise(render);
                return context_result(Err(err));
            }
        }
    }
    if render.denoise.oidn3.is_some() {
        let allow_retry = reconstruction.is_some() && !render.denoise.retrying;
        let verified = std::mem::take(&mut render.completion).verify_independent(
            &state.gpu,
            "OIDN 3 guides",
            reconstruction,
            "OIDN 3 reconstruction",
            allow_retry,
        );
        match verified {
            Ok(Some((beauty_ms, aov_ms))) => {
                render.denoise.retrying = false;
                if let Some(temporal) = render.temporal.as_mut() {
                    temporal.observe_completed(&state.gpu, beauty_ms, aov_ms);
                }
                return Ok(true);
            }
            Ok(None) => {
                if let Some(temporal) = render.temporal.as_mut() {
                    temporal.record_hang_and_reset(&state.gpu);
                }
                if let Some(status) = render.denoise.frame_status.take() {
                    status.reject();
                }
                render.denoise.retrying = true;
                start_denoise(state, id, options)?;
                return Ok(false);
            }
            Err(err) => {
                if let Some(temporal) = render.temporal.as_mut() {
                    temporal.reject();
                }
                if let Some(status) = render.denoise.frame_status.take() {
                    status.reject();
                }
                render.denoise.retrying = false;
                return context_result(Err(err));
            }
        }
    }
    if !render.completion.is_empty() {
        let stage = if render.denoise.interactive.is_some() {
            "temporal preview filter"
        } else {
            "OIDN spatial"
        };
        let allow_retry = outcome.is_ok() && !render.denoise.retrying;
        let verified =
            std::mem::take(&mut render.completion).verify_compute(&state.gpu, stage, allow_retry);
        match verified {
            Ok(true) => {
                render.denoise.retrying = false;
                return Ok(true);
            }
            Ok(false) => {
                if let Some(preview) = &mut render.denoise.interactive {
                    preview.discard_pending();
                }
                render.denoise.retrying = true;
                start_denoise(state, id, options)?;
                return Ok(false);
            }
            Err(err) => {
                if let Some(preview) = &mut render.denoise.interactive {
                    preview.discard_pending();
                }
                render.denoise.retrying = false;
                return context_result(Err(err));
            }
        }
    }
    Ok(true)
}

fn complete(render: &mut RenderState) -> Result<SampleEvent> {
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

// Changing the sample offset restarts just the one-sample accumulation.
// OIDN keeps its accepted history and the previous pose for reprojection.
impl Render {
    pub(in crate::api) fn stationary_input(&self) -> Option<(RenderSettings, [u32; 2], u64, u64)> {
        self.get(|state, r| {
            let oidn = r.denoise.oidn3.as_ref()?;
            (r.sequence.is_none() && !r.denoise.failed && r.settings.max_samples == 1).then(|| {
                (
                    r.settings.clone(),
                    state.display.size,
                    r.denoiser_revision,
                    oidn.cut,
                )
            })
        })
        .flatten()
    }

    pub(in crate::api) fn advance_temporal_sample(&self) -> Result<()> {
        self.with(|state, id| {
            let r = state.renders.get_mut(&id).unwrap();
            if r.samples == 1
                && r.denoise.worker.is_none()
                && r.job.is_none()
                && r.current(state.scene_revision, state.camera_revision)
                && let Some(preview) = r.denoise.oidn3.as_mut()
            {
                preview.repeats = preview.repeats.wrapping_add(1);
            }
            Ok(())
        })
    }
}
