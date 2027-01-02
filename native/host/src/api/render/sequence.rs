use super::*;
use crate::api::{
    OfflineFrame, Oidn3TemporalOptions, TemporalDenoiser, TemporalOptions, TemporalPlan,
};

enum Mode {
    Builtin { oidn_guides: bool },
    Oidn3,
}

pub(super) struct Inputs {
    mode: Mode,
    next_offset: u32,
    next_index: u32,
    ready: bool,
    timeout: Duration,
    warmup_frames: u32,
    camera: Option<Camera>,
    cancel: Option<CancelToken>,
    pushing: bool,
    direct: bool,
    deferred: bool,
}

impl Inputs {
    pub(super) fn is_oidn3(&self) -> bool {
        matches!(self.mode, Mode::Oidn3)
    }
    pub(super) fn direct(&self) -> bool {
        self.direct
    }
    pub(super) fn deferred(&self) -> bool {
        self.deferred
    }
    pub(super) fn aovs(&self) -> u32 {
        if matches!(self.mode, Mode::Builtin { .. }) {
            TemporalDenoiser::AOVS
        } else {
            0
        }
    }

    pub(super) fn start(&mut self, options: &mut ConvergeOptions, direct: bool) -> Result<bool> {
        if options.sample_sequence_offset == u32::MAX {
            options.sample_sequence_offset = self.next_offset;
        }
        if self.is_oidn3() {
            let extra = if self.next_index == 0 && !self.pushing {
                self.warmup_frames
            } else {
                0
            };
            let span = options.samples.checked_mul(extra + 1);
            if span
                .and_then(|n| options.sample_sequence_offset.checked_add(n))
                .is_none()
            {
                return Err(error(
                    Status::InvalidArgument,
                    "OIDN 3 sample sequence exhausted",
                ));
            }
        }
        self.ready = false;
        self.direct = direct;
        Ok(matches!(self.mode, Mode::Builtin { oidn_guides: true }))
    }

    pub(super) fn complete(&mut self, options: &ConvergeOptions) {
        self.next_offset = options.sample_sequence_offset.wrapping_add(options.samples);
        self.timeout = Duration::from_millis(options.timeout_ms.max(1));
        self.camera = options.camera;
        self.cancel = options.cancel.clone();
        self.ready = true;
    }
}

impl Render {
    pub(super) fn wait_for_filter(&self, check: impl Fn(&State, u64) -> Result<()>) -> Result<()> {
        self.wait_for_filter_mode(check, false)
    }

    fn wait_for_filter_mode(
        &self,
        check: impl Fn(&State, u64) -> Result<()>,
        deferred: bool,
    ) -> Result<()> {
        loop {
            self.engine.poll_device();
            let done = self.with(|state, id| {
                check(state, id)?;
                if deferred {
                    let recording = crate::native_completion::Recording::new();
                    denoise(state, id, true)?;
                    state
                        .renders
                        .get_mut(&id)
                        .unwrap()
                        .completion
                        .finish(recording);
                } else {
                    crate::api::checked_gpu(&self.engine.inner.gpu, "converge denoising", || {
                        denoise(state, id, true)
                    })?;
                }
                let render = &state.renders[&id];
                if let Some(message) = render.denoise.report.as_ref().and_then(|r| r.error.clone())
                {
                    return Err(error(Status::Error, message));
                }
                Ok(render.denoise.options.is_none() || denoised_samples(render) == render.samples)
            });
            match done {
                Ok(true) => return Ok(()),
                Ok(false) => frame::sleep(Reason::Filter, Duration::from_millis(2)),
                Err(e) => {
                    let _ = self.with(|state, id| {
                        let r = state.renders.get_mut(&id).unwrap();
                        r.denoise.cancel.cancel();
                        if let Some(status) = r.denoise.frame_status.take() {
                            status.reject();
                        }
                        r.denoise.worker = None;
                        Ok(())
                    });
                    return Err(e);
                }
            }
        }
    }
}

impl Render {
    fn attach_sequence(&self, mode: Mode, first: u32, warmup_frames: u32) -> Result<()> {
        self.with(|state, id| {
            let r = state.renders.get_mut(&id).unwrap();
            if r.busy || r.sequence.is_some() {
                return Err(error(Status::InvalidState, "Render already in use"));
            }
            if matches!(mode, Mode::Builtin { .. })
                && r.settings.aov_resolution == AovResolution::Display
            {
                return Err(error(
                    Status::InvalidArgument,
                    "Temporal capture needs render-resolution AOVs",
                ));
            }
            if matches!(mode, Mode::Oidn3) && r.denoise.options.is_some() {
                return Err(error(
                    Status::InvalidArgument,
                    "Begin OIDN 3 on a render without a denoiser",
                ));
            }
            r.sequence = Some(Inputs {
                mode,
                next_index: first,
                next_offset: 0,
                ready: false,
                timeout: Duration::ZERO,
                warmup_frames,
                camera: None,
                cancel: None,
                pushing: false,
                direct: false,
                deferred: false,
            });
            Ok(())
        })
    }

