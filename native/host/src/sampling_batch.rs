//! Group short sampling dispatches without adding a normal CPU wait. Each
//! dispatch reads its own uniform range; uploads are ordered before its buffer.
//! Callers retire the whole flight before submitting another sample.
mod direct;
pub(crate) mod dispatch;
mod encode;
use crate::gpu_schedule::{COMPUTE_TARGET_MS, Governor, WorkloadKind};
use crate::{GpuDevice, GpuScene, Result, Target, layout, native_completion, profiling};
pub(super) use encode::{Commands, Strip, StripQueue};
use std::sync::{
    Arc, MutexGuard,
    atomic::{AtomicBool, Ordering},
};

const DEFAULT_DISPATCHES: u32 = 4;

impl Target {
    pub(super) fn batch(&self) -> MutexGuard<'_, State> {
        self.sampling_batch.lock().unwrap()
    }
    // Caustics rebuild their photon grids between samples.
    pub(super) fn batched(&self) -> bool {
        self.caustics.is_none()
    }
    pub(super) fn workload_kind(&self) -> WorkloadKind {
        if self.caustics.is_some() {
            WorkloadKind::CausticGather
        } else {
            WorkloadKind::Beauty
        }
    }
    pub(super) fn sampling_flight_samples(&self, gpu: &GpuDevice, additional: u32) -> u32 {
        if additional <= 1 {
            return additional;
        }
        additional.min(self.batch().flight_limit(gpu, self))
    }
    pub(super) fn timer_pairs(&self, additional: u32) -> u32 {
        self.caustics
            .as_ref()
            .map_or(1, |c| additional * c.pass_count())
    }
}

pub(crate) struct Pending {
    native: native_completion::Batch,
    done: Arc<AtomicBool>,
}
impl Pending {
    pub(super) fn new(native: native_completion::Batch, done: Arc<AtomicBool>) -> Self {
        Self { native, done }
    }
    pub(super) fn track(
        gpu: &GpuDevice,
        native: &native_completion::Batch,
        slot: &mut Option<Self>,
    ) -> Arc<AtomicBool> {
        let done = native.sampling_done.clone().unwrap_or_else(|| {
            let done = Arc::new(AtomicBool::new(false));
            let signal = done.clone();
            gpu.queue
                .on_submitted_work_done(move || signal.store(true, Ordering::Release));
            done
        });
        *slot = Some(Self::new(native.clone(), done.clone()));
        done
    }
    pub(super) fn is_retired(&self) -> bool {
        self.done.load(Ordering::Acquire) && self.native.is_retired()
    }
    pub(super) fn check_deadline(&self) -> Result<()> {
        self.native.check_deadline()
    }
    pub(super) fn belongs_to(&self, done: &Arc<AtomicBool>) -> bool {
        Arc::ptr_eq(&self.done, done)
    }
}

const FRAGMENT_FLIGHT_MS: f64 = 16.;
const BATCH_GROWTH_FRACTION: f64 = 0.75;
const CONTINUOUS_MARGIN_MS: f64 = 0.5;

