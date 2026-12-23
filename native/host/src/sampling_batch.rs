//! Group short Metal HWRT dispatches without adding a normal CPU wait. Each
//! dispatch reads its own uniform range; uploads are ordered before its buffer.
//! Callers retire each buffer before submitting another sampling flight.
mod encode;
use crate::{GpuDevice, GpuScene, Mutex, Result, Target, layout, native_completion, profiling};
const DEFAULT_DISPATCHES: u32 = 4;

// Hosts can wrap the same wgpu device in more than one engine. Hold a weak
// registry of live admissions so dropping the last engine releases its device.
pub(super) struct Admission {
    device: wgpu::Device,
    pub(super) flight: Mutex<Option<Pending>>,
}
impl Admission {
    pub(super) fn for_device(device: &wgpu::Device) -> std::sync::Arc<Self> {
        use std::sync::{Arc, Weak};
        static DEVICES: Mutex<Vec<Weak<Admission>>> = Mutex::new(Vec::new());
        let mut devices = DEVICES.lock().unwrap();
        devices.retain(|d| d.strong_count() != 0);
        if let Some(existing) = devices
            .iter()
            .filter_map(Weak::upgrade)
            .find(|a| a.device == *device)
        {
            return existing;
        }
        let admission = Arc::new(Self {
            device: device.clone(),
            flight: Mutex::new(None),
        });
        devices.push(Arc::downgrade(&admission));
        admission
    }
}
pub(super) struct Pending {
    native: native_completion::Batch,
    done: std::sync::Arc<std::sync::atomic::AtomicBool>,
}
impl Pending {
    pub(super) fn new(
        native: native_completion::Batch,
        done: std::sync::Arc<std::sync::atomic::AtomicBool>,
    ) -> Self {
        Self { native, done }
    }
    pub(super) fn is_retired(&self) -> bool {
        self.done.load(std::sync::atomic::Ordering::Acquire) && self.native.is_retired()
    }
    pub(super) fn check_deadline(&self) -> Result<()> {
        self.native.check_deadline()
    }
    pub(super) fn belongs_to(&self, done: &std::sync::Arc<std::sync::atomic::AtomicBool>) -> bool {
        std::sync::Arc::ptr_eq(&self.done, done)
    }
}

pub(super) fn for_target(
    gpu: &GpuDevice,
    hardware: bool,
    trace: &[u8],
    caustics: bool,
) -> Option<Mutex<State>> {
    (hardware && gpu.info.backend == wgpu::Backend::Metal && !caustics)
        .then(|| Mutex::new(State::new(trace)))
}

