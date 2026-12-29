use super::*;
use crate::api::temporal::Preview;

impl RenderState {
    fn can_prepare_viewport(&self) -> bool {
        self.settings.aovs == 0 && self.jnlm.is_none() && self.settings.region.is_none()
    }

    pub(super) fn can_capture_viewport(&self) -> bool {
        self.can_prepare_viewport() && self.settings.caustics == CausticSettings::default()
    }

    pub(super) fn capture_viewport_guides(&self) -> bool {
        // Only realized caustics already use the main camera samples.
        // PT viewport jitter differs from the ordinary accumulation. Extra
        // AOVs, reflected radiance and display filtering don't change the rays.
        self.denoise.oidn3.is_some()
            && self
                .sequence
                .as_ref()
                .map_or(self.settings.max_samples == 1, sequence::Inputs::is_oidn3)
            && self.settings.caustics.flags() != 0
            && self.settings.region.is_none()
    }
}

pub(super) fn take_input(
    render: &mut RenderState,
    gpu: &crate::GpuDevice,
    size: [u32; 2],
    viewport: bool,
    samples: u32,
) -> Result<super::super::TemporalFrame> {
    try_input(render, gpu, size, viewport, samples, None)?
        .ok_or_else(|| error(Status::InvalidState, "Missing temporal input"))
}

fn try_input(
    render: &mut RenderState,
    gpu: &crate::GpuDevice,
    size: [u32; 2],
    viewport: bool,
    samples: u32,
    preview: Option<Preview>,
) -> Result<Option<super::super::TemporalFrame>> {
    let key = render
        .published
        .as_ref()
        .ok_or_else(|| error(Status::InvalidState, "No temporal target"))?;
    let temporal = render
        .temporal
        .get_or_insert_with(|| super::super::temporal::State::new(gpu, size));
    if !matches!(preview, Some(Preview::Warm(_)))
        && let Some(frame) = temporal.prepared.take()
    {
        return Ok(Some(frame));
    }
    context_result(
        temporal.produce(
            super::super::temporal::Request {
                reproject_edits: render.denoise.reproject_edits,
                viewport,
                recovering: render.denoise.retrying,
                samples: if viewport && render.sequence.is_some() {
                    samples
                } else {
                    1
                },
                aov_samples: render.settings.aov_samples,
                sequence_offset: render
                    .sequence
                    .as_ref()
                    .filter(|s| s.is_oidn3())
                    .map(|_| key.settings.sample_sequence_offset),
                context: render.context,
                size,
                camera: &render.aov_camera,
                window: key.window,
                settings: &key.settings,
                quality: key.quality,
                alpha: key.alpha_blend_strategy as u32,
                scene_revision: key.scene,
                camera_revision: key.camera,
            },
            render.denoise.oidn3.as_deref_mut().zip(preview),
        ),
    )
}

impl Render {
    // Never submit work or advance history for a speculative preview. A real
    // capture polls the worker and rechecks the source and both resolutions.
    pub(in crate::api) fn warm_preview(&self) {
        let _ = self.with(|state, id| {
            let render = state.renders.get_mut(&id).unwrap();
            let size = render.published_size();
            let display = state.display.size;
            if render
                .denoise
                .oidn3
                .as_ref()
                .is_some_and(|p| p.cold(state.scene_revision, render.context, size, display))
                && render.sequence.is_none()
                // Caustics require ordinary beauty samples but use the same
                // temporal guide compiler and reconstruction workspace.
                && render.settings.max_samples == 1
                && render.can_prepare_viewport()
                && state.display.settings.channel.aov_kind().is_none()
                && render.current(state.scene_revision, state.camera_revision)
                && !render.busy
                && !render.error
                && !render.denoise.failed
                && render.job.is_none()
                && render.denoise.worker.is_none()
            {
                try_input(
                    render,
                    &state.gpu,
                    size,
                    true,
                    1,
                    Some(Preview::Warm(display)),
                )?;
            }
            Ok(())
        });
    }
}

