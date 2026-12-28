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

impl Batch {
    /// Separate Metal GPU execution time for caustic photon emission vs camera
    /// gather passes so photon chunking adapts to actual emission cost.
    pub(crate) fn caustic_gpu_ms(&self) -> (Option<f64>, Option<f64>) {
        #[cfg(target_os = "macos")]
        {
            use objc2_metal::{MTLCommandBuffer, MTLCommandBufferStatus};
            let mut emission = 0.0;
            let mut gather = 0.0;
            let mut has_emission = false;
            let mut has_gather = false;
            for &i in &self.sampling {
                let (cb, compute) = &self.buffers[i];
                if !*compute {
                    continue;
                }
                let start = cb.GPUStartTime();
                let end = cb.GPUEndTime();
                if cb.status() != MTLCommandBufferStatus::Completed || !(start > 0. && end > start)
                {
                    return (None, None);
                }
                let ms = (end - start) * 1000.0;
                let label = cb.label().map(|l| l.to_string());
                if label.as_deref() == Some(crate::caustics::EMISSION_LABEL) {
                    emission += ms;
                    has_emission = true;
                } else {
                    gather += ms;
                    has_gather = true;
                }
            }
            (
                has_emission.then_some(emission),
                has_gather.then_some(gather),
            )
        }
        #[cfg(not(target_os = "macos"))]
        {
            (None, None)
        }
    }

    /// Peak single-command-buffer Metal GPU execution time across sampling
    /// passes, split by caustic photon emission vs camera gather/beauty strips.
    pub(crate) fn sampling_peak_gpu_ms(&self) -> (Option<f64>, Option<f64>) {
        #[cfg(target_os = "macos")]
        {
            use objc2_metal::{MTLCommandBuffer, MTLCommandBufferStatus};
            let mut emission = 0.0_f64;
            let mut trace = 0.0_f64;
            let mut has_emission = false;
            let mut has_trace = false;
            for &i in &self.sampling {
                let (cb, compute) = &self.buffers[i];
                if !*compute {
                    continue;
                }
                let start = cb.GPUStartTime();
                let end = cb.GPUEndTime();
                if cb.status() != MTLCommandBufferStatus::Completed || !(start > 0. && end > start)
                {
                    return (None, None);
                }
                let ms = (end - start) * 1000.0;
                let label = cb.label().map(|l| l.to_string());
                if label.as_deref() == Some(crate::caustics::EMISSION_LABEL) {
                    emission = emission.max(ms);
                    has_emission = true;
                } else {
                    trace = trace.max(ms);
                    has_trace = true;
                }
            }
            (has_emission.then_some(emission), has_trace.then_some(trace))
        }
        #[cfg(not(target_os = "macos"))]
        {
            (None, None)
        }
    }

    /// Peak single-command-buffer Metal GPU execution time for temporal beauty
    /// vs temporal AOV strips so hot raster regions govern strip sizing instead
    /// of being diluted by fast sky/wall strips.
    pub(crate) fn producer_peak_gpu_ms(&self) -> (Option<f64>, Option<f64>) {
        #[cfg(target_os = "macos")]
        {
            use objc2_metal::{MTLCommandBuffer, MTLCommandBufferStatus};
            let mut beauty = 0.0_f64;
            let mut aov = 0.0_f64;
            let mut other = 0.0_f64;
            let mut has_beauty = false;
            let mut has_aov = false;
            let mut has_other = false;
            for (cb, compute) in &self.buffers {
                if !*compute {
                    continue;
                }
                let start = cb.GPUStartTime();
                let end = cb.GPUEndTime();
                if cb.status() != MTLCommandBufferStatus::Completed || !(start > 0. && end > start)
                {
                    return (None, None);
                }
                let ms = (end - start) * 1000.0;
                let label = cb.label().map(|l| l.to_string());
                match label.as_deref() {
                    Some("MuTracer temporal beauty sample") => {
                        beauty = beauty.max(ms);
                        has_beauty = true;
                    }
                    Some("MuTracer temporal AOV") => {
                        aov = aov.max(ms);
                        has_aov = true;
                    }
                    _ => {
                        other = other.max(ms);
                        has_other = true;
                    }
                }
            }
            let beauty_ms = if has_beauty {
                Some(beauty)
            } else if !has_aov && has_other {
                Some(other)
            } else {
                None
            };
            let aov_ms = has_aov.then_some(aov);
            (beauty_ms, aov_ms)
        }
        #[cfg(not(target_os = "macos"))]
        {
            (None, None)
        }
    }