pub(super) struct State {
    pub(super) continuation: Option<crate::continuation::Usage>,
    trace: Vec<u8>,
    bindings: Option<Bindings>,
    standby: Option<Bindings>,
    limit: u32,
    adaptive: bool,
    sample_ms: Option<f64>,
    upshift_streak: u8,
    pub(super) mirror_pending: bool,
    continuous: bool,
}
impl State {
    fn new(trace: &[u8]) -> Self {
        Self {
            continuation: None,
            trace: trace.to_vec(),
            bindings: None,
            standby: None,
            limit: DEFAULT_DISPATCHES,
            adaptive: true,
            sample_ms: None,
            upshift_streak: 0,
            mirror_pending: false,
            continuous: false,
        }
    }
    pub(super) fn continuous(&mut self, enabled: bool) {
        self.continuous = enabled && self.adaptive;
        if !self.continuous && self.limit > 32 {
            self.limit = 32;
        }
    }
    pub(super) fn logical_count(&self, maximum: u32) -> u32 {
        if self.continuous && self.limit > 32 {
            maximum.min(self.limit)
        } else {
            maximum
        }
    }
    pub(super) fn long_flight(&self) -> bool {
        self.sample_ms
            .is_some_and(|ms| ms * f64::from(DEFAULT_DISPATCHES) > 16.)
    }
    pub(super) fn limit(&self) -> u32 {
        self.limit
    }
    #[cfg(test)]
    pub(super) fn set_limit(&mut self, limit: u32) {
        assert!([4, 8, 32].contains(&limit));
        self.limit = limit;
        self.bindings = None;
        self.standby = None;
        self.adaptive = false;
        self.sample_ms = None;
        self.upshift_streak = 0;
    }
    pub(super) fn write_trace(&mut self, offset: usize, bytes: &[u8]) {
        self.mirror_pending = false;
        self.trace[offset..offset + bytes.len()].copy_from_slice(bytes);
        self.reset_adaptation();
    }
    pub(super) fn reset_accumulation(&mut self) {
        self.mirror_pending = false;
        self.reset_adaptation();
    }
    pub(super) fn reset_adaptation(&mut self) {
        if !self.adaptive {
            return;
        }
        self.limit = DEFAULT_DISPATCHES;
        self.sample_ms = None;
        self.upshift_streak = 0;
    }
    pub(super) fn observe(
        &mut self,
        samples: u32,
        gpu_ms: Option<f64>,
        elapsed: Option<std::time::Duration>,
    ) {
        if !self.adaptive {
            return;
        }
        if samples == 0 {
            return;
        }
        let measured = gpu_ms
            .filter(|ms| ms.is_finite() && *ms > 0.)
            .or_else(|| elapsed.map(|time| time.as_secs_f64() * 1000.));
        let Some(ms) = measured
            .filter(|ms| ms.is_finite() && *ms > 0.)
            .map(|ms| ms / f64::from(samples))
        else {
            return;
        };
        // Slow work lowers the cap immediately. Faster observations decay the
        // conservative estimate gradually; two healthy observations and a 25%
        // margin are required before increasing the physical buffer size.
        let estimate = self
            .sample_ms
            .map_or(ms, |old| ms.max(old * 0.75 + ms * 0.25));
        self.sample_ms = Some(estimate);
        let tier = |budget| {
            [32, 8, 4]
                .into_iter()
                .find(|n| estimate * f64::from(*n) <= budget)
                .unwrap_or(4)
        };
        // An indivisible physical batch need not round a duration budget down
        // to the previous power-of-two tier. Keep the existing hard deadline.
        let stable_cap = |budget: f64| {
            if self.continuous && self.limit >= 32 {
                let capacity = (budget / estimate).floor().clamp(0., 64.) as u32;
                (capacity > 32).then_some(capacity)
            } else {
                None
            }
        };
        let safe = stable_cap(16.).unwrap_or_else(|| tier(16.));
        if safe < self.limit {
            self.limit = safe;
            self.upshift_streak = 0;
        } else {
            let higher = stable_cap(15.5).unwrap_or_else(|| tier(12.));
            if higher > self.limit {
                self.upshift_streak = self.upshift_streak.saturating_add(1);
                if self.upshift_streak >= 2 {
                    self.limit = higher;
                    self.upshift_streak = 0;
                }
            } else {
                self.upshift_streak = 0;
            }
        }
    }
}

pub(super) fn completed(
    target: &Target,
    samples: u32,
    gpu_ms: Option<f64>,
    batch: &native_completion::Batch,
) {
    if target.samples == 0
        && let Some(queue) = &target.continuation
    {
        queue.credit();
    }
    if let Some(state) = &target.sampling_batch {
        let mut state = state.lock().unwrap();
        if let Some(usage) = state.continuation.take() {
            usage.finish();
        }
        state.observe(
            samples,
            gpu_ms,
            batch.sampling_started.map(|start| start.elapsed()),
        );
    }
}