/// The viewport accumulation supplies both the unfiltered display and temporal filter.
pub(super) fn capture_viewport_frame(
    state: &mut State,
    id: u64,
    samples: u32,
    preview: bool,
) -> Result<bool> {
    let gpu = &state.gpu;
    let render = state.renders.get_mut(&id).unwrap();
    let size = context_size(render.context)?;
    let (frame, recording) = loop {
        let recording = crate::native_completion::Recording::new();
        let Some(frame) = try_input(
            render,
            gpu,
            size,
            true,
            samples,
            preview.then_some(Preview::Capture(state.display.size)),
        )?
        else {
            return Ok(false);
        };
        // A drained producer can fail before there is any reconstruction.
        // Never submit its partial guides to the temporal filter.
        if !recording.producer_failed(gpu) {
            break (frame, recording);
        }
        let mut stages = crate::native_completion::Stages::default();
        stages.finish(recording);
        let temporal = render.temporal.as_mut().unwrap();
        temporal.reject();
        context_result(stages.verify_independent(
            gpu,
            if preview {
                "OIDN 3 preview"
            } else {
                "OIDN 3 frame"
            },
            None,
            "OIDN 3 reconstruction",
            !render.denoise.retrying,
        ))?;
        temporal.record_hang_and_reset(gpu);
        render.denoise.retrying = true;
    };
    if render
        .capture
        .as_ref()
        .is_none_or(|capture| capture.size != size || capture.owner != render.context)
    {
        let mut display = crate::display::Display::new(gpu.clone(), size);
        display.owner = render.context;
        render.capture = Some(display);
    }
    let display = render.capture.as_mut().unwrap();
    display.set_jnlm(None);
    display.set_window(None);
    frame.capture_display(display);
    render.completion.finish(recording);
    render.temporal.as_mut().unwrap().prepared = Some(frame);
    render.viewport_direct = true;
    render.samples = samples;
    render.captured = samples;
    render.needs_capture = false;
    render.capture_key = render.published.clone();
    render.output.invalidate();
    Ok(true)
}

pub(super) fn denoise_buffers(render: &mut RenderState) -> Result<super::super::DenoiseBuffers> {
    if let Some(frame) = render
        .temporal
        .as_ref()
        .and_then(|state| state.prepared.as_ref())
    {
        // The independent viewport outputs are already immutable for this input.
        return Ok(frame.raw_buffers());
    }
    render
        .capture
        .as_mut()
        .ok_or_else(|| error(Status::InvalidState, "Missing custom denoiser capture"))?
        .denoise_buffers()
        .map_err(|e| error(Status::Error, e.to_string()))
}

pub(super) fn interactive_filter(
    gpu: &crate::GpuDevice,
    scene: &Arc<Vec<u8>>,
    render: &mut RenderState,
    options: &DenoiserOptions,
) -> crate::Result<DenoisedImage> {
    let (inputs, size, metadata) = context::denoise_buffers(render.context)?;
    let flat = metadata.opaque_background();
    let aov = render
        .aov
        .as_ref()
        .ok_or("Missing interactive preview AOVs")?;
    let packed = crate::scene::prepare_camera(&render.aov_camera, size[0], size[1])?;
    let lens: Vec<f32> = bytemuck::pod_collect_to_vec(&packed);
    let vp = aov.view_projection();
    let projection = vp * glam::Mat4::from_cols_slice(&lens[16..32]);
    let mut camera = [0.; 20];
    camera[..16].copy_from_slice(&vp.to_cols_array());
    camera[16..].copy_from_slice(&[
        size[1] as f32 * projection.y_axis.y * 0.5,
        lens[32],
        lens[33],
        0.,
    ]);
    #[cfg(test)]
    crate::display::effects_tests::record_order("TemporalAccumulate:SceneLinear");
    let ([color, albedo, normal], retained) = render.denoise.interactive.as_mut().unwrap().submit(
        gpu,
        interactive_preview::Frame {
            size,
            aov,
            inputs: &inputs,
            camera,
            scene,
        },
        options.library.is_none(),
    )?;
    let (pixels, preview) = if let Some(weights) = options.library.as_deref() {
        #[cfg(test)]
        crate::display::effects_tests::record_order("Denoise:SceneLinear");
        // Viewer-only path: guard peaks like the browser and the final render.
        crate::oidn_webgpu::Denoiser::fit(&mut render.denoise.gpu_filter, gpu, size, Some(weights))?
            .submit_hdr(gpu, [&color, &albedo, &normal], 1, flat, true)?
    } else {
        let retained = retained.ok_or("Missing retained interactive preview HDR buffer")?;
        (retained.clone(), retained)
    };
    Ok(DenoisedImage::Gpu { pixels, preview })
}

impl Render {
    pub(in crate::api) fn temporal_preview_image(&self) -> Option<bool> {
        self.get(|_, render| {
            if render.denoise.interactive.is_none() && render.denoise.oidn3.is_none() {
                return None;
            }
            Some(denoised_samples(render) > 0)
        })
        .flatten()
    }
    #[cfg(test)]
    pub(in crate::api) fn temporal_history_weights(&self) -> Vec<f32> {
        self.get(|state, render| {
            let history = render.denoise.interactive.as_ref().unwrap();
            history.weights(&state.gpu).unwrap()
        })
        .unwrap()
    }
    #[doc(hidden)]
    pub fn set_viewer_handoff_samples(&self, samples: u32) -> Result<()> {
        if !(1..=64).contains(&samples) {
            return Err(error(
                Status::InvalidArgument,
                "Preview handoff samples must be between 1 and 64",
            ));
        }
        self.with(|state, id| {
            state.renders.get_mut(&id).unwrap().viewer_handoff_samples = Some(samples);
            Ok(())
        })
    }
    pub(in crate::api) fn temporal_handoff_input(&self) -> HandoffInput {
        self.get(|state, render| HandoffInput {
            complete: readiness(state, self.id).presentable,
            samples: render.captured,
            max_samples: render.settings.max_samples,
            denoise_schedule: render.denoise.options.as_ref().map(|o| o.schedule),
            denoised_samples: denoised_samples(render),
            jnlm_display_filter: render.jnlm.is_some(),
            hdr_output: state.display.settings.hdr_output_enabled,
            finished: render.status == RenderStatus::Finished,
            minimum: render.viewer_handoff_samples,
        })
        .unwrap_or_default()
    }
}