    /// Peak single-command-buffer GPU execution time across all compute command
    /// buffers in this batch.
    pub(crate) fn max_compute_gpu_ms(&self) -> Option<f64> {
        #[cfg(target_os = "macos")]
        {
            use objc2_metal::{MTLCommandBuffer, MTLCommandBufferStatus};
            let mut peak = 0.0_f64;
            let mut count = 0usize;
            for (cb, compute) in &self.buffers {
                if !*compute {
                    continue;
                }
                let start = cb.GPUStartTime();
                let end = cb.GPUEndTime();
                if cb.status() != MTLCommandBufferStatus::Completed || !(start > 0. && end > start)
                {
                    return None;
                }
                peak = peak.max((end - start) * 1000.);
                count += 1;
            }
            (count > 0 && peak > 0.).then_some(peak)
        }
        #[cfg(not(target_os = "macos"))]
        {
            None
        }
    }

    /// Returns true if any recorded Metal command buffer already entered Error.
    pub(super) fn has_error(&self) -> bool {
        #[cfg(target_os = "macos")]
        {
            use objc2_metal::{MTLCommandBuffer, MTLCommandBufferStatus as Status};
            self.buffers
                .iter()
                .any(|(cb, _)| cb.status() == Status::Error)
        }
        #[cfg(not(target_os = "macos"))]
        false
    }

    /// Wait for all recorded compute command buffers to retire. Returns true if
    /// any command buffer entered `MTLCommandBufferStatus::Error`.
    pub(super) fn drain_compute(&self) -> bool {
        #[cfg(target_os = "macos")]
        {
            use objc2_metal::{MTLCommandBuffer, MTLCommandBufferStatus as Status};
            for (cb, compute) in &self.buffers {
                match cb.status() {
                    Status::Error => return true,
                    Status::Completed => (),
                    _ if *compute => {
                        cb.waitUntilCompleted();
                        if cb.status() == Status::Error {
                            return true;
                        }
                    }
                    _ => (),
                }
            }
            false
        }
        #[cfg(not(target_os = "macos"))]
        false
    }

    /// Wait on the oldest unretired compute command buffer while more than
    /// `max_in_flight` compute command buffers are still executing. Returns true
    /// if any observed command buffer in this batch has already failed.
    pub(super) fn pace_in_flight(&self, _max_in_flight: usize) -> bool {
        #[cfg(target_os = "macos")]
        {
            use objc2_metal::{MTLCommandBuffer, MTLCommandBufferStatus as Status};
            let mut unretired = Vec::new();
            for (cb, compute) in &self.buffers {
                match cb.status() {
                    Status::Error => return true,
                    Status::Completed => (),
                    _ if *compute => unretired.push(cb),
                    _ => (),
                }
            }
            if unretired.len() >= _max_in_flight {
                let to_wait = unretired.len() - _max_in_flight + 1;
                for cb in unretired.into_iter().take(to_wait) {
                    cb.waitUntilCompleted();
                    if cb.status() == Status::Error {
                        return true;
                    }
                }
            }
            false
        }
        #[cfg(not(target_os = "macos"))]
        false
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
        if *compute {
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
    /// Verify all staged batches (e.g. independent producer + reconstruction).
    /// Checks every stage before deciding whether replay is permitted: any fatal
    /// error (device loss, shared upload failure, non-hang error) wins over a
    /// recoverable hang on another stage.
    ///
    /// Returns `Ok(Some(gpu_ms))` when all stages succeed, `Ok(None)` when a
    /// recoverable hang occurred and `allow_retry` is true, or `Err` on fatal /
    /// exhausted failure.
    pub(crate) fn verify_independent(
        self,
        gpu: &GpuDevice,
        producer_stage: &'static str,
        reconstruction: Option<Batch>,
        reconstruction_stage: &'static str,
        allow_retry: bool,
    ) -> crate::Result<Option<(Option<f64>, Option<f64>)>> {
        let mut interrupted = None;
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
        for (mut batch, stage, scope, is_producer) in work {
            match batch.verify_stage_with_scope(gpu, stage, scope) {
                Ok(()) => {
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
                }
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
            native_log!("{error}; replaying {producer_stage} with smaller strips");
            return Ok(None);
        }
        Ok(Some((
            has_beauty.then_some(beauty_ms),
            has_aov.then_some(aov_ms),
        )))
    }

    /// Verify compute-only stages (e.g. spatial OIDN or interactive filter).
    /// Returns `Ok(true)` on success, `Ok(false)` when a recoverable hang
    /// occurred and `allow_retry` is true, or `Err` on fatal/exhausted error.
    pub(crate) fn verify_compute(
        self,
        gpu: &GpuDevice,
        stage: &'static str,
        allow_retry: bool,
    ) -> crate::Result<bool> {
        let mut interrupted = None;
        for mut batch in self.0 {
            match batch.verify_stage_with_scope(gpu, stage, ReplayScope::ComputeOnly) {
                Ok(()) => {}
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
            native_log!("{error}; replaying {stage}");
            return Ok(false);
        }
        Ok(true)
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
