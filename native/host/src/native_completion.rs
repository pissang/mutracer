//! wgpu's queue callback also fires for failed Metal command buffers. Retain
//! each buffer submitted while recording a batch, then check execution
//! before credit. Metal queue forwarding avoids mixing wgpu and raw encoding.
/// Wake the blocking convergence loop at completion while ordinary SDK polls
/// keep their nonblocking budget. A wake only requests another retirement check.
#[derive(Default)]
pub(crate) struct Wake {
    state: std::sync::Mutex<WakeState>,
    ready: std::sync::Condvar,
}
#[derive(Default)]
struct WakeState {
    signalled: bool,
    submitted: Option<std::time::Instant>,
}
thread_local! {static WAKE:std::cell::RefCell<Option<std::sync::Arc<Wake>>>=const{std::cell::RefCell::new(None)};}
impl Wake {
    pub(crate) fn during<T>(self: &std::sync::Arc<Self>, f: impl FnOnce() -> T) -> T {
        struct Reset(Option<std::sync::Arc<Wake>>);
        impl Drop for Reset {
            fn drop(&mut self) {
                WAKE.replace(self.0.take());
            }
        }
        let _previous = Reset(WAKE.replace(Some(self.clone())));
        f()
    }
    pub(crate) fn wait(&self, budget: std::time::Duration) {
        let state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        // Short flights keep the original fallback. Once a native CB exceeds
        // two 16 ms batch budgets, let its completion handler wake this caller.
        // The bounded timeout still services loss, cancellation and deadlines.
        let budget = if state
            .submitted
            .is_some_and(|t| t.elapsed() >= std::time::Duration::from_millis(32))
        {
            std::time::Duration::from_millis(8)
        } else {
            budget
        };
        let (mut state, _) = self
            .ready
            .wait_timeout_while(state, budget, |s| !s.signalled)
            .unwrap_or_else(|e| e.into_inner());
        state.signalled = false;
    }
}
#[derive(Clone, Default)]
pub(crate) struct Batch {
    pub(crate) sampling_done: Option<std::sync::Arc<std::sync::atomic::AtomicBool>>,
    sampling: Vec<usize>,
    #[cfg(all(test, target_os = "macos"))]
    injected_hangs: Vec<usize>,
    #[cfg(target_os = "macos")]
    buffers: Vec<(MetalBuffer, bool)>,
    #[cfg(test)]
    pub(crate) injected_error: Option<String>,
    pub(crate) deadline: Option<std::time::Instant>,
    pub(crate) sampling_started: Option<std::time::Instant>,
}

impl Batch {
    #[cfg(all(test, target_os = "macos"))]
    pub(crate) fn compute_commands(&self) -> usize {
        self.buffers.iter().filter(|(_, compute)| *compute).count()
    }

    pub(crate) fn sampling_gpu_ms(&self) -> Option<f64> {
        #[cfg(target_os = "macos")]
        {
            use objc2_metal::{MTLCommandBuffer, MTLCommandBufferStatus};
            self.sampling_started?;
            // A replayable sampling copy is not a second timed trace.
            let traces = self.sampling.iter().filter_map(|&i| {
                let (buffer, compute) = &self.buffers[i];
                compute.then_some(buffer)
            });
            let mut ms = 0.;
            for cb in traces {
                let start = cb.GPUStartTime();
                let end = cb.GPUEndTime();
                if cb.status() != MTLCommandBufferStatus::Completed || !(start > 0. && end > start)
                {
                    return None;
                }
                ms += (end - start) * 1000.;
            }
            (ms > 0.).then_some(ms)
        }
        #[cfg(not(target_os = "macos"))]
        {
            None
        }
    }
}
// SAFETY: the retained Metal objects are never encoded or committed through
// this type. After capture, only the thread-safe status/error getters and
// retain/release are used. Registry ownership serializes access across polls.
#[cfg(target_os = "macos")]
unsafe impl Send for Batch {}