#[cfg(target_os = "macos")]
pub(super) struct SharedBuffer(
    objc2::rc::Retained<objc2::runtime::ProtocolObject<dyn objc2_metal::MTLBuffer>>,
);
// The object is retained exactly like wgpu-hal's Metal Buffer. Its only host
// access after initialization occurs under registry ownership after completion.
#[cfg(target_os = "macos")]
unsafe impl Send for SharedBuffer {}
#[cfg(target_os = "macos")]
unsafe impl Sync for SharedBuffer {}
#[cfg(target_os = "macos")]
impl SharedBuffer {
    pub(super) fn allocate(
        device: &wgpu::Device,
        desc: &wgpu::BufferDescriptor,
    ) -> Option<(wgpu::Buffer, Self)> {
        use objc2_metal::{MTLBuffer, MTLDevice, MTLResourceOptions};
        let raw = {
            let hal = unsafe { device.as_hal::<wgpu::hal::api::Metal>() }?;
            let raw = hal.raw_device();
            if !raw.hasUnifiedMemory() {
                return None;
            }
            raw.newBufferWithLength_options(
                desc.size.try_into().ok()?,
                MTLResourceOptions::StorageModeShared,
            )?
        };
        unsafe {
            raw.contents()
                .cast::<u8>()
                .as_ptr()
                .write_bytes(0, desc.size as usize);
        }
        let buffer = unsafe {
            device.create_buffer_from_hal::<wgpu::hal::api::Metal>(
                wgpu::hal::metal::Device::buffer_from_raw(raw.clone(), desc.size),
                desc,
            )
        };
        Some((buffer, Self(raw)))
    }
    // Called only after the submission and Metal status checks complete.
    pub(super) fn flag(&self) -> bool {
        use objc2_metal::MTLBuffer;
        unsafe { self.0.contents().cast::<u32>().as_ptr().read_volatile() != 0 }
    }
    fn fill_idle(&mut self, bytes: &[u8]) {
        use objc2_metal::MTLBuffer;
        assert!(bytes.len() <= self.0.length());
        unsafe {
            std::ptr::copy_nonoverlapping(
                bytes.as_ptr(),
                self.0.contents().cast::<u8>().as_ptr(),
                bytes.len(),
            );
        }
    }
}

struct Bindings {
    #[cfg(target_os = "macos")]
    shared: Option<SharedBuffer>,
    uniform: wgpu::Buffer,
    groups: Vec<wgpu::BindGroup>,
    bytes: Vec<u8>,
    stride: usize,
}
impl Bindings {
    fn new(scene: &GpuScene, target: &Target, capacity: u32, shared_uniform: bool) -> Self {
        let device = &scene.gpu.device;
        let alignment = device.limits().min_uniform_buffer_offset_alignment as usize;
        let size = target.buffers[&layout::resource::TRACE_UNIFORM].size();
        let stride = (size as usize).div_ceil(alignment) * alignment;
        let capacity = capacity.next_multiple_of(8);
        let bytes = vec![0; stride * capacity as usize];
        let descriptor = wgpu::BufferDescriptor {
            label: Some("MuTracer sample batch uniforms"),
            size: bytes.len() as u64,
            usage: wgpu::BufferUsages::COPY_SRC
                | wgpu::BufferUsages::UNIFORM
                | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        };
        #[cfg(target_os = "macos")]
        let (uniform, shared) = shared_uniform
            .then(|| SharedBuffer::allocate(device, &descriptor))
            .flatten()
            .map(|(b, r)| (b, Some(r)))
            .unwrap_or_else(|| (device.create_buffer(&descriptor), None));
        #[cfg(not(target_os = "macos"))]
        let uniform = device.create_buffer(&descriptor);
        let pipeline = target.pipeline.as_ref().unwrap_or(&scene.pipeline);
        let group_layout = pipeline.get_bind_group_layout(layout::group::FRAME as u32);
        let groups = (0..capacity)
            .map(|index| {
                device.create_bind_group(&wgpu::BindGroupDescriptor {
                    label: Some("MuTracer sample batch frame"),
                    layout: &group_layout,
                    entries: &[
                        wgpu::BindGroupEntry {
                            binding: layout::frame_binding::CAMERA as u32,
                            resource: target.buffers[&layout::resource::CAMERA].as_entire_binding(),
                        },
                        wgpu::BindGroupEntry {
                            binding: layout::frame_binding::TRACE_UNIFORM as u32,
                            resource: wgpu::BindingResource::Buffer(wgpu::BufferBinding {
                                buffer: &uniform,
                                offset: u64::from(index) * stride as u64,
                                size: std::num::NonZeroU64::new(size),
                            }),
                        },
                        wgpu::BindGroupEntry {
                            binding: layout::frame_binding::LIGHT_UNIFORM as u32,
                            resource: scene.buffers[&layout::resource::LIGHT_UNIFORM]
                                .as_entire_binding(),
                        },
                    ],
                })
            })
            .collect();
        Self {
            uniform,
            #[cfg(target_os = "macos")]
            shared,
            groups,
            bytes,
            stride,
        }
    }
    fn can_prepare(&self) -> bool {
        #[cfg(target_os = "macos")]
        {
            self.shared.is_some()
        }
        #[cfg(not(target_os = "macos"))]
        {
            false
        }
    }
    fn pack(&mut self, trace: &[u8], frames: &[[u8; 16]]) {
        for (slot, frame) in frames.iter().enumerate() {
            let at = slot * self.stride;
            self.bytes[at..at + trace.len()].copy_from_slice(trace);
            for (source, destination) in [
                (0, layout::ray_uniform::SAMPLE_COUNT),
                (4, layout::ray_uniform::BOUNCES),
                (8, layout::ray_uniform::SEQUENCE_SEED),
            ] {
                self.bytes[at + destination..at + destination + 4]
                    .copy_from_slice(&frame[source..source + 4]);
            }
        }
    }
    fn upload(&mut self, scene: &GpuScene, trace: &[u8], frames: &[[u8; 16]]) {
        self.pack(trace, frames);
        // Reusing the slots is safe: pending writes precede the next submission,
        // after the previous submission's reads. Never overwrite one range for
        // different dispatches within the same command buffer.
        scene
            .gpu
            .queue
            .write_buffer(&self.uniform, 0, &self.bytes[..frames.len() * self.stride]);
    }
}