    fn claim_input(&self, builtin: bool, publish: bool) -> Result<u32> {
        self.with(|state, id| {
            let r = state.renders.get_mut(&id).unwrap();
            if r.busy || r.samples == 0 || !r.current(state.scene_revision, state.camera_revision) {
                return Err(error(
                    Status::InvalidState,
                    "Expected a current converged input",
                ));
            }
            let input = r
                .sequence
                .as_mut()
                .filter(|s| matches!(s.mode, Mode::Builtin { .. }) == builtin && s.ready)
                .ok_or_else(|| error(Status::InvalidState, "Push requires a fresh convergence"))?;
            let index = input.next_index;
            if publish {
                input.next_index = index
                    .checked_add(1)
                    .ok_or_else(|| error(Status::InvalidState, "Frame index overflow"))?;
            }
            input.ready = false;
            Ok(index)
        })
    }

    fn detach_sequence(&self) {
        let _ = self.with(|state, id| {
            state.renders.get_mut(&id).unwrap().sequence = None;
            Ok(())
        });
    }

    pub(in crate::api) fn start_oidn3(
        &self,
        options: Oidn3TemporalOptions,
        warmup_frames: u32,
    ) -> Result<()> {
        if warmup_frames > 64 {
            return Err(error(
                Status::InvalidArgument,
                "OIDN 3 warmup frames must be 0–64",
            ));
        }
        self.attach_sequence(Mode::Oidn3, 0, warmup_frames)?;
        if let Err(e) = self.set_oidn3_temporal(Some(options), DenoiseSchedule::Converged) {
            self.detach_sequence();
            return Err(e);
        }
        self.reset_temporal_history()
    }

    pub(in crate::api) fn push_oidn3(&self) -> Result<u32> {
        self.push_oidn3_mode(false)
    }

    fn push_oidn3_mode(&self, deferred: bool) -> Result<u32> {
        let (warmup_frames, samples, camera, cancel, timeout, revisions, direct) =
            self.with(|state, id| {
                let revisions = (state.scene_revision, state.camera_revision);
                let samples = state.renders[&id].samples;
                let input = state
                    .renders
                    .get_mut(&id)
                    .unwrap()
                    .sequence
                    .as_mut()
                    .filter(|s| matches!(s.mode, Mode::Oidn3) && s.ready && !s.pushing)
                    .ok_or_else(|| {
                        error(Status::InvalidState, "Push requires a fresh convergence")
                    })?;
                input.pushing = true;
                input.deferred = deferred;
                Ok((
                    if input.next_index == 0 {
                        input.warmup_frames
                    } else {
                        0
                    },
                    samples,
                    input.camera,
                    input.cancel.clone(),
                    input.timeout,
                    revisions,
                    input.direct,
                ))
            })?;
        let result = (|| {
            for _ in 0..warmup_frames {
                self.with(|state, id| {
                    if let Some(input) = state.renders.get_mut(&id).unwrap().sequence.as_mut() {
                        input.deferred = false;
                    }
                    Ok(())
                })?;
                self.claim_input(false, false)?;
                self.wait_oidn3_input(revisions, samples, false)?;
                let mut options = ConvergeOptions::new(samples);
                options.camera = camera;
                options.cancel = cancel.clone();
                options.timeout_ms = timeout.as_millis() as u64;
                self.converge_inner(options, None, None, direct)?;
            }
            self.with(|state, id| {
                if let Some(input) = state.renders.get_mut(&id).unwrap().sequence.as_mut() {
                    input.deferred = deferred;
                }
                Ok(())
            })?;
            let index = self.claim_input(false, true)?;
            self.wait_oidn3_input(revisions, samples, deferred)?;
            Ok(index)
        })();
        let _ = self.with(|state, id| {
            if let Some(input) = state.renders.get_mut(&id).unwrap().sequence.as_mut() {
                input.pushing = false;
                input.deferred = false;
            }
            Ok(())
        });
        result
    }