// Each recording belongs to the calling thread and spans encoding plus submit,
// including wgpu's upload/barrier buffers. Background preparation on another
// thread cannot be charged to this flight. Nesting restores the outer scope.
#[cfg(target_os = "macos")]
std::thread_local! {
    static RECORDINGS: std::cell::RefCell<Vec<Batch>> = const { std::cell::RefCell::new(Vec::new()) };
}
pub(crate) struct Recording(std::marker::PhantomData<*mut ()>);
impl Recording {
    pub(crate) fn new() -> Self {
        #[cfg(target_os = "macos")]
        RECORDINGS.with_borrow_mut(|stack| stack.push(Batch::default()));
        Self(std::marker::PhantomData)
    }
    // Append the next queue submission to the original flight. The deadline,
    // checkpoint, command indices and accumulated GPU time cover the whole sample.
    pub(crate) fn resume(_batch: Batch) -> Self {
        #[cfg(target_os = "macos")]
        RECORDINGS.with_borrow_mut(|stack| stack.push(_batch));
        Self(std::marker::PhantomData)
    }
    pub(crate) fn finish_sampling(self, _gpu: &crate::GpuDevice, _count: u32) -> Batch {
        #[allow(unused_mut)]
        let mut batch = self.finish();
        #[cfg(test)]
        {
            let mut hook = _gpu.completion_test.lock().unwrap();
            hook.submissions += _count;
            batch.inject_hang(&mut hook, "sampling");
        }
        batch
    }
    pub(crate) fn finish(self) -> Batch {
        #[cfg(target_os = "macos")]
        {
            let batch = RECORDINGS.with_borrow_mut(|stack| stack.pop().unwrap());
            std::mem::forget(self);
            batch
        }
        #[cfg(not(target_os = "macos"))]
        {
            Batch::default()
        }
    }
}
impl Drop for Recording {
    fn drop(&mut self) {
        #[cfg(target_os = "macos")]
        RECORDINGS.with_borrow_mut(|stack| {
            stack.pop().unwrap();
        });
    }
}

// wgpu-hal 30's Metal encoder uses this budget for not-yet-submitted
// command buffers. Imported devices use the same multi-pass encoder budget.
#[cfg(target_os = "macos")]
pub(crate) const METAL_COMMAND_BUFFER_CAPACITY: usize = 4096;

#[cfg(target_os = "macos")]
type MetalBuffer =
    objc2::rc::Retained<objc2::runtime::ProtocolObject<dyn objc2_metal::MTLCommandBuffer>>;
#[cfg(target_os = "macos")]
type MetalQueue =
    objc2::rc::Retained<objc2::runtime::ProtocolObject<dyn objc2_metal::MTLCommandQueue>>;

#[cfg(target_os = "macos")]
pub(crate) fn observe_queue(queue: MetalQueue) -> MetalQueue {
    use objc2::rc::Retained;
    use std::ffi::c_void;
    unsafe extern "C" {
        fn mt_native_observe_metal_queue(
            queue: *mut c_void,
            record: extern "C" fn(*mut c_void, bool, bool),
        ) -> *mut c_void;
    }
    extern "C" fn record(buffer: *mut c_void, sampling: bool, compute: bool) {
        RECORDINGS.with_borrow_mut(|stack| {
            if let Some(batch) = stack.last_mut() {
                if sampling && compute {
                    type Signal = (
                        std::sync::Arc<std::sync::atomic::AtomicBool>,
                        Option<std::sync::Arc<Wake>>,
                    );
                    extern "C" fn finish(notice: *mut c_void) {
                        let signal = unsafe { Box::from_raw(notice.cast::<Signal>()) };
                        signal.0.store(true, std::sync::atomic::Ordering::Release);
                        if let Some(wake) = signal.1 {
                            let mut state = wake.state.lock().unwrap_or_else(|e| e.into_inner());
                            state.submitted = None;
                            state.signalled = true;
                            wake.ready.notify_one();
                        }
                    }
                    unsafe extern "C" {
                        fn mt_native_on_complete(
                            buffer: *mut c_void,
                            notice: *mut c_void,
                            finish: extern "C" fn(*mut c_void),
                        );
                    }
                    let done = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
                    let wake = WAKE.with_borrow(Clone::clone);
                    if let Some(wake) = &wake {
                        wake.state
                            .lock()
                            .unwrap_or_else(|e| e.into_inner())
                            .submitted = Some(std::time::Instant::now());
                    }
                    let notification = Box::new((done.clone(), wake));
                    unsafe {
                        mt_native_on_complete(buffer, Box::into_raw(notification).cast(), finish);
                    }
                    batch.sampling_done = Some(done);
                }
                if sampling {
                    batch.sampling.push(batch.buffers.len());
                }
                batch
                    .buffers
                    .push((unsafe { Retained::retain(buffer.cast()).unwrap() }, compute));
            }
        });
    }
    // SAFETY: the forwarding queue holds the original queue and returns +1.
    unsafe {
        Retained::from_raw(
            mt_native_observe_metal_queue(Retained::as_ptr(&queue) as *mut c_void, record).cast(),
        )
        .unwrap()
    }
}

