//! Path continuation for beauty and temporal targets. AOT confirms eligibility
//! from the packed volume, sampler and baked shader features.
use super::*;
use layout::continuation as wire;

mod adaptive;
mod material;
pub(crate) use material::MaterialReadbacks;
#[cfg(test)]
pub(crate) use material::material_slots;
mod policy;
use adaptive::History;
pub(super) use adaptive::Usage;
use policy::TIERS;

const MIB: usize = 1024 * 1024;

#[derive(Default, Debug, PartialEq, Clone, Copy)]
struct Config {
    mode: usize,
    budget: usize,
}

pub(super) fn has_deferred_materials(scene: &Scene) -> bool {
    scene
        .native_layout
        .as_ref()
        .is_some_and(|l| l.deferred_materials)
}

pub(super) fn defer_inline(scene: &Scene) -> bool {
    has_deferred_materials(scene) && Config::read().for_target(true).mode == wire::MATERIAL
}

impl Config {
    // Only replace the automatic survey for eligible material graphs. AOT still
    // validates the exact shader, and reserve checks device memory headroom.
    fn for_target(self, material: bool) -> Self {
        if material && self.mode == wire::PROBE && self.budget >= wire::GRAPH_MIB {
            Self {
                mode: wire::MATERIAL,
                budget: wire::GRAPH_MIB,
            }
        } else {
            self
        }
    }

    fn read() -> Self {
        let name = std::env::var_os("MUTRACER_NATIVE_VOLUME_CONTINUATION");
        let budget = std::env::var_os("MUTRACER_NATIVE_CONTINUATION_MIB");
        Self::parse(
            name.as_ref().map(|s| s.to_string_lossy()).as_deref(),
            budget.as_ref().map(|s| s.to_string_lossy()).as_deref(),
        )
    }
    fn parse(name: Option<&str>, budget: Option<&str>) -> Self {
        Self::checked(name, budget).unwrap_or_else(|reason| {
            native_log!("MUTRACER_NATIVE_VOLUME_CONTINUATION rejected ({name:?}): {reason}; MUTRACER_NATIVE_CONTINUATION_MIB={budget:?}");
            Self::default()
        })
    }
    fn checked(
        name: Option<&str>,
        budget: Option<&str>,
    ) -> std::result::Result<Self, &'static str> {
        let mode = match name {
            Some("off") => return Ok(Self::default()),
            Some("box") => wire::BOX,
            Some("surface") => wire::SURFACE,
            Some("compact") => wire::COMPACT,
            Some("count") => wire::COUNT,
            None | Some("auto") => wire::PROBE,
            Some("on" | "fixed") => wire::ON,
            _ => return Err("unknown mode"),
        };
        let budget = match budget {
            Some(s) => s
                .parse::<usize>()
                .map_err(|_| "expected a nonnegative integer MiB budget")?,
            None if mode == wire::PROBE => TIERS[TIERS.len() - 1],
            None if name == Some("fixed") => return Err("fixed requires an explicit MiB tier"),
            None => wire::DEFAULT_MIB,
        };
        if mode != wire::PROBE && mode != wire::BOX && !TIERS.contains(&budget) {
            return Err("unsupported MiB tier");
        }
        Ok(Self { mode, budget })
    }
}

#[derive(Default)]
pub(super) struct Request {
    mode: usize,
    history: Option<History>,
    reserve: Option<Reservation>,
}
// The two control pipelines are independent of capacity. Never cache
// bindings or path buffers across concurrent targets.
#[derive(Default)]
pub(super) struct Cache {
    views: adaptive::Views,
    controls: Option<Controls>,
}

impl Cache {
    pub(super) fn invalidate(&mut self, steps: &[commit_plan::Step]) {
        use commit_plan::Step;
        // Parameter animation can change the potential saving but never the
        // eligibility contract (AOT rechecks it). Re-probe after structural edits.
        if !self.views.is_empty()
            && !steps.iter().all(|step| {
                matches!(
                    step,
                    Step::Camera(_)
                        | Step::Transform(_)
                        | Step::Light(_)
                        | Step::Material(_)
                        | Step::InstanceColors(_)
                )
            })
        {
            self.views.clear();
        }
    }
}

