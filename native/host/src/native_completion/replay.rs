//! Unified command-buffer failure classification and replay policy.
//! Cumulative sampling restores checkpoints; independent frames and compute
//! stages discard failed outputs and replay once at reduced granularity.
use super::{Batch, Recording, Stages};
use crate::GpuDevice;

/// Controls which failed command buffers within a batch are eligible for replay.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum ReplayScope {
    /// Only failed compute command buffers may be replayed.
    ComputeOnly,
    /// Compute buffers, sampling-owned buffers, and private `UPLOAD_LABEL`
    /// copies may be replayed. Shared uploads and checkpoints are never replayed.
    Sampling,
    /// Compute buffers, sampling-owned buffers, and collateral `InnocentVictim`
    /// `(wgpu internal) Transit` buffers following a failed compute buffer may
    /// be replayed. Shared uploads and isolated transitions are never replayed.
    IndependentFrame,
}

/// Outcome of verifying a GPU batch or multi-stage submission.
pub(crate) enum VerifyError {
    /// Recoverable Metal hang / interactivity / collateral discard within scope
    /// while the GPU device remains healthy.
    RecoverableHang(crate::Result<()>),
    /// Device loss, shared upload failure, checkpoint failure, non-hang Metal
    /// error, or still-pending command buffer after wait.
    Fatal(Box<dyn std::error::Error>),
}

// Prepared samples can enqueue several strips at once. Metal overlaps
// tiling with rasterization. Count that time only once in the batch sum
// and the governor's peak strip estimate.
#[cfg(any(target_os = "macos", test))]
fn strip_seconds(previous_end: &mut f64, start: f64, end: f64) -> f64 {
    let seconds = (end - start.max(*previous_end)).max(0.);
    *previous_end = previous_end.max(end);
    seconds
}

#[test]
fn overlapping_fragment_strips_exclude_duplicates_and_idle_gaps() {
    let mut end = 0.;
    assert_eq!(strip_seconds(&mut end, 1., 5.), 4.);
    assert_eq!(strip_seconds(&mut end, 3., 4.), 0.);
    assert_eq!(strip_seconds(&mut end, 4., 7.), 2.);
    assert_eq!(strip_seconds(&mut end, 9., 12.), 3.);
}

impl Batch {
    pub(crate) fn sampling_gpu_ms(&self) -> Option<f64> {
        self.sampling_started?;
        let mut total = 0.;
        let valid = self.for_each_compute_ms(true, |_, ms| total += ms);
        (valid && total > 0.).then_some(total)
    }

    /// Visit each completed compute command buffer's `(label, gpu_ms)`.
    /// Returns `false` if any compute buffer is uncompleted or lacks valid timestamps.
    #[cfg(target_os = "macos")]
    fn for_each_compute_ms(
        &self,
        sampling_only: bool,
        mut visit: impl FnMut(Option<&str>, f64),
    ) -> bool {
        let mut previous_end = 0.0_f64;
        let mut inspect = |index: usize| -> bool {
            let (cb, compute) = &self.buffers[index];
            let Some(compute) = compute else { return true };
            let Some((start, end)) = super::pacing::gpu_interval(cb) else {
                return false;
            };
            let seconds = if self.fragment_sampling {
                strip_seconds(&mut previous_end, start, end)
            } else {
                end - start
            };
            visit(compute.label.as_deref(), seconds * 1000.);
            true
        };
        if sampling_only {
            self.sampling.iter().copied().all(&mut inspect)
        } else {
            (0..self.buffers.len()).all(&mut inspect)
        }
    }

    #[cfg(not(target_os = "macos"))]
    fn for_each_compute_ms(
        &self,
        _sampling_only: bool,
        _visit: impl FnMut(Option<&str>, f64),
    ) -> bool {
        false
    }