#[cfg(test)]
#[derive(Default)]
pub(crate) struct TestState {
    pub hangs: std::collections::VecDeque<&'static str>,
    #[cfg(target_os = "macos")]
    pub discard_pending_writes: bool,
    pub failed_stage: Option<&'static str>,
    pub submissions: u32,
}

#[derive(Clone, Default)]
pub(crate) struct ObservedQueue(bool);
impl ObservedQueue {
    pub(crate) fn new(queue: &wgpu::Queue) -> Self {
        #[cfg(target_os = "macos")]
        if let Some(hal) = unsafe { queue.as_hal::<wgpu::hal::api::Metal>() } {
            unsafe extern "C" {
                fn mt_native_is_observed_metal_queue(queue: *mut std::ffi::c_void) -> bool;
            }
            let raw = hal.as_raw();
            if unsafe {
                mt_native_is_observed_metal_queue(
                    (raw as *const objc2::runtime::ProtocolObject<
                        dyn objc2_metal::MTLCommandQueue,
                    >)
                        .cast_mut()
                        .cast(),
                )
            } {
                return Self(true);
            }
        }
        let _ = queue;
        Self::default()
    }
    pub(crate) fn available(&self) -> bool {
        self.0
    }
}

pub(crate) fn request_device(
    adapter: &wgpu::Adapter,
    descriptor: &wgpu::DeviceDescriptor<'_>,
) -> crate::Result<(wgpu::Device, wgpu::Queue)> {
    #[cfg(target_os = "macos")]
    if !adapter.features().contains(descriptor.required_features)
        || !descriptor.required_limits.check_limits(&adapter.limits())
        || (descriptor
            .required_features
            .intersects(wgpu::Features::all_experimental_mask())
            && !descriptor.experimental_features.is_enabled())
    {
        // Preserve wgpu's ordinary validation and error types. HAL opening and
        // create_device_from_hal assume these preconditions were checked already.
        return Ok(pollster::block_on(adapter.request_device(descriptor))?);
    }
    #[cfg(target_os = "macos")]
    if let Some(hal) = unsafe { adapter.as_hal::<wgpu::hal::api::Metal>() } {
        use objc2::Message;
        use wgpu::hal::{Adapter as _, Queue as _};
        // SAFETY: open through this adapter with the exact requested features
        // and limits; replace only the queue with a forwarding Metal object.
        let mut opened = unsafe {
            hal.open(
                descriptor.required_features,
                &descriptor.required_limits,
                &descriptor.memory_hints,
            )?
        };
        let period = unsafe { opened.queue.get_timestamp_period() };
        let observed = observe_queue(opened.queue.as_raw().retain());
        opened.queue = unsafe { wgpu::hal::metal::Queue::queue_from_raw(observed, period) };
        drop(hal);
        return Ok(unsafe {
            adapter.create_device_from_hal::<wgpu::hal::api::Metal>(opened, descriptor)?
        });
    }
    Ok(pollster::block_on(adapter.request_device(descriptor))?)
}