#[derive(Clone)]
struct Controls {
    reset: wgpu::ComputePipeline,
    prepare: wgpu::ComputePipeline,
}

struct Reservation {
    controls: Option<Controls>,
    device: wgpu::Device,
    fragment: bool,
    size: usize,
    reuse: Option<Queue>,
}

impl Request {
    // Only reserve after AOT has accepted the exact specialization. On a
    // rejected allocation regenerate the ordinary packet before publication.
    pub(super) fn packet(
        &self,
        build: impl Fn(usize) -> Result<scene::TargetPacket>,
    ) -> Result<scene::TargetPacket> {
        let mut packet = self.try_packet(&build, |plan, mode| {
            let history = self.history.as_ref();
            let check = history.filter(|h| h.check.is_some());
            if let Some(queue) = &plan.reuse
                && (queue.probe.is_some() || check.is_none())
            {
                return Ok(queue.clone());
            }
            let device = &plan.device;
            with_error_scopes(
                device,
                || {
                    if mode == wire::PROBE {
                        return Ok(Queue::probe(device, history.unwrap()));
                    }
                    let mut queue = match &plan.reuse {
                        Some(queue) => queue.clone(),
                        None => Queue::new(
                            device,
                            mode,
                            plan.size,
                            plan.controls.as_ref(),
                            plan.fragment,
                        )?,
                    };
                    queue.probe = check.map(|h| Arc::new(h.probe(device)));
                    Ok(queue)
                },
                |error| error.to_string().into(),
            )
        })?;
        if packet.volume == wire::MATERIAL {
            // Prepare metadata outside the registry. Compile only if verification fails.
            let queue = packet.scratch.as_mut().ok_or("Missing material queue")?;
            let at = layout::ray_uniform::BOUNCES;
            let bounces = i32::from_le_bytes(packet.trace[at..at + 4].try_into().unwrap());
            queue.start_material(build(0)?);
            if let Some(dispatch) = queue.dispatch.as_mut() {
                dispatch.bounces = bounces.max(0) as usize;
                dispatch.surface = packet.trace.len() == layout::ray_uniform::BYTES;
            }
        }
        Ok(packet)
    }

    fn try_packet(
        &self,
        build: impl Fn(usize) -> Result<scene::TargetPacket>,
        allocate: impl FnOnce(&Reservation, usize) -> Result<Queue>,
    ) -> Result<scene::TargetPacket> {
        let mut packet = build(self.mode)?;
        if let Some(plan) = &self.reserve
            && packet.volume != 0
        {
            match allocate(plan, packet.volume) {
                Ok(queue) => packet.scratch = Some(queue),
                Err(error) => {
                    native_log!("Continuation allocation failed, using ordinary target: {error}");
                    return build(0);
                }
            }
        }
        if self.mode != 0 && crate::native_completion::command_status() {
            eprintln!(
                "NATIVE_CONTINUATION {}",
                serde_json::json!({
                    "requested": self.mode,
                    "selected": packet.volume,
                    "bytes": packet.scratch.as_ref().map_or(0, |q| q.paths.size()),
                })
            );
        }
        Ok(packet)
    }

    pub(super) fn publish(self, scene: &mut GpuScene, target: &Target) {
        scene
            .continuation
            .remember_controls(target.continuation.as_ref());
        if let Some(history) = self.history
            && (self.mode == wire::BOX || target.continuation.is_some())
        {
            target.batch().continuation = history.usage(self.mode);
            scene.continuation.views.publish(history);
        }
    }
}

pub(super) fn request(
    scene: &GpuScene,
    options: &context::TargetOptions<'_>,
    reflected: bool,
    previous: Option<&Target>,
    size: [u32; 2],
    camera: &[u8; 128],
) -> Request {
    plan(
        Config::read(),
        scene,
        options,
        reflected,
        previous,
        size,
        camera,
    )
}

// Use the current Metal working set, including still-live previous targets.
// Leave space for other target resources. This is an admission
// heuristic; allocations still run in an OOM scope.
#[cfg(target_os = "macos")]
fn headroom(device: &wgpu::Device) -> usize {
    use objc2_metal::MTLDevice;
    let Some(hal) = (unsafe { device.as_hal::<wgpu::hal::api::Metal>() }) else {
        return 0;
    };
    let raw = hal.raw_device();
    let recommended = raw.recommendedMaxWorkingSetSize() as usize;
    (recommended - recommended / 8).saturating_sub(raw.currentAllocatedSize())
}
#[cfg(not(target_os = "macos"))]
fn headroom(_: &wgpu::Device) -> usize {
    0
}