impl Render {
    #[cfg(any(test, feature = "viewer-support"))]
    /// Identifies a finished temporal preview. Ordinary warm-up frames have no ID.
    #[doc(hidden)]
    pub fn viewer_temporal_frame(&self) -> Option<u64> {
        self.temporal_frame_id()
    }

    pub(in crate::api) fn temporal_frame_id(&self) -> Option<u64> {
        self.get(|_, r| match &r.denoise.denoised {
            Some((_, DenoisedImage::Resident(output))) => Some(output.id.frame),
            _ => None,
        })
        .flatten()
    }

    /// Installs a GPU-resident OIDN 3 Temporal filter. Supply a full-frame
    /// render, with optional perspective depth of field. Ordinary refinement and
    /// convergence can trace an independent input for inference. A preview in
    /// [`crate::api::RenderLoop`] or [`Self::refine_preview`] can share the HDR sample.
    /// Scene and camera edits keep history. Use Render::reset_temporal_history
    /// for cuts. Changing input or output dimensions starts a new sequence.
    pub fn set_oidn3_temporal(
        &self,
        options: Option<crate::api::Oidn3TemporalOptions>,
        schedule: DenoiseSchedule,
    ) -> Result<()> {
        self.set_oidn3_temporal_cut(options, schedule, 0)
    }

    // Repeated configurations with a new shot counter invalidate the current frame.
    #[doc(hidden)]
    pub fn set_oidn3_temporal_cut(
        &self,
        options: Option<crate::api::Oidn3TemporalOptions>,
        schedule: DenoiseSchedule,
        cut: u64,
    ) -> Result<()> {
        let Some(options) = options else {
            return self.set_custom_denoiser(None, schedule);
        };
        let reuse = self.with(|state, id| {
            let render = state.renders.get_mut(&id).unwrap();
            if render.settings.region.is_some() {
                return Err(error(
                    Status::InvalidArgument,
                    "OIDN 3 Temporal requires a full-frame render",
                ));
            }
            if let Some(current) = &render.denoise.oidn3
                && current.filter.options == options
                && render
                    .denoise
                    .options
                    .as_ref()
                    .is_some_and(|o| o.schedule == schedule)
            {
                if current.cut != cut {
                    cancel_denoise(render);
                    if let Some(history) = render.temporal.as_mut() {
                        history.reset();
                    }
                    render.denoise.oidn3.as_mut().unwrap().cut = cut;
                }
                return Ok(true);
            }
            Ok(false)
        })?;
        if reuse {
            return Ok(());
        }
        let filter = Arc::new(context_result(crate::api::Oidn3TemporalDenoiser::new(
            options,
        ))?);
        let oidn3 =
            super::super::temporal::Oidn3::new(filter.clone(), self.engine.inner.gpu.clone(), cut);
        self.set_custom_denoiser_inner(Some(filter), schedule, Some(oidn3))
    }
    #[cfg(any(test, feature = "viewer-support"))]
    #[doc(hidden)]
    pub fn set_viewer_temporal_preview(
        &self,
        weights: Option<PathBuf>,
        max_tile_size: u32,
        cut: u64,
    ) -> Result<()> {
        self.with(|state, id| {
            let render = state.renders.get_mut(&id).unwrap();
            if render.settings.max_samples != 1
                || render.settings.region.is_some()
                || render.settings.aov_resolution != AovResolution::Render
            {
                return Err(error(
                    Status::InvalidArgument,
                    "Temporal preview requires one full-frame sample",
                ));
            }
            let options = DenoiserOptions {
                backend: DENOISE_OIDN_WEBGPU,
                library: weights,
                schedule: DenoiseSchedule::EverySample,
                max_tile_size,
            };
            if render.denoise.options.as_ref() == Some(&options)
                && let Some(preview) = &mut render.denoise.interactive
            {
                if preview.cut != cut {
                    preview.cut = cut;
                    preview.invalidate();
                    cancel_denoise(render);
                }
                return Ok(());
            }
            cancel_denoise(render);
            render.aov = None;
            render.denoiser_revision += 1;
            let mut preview = interactive_preview::Preview::default();
            preview.cut = cut;
            render.denoise = Denoise {
                options: Some(options),
                interactive: Some(preview),
                ..Default::default()
            };
            Ok(())
        })
    }
}

#[cfg(test)]
mod motion_tests;