    /// Separate Metal GPU execution time for caustic photon emission vs camera
    /// gather passes. When `peak` is true, returns the slowest single strip per
    /// class; otherwise returns the total per class.
    fn sampling_split_ms(&self, peak: bool) -> (Option<f64>, Option<f64>) {
        let mut emission = 0.0_f64;
        let mut trace = 0.0_f64;
        let mut has_emission = false;
        let mut has_trace = false;
        let ok = self.for_each_compute_ms(true, |label, ms| {
            if label == Some(crate::caustics::EMISSION_LABEL) {
                emission = if peak {
                    emission.max(ms)
                } else {
                    emission + ms
                };
                has_emission = true;
            } else {
                trace = if peak { trace.max(ms) } else { trace + ms };
                has_trace = true;
            }
        });
        if !ok {
            return (None, None);
        }
        (has_emission.then_some(emission), has_trace.then_some(trace))
    }

    /// Total Metal GPU time split into `(caustic_emission_ms, camera_gather_ms)`.
    pub(crate) fn caustic_gpu_ms(&self) -> (Option<f64>, Option<f64>) {
        self.sampling_split_ms(false)
    }

    /// Peak single-strip Metal GPU time split into `(caustic_emission_ms, trace_ms)`.
    pub(crate) fn sampling_peak_gpu_ms(&self) -> (Option<f64>, Option<f64>) {
        self.sampling_split_ms(true)
    }

    /// Peak single-strip Metal GPU time for temporal beauty vs temporal AOV
    /// passes so hot raster regions govern strip sizing.
    pub(crate) fn producer_peak_gpu_ms(&self) -> (Option<f64>, Option<f64>) {
        use crate::gpu_schedule::{TEMPORAL_AOV, TEMPORAL_BEAUTY, TEMPORAL_CENTER};
        let mut beauty = 0.0_f64;
        let mut aov = 0.0_f64;
        let ok = self.for_each_compute_ms(false, |label, ms| match label {
            Some(TEMPORAL_BEAUTY) => beauty = beauty.max(ms),
            Some(TEMPORAL_AOV | TEMPORAL_CENTER) => aov = aov.max(ms),
            _ => (),
        });
        (
            (ok && beauty > 0.).then_some(beauty),
            (ok && aov > 0.).then_some(aov),
        )
    }

    /// Peak single-command-buffer GPU execution time across all compute buffers.
    pub(crate) fn max_compute_gpu_ms(&self) -> Option<f64> {
        let mut peak = 0.0_f64;
        let mut count = 0usize;
        let ok = self.for_each_compute_ms(false, |_, ms| {
            peak = peak.max(ms);
            count += 1;
        });
        (ok && count > 0 && peak > 0.).then_some(peak)
    }

    // A failed shared upload or history copy leaves inputs untrustworthy.
    pub(crate) fn claim_hang_replay(
        &self,
        retried: Option<&std::sync::atomic::AtomicBool>,
    ) -> bool {
        self.can_replay(ReplayScope::Sampling)
            && retried.is_some_and(|flag| !flag.swap(true, std::sync::atomic::Ordering::Relaxed))
    }

    #[cfg(target_os = "macos")]
    fn replayable_command(&self, index: usize, scope: ReplayScope) -> bool {
        use objc2_metal::MTLCommandBuffer;
        let (buffer, compute) = &self.buffers[index];
        if compute.is_some() {
            return true;
        }
        match scope {
            ReplayScope::ComputeOnly => false,
            ReplayScope::Sampling | ReplayScope::IndependentFrame => {
                // The observer retains sampling ownership of scratch clears and
                // sample metadata copies. A final Signal label alone cannot establish that.
                self.sampling.contains(&index)
                    || (!self.sampling.is_empty()
                        && buffer.label().is_some_and(|label| {
                            label.to_string() == crate::sampling_batch::UPLOAD_LABEL
                        }))
            }
        }
    }

