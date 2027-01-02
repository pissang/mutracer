//! Observe retirement once, independently of later frame verification.
#[cfg(target_os = "macos")]
use super::{MetalBuffer, RECORDINGS};
#[cfg(target_os = "macos")]
use std::{
    sync::{Arc, OnceLock},
    time::Instant,
};

#[derive(Clone, Copy, Debug)]
pub(crate) struct StripTiming {
    pub gpu_ms: Option<f64>,
    pub queue_ms: Option<f64>,
}

#[cfg(target_os = "macos")]
#[derive(Clone)]
pub(super) struct Compute {
    pub label: Option<Box<str>>,
    clock: Option<(Instant, Arc<OnceLock<Instant>>, f64)>,
}

#[cfg(target_os = "macos")]
impl Compute {
    pub(super) fn new(buffer: *mut std::ffi::c_void, label: Option<&str>) -> Self {
        use crate::gpu_schedule::{TEMPORAL_AOV, TEMPORAL_BEAUTY, TEMPORAL_CENTER};
        use std::ffi::c_void;
        let clock = matches!(
            label,
            Some(TEMPORAL_BEAUTY | TEMPORAL_AOV | TEMPORAL_CENTER)
        )
        .then(|| {
            unsafe extern "C" {
                fn mt_native_uptime() -> f64;
                fn mt_native_on_complete(
                    buffer: *mut c_void,
                    notice: *mut c_void,
                    finish: extern "C" fn(*mut c_void),
                );
            }
            extern "C" fn finish(notice: *mut c_void) {
                let done = unsafe { Arc::from_raw(notice.cast::<OnceLock<Instant>>()) };
                let _ = done.set(Instant::now());
            }
            let done = Arc::new(OnceLock::new());
            // Metal owns this reference until the completion callback, even
            // if the recording is dropped before the GPU finishes.
            unsafe {
                mt_native_on_complete(
                    buffer,
                    Arc::into_raw(done.clone()).cast_mut().cast(),
                    finish,
                );
            }
            (Instant::now(), done, unsafe { mt_native_uptime() })
        });
        Self {
            label: label.map(Into::into),
            clock,
        }
    }

    pub(super) fn timing(
        &self,
        cb: &MetalBuffer,
        previous: &mut Option<(f64, f64)>,
    ) -> StripTiming {
        let interval = gpu_interval(cb);
        let prior = std::mem::replace(previous, interval);
        let gpu_ms = interval.map(|(start, end)| (end - start) * 1000.);
        let queue_ms = interval.and_then(|(start, end)| {
            let submitted = self.clock.as_ref()?.2;
            let wall = self.wall_ms();
            // Fall back to the original conservative estimate if the
            // device timestamps don't fit the observed host interval.
            if submitted <= 0.
                || start < submitted
                || wall.is_some_and(|ms| (end - submitted) * 1000. > ms)
            {
                return Some((wall? - gpu_ms?).max(0.));
            }
            Some(queue_delay_ms(submitted, start, prior))
        });
        StripTiming { gpu_ms, queue_ms }
    }

    pub(super) fn wall_ms(&self) -> Option<f64> {
        let (submitted, done, _) = self.clock.as_ref()?;
        Some(done.get()?.duration_since(*submitted).as_secs_f64() * 1000.)
    }
}

// At most two compute strips are in flight. Only discount time the
// preceding strip actually ran inside this strip's wait interval. Gaps
// before and after it still count. Callback latency never enters the gap.
#[cfg(any(target_os = "macos", test))]
fn queue_delay_ms(submitted: f64, start: f64, prior: Option<(f64, f64)>) -> f64 {
    let busy = prior.map_or(0., |(a, b)| (b.min(start) - a.max(submitted)).max(0.));
    (start - submitted - busy).max(0.) * 1000.
}

#[test]
fn queue_delay_excludes_only_overlapping_local_work() {
    let delay = |prior| queue_delay_ms(1., 1.125, prior);
    assert_eq!(delay(None), 125.);
    assert_eq!(delay(Some((0.5, 1.))), 125.);
    assert_eq!(delay(Some((0.5, 1.125))), 0.);
    assert_eq!(delay(Some((1.03125, 1.09375))), 62.5);
    assert_eq!(delay(Some((1.0625, 1.25))), 62.5);
    assert_eq!(delay(Some((1.25, 1.5))), 125.);
}

#[cfg(target_os = "macos")]
pub(super) fn gpu_ms(cb: &MetalBuffer) -> Option<f64> {
    gpu_interval(cb).map(|(start, end)| (end - start) * 1000.)
}

#[cfg(target_os = "macos")]
pub(super) fn gpu_interval(cb: &MetalBuffer) -> Option<(f64, f64)> {
    use objc2_metal::{MTLCommandBuffer, MTLCommandBufferStatus};
    if cb.status() != MTLCommandBufferStatus::Completed {
        return None;
    }
    let (start, end) = (cb.GPUStartTime(), cb.GPUEndTime());
    (start > 0. && end > start).then_some((start, end))
}