pub(super) struct Prepared {
    command: wgpu::CommandBuffer,
    mirrored: bool,
    start: u32,
    count: u32,
    limit: u32,
    timer: Option<profiling::GpuTimer>,
}
impl Prepared {
    pub(super) fn matches(&self, target: &Target, start: u32, count: u32) -> bool {
        self.start == start
            && self.count == count
            && target.sampling_batch.as_ref().is_some_and(|state| {
                let s = state.lock().unwrap();
                s.limit == self.limit && s.bindings.is_some()
            })
    }
    pub(super) fn commit(
        self,
        scene: &GpuScene,
        target: &Target,
    ) -> (native_completion::Batch, Option<profiling::GpuTimer>) {
        let begun = std::time::Instant::now();
        let completion = native_completion::Recording::new();
        let mut state = target.sampling_batch.as_ref().unwrap().lock().unwrap();
        let State {
            bindings, standby, ..
        } = &mut *state;
        std::mem::swap(bindings, standby);
        state.mirror_pending = !self.mirrored;
        (submit(scene, self.command, completion, begun), self.timer)
    }
}

fn submit(
    scene: &GpuScene,
    command: wgpu::CommandBuffer,
    completion: native_completion::Recording,
    started: std::time::Instant,
) -> native_completion::Batch {
    scene.gpu.queue.submit([command]);
    let mut batch = completion.finish();
    batch.deadline = Some(started + std::time::Duration::from_secs(30));
    batch.sampling_started = Some(started);
    #[cfg(test)]
    {
        scene.gpu.completion_test.lock().unwrap().submissions += 1;
    }
    batch
}