fn plan(
    config: Config,
    scene: &GpuScene,
    options: &context::TargetOptions<'_>,
    reflected: bool,
    previous: Option<&Target>,
    size: [u32; 2],
    camera: &[u8; 128],
) -> Request {
    let config =
        config.for_target(options.sample_tiles.is_none() && has_deferred_materials(&scene.scene));
    if config.mode == 0 || !eligible(scene, options, reflected) {
        return Request::default();
    }
    if config.mode == wire::BOX {
        return Request {
            mode: wire::BOX,
            ..Default::default()
        };
    }
    if config.mode == wire::PROBE && options.sample_tiles.is_some() {
        return Request::default();
    }
    scene.continuation.reserve(
        config,
        &scene.gpu,
        previous.and_then(|t| t.continuation.as_ref()),
        adaptive::View::new(
            size,
            camera,
            scene.gpu.fragment_trace(scene.hardware.is_some()),
        ),
        false,
    )
}

impl Cache {
    fn remember_controls(&mut self, queue: Option<&Queue>) {
        if self.controls.is_none()
            && let Some(d) = queue
                .filter(|q| q.mode != wire::MATERIAL)
                .and_then(Queue::dispatch)
        {
            self.controls = Some(Controls {
                reset: d.reset.pipeline.clone(),
                prepare: d.prepare.pipeline.clone(),
            });
        }
    }

    fn reserve(
        &self,
        config: Config,
        gpu: &GpuDevice,
        previous: Option<&Queue>,
        view: adaptive::View,
        strips: bool,
    ) -> Request {
        let device = &gpu.device;
        let adaptive::View { size, fragment, .. } = view;
        if config.mode == wire::PROBE && !policy::worth_surveying(size) {
            return Request::default();
        }
        let limit = config.budget.min(crate::memory_budget::bytes() / MIB);
        // The existing volume survey needs Metal working-set telemetry. Material
        // scratch also has a fixed budget and a checked allocation on compute devices.
        let available = if gpu.info.backend == wgpu::Backend::Metal {
            headroom(device)
        } else if config.mode == wire::MATERIAL {
            crate::memory_budget::bytes()
        } else {
            return Request::default();
        };
        let limits = device.limits();
        let reuse = |mode, bytes: usize| {
            previous.filter(|q| {
                mode != wire::PROBE
                    && q.mode == mode
                    && q.paths.size() == bytes as u64
                    && q.dispatch()
                        .is_some_and(|d| d.args.size() == argument_bytes(fragment, mode) as u64)
            })
        };
        let queued_mode = if config.mode == wire::PROBE {
            wire::ON
        } else {
            config.mode
        };
        let mut tiers = vec![];
        for mib in TIERS {
            if mib > limit {
                break;
            }
            if let Some(bytes) = allocation(&limits, mib) {
                if bytes + argument_bytes(fragment, queued_mode) > available
                    && reuse(queued_mode, bytes).is_none()
                {
                    continue;
                }
                let slots = (bytes - wire::HEADER) / wire::STRIDE;
                if tiers.last().is_none_or(|&(_, n)| n != slots) {
                    tiers.push((mib, slots));
                }
            }
        }
        if tiers.is_empty() {
            return Request::default();
        }
        let (mode, mib, history) = if config.mode == wire::PROBE {
            let (mut mode, mut h) = self.views.select(view.clone(), &tiers);
            // A strip resets the queue header. Only a full mask survey can
            // refresh an estimate of the whole raster in that case.
            if (strips
                || (fragment
                    && size[0].saturating_mul(size[1]) > crate::gpu_schedule::FRAGMENT_MIN))
                && h.check.is_some()
            {
                (mode, h) = History::select(None, view, &tiers);
            }
            (mode, h.budget(), Some(h))
        } else {
            if config.budget > limit {
                return Request::default();
            }
            (config.mode, config.budget, None)
        };
        // Reconfiguration before sample zero transfers the original unsubmitted
        // survey within this context. Other contexts wait on its receipt.
        let transfer = previous.filter(|q| {
            mode == wire::BOX
                && q.probe
                    .as_ref()
                    .zip(history.as_ref())
                    .is_some_and(|(p, h)| {
                        p.unstarted(h)
                            && (q.mode == wire::PROBE
                                || tiers.iter().any(|&(m, _)| m == h.budget()))
                    })
        });
        let mode = transfer.map_or(mode, |q| q.mode);
        if mode == wire::BOX {
            return Request {
                mode,
                history,
                reserve: None,
            };
        }
        let bytes = if mode == wire::PROBE {
            adaptive::BYTES as usize
        } else {
            let Some(bytes) = allocation(&limits, mib) else {
                return Request::default();
            };
            bytes
        };
        // A fresh target reuses only scratch. The receipt belongs to the
        // original observation unless ownership explicitly transfers above.
        let reuse = transfer.cloned().or_else(|| {
            reuse(mode, bytes).map(|q| Queue {
                probe: None,
                ..q.clone()
            })
        });
        let required = if reuse.is_some() {
            0
        } else if mode == wire::PROBE {
            2 * bytes
        } else {
            bytes + argument_bytes(fragment, mode)
        };
        let extra = if transfer.is_none() && history.as_ref().is_some_and(|h| h.check.is_some()) {
            wire::HEADER
        } else {
            0
        };
        if required + extra > available {
            return Request::default();
        }
        Request {
            mode,
            history,
            reserve: Some(Reservation {
                controls: self.controls.clone(),
                device: device.clone(),
                fragment,
                size: bytes,
                reuse,
            }),
        }
    }
}