pub(super) struct State {
    pub(super) continuation: Option<crate::continuation::Usage>,
    trace: Vec<u8>,
    bindings: Option<Bindings>,
    standby: Option<Bindings>,
    limit: u32,
    adaptive: bool,
    flight_ms: f64,
    sample_ms: Option<f64>,
    upshift_streak: u8,
    pub(super) mirror_pending: bool,
    continuous: bool,
}
impl State {
    fn new(trace: &[u8], fragment: bool) -> Self {
        Self {
            continuation: None,
            trace: trace.to_vec(),
            bindings: None,
            standby: None,
            limit: DEFAULT_DISPATCHES,
            adaptive: true,
            flight_ms: if fragment {
                FRAGMENT_FLIGHT_MS
            } else {
                COMPUTE_TARGET_MS
            },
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
            .is_some_and(|ms| ms * f64::from(DEFAULT_DISPATCHES) > self.flight_ms)
    }
    pub(super) fn limit(&self) -> u32 {
        self.limit
    }
    pub(super) fn sweep(&self, gpu: &GpuDevice, target: &Target) -> dispatch::Sweep {
        let kind = target.workload_kind();
        if target.raster.fragment {
            return target
                .raster
                .sweep(gpu, kind, target.scene_id, target.recovering());
        }
        let governed = gpu
            .schedule
            .ray_budget(kind, target.scene_id, target.recovering());
        if target.caustics.is_some() {
            if target.recovering() {
                return dispatch::Sweep::Rays(governed);
            }
            let governed_strips =
                target.sample_strips(dispatch::Sweep::Rays(governed)).len() as u32;
            let timed_strips = self.sample_ms.map_or(governed_strips, |ms| {
                (ms / (self.flight_ms * BATCH_GROWTH_FRACTION)).ceil() as u32
            });
            return dispatch::Sweep::Timed(timed_strips.max(governed_strips).max(1));
        }
        dispatch::Sweep::compute(governed, self.long_flight(), target.verifying_material())
    }
    fn direct_limit(&self) -> u32 {
        // Measure one sample before queuing a burst, even for tiny rasters.
        self.sample_ms.map_or(1, |ms| {
            ((self.flight_ms / ms) as u32).clamp(1, DEFAULT_DISPATCHES)
        })
    }
    pub(super) fn flight_limit(&self, gpu: &GpuDevice, target: &Target) -> u32 {
        let kind = target.workload_kind();
        if target.caustics.is_some() {
            return if target.recovering() || gpu.schedule.has_hang(kind, target.scene_id) {
                1
            } else {
                self.direct_limit()
            };
        }
        let strips = target.sample_strips(self.sweep(gpu, target)).len();
        let recovering = target.recovering();
        if strips > 1 && (recovering || self.sample_ms.is_none() || self.long_flight()) {
            return 1;
        }
        let pixels = u64::from(target.width) * u64::from(target.height);
        if recovering {
            return ((u64::from(crate::gpu_schedule::REPLAY_RAYS) / pixels.max(1)) as u32)
                .clamp(1, self.limit());
        }
        if self.sample_ms.is_none() && self.adaptive {
            // Keep replayable samples together after a reset, within the measured budget.
            if target.single_material_wave()
                && let Some(ms) = gpu.schedule.beauty_sample_ms(target.scene_id, pixels)
            {
                return ((self.flight_ms * BATCH_GROWTH_FRACTION / ms) as u32)
                    .clamp(1, self.limit());
            }
            return Governor::cold_start_samples(pixels, self.limit());
        }
        if gpu.schedule.has_hang(kind, target.scene_id) {
            return if strips > 1 {
                1
            } else {
                self.limit().min(DEFAULT_DISPATCHES)
            };
        }
        self.limit()
    }
    fn capacity(&self, gpu: &GpuDevice, target: &Target, count: u32) -> u32 {
        self.limit
            .max(count * target.sample_strips(self.sweep(gpu, target)).len() as u32)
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
        if !self.adaptive || samples == 0 {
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
        let safe = stable_cap(self.flight_ms).unwrap_or_else(|| tier(self.flight_ms));
        if safe < self.limit {
            self.limit = safe;
            self.upshift_streak = 0;
        } else {
            let higher = stable_cap(self.flight_ms - CONTINUOUS_MARGIN_MS)
                .unwrap_or_else(|| tier(self.flight_ms * BATCH_GROWTH_FRACTION));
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
    gpu: &GpuDevice,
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
    let elapsed_ms = batch
        .sampling_started
        .map(|start| start.elapsed().as_secs_f64() * 1000.0);
    let measured_ms = gpu_ms
        .filter(|ms| ms.is_finite() && *ms > 0.0)
        .or_else(|| elapsed_ms.filter(|ms| ms.is_finite() && *ms > 0.0));
    if samples > 0 {
        let pixels = u64::from(target.width) * u64::from(target.height);
        let kind = target.workload_kind();
        let sweep = target
            .raster
            .sweep(gpu, kind, target.scene_id, target.recovering());
        let strips = target.sample_strips(sweep).len();
        let strip_rays = u64::from(target.raster.max_strip_rays(sweep));
        let (_, peak_trace_ms) = batch.sampling_peak_gpu_ms();
        if let Some(caustics) = &target.caustics {
            let (emission_ms, gather_ms) = batch.caustic_gpu_ms();
            let (gather_rays, gather_obs_ms) = if strips > 1 && peak_trace_ms.is_some() {
                (strip_rays, peak_trace_ms)
            } else {
                (pixels * u64::from(samples), gather_ms.or(measured_ms))
            };
            gpu.schedule.observe(
                WorkloadKind::CausticGather,
                target.scene_id,
                gather_rays,
                gather_obs_ms,
            );
            let photons = caustics.total_photons();
            if photons > 0 {
                gpu.schedule.observe(
                    WorkloadKind::CausticEmission,
                    target.scene_id,
                    photons * u64::from(samples),
                    emission_ms,
                );
            }
        } else {
            let (beauty_rays, beauty_obs_ms) = if strips > 1 && peak_trace_ms.is_some() {
                (strip_rays, peak_trace_ms)
            } else {
                (pixels * u64::from(samples), measured_ms)
            };
            gpu.schedule.observe(
                WorkloadKind::Beauty,
                target.scene_id,
                beauty_rays,
                beauty_obs_ms,
            );
        }
    }
    let mut state = target.batch();
    if let Some(usage) = state.continuation.take() {
        usage.finish();
    }
    state.observe(
        samples,
        gpu_ms,
        batch.sampling_started.map(|start| start.elapsed()),
    );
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

const FRAME_FIELDS: [(usize, usize); 3] = [
    (0, layout::ray_uniform::SAMPLE_COUNT),
    (4, layout::ray_uniform::BOUNCES),
    (8, layout::ray_uniform::SEQUENCE_SEED),
];

struct Bindings {
    sweep: dispatch::Sweep,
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
            sweep: dispatch::Sweep::Beauty,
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
    fn pack(
        &mut self,
        trace: &[u8],
        target: &Target,
        samples: std::ops::Range<u32>,
        sweep: dispatch::Sweep,
    ) -> usize {
        self.sweep = sweep;
        let mut used = 0;
        for (y, _) in target.sample_strips(sweep) {
            for sample in samples.clone() {
                let frame = target.frame.at(sample);
                let slot = &mut self.bytes[used..used + trace.len()];
                slot.copy_from_slice(trace);
                for (source, destination) in FRAME_FIELDS {
                    slot[destination..destination + 4].copy_from_slice(&frame[source..source + 4]);
                }
                if y != 0 {
                    dispatch::set_strip_y(slot, y);
                }
                used += self.stride;
            }
        }
        used
    }
}

// Queue writes can be coalesced with unrelated scene updates. Keep only
// reproducible sampling inputs in a private command before the dispatch.
pub(super) const UPLOAD_LABEL: &str = "MuTracer sample uniforms";
pub(super) struct Uploads<'a> {
    pub(super) gpu: &'a GpuDevice,
    encoder: Option<wgpu::CommandEncoder>,
}
impl<'a> Uploads<'a> {
    pub(super) fn new(gpu: &'a GpuDevice, target: &Target) -> Self {
        let encoder = (target.probe.is_some() && gpu.queue.observed.available()).then(|| {
            gpu.device
                .create_command_encoder(&wgpu::CommandEncoderDescriptor {
                    label: Some(UPLOAD_LABEL),
                })
        });
        Self { gpu, encoder }
    }

    pub(super) fn write(&mut self, buffer: &wgpu::Buffer, offset: u64, data: &[u8]) {
        if let Some(encoder) = &mut self.encoder {
            self.gpu.stage_copy(encoder, buffer, offset, data);
        } else {
            self.gpu.queue.write_buffer(buffer, offset, data);
        }
    }

    pub(super) fn commands(
        self,
        dispatch: impl IntoIterator<Item = wgpu::CommandBuffer>,
    ) -> impl Iterator<Item = wgpu::CommandBuffer> {
        self.encoder
            .into_iter()
            .map(wgpu::CommandEncoder::finish)
            .chain(dispatch)
    }

    pub(super) fn mirror(gpu: &'a GpuDevice, target: &Target) {
        Self { gpu, encoder: None }.frame(target, target.samples - 1);
    }
    pub(super) fn frame(&mut self, target: &Target, sample: u32) {
        let frame = target.frame.at(sample);
        let original = &target.buffers[&layout::resource::TRACE_UNIFORM];
        for (source, destination) in FRAME_FIELDS {
            self.write(original, destination as u64, &frame[source..source + 4]);
        }
    }
}

pub(super) struct Prepared {
    commands: Vec<wgpu::CommandBuffer>,
    mirrored: bool,
    start: u32,
    count: u32,
    limit: u32,
    timer: Option<profiling::GpuTimer>,
}
impl Prepared {
    pub(super) fn matches(&self, gpu: &GpuDevice, target: &Target, start: u32, count: u32) -> bool {
        if self.start != start || self.count != count {
            return false;
        }
        let state = target.batch();
        state.limit == self.limit
            && state.bindings.is_some()
            && state
                .standby
                .as_ref()
                .is_some_and(|b| b.sweep == state.sweep(gpu, target))
    }
    pub(super) fn commit(
        self,
        scene: &GpuScene,
        target: &Target,
    ) -> (native_completion::Batch, Option<profiling::GpuTimer>) {
        let begun = std::time::Instant::now();
        let completion = native_completion::Recording::sampling(target.raster.fragment);
        let mut state = target.batch();
        let State {
            bindings, standby, ..
        } = &mut *state;
        std::mem::swap(bindings, standby);
        state.mirror_pending = !self.mirrored;
        (
            submit(scene, target, self.commands, completion, begun),
            self.timer,
        )
    }
}

fn submit(
    scene: &GpuScene,
    target: &Target,
    commands: impl IntoIterator<Item = wgpu::CommandBuffer>,
    completion: native_completion::Recording,
    started: std::time::Instant,
) -> native_completion::Batch {
    target.submit_sampling(&scene.gpu, target.samples, commands);
    timed_completion(completion, &scene.gpu, 1, started)
}

fn timed_completion(
    completion: native_completion::Recording,
    gpu: &GpuDevice,
    count: u32,
    started: std::time::Instant,
) -> native_completion::Batch {
    let mut batch = completion.finish_sampling(gpu, count);
    batch.deadline = Some(started + std::time::Duration::from_secs(30));
    batch.sampling_started = Some(started);
    batch
}

impl GpuScene {
    pub(super) fn flush_sample_uniform(&self, target: &Target) {
        let mut state = target.batch();
        if state.mirror_pending && target.samples > 0 {
            Uploads::mirror(&self.gpu, target);
            state.mirror_pending = false;
        }
    }
    pub(super) fn prepare_next(
        &self,
        target: &Target,
        start: u32,
        count: u32,
        terminal: bool,
    ) -> Option<Prepared> {
        if start == 0
            || target.verifying_material()
            || count == 0
            || !target.batched()
            || !self
                .gpu
                .device
                .features()
                .contains(wgpu::Features::MAPPABLE_PRIMARY_BUFFERS)
        {
            return None;
        }
        let mut state = target.batch();
        if count > 1 && count > state.flight_limit(&self.gpu, target) {
            return None;
        }
        let sweep = state.sweep(&self.gpu, target);
        let capacity = state.capacity(&self.gpu, target, count);
        let state_is_slow = state.long_flight();
        let State { trace, standby, .. } = &mut *state;
        // Only the retired slot can be filled by the CPU. Preparing a second
        // command never changes the uniform memory of the active flight.
        if standby
            .as_ref()
            .is_none_or(|b| !b.can_prepare() || b.groups.len() < (capacity as usize))
        {
            *standby = Some(Bindings::new(self, target, capacity, true));
        }
        let bindings = standby.as_mut()?;
        if !bindings.can_prepare() {
            return None;
        }
        let _used = bindings.pack(trace, target, start..start + count, sweep);
        #[cfg(target_os = "macos")]
        bindings
            .shared
            .as_mut()?
            .fill_idle(&bindings.bytes[.._used]);
        let timer = if self.gpu.queue.observed.available() {
            None
        } else {
            profiling::GpuTimer::realtime(&self.gpu.device, 1, false)
        };
        let (mut commands, mut encoder, _) =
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
        commands.push(encoder.finish());
        Some(Prepared {
            mirrored: mirror,
            commands,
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
        let mut state = target.batch();
        state.mirror_pending = false;
        if additional > 1 && additional > state.flight_limit(&self.gpu, target) {
            return Err("Sampling flight exceeds the dispatch limit".into());
        }
        let sweep = state.sweep(&self.gpu, target);
        let capacity = state.capacity(&self.gpu, target, additional);
        let State {
            trace, bindings, ..
        } = &mut *state;
        if bindings
            .as_ref()
            .is_none_or(|b| b.groups.len() < (capacity as usize))
        {
            *bindings = Some(Bindings::new(self, target, capacity, false));
        }
        let bindings = bindings.as_mut().unwrap();
        let completion = native_completion::Recording::sampling(target.raster.fragment);
        // Preserve the original uniform's post-flight metadata for AOV/producer
        // passes. Sampling itself reads the immutable per-dispatch ranges below.
        let mut uploads = Uploads::new(&self.gpu, target);
        uploads.frame(target, end - 1);
        let used = bindings.pack(trace, target, start..end, sweep);
        uploads.write(&bindings.uniform, 0, &bindings.bytes[..used]);
        let stream = uploads.begin_material_stream(target, start, sweep);
        let (mut commands, mut encoder, aov_encoded) =
            self.encode_samples(target, bindings, start, end, timer, aov);
        crate::aov_scheduled::ScheduledAov::finish_unmerged(aov, &mut encoder, aov_encoded);
        commands.push(encoder.finish());
        if stream {
            self.gpu.queue.submit(commands);
            return Ok(timed_completion(completion, &self.gpu, 1, started));
        }
        Ok(submit(
            self,
            target,
            uploads.commands(commands),
            completion,
            started,
        ))
    }
}

#[cfg(test)]
#[path = "sampling_batch_tests.rs"]
mod tests;