impl Batch {
    #[cfg(test)]
    fn inject_hang(&mut self, hook: &mut TestState, stage: &str) {
        let Some(&fault) = hook.hangs.front() else {
            return;
        };
        const SHARED: &str = "(wgpu internal) PendingWrites";
        let _label = match (stage, fault) {
            ("sampling", "second trace" | "second emission") => None,
            ("sampling", "trace and mirror") => Some("MuTracer batched path trace"),
            ("sampling", "sample upload") => Some(crate::sampling_batch::UPLOAD_LABEL),
            ("sampling", "shared upload") => Some(SHARED),
            ("sampling", "sample clear") => Some("MuTracer path trace sample"),
            ("sampling", "checkpoint") => Some("Sampling checkpoint"),
            _ if stage == fault => None,
            _ => return,
        };
        hook.hangs.pop_front();
        #[cfg(target_os = "macos")]
        {
            use objc2_metal::MTLCommandBuffer;
            // A collateral discard that includes a shared write takes
            // precedence over an otherwise recoverable compute failure.
            let named = |name: &str| {
                self.buffers
                    .iter()
                    .position(|(buffer, _)| buffer.label().is_some_and(|l| l.to_string() == name))
            };
            let failed = hook
                .discard_pending_writes
                .then(|| named(SHARED))
                .flatten()
                .or_else(|| match _label {
                    Some(label) => named(label),
                    None if matches!(fault, "second trace" | "second emission") => self
                        .sampling
                        .iter()
                        .copied()
                        .filter(|&i| {
                            let (buffer, compute) = &self.buffers[i];
                            *compute
                                && buffer.label().is_some_and(|l| {
                                    let label = l.to_string();
                                    if fault == "second emission" {
                                        label == crate::caustics::EMISSION_LABEL
                                    } else {
                                        matches!(
                                            label.as_str(),
                                            "MuTracer batched path trace" | "MuTracer path trace"
                                        )
                                    }
                                })
                        })
                        .nth(1),
                    None => self.buffers.iter().position(|(_, compute)| *compute),
                })
                .unwrap_or_else(|| panic!("no command for {fault}"));
            self.injected_hangs.push(failed);
            if fault == "trace and mirror" {
                let mirror = named("(wgpu internal) Signal").expect("missing sample mirror");
                assert!(self.buffers[failed].1 && !self.buffers[mirror].1 && mirror > failed);
                self.injected_hangs.push(mirror);
            }
        }
        self.injected_error = Some("controlled Metal hang".into());
    }

    // A failed shared upload or history copy leaves inputs untrustworthy.
    pub(crate) fn claim_hang_replay(
        &self,
        retried: Option<&std::sync::atomic::AtomicBool>,
    ) -> bool {
        self.replayable_hang()
            && retried.is_some_and(|flag| !flag.swap(true, std::sync::atomic::Ordering::Relaxed))
    }

    #[cfg(target_os = "macos")]
    fn replayable_command(&self, index: usize) -> bool {
        use objc2_metal::MTLCommandBuffer;
        let (buffer, compute) = &self.buffers[index];
        // The observer retains sampling ownership of scratch clears and sample
        // metadata copies. A final Signal label alone cannot establish that.
        *compute
            || self.sampling.contains(&index)
            || (!self.sampling.is_empty()
                && buffer
                    .label()
                    .is_some_and(|label| label.to_string() == crate::sampling_batch::UPLOAD_LABEL))
    }