// A temporal stream can bypass ordinary target publication altogether.
// Keep its scratch and survey receipts local to that stream, and never bind
// them into the cached producer pipeline.
#[derive(Default)]
pub(crate) struct Viewport {
    cache: Cache,
    scratch: Option<Queue>,
    usage: Option<Usage>,
}
impl Viewport {
    pub(crate) fn request(
        &self,
        snapshot: &crate::denoiser_inputs::ProducerScene,
        size: [u32; 2],
        camera: &[u8; 128],
    ) -> Request {
        let gpu = &snapshot.gpu;
        let config = Config::read().for_target(has_deferred_materials(&snapshot.scene));
        if config.mode == 0 || config.mode == wire::BOX {
            return Request {
                mode: config.mode,
                ..Default::default()
            };
        }
        let view = adaptive::View::new(size, camera, gpu.fragment_trace(snapshot.hardware));
        self.cache
            .reserve(config, gpu, self.scratch.as_ref(), view, true)
    }

    pub(crate) fn submitted(&mut self, request: Request, queue: Option<Queue>) {
        self.cache.remember_controls(queue.as_ref());
        self.scratch = queue;
        self.usage = None;
        if let Some(history) = request.history
            && (request.mode == wire::BOX || self.scratch.is_some())
        {
            self.usage = history.usage(request.mode);
            self.cache.views.publish(history);
        }
    }
    pub(crate) fn accept(&mut self) {
        if let Some(q) = &self.scratch {
            q.credit();
        }
        if let Some(u) = self.usage.take() {
            u.finish();
        }
    }
}

pub(crate) fn supports_queue(scene: &GpuScene, additional_storage: usize) -> bool {
    (has_deferred_materials(&scene.scene)
        || (scene.hwrt_shader
            && scene.hardware.is_some()
            && scene.gpu.info.backend == wgpu::Backend::Metal))
        && fits(
            &scene.gpu.device.limits(),
            scene.storage_count(false, false) + additional_storage,
        )
}

// The same binding is used by the producer and prepare. Both read the actual
// array length, including on devices with a smaller indirect X dimension.
fn allocation(limits: &wgpu::Limits, mib: usize) -> Option<usize> {
    let bound = (limits.max_storage_buffer_binding_size as usize)
        .min(usize::try_from(limits.max_buffer_size).unwrap_or(usize::MAX))
        .min(mib.checked_mul(MIB)?.checked_sub(wire::ARGS)?);
    let slots = (bound.checked_sub(wire::HEADER)? / wire::STRIDE).min(
        (limits.max_compute_workgroups_per_dimension as usize)
            .saturating_mul(wire::EDGE * wire::EDGE),
    );
    (slots >= wire::CAPACITY).then_some(wire::HEADER + slots * wire::STRIDE)
}