    pub(crate) fn can_replay(&self, _scope: ReplayScope) -> bool {
        #[cfg(target_os = "macos")]
        {
            use objc2_metal::{MTLCommandBuffer, MTLCommandBufferStatus as Status};
            let mut failed = false;
            for (index, (buffer, _)) in self.buffers.iter().enumerate() {
                // A discarded transition after failed independent compute only
                // initializes transient frame resources. Never exempt shared
                // uploads, ordinary sampling, or an isolated transition failure.
                let transit = _scope == ReplayScope::IndependentFrame
                    && failed
                    && buffer
                        .label()
                        .is_some_and(|label| label.to_string() == "(wgpu internal) Transit");
                if buffer.status() == Status::Completed {
                    #[cfg(test)]
                    if self.injected_hangs.contains(&index) {
                        if !self.replayable_command(index, _scope) && !transit {
                            return false;
                        }
                        failed = true;
                    }
                    continue;
                }
                if buffer.status() != Status::Error
                    || !buffer.error().is_some_and(|e| {
                        let description = e.localizedDescription().to_string();
                        (self.replayable_command(index, _scope)
                            || (transit && description.contains(INNOCENT_VICTIM)))
                            && metal_hang(&e.domain().to_string(), e.code(), &description)
                    })
                {
                    return false;
                }
                failed = true;
            }
            return failed;
        }
        #[cfg(not(target_os = "macos"))]
        false
    }

    /// Classify a batch failure under `scope`, ensuring device loss is always fatal.
    pub(crate) fn classify_failure(
        &self,
        gpu: &GpuDevice,
        scope: ReplayScope,
        error: Box<dyn std::error::Error>,
    ) -> VerifyError {
        if let Err(loss) = gpu.loss.check() {
            return VerifyError::Fatal(loss);
        }
        if self.can_replay(scope) {
            VerifyError::RecoverableHang(Err(error))
        } else {
            VerifyError::Fatal(error)
        }
    }

    /// Wait for completion (if still running) and classify any failure.
    pub(crate) fn verify_stage_with_scope(
        &mut self,
        gpu: &GpuDevice,
        stage: &'static str,
        scope: ReplayScope,
    ) -> std::result::Result<(), VerifyError> {
        match self.verify_stage(gpu, stage) {
            Ok(()) => Ok(()),
            Err(error) => Err(self.classify_failure(gpu, scope, error)),
        }
    }
}

/// Run an independent compute/ray-query stage once, verifying completion. On a
/// recoverable Metal hang, invokes `on_hang` (e.g. to shrink workload budgets
/// and clear transient outputs) and replays the stage at most once.
pub(crate) fn retry_stage<T>(
    gpu: &GpuDevice,
    stage: &'static str,
    scope: ReplayScope,
    mut run: impl FnMut(bool) -> crate::Result<T>,
    mut on_complete: impl FnMut(&T, &Batch),
    mut on_hang: impl FnMut(&T),
) -> crate::Result<T> {
    if !gpu.queue.observed.available() {
        return run(false);
    }
    let recording = Recording::new();
    let value = run(false)?;
    let mut batch = recording.finish();
    match batch.verify_stage_with_scope(gpu, stage, scope) {
        Ok(()) => {
            on_complete(&value, &batch);
            Ok(value)
        }
        Err(VerifyError::Fatal(error)) => Err(error),
        Err(VerifyError::RecoverableHang(err)) => {
            let error = err.unwrap_err();
            on_hang(&value);
            drop(value);
            drop(batch);
            native_log!("{error}; replaying {stage}");
            let recording = Recording::new();
            let value = run(true)?;
            let mut batch = recording.finish();
            batch.verify_stage(gpu, stage)?;
            on_complete(&value, &batch);
            Ok(value)
        }
    }
}