impl GpuScene {
    pub(super) fn flush_sample_uniform(&self, target: &Target) {
        if let Some(state) = &target.sampling_batch {
            let mut state = state.lock().unwrap();
            if state.mirror_pending && target.samples > 0 {
                self.write_last_sample(target, target.samples);
                state.mirror_pending = false;
            }
        }
    }
    pub(super) fn native_sampling_time(&self, target: &Target) -> bool {
        target.sampling_batch.is_some() && self.gpu.queue.observed.available()
    }
    pub(super) fn write_last_sample(&self, target: &Target, end: u32) {
        let last = &target.frames[(end - 1) as usize];
        let original = &target.buffers[&layout::resource::TRACE_UNIFORM];
        for (source, destination) in [
            (0, layout::ray_uniform::SAMPLE_COUNT),
            (4, layout::ray_uniform::BOUNCES),
            (8, layout::ray_uniform::SEQUENCE_SEED),
        ] {
            self.gpu
                .queue
                .write_buffer(original, destination as u64, &last[source..source + 4]);
        }
    }
    pub(super) fn prepare_next(
        &self,
        target: &Target,
        start: u32,
        count: u32,
        terminal: bool,
    ) -> Option<Prepared> {
        if start == 0 || count == 0 {
            return None;
        }
        let mut state = target.sampling_batch.as_ref()?.lock().unwrap();
        if count > state.limit {
            return None;
        }
        let limit = state.limit;
        let state_is_slow = state.long_flight();
        let State { trace, standby, .. } = &mut *state;
        // Only the retired slot can be filled by the CPU. Preparing a second
        // command never changes the uniform memory of the active flight.
        if standby
            .as_ref()
            .is_none_or(|b| !b.can_prepare() || b.groups.len() < (limit as usize))
        {
            *standby = Some(Bindings::new(self, target, limit, true));
        }
        let bindings = standby.as_mut()?;
        if !bindings.can_prepare() {
            return None;
        }
        bindings.pack(
            trace,
            &target.frames[start as usize..(start + count) as usize],
        );
        #[cfg(target_os = "macos")]
        bindings
            .shared
            .as_mut()?
            .fill_idle(&bindings.bytes[..count as usize * bindings.stride]);
        let timer = if self.native_sampling_time(target) {
            None
        } else {
            profiling::GpuTimer::realtime(&self.gpu.device, 1, false)
        };
        let (mut encoder, _) =
            self.encode_samples(target, bindings, start, start + count, timer.as_ref(), None);
        // Keep the final sample metadata available to AOV and producer passes.
        let mirror = terminal || state_is_slow;
        if mirror {
            encoder.copy_buffer_to_buffer(
                &bindings.uniform,
                (count - 1) as u64 * bindings.stride as u64,
                &target.buffers[&layout::resource::TRACE_UNIFORM],
                0,
                trace.len() as u64,
            );
        }
        let command = encoder.finish();
        Some(Prepared {
            mirrored: mirror,
            command,
            start,
            count,
            limit: state.limit,
            timer,
        })
    }
}
impl GpuScene {
    pub(super) fn dispatch_target_batched_with_aov(
        &self,
        target: &Target,
        start: u32,
        additional: u32,
        timer: Option<&profiling::GpuTimer>,
        aov: Option<&crate::aov_scheduled::ScheduledAov>,
    ) -> Result<native_completion::Batch> {
        let started = std::time::Instant::now();
        let end = start + additional;
        let mut state = target.sampling_batch.as_ref().unwrap().lock().unwrap();
        state.mirror_pending = false;
        let State {
            trace,
            bindings,
            limit,
            ..
        } = &mut *state;
        let limit = *limit;
        if additional > limit {
            return Err("Sampling flight exceeds one Metal command buffer".into());
        }
        if bindings
            .as_ref()
            .is_none_or(|b| b.groups.len() < (limit as usize))
        {
            *bindings = Some(Bindings::new(self, target, limit, false));
        }
        let bindings = bindings.as_mut().unwrap();
        let completion = native_completion::Recording::new();
        // Preserve the original uniform's post-flight metadata for AOV/producer
        // passes. Sampling itself reads the immutable per-dispatch ranges below.
        self.write_last_sample(target, end);
        bindings.upload(self, trace, &target.frames[start as usize..end as usize]);
        let (mut encoder, aov_encoded) =
            self.encode_samples(target, bindings, start, end, timer, aov);
        crate::aov_scheduled::ScheduledAov::finish_unmerged(aov, &mut encoder, aov_encoded);
        Ok(submit(self, encoder.finish(), completion, started))
    }
}

#[cfg(test)]
#[path = "sampling_batch_tests.rs"]
mod tests;