fn fits(limits: &wgpu::Limits, storage: usize) -> bool {
    storage < limits.max_storage_buffers_per_shader_stage as usize
        && wire::BINDING < limits.max_bindings_per_bind_group as usize
        && allocation(limits, wire::DEFAULT_MIB) == Some(wire::BYTES)
}

fn eligible(scene: &GpuScene, options: &context::TargetOptions<'_>, reflected: bool) -> bool {
    !reflected
        && !options.direct
        && options.window.is_none()
        && !options.pixel_list
        && !options.center_material
        && supports_queue(scene, 0)
}

pub(super) fn extend(scene: &mut Scene, volume: usize) {
    let queued = matches!(
        volume,
        wire::COMPACT | wire::COUNT | wire::SURFACE | wire::PROBE | wire::ON | wire::MATERIAL
    );
    if queued {
        scene.bind_groups[layout::group::OUTPUT]
            .layout
            .push(storage_layout(wire::BINDING as u32, false));
    }
}

#[derive(Clone)]
struct Stage {
    pipeline: wgpu::ComputePipeline,
    group: wgpu::BindGroup,
}
impl Stage {
    fn run(&self, pass: &mut wgpu::ComputePass<'_>) {
        pass.set_pipeline(&self.pipeline);
        pass.set_bind_group(0, &self.group, &[]);
        pass.dispatch_workgroups(1, 1, 1);
    }
}

#[derive(Clone)]
pub(super) struct Queue {
    paths: wgpu::Buffer,
    mode: usize,
    dispatch: Option<Dispatch>,
    probe: Option<Arc<adaptive::Probe>>,
    guard: Option<Arc<material::Guard>>,
}

#[derive(Clone)]
pub(super) struct Dispatch {
    pub(super) args: wgpu::Buffer,
    pub(super) height: u32,
    pub(super) slots: u32,
    bounces: usize,
    surface: bool,
    single_wave: bool,
    reset: Stage,
    prepare: Stage,
}

impl Queue {
    pub(crate) fn needs_replan(&self) -> bool {
        self.probe.as_ref().is_some_and(|probe| probe.ready())
    }