    fn wait_oidn3_input(&self, revisions: (u64, u64), samples: u32, deferred: bool) -> Result<()> {
        let start = Instant::now();
        self.wait_for_filter_mode(
            |state, id| {
                let r = &state.renders[&id];
                if r.denoise.oidn3.is_none()
                    || (state.scene_revision, state.camera_revision) != revisions
                    || !r.current(state.scene_revision, state.camera_revision)
                    || r.samples != samples
                {
                    return Err(error(
                        Status::InvalidState,
                        "OIDN 3 input changed before push",
                    ));
                }
                if r.sequence
                    .as_ref()
                    .is_none_or(|s| start.elapsed() > s.timeout)
                {
                    return Err(error(Status::Timeout, "Timed out waiting for OIDN 3"));
                }
                Ok(())
            },
            deferred,
        )?;
        if !deferred {
            super::super::context_result(
                self.take_completion()?
                    .verify(&self.engine.inner.gpu, "OIDN 3 frame"),
            )?;
        }
        Ok(())
    }

    fn take_completion(&self) -> Result<crate::native_completion::Stages> {
        self.with(|state, id| {
            Ok(std::mem::take(
                &mut state.renders.get_mut(&id).unwrap().completion,
            ))
        })
    }

    pub(in crate::api) fn end_oidn3(&self) -> Result<()> {
        self.with(|state, id| {
            let r = state.renders.get_mut(&id).unwrap();
            if !r
                .sequence
                .as_ref()
                .is_some_and(|s| matches!(s.mode, Mode::Oidn3) && !s.pushing)
            {
                return Err(error(Status::InvalidState, "No OIDN 3 sequence"));
            }
            if r.denoise.oidn3.is_some() {
                cancel_denoise(r);
                r.denoise = Denoise::default();
                r.denoiser_revision += 1;
                r.temporal = None;
                r.completion = Default::default();
                if r.viewport_direct {
                    r.viewport_direct = false;
                    r.samples = 0;
                    r.captured = 0;
                    r.capture_key = None;
                    r.published = None;
                }
            }
            r.sequence = None;
            Ok(())
        })
    }
}

/// A zero-latency OIDN 3 export. Keep the render alive until the sequence is dropped.
pub struct Oidn3Sequence {
    render: Render,
}

/// Additional OIDN 3 inputs traced at the initial pose before publishing frame zero.
pub const DEFAULT_OIDN3_WARMUP_FRAMES: u32 = 8;

impl Oidn3TemporalOptions {
    /// Bind a full-frame render without another filter before the first convergence.
    /// Perspective depth of field is supported. Uses eight warmup frames.
    pub fn begin(self, render: &Render) -> Result<Oidn3Sequence> {
        self.begin_with_warmup(render, DEFAULT_OIDN3_WARMUP_FRAMES)
    }

    /// Like begin, with 0–64 extra inputs traced at the initial pose
    /// using the first convergence's sample count.
    /// Zero disables warmup. Warmup advances automatic sample offsets and leaves output indices unchanged.
    pub fn begin_with_warmup(self, render: &Render, warmup_frames: u32) -> Result<Oidn3Sequence> {
        render.start_oidn3(self, warmup_frames)?;
        Ok(Oidn3Sequence {
            render: Render::view(render.engine(), render.id()),
        })
    }
}

impl Oidn3Sequence {
    /// Filter one fresh convergence, returning its zero-based index. Read or display the
    /// render's denoised output before the next update, convergence or drop. No tail.
    pub fn push(&mut self) -> Result<u32> {
        self.render.push_oidn3()
    }

    /// Converge and filter one frame, returning its zero-based output index.
    /// Reuses the temporal input for the raw image when no additional AOVs,
    /// JNLM or caustic estimators are requested.
    /// Read or display the output before the next frame or dropping the sequence.
    pub fn render_frame(&mut self, options: ConvergeOptions) -> Result<u32> {
        self.render_frame_mode(options, false)
    }

    /// Render one frame and encode PNG asynchronously. On Metal this waits
    /// for GPU execution and readback before returning. CPU compression can
    /// overlap the next frame.
    /// Returns the zero-based frame index and an owned job. Wait on the job for
    /// execution or encoding errors. Submit subsequent frames in order and bound
    /// the number of outstanding jobs. Uses the supplied lossless compression.
    pub fn render_frame_png(
        &mut self,
        options: ConvergeOptions,
        compression: super::super::PngCompression,
    ) -> Result<(u32, super::super::PngEncoding)> {
        if self.render.engine.inner.gpu.info.backend == wgpu::Backend::Metal {
            let frame = self.render_frame(options)?;
            let (width, height, rgba) = self.render.engine().display().read_rgba8(&self.render)?;
            let job = super::super::PngEncoding::from_rgba8(width, height, rgba, compression)?;
            return Ok((frame, job));
        }
        let frame = self.render_frame_mode(options, true)?;
        let completion = self.render.take_completion()?;
        let job = self.render.engine().display().encode_png_with_completion(
            &self.render,
            compression,
            completion,
        )?;
        Ok((frame, job))
    }