    pub(crate) fn replayable_hang(&self) -> bool {
        #[cfg(target_os = "macos")]
        {
            use objc2_metal::{MTLCommandBuffer, MTLCommandBufferStatus as Status};
            let mut failed = false;
            for (index, (buffer, _)) in self.buffers.iter().enumerate() {
                if buffer.status() == Status::Completed {
                    #[cfg(test)]
                    if self.injected_hangs.contains(&index) {
                        if !self.replayable_command(index) {
                            return false;
                        }
                        failed = true;
                    }
                    continue;
                }
                if buffer.status() != Status::Error
                    || !self.replayable_command(index)
                    || !buffer.error().is_some_and(|e| {
                        metal_hang(
                            &e.domain().to_string(),
                            e.code(),
                            &e.localizedDescription().to_string(),
                        )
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

    pub(crate) fn check_deadline(&self) -> crate::Result<()> {
        if self
            .deadline
            .is_some_and(|deadline| std::time::Instant::now() >= deadline)
        {
            return Err(crate::status::fail(
                crate::Status::ContextFailed,
                "Metal sampling flight exceeded its 30 second completion deadline",
            ));
        }
        Ok(())
    }
    // None stops submission on a failed command, including a failed upload.
    pub(crate) fn pending_compute(&self) -> Option<usize> {
        #[cfg(target_os = "macos")]
        {
            use objc2_metal::{MTLCommandBuffer, MTLCommandBufferStatus as Status};
            let mut pending = 0;
            for (buffer, compute) in &self.buffers {
                match buffer.status() {
                    Status::Error => return None,
                    Status::Completed => (),
                    _ => pending += usize::from(*compute),
                }
            }
            Some(pending)
        }
        #[cfg(not(target_os = "macos"))]
        None
    }

    /// Execution retirement, independent of whether the finished work succeeded.
    /// Sampling admission must not depend on another render polling its job.
    pub(crate) fn is_retired(&self) -> bool {
        #[cfg(target_os = "macos")]
        {
            use objc2_metal::{MTLCommandBuffer, MTLCommandBufferStatus};
            self.buffers.iter().all(|(buffer, _)| {
                matches!(
                    buffer.status(),
                    MTLCommandBufferStatus::Completed | MTLCommandBufferStatus::Error
                )
            })
        }
        #[cfg(not(target_os = "macos"))]
        true
    }
    /// False means native execution is still pending, even if wgpu's callback
    /// has run.
    pub(crate) fn check(&self, identity: &str) -> crate::Result<bool> {
        #[cfg(test)]
        if let Some(error) = &self.injected_error {
            if self.deadline.is_some() && !self.is_retired() {
                self.check_deadline()?;
                return Ok(false);
            }
            return Err(crate::status::fail(
                crate::Status::ContextFailed,
                format!("GPU execution failed ({identity}): {error}"),
            ));
        }
        #[cfg(target_os = "macos")]
        {
            use objc2_metal::{MTLCommandBuffer, MTLCommandBufferStatus};
            let mut complete = true;
            let mut failures = Vec::new();
            let diagnostic = std::env::var_os("MUTRACER_NATIVE_COMMAND_STATUS").as_deref()
                == Some(std::ffi::OsStr::new("1"));
            if diagnostic && self.buffers.is_empty() {
                eprintln!(
                    "NATIVE_COMMAND_STATUS {}",
                    serde_json::json!({
                        "flight": identity, "coverage": "unavailable", "buffers": 0,
                    })
                );
            }
            for (index, (buffer, compute)) in self.buffers.iter().enumerate() {
                let status = buffer.status();
                let error = (diagnostic || status == MTLCommandBufferStatus::Error)
                    .then(|| {
                        buffer.error().map(|error| {
                            serde_json::json!({
                                "domain": error.domain().to_string(), "code": error.code(),
                                "description": error.localizedDescription().to_string(),
                            })
                        })
                    })
                    .flatten();
                if diagnostic {
                    eprintln!(
                        "NATIVE_COMMAND_STATUS {}",
                        serde_json::json!({
                            "flight": identity, "buffer": index, "status": status.0,
                            "error": error, "compute": compute, "label": buffer.label().map(|label| label.to_string()),
                        })
                    );
                }
                if status == MTLCommandBufferStatus::Error {
                    failures.push(format!(
                        "Metal buffer {index} status={} compute={compute} label={:?} error={error:?}",
                        status.0, buffer.label().map(|label| label.to_string())
                    ));
                } else if status != MTLCommandBufferStatus::Completed {
                    complete = false;
                }
            }
            // The sampling callback may precede collateral discards in the
            // same submission. Wait for their statuses within the flight deadline.
            if !complete && self.deadline.is_some() {
                self.check_deadline()?;
                return Ok(false);
            }
            if !failures.is_empty() {
                let error = failures.join("; ");
                return Err(crate::status::fail(
                    crate::Status::ContextFailed,
                    format!("GPU execution failed ({identity}): {error}"),
                ));
            }
            return Ok(complete);
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = identity;
            Ok(true)
        }
    }

    /// Blocking frame boundaries can publish their CPU state only after their
    /// own observed command buffers succeed. Empty polls do not wait for the GPU.
    pub(crate) fn verify_stage(
        &mut self,
        gpu: &crate::GpuDevice,
        stage: &'static str,
    ) -> crate::Result<()> {
        #[cfg(target_os = "macos")]
        if self.buffers.is_empty() {
            return Ok(());
        }
        #[cfg(test)]
        {
            let mut hook = gpu.completion_test.lock().unwrap();
            self.inject_hang(&mut hook, stage);
            if hook.failed_stage == Some(stage) {
                hook.failed_stage = None;
                self.injected_error = Some("controlled Metal execution failure".into());
            }
        }
        if !self.is_retired() {
            crate::GpuDevice::wait(&gpu.device).map_err(|e| {
                crate::status::fail(
                    crate::Status::ContextFailed,
                    format!("GPU completion failed ({stage}): {e}"),
                )
            })?;
        }
        gpu.loss.check()?;
        self.require_success(stage)
    }

    pub(crate) fn require_success(&self, identity: &str) -> crate::Result<()> {
        if !self.check(identity)? {
            return Err(crate::status::fail(
                crate::Status::ContextFailed,
                format!("Native command buffer still pending after GPU wait ({identity})"),
            ));
        }
        Ok(())
    }
}

#[cfg(target_os = "macos")]
fn metal_hang(domain: &str, code: isize, description: &str) -> bool {
    use objc2_metal::MTLCommandBufferError as Error;
    domain == "MTLCommandBufferErrorDomain"
        && (code == Error::Timeout.0 as isize
            || (code == Error::Internal.0 as isize
                && (description.contains("kIOGPUCommandBufferCallbackErrorInnocentVictim")
                    || description
                        .contains("kIOGPUCommandBufferCallbackErrorImpactingInteractivity"))))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(target_os = "macos")]
    #[test]
    fn only_metal_timeouts_and_collateral_discards_are_hangs() {
        let domain = "MTLCommandBufferErrorDomain";
        let victim = "Discarded (00000005:kIOGPUCommandBufferCallbackErrorInnocentVictim)";
        let interactivity = "Impacting Interactivity (0000000e:kIOGPUCommandBufferCallbackErrorImpactingInteractivity)";
        assert!(metal_hang(domain, 2, "Caused GPU Hang Error"));
        assert!(metal_hang(domain, 1, victim));
        assert!(metal_hang(domain, 1, interactivity));
        assert!(!metal_hang(domain, 1, "Internal error"));
        assert!(!metal_hang(domain, 3, victim));
        assert!(!metal_hang("other", 2, "Caused GPU Hang Error"));
    }

    #[test]
    fn injected_execution_failure_is_context_failed_and_never_success() {
        let batch = Batch {
            injected_error: Some("VK_ERROR_DEVICE_LOST".into()),
            ..Default::default()
        };
        let error = batch.check("windows test flight").unwrap_err();
        assert_eq!(
            crate::status::classify(error.as_ref(), crate::Status::Error),
            crate::Status::ContextFailed
        );
        assert!(error.to_string().contains("VK_ERROR_DEVICE_LOST"));
    }

    #[test]
    fn an_empty_completed_batch_is_successful() {
        let batch = Batch::default();
        assert!(batch.check("completed test flight").unwrap());
    }

    #[cfg(target_os = "macos")]
    #[test]
    #[ignore = "requires a real GPU; run npm run native:ci:gpu"]
    fn retirement_keeps_an_uncommitted_native_buffer_pending() {
        use objc2_metal::{MTLCommandBuffer, MTLCommandQueue};
        let gpu = crate::GpuDevice::with_backend(0).unwrap();
        let hal = unsafe { gpu.queue.as_hal::<wgpu::hal::api::Metal>() }.unwrap();
        let buffer = hal.as_raw().commandBuffer().unwrap();
        let batch = Batch {
            buffers: vec![(buffer.clone(), false)],
            ..Default::default()
        };
        assert!(!batch.is_retired());
        let done = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(true));
        *gpu.sampling_admission.flight.lock().unwrap() = Some(crate::sampling_batch::Pending::new(
            batch.clone(),
            done.clone(),
        ));
        gpu.retire_sampling();
        assert!(gpu.sampling_admission.flight.lock().unwrap().is_some());
        let other = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(true));
        gpu.release_sampling(&other);
        assert!(gpu.sampling_admission.flight.lock().unwrap().is_some());
        // Empty raw buffer solely controls status; no rendering or wgpu-owned
        // resource is encoded through this test's native object.
        buffer.commit();
        buffer.waitUntilCompleted();
        assert!(batch.is_retired());
        gpu.retire_sampling();
        assert!(gpu.sampling_admission.flight.lock().unwrap().is_none());
        batch
            .require_success("retired empty native buffer")
            .unwrap();
    }

    #[cfg(target_os = "macos")]
    #[test]
    #[ignore = "requires a real GPU; run npm run native:ci:gpu"]
    fn invalid_device_requests_keep_wgpu_validation() {
        let gpu = crate::GpuDevice::with_backend(0).unwrap();
        let mut limits = gpu.adapter.limits();
        limits.max_bind_groups += 1;
        assert!(
            request_device(
                &gpu.adapter,
                &wgpu::DeviceDescriptor {
                    required_limits: limits,
                    ..Default::default()
                }
            )
            .is_err()
        );
        assert!(
            request_device(
                &gpu.adapter,
                &wgpu::DeviceDescriptor {
                    required_limits: gpu.adapter.limits(),
                    required_features: wgpu::Features::EXPERIMENTAL_RAY_QUERY,
                    experimental_features: wgpu::ExperimentalFeatures::disabled(),
                    ..Default::default()
                }
            )
            .is_err()
        );
    }

    #[test]
    #[ignore = "requires a real GPU; run npm run native:ci:gpu"]
    #[cfg(target_os = "macos")]
    fn records_submission_of_preencoded_buffers_and_excludes_discarded_buffers() {
        let gpu = crate::GpuDevice::with_backend(0).unwrap();
        assert_eq!(gpu.info.backend, wgpu::Backend::Metal);
        let buffer = gpu.device.create_buffer(&wgpu::BufferDescriptor {
            label: None,
            size: 16,
            usage: wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        let mut encoder = gpu.device.create_command_encoder(&Default::default());
        encoder.clear_buffer(&buffer, 0, None);
        let commands = encoder.finish();
        let recording = Recording::new();
        gpu.queue.submit([commands]);
        let batch = recording.finish();
        assert!(
            !batch.buffers.is_empty(),
            "preencoded submission was not observed"
        );
        crate::GpuDevice::wait(&gpu.device).unwrap();
        assert!(batch.check("preencoded submission").unwrap());

        let recording = Recording::new();
        let mut encoder = gpu.device.create_command_encoder(&Default::default());
        encoder.clear_buffer(&buffer, 0, None);
        drop(encoder.finish());
        let batch = recording.finish();
        assert!(
            batch.buffers.is_empty(),
            "discarded buffer was charged to a flight"
        );
        assert!(batch.check("discarded encoder").unwrap());
    }
}

/// Batches that must succeed together before a frame can be delivered.
/// Sampling flights still retire individually for progress and timing. A caller
/// may move the remaining checks to the async readback job without waiting here.
#[derive(Default)]
pub(crate) struct Stages(Vec<Batch>);

impl Stages {
    pub(crate) fn finish(&mut self, recording: Recording) {
        self.0.push(recording.finish());
    }

    pub(crate) fn include(&mut self, batch: Option<Batch>) {
        self.0.extend(batch);
    }

    pub(crate) fn verify(self, gpu: &crate::GpuDevice, stage: &'static str) -> crate::Result<()> {
        for mut batch in self.0 {
            batch.verify_stage(gpu, stage)?;
        }
        Ok(())
    }
}