    pub(crate) fn mode(&self) -> usize {
        self.mode
    }
    fn probe(device: &wgpu::Device, history: &History) -> Self {
        let paths = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("Continuation survey masks"),
            size: adaptive::BYTES,
            usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_SRC,
            mapped_at_creation: false,
        });
        Self {
            guard: None,
            paths,
            mode: wire::PROBE,
            dispatch: None,
            probe: Some(Arc::new(history.probe(device))),
        }
    }
    pub(super) fn dispatch(&self) -> Option<&Dispatch> {
        self.dispatch.as_ref()
    }
    pub(super) fn readback(&self, encoder: &mut wgpu::CommandEncoder) {
        if let Some(p) = &self.probe {
            p.encode(encoder, &self.paths);
        }
    }
    pub(super) fn credit(&self) {
        if let Some(p) = &self.probe {
            p.credit();
        }
    }
    fn new(
        device: &wgpu::Device,
        mode: usize,
        size: usize,
        controls: Option<&Controls>,
        fragment: bool,
    ) -> Result<Self> {
        let buffer = |label, bytes, extra| {
            let mut usage = wgpu::BufferUsages::STORAGE | extra;
            if mode == wire::COUNT
                || mode == wire::MATERIAL
                || (cfg!(test) && mode == wire::SURFACE)
            {
                usage |= wgpu::BufferUsages::COPY_SRC;
            }
            device.create_buffer(&wgpu::BufferDescriptor {
                label: Some(label),
                size: bytes as u64,
                usage,
                mapped_at_creation: false,
            })
        };
        let usage = if mode == wire::ON {
            wgpu::BufferUsages::COPY_SRC
        } else {
            wgpu::BufferUsages::empty()
        };
        let paths = buffer("Volume continuation", size, usage);
        let args = buffer(
            "Volume continuation arguments",
            argument_bytes(fragment, mode),
            wgpu::BufferUsages::INDIRECT,
        );
        let material = mode == wire::MATERIAL;
        let (slots, capacity) = if material {
            material::material_slots(size)
        } else {
            let slots = (size - wire::HEADER) / wire::STRIDE;
            (slots, slots)
        };
        let controls = match controls.filter(|_| !material) {
            Some(cached) => cached.clone(),
            None => Controls::new(device, fragment, material)?,
        };
        let stage = |pipeline: wgpu::ComputePipeline, buffers: &[&wgpu::Buffer]| {
            let entries = buffers
                .iter()
                .enumerate()
                .map(|(binding, buffer)| wgpu::BindGroupEntry {
                    binding: binding as u32,
                    resource: buffer.as_entire_binding(),
                })
                .collect::<Vec<_>>();
            let group = device.create_bind_group(&wgpu::BindGroupDescriptor {
                label: Some("Continuation dispatch"),
                layout: &pipeline.get_bind_group_layout(0),
                entries: &entries,
            });
            Stage { pipeline, group }
        };
        let reset = stage(controls.reset, &[&paths]);
        let prepare = stage(controls.prepare, &[&paths, &args]);
        Ok(Self {
            guard: None,
            paths,
            mode,
            probe: None,
            dispatch: Some(Dispatch {
                args,
                height: slots.div_ceil(wire::RESUME_WIDTH) as u32,
                slots: capacity as u32,
                bounces: wire::GRAPH_WAVES,
                surface: false,
                single_wave: false,
                reset,
                prepare,
            }),
        })
    }
}
fn argument_bytes(fragment: bool, mode: usize) -> usize {
    if fragment && mode == wire::MATERIAL {
        wire::DRAW_ARGS + wire::ARGS
    } else if fragment {
        wire::DRAW_ARGS
    } else {
        wire::ARGS
    }
}
// All argument layouts fit in the slack after the aligned allocation.
const _: () = assert!(wire::HEADER + wire::DRAW_ARGS + wire::ARGS < wire::STRIDE);

impl Controls {
    fn new(device: &wgpu::Device, fragment: bool, material: bool) -> Result<Self> {
        let source = if material {
            include_str!("material_dispatch.wgsl")
        } else {
            include_str!("continuation.wgsl")
        };
        let module = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("Volume queue dispatch"),
            source: wgpu::ShaderSource::Wgsl(source.into()),
        });
        let pipeline = |name| {
            device.create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
                label: Some(name),
                layout: None,
                module: &module,
                entry_point: Some(name),
                compilation_options: Default::default(),
                cache: None,
            })
        };
        let (reset, prepare) = compilation::pair(
            device,
            || Ok(pipeline("reset")),
            || Ok(pipeline(if fragment { "prepareDraw" } else { "prepare" })),
        )?;
        Ok(Self { reset, prepare })
    }
}
impl Dispatch {
    pub(super) fn reset(&self, pass: &mut wgpu::ComputePass<'_>) {
        self.reset.run(pass);
    }
    pub(super) fn prepare(&self, pass: &mut wgpu::ComputePass<'_>) {
        self.prepare.run(pass);
    }
}

pub(super) fn prepare(volume: usize, scratch: Option<Queue>) -> Result<Option<Queue>> {
    if scratch.as_ref().map_or(0, |q| q.mode) != (if volume == wire::BOX { 0 } else { volume }) {
        return Err("Mismatched continuation resources".into());
    }
    Ok(scratch)
}

pub(super) fn append_outputs<'a>(
    entries: &mut Vec<wgpu::BindGroupEntry<'a>>,
    queue: &'a Option<Queue>,
    reflected: &'a Option<wgpu::Buffer>,
    pixels: &'a Option<wgpu::Buffer>,
) {
    for (binding, buffer) in [
        (REFLECTED_RADIANCE_BINDING, reflected.as_ref()),
        (PIXEL_LIST_BINDING, pixels.as_ref()),
        (wire::BINDING as u32, queue.as_ref().map(|q| &q.paths)),
    ] {
        if let Some(buffer) = buffer {
            entries.push(wgpu::BindGroupEntry {
                binding,
                resource: buffer.as_entire_binding(),
            });
        }
    }
}

#[cfg(test)]
mod tests;