    fn render_frame_mode(&mut self, mut options: ConvergeOptions, deferred: bool) -> Result<u32> {
        let direct = self.render.with(|state, id| {
            let r = &state.renders[&id];
            Ok(r.can_capture_viewport())
        })?;
        let samples = options.samples;
        let progress = direct.then(|| options.on_progress.take()).flatten();
        self.render.converge_inner(options, None, None, direct)?;
        let frame = self.render.push_oidn3_mode(deferred && direct)?;
        if let Some(mut progress) = progress {
            progress(ConvergeProgress {
                stage: ConvergeStage::Final,
                samples,
                target_samples: samples,
            });
        }
        Ok(frame)
    }

    /// Clear history before a cut. The next index and sample offset are unchanged.
    pub fn reset(&mut self) -> Result<()> {
        self.render.reset_temporal_history()
    }
}

impl Drop for Oidn3Sequence {
    fn drop(&mut self) {
        let _ = self.render.end_oidn3();
    }
}

/// Builtin window bound to one render. Keep the render alive until flush returns None
/// or drop the sequence to discard pending outputs.
pub struct TemporalSequence {
    filter: TemporalDenoiser,
    render: Render,
    closed: bool,
}

impl TemporalDenoiser {
    /// Begin before the first convergence. Use render-resolution AOVs on the same engine.
    pub fn begin(self, render: &Render) -> crate::Result<TemporalSequence> {
        self.begin_at(render, 0)
    }

    /// Starts at `first` with storage for at most `frame_count` inputs.
    /// The count must be positive and includes inputs across cuts. Flushing
    /// early is allowed. Pushing beyond the bound returns an error.
    pub fn begin_bounded(
        mut self,
        render: &Render,
        first: u32,
        frame_count: u32,
    ) -> crate::Result<TemporalSequence> {
        if frame_count == 0 {
            return Err("Expected a positive temporal frame count".into());
        }
        self.frame_count = Some(frame_count);
        self.begin_at(render, first)
    }

    /// Like begin, with an explicit initial output index for a subrange.
    pub fn begin_at(self, render: &Render, first: u32) -> crate::Result<TemporalSequence> {
        let guide = self.guide_rule(render)?;
        if self.options().reflection_motion && !render.settings()?.capture_reflections {
            return Err("Enable capture_reflections for reflection motion before beginning".into());
        }
        render.attach_sequence(Mode::Builtin { oidn_guides: guide }, first, 0)?;
        Ok(TemporalSequence {
            filter: self,
            render: Render::view(render.engine(), render.id()),
            closed: false,
        })
    }
}

impl TemporalSequence {
    /// Consume the latest fresh convergence. None means more future frames are needed.
    pub fn push(&mut self) -> crate::Result<Option<OfflineFrame>> {
        if self.closed {
            return Err("Temporal sequence has ended".into());
        }
        let index = self.render.claim_input(true, true)?;
        self.filter.push(index, &self.render)?;
        Ok(self.filter.drain())
    }

    /// Mark a cut without discarding pending frames or restarting the index.
    pub fn reset(&mut self) {
        self.filter.cut();
    }

    /// Return one remaining frame per call. None ends the sequence and releases the render.
    pub fn flush(&mut self) -> crate::Result<Option<OfflineFrame>> {
        if self.closed {
            return Ok(None);
        }
        let frame = self.filter.flush()?;
        if frame.is_none() {
            self.close();
        }
        Ok(frame)
    }

    /// Required future inputs, adjusted to the selected plan after the first push.
    pub fn latency(&self) -> u32 {
        self.filter.latency()
    }
    /// Window selected on the first push.
    pub fn plan(&self) -> Option<TemporalPlan> {
        self.filter.plan()
    }
    /// Requested builtin settings before memory budgeting.
    pub fn options(&self) -> TemporalOptions {
        self.filter.options()
    }
    #[doc(hidden)]
    pub fn experimental_supplement_need(&mut self) -> crate::Result<crate::api::SupplementNeed> {
        self.filter.experimental_supplement_need()
    }
    #[doc(hidden)]
    pub fn experimental_supplement_attach(
        &mut self,
        pixels: &[u32],
        render: &Render,
    ) -> crate::Result<()> {
        self.filter.experimental_supplement_attach(pixels, render)
    }
    #[doc(hidden)]
    pub fn experimental_sampling(&self) -> &TemporalDenoiser {
        &self.filter
    }

    fn close(&mut self) {
        if !self.closed {
            self.closed = true;
            self.render.detach_sequence();
        }
    }
}

impl Drop for TemporalSequence {
    fn drop(&mut self) {
        self.close();
    }
}