impl Stages {
    /// Verify every staged batch so any fatal error wins over a recoverable
    /// hang on another stage. Returns `Ok(true)` when all batches succeed,
    /// `Ok(false)` when a recoverable hang may be replayed, or `Err` on fatal /
    /// exhausted failure.
    fn verify_batches(
        gpu: &GpuDevice,
        batches: impl IntoIterator<Item = (Batch, &'static str, ReplayScope, bool)>,
        allow_retry: bool,
        mut on_ok: impl FnMut(&Batch, bool),
        replay_message: impl FnOnce(Box<dyn std::error::Error>),
    ) -> crate::Result<bool> {
        let mut interrupted = None;
        for (mut batch, stage, scope, is_producer) in batches {
            match batch.verify_stage_with_scope(gpu, stage, scope) {
                Ok(()) => on_ok(&batch, is_producer),
                Err(VerifyError::Fatal(error)) => return Err(error),
                Err(VerifyError::RecoverableHang(err)) => {
                    let error = err.unwrap_err();
                    if !allow_retry {
                        return Err(error);
                    }
                    interrupted = Some(error);
                }
            }
        }
        if let Some(error) = interrupted {
            replay_message(error);
            return Ok(false);
        }
        Ok(true)
    }

    /// Verify independent producer + optional reconstruction batches.
    /// Returns `Ok(Some((beauty_peak_ms, aov_peak_ms)))` on success, `Ok(None)`
    /// on recoverable hang when `allow_retry` is true, or `Err` on fatal failure.
    pub(crate) fn verify_independent(
        self,
        gpu: &GpuDevice,
        producer_stage: &'static str,
        reconstruction: Option<Batch>,
        reconstruction_stage: &'static str,
        allow_retry: bool,
    ) -> crate::Result<Option<(Option<f64>, Option<f64>)>> {
        let mut beauty_ms = 0.0_f64;
        let mut aov_ms = 0.0_f64;
        let mut has_beauty = false;
        let mut has_aov = false;
        let work = self
            .0
            .into_iter()
            .map(|b| (b, producer_stage, ReplayScope::IndependentFrame, true))
            .chain(
                reconstruction.map(|b| (b, reconstruction_stage, ReplayScope::ComputeOnly, false)),
            );
        let ok = Self::verify_batches(
            gpu,
            work,
            allow_retry,
            |batch, is_producer| {
                if is_producer {
                    let (b, a) = batch.producer_peak_gpu_ms();
                    if let Some(ms) = b {
                        beauty_ms = beauty_ms.max(ms);
                        has_beauty = true;
                    }
                    if let Some(ms) = a {
                        aov_ms = aov_ms.max(ms);
                        has_aov = true;
                    }
                }
            },
            |error| native_log!("{error}; replaying {producer_stage} with smaller strips"),
        )?;
        Ok(ok.then_some((has_beauty.then_some(beauty_ms), has_aov.then_some(aov_ms))))
    }

    /// Verify compute-only stages (e.g. spatial OIDN or interactive filter).
    pub(crate) fn verify_compute(
        self,
        gpu: &GpuDevice,
        stage: &'static str,
        allow_retry: bool,
    ) -> crate::Result<bool> {
        let work = self
            .0
            .into_iter()
            .map(|b| (b, stage, ReplayScope::ComputeOnly, false));
        Self::verify_batches(
            gpu,
            work,
            allow_retry,
            |_, _| {},
            |error| native_log!("{error}; replaying {stage}"),
        )
    }
}

#[cfg(target_os = "macos")]
const INNOCENT_VICTIM: &str = "kIOGPUCommandBufferCallbackErrorInnocentVictim";

#[cfg(target_os = "macos")]
pub(super) fn metal_hang(domain: &str, code: isize, description: &str) -> bool {
    use objc2_metal::MTLCommandBufferError as Error;
    domain == "MTLCommandBufferErrorDomain"
        && (code == Error::Timeout.0 as isize
            || (code == Error::Internal.0 as isize
                && (description.contains(INNOCENT_VICTIM)
                    || description.contains("kIOGPUCommandBufferCallbackErrorHang")
                    || description
                        .contains("kIOGPUCommandBufferCallbackErrorImpactingInteractivity"))))
}