/// Allow fewer than `limit` outstanding compute buffers, or drain at zero.
/// Report each retired temporal strip once, in submission order. A failed
/// upload or compute stops the producer before it can queue more work.
pub(crate) fn pace_current_recording(_limit: usize, mut _retired: impl FnMut(StripTiming)) -> bool {
    #[cfg(target_os = "macos")]
    {
        use objc2_metal::{MTLCommandBuffer, MTLCommandBufferStatus as Status};
        RECORDINGS.with_borrow_mut(|stack| {
            let Some(batch) = stack.last_mut() else {
                return false;
            };
            let tail = &batch.buffers[batch.paced..];
            let mut pending = Vec::new();
            for (cb, compute) in tail {
                match cb.status() {
                    Status::Error => return true,
                    Status::Completed => (),
                    _ if compute.is_some() => pending.push(cb),
                    _ => (),
                }
            }
            let wait = pending.len().saturating_sub(_limit.saturating_sub(1));
            for cb in pending.into_iter().take(wait) {
                let _wait = crate::profiling::frame::wait();
                cb.waitUntilCompleted();
                if cb.status() == Status::Error {
                    return true;
                }
            }
            for (cb, compute) in tail {
                match cb.status() {
                    Status::Error => return true,
                    Status::Completed => (),
                    _ => break,
                }
                batch.paced += 1;
                if let Some(compute) = compute
                    && compute.clock.is_some()
                {
                    _retired(compute.timing(cb, &mut batch.previous_strip));
                }
            }
            false
        })
    }
    #[cfg(not(target_os = "macos"))]
    false
}

impl super::Recording {
    pub(crate) fn producer_failed(&self, _gpu: &crate::GpuDevice) -> bool {
        #[cfg(all(test, target_os = "macos"))]
        if RECORDINGS.with_borrow_mut(|stack| {
            let batch = stack.last_mut().unwrap();
            batch.inject_hang(&mut _gpu.completion_test.lock().unwrap(), "producer drain");
            batch.injected_error.is_some()
        }) {
            return true;
        }
        current_recording_has_error()
    }
}

pub(crate) fn current_recording_has_error() -> bool {
    #[cfg(target_os = "macos")]
    {
        use objc2_metal::{MTLCommandBuffer, MTLCommandBufferStatus as Status};
        RECORDINGS.with_borrow(|stack| {
            stack.last().is_some_and(|batch| {
                batch.buffers[batch.paced..]
                    .iter()
                    .any(|(cb, _)| cb.status() == Status::Error)
            })
        })
    }
    #[cfg(not(target_os = "macos"))]
    false
}

#[cfg(all(test, target_os = "macos"))]
#[test]
#[ignore = "requires real Metal"]
fn signal_relabel_preserves_producer_and_emission_peaks() {
    use super::Recording;
    use crate::gpu_schedule::{TEMPORAL_AOV, TEMPORAL_BEAUTY};
    use objc2_metal::MTLCommandBuffer;
    let _lock = crate::abi_test_lock();
    let gpu = crate::GpuDevice::with_backend(0).unwrap();
    let module = gpu
        .device
        .create_shader_module(wgpu::ShaderModuleDescriptor {
            label: None,
            source: wgpu::ShaderSource::Wgsl("@compute @workgroup_size(1) fn main() {}".into()),
        });
    let pipeline = gpu
        .device
        .create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
            label: None,
            layout: None,
            module: &module,
            entry_point: None,
            compilation_options: Default::default(),
            cache: None,
        });
    let recording = Recording::new();
    for label in [
        TEMPORAL_BEAUTY,
        TEMPORAL_AOV,
        crate::caustics::EMISSION_LABEL,
        "MuTracer path trace",
    ] {
        let mut encoder = gpu.device.create_command_encoder(&Default::default());
        let mut pass = encoder.begin_compute_pass(&wgpu::ComputePassDescriptor {
            label: Some(label),
            ..Default::default()
        });
        pass.set_pipeline(&pipeline);
        pass.dispatch_workgroups(256, 1, 1);
        drop(pass);
        gpu.queue.submit([encoder.finish()]);
    }
    let mut retired = Vec::new();
    assert!(!super::pace_current_recording(0, |timing| retired.push(timing)));
    assert!(!super::pace_current_recording(0, |_| panic!(
        "strip retired twice"
    )));
    assert_eq!(retired.len(), 2);
    let mut batch = recording.finish();
    batch.verify_stage(&gpu, "producer times").unwrap();
    assert!(batch.buffers.iter().any(|(cb, meta)| {
        meta.is_some()
            && cb
                .label()
                .is_some_and(|l| l.to_string() == "(wgpu internal) Signal")
    }));
    let (beauty, aov) = batch.producer_peak_gpu_ms();
    assert!(beauty.unwrap() > 0. && aov.unwrap() > 0.);
    assert_eq!((beauty, aov), (retired[0].gpu_ms, retired[1].gpu_ms));
    let (emission, trace) = batch.sampling_peak_gpu_ms();
    assert!(emission.unwrap() > 0. && trace.unwrap() > 0.);
}
