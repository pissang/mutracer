//! One timed trace across all the strips of a sample or batch. Callers can
//! append work to the last encoder without repeating it for every strip.
use super::*;
use crate::aov_scheduled::ScheduledAov;

pub(super) struct SamplePass<'a> {
    pub trace: dispatch::Trace<'a>,
    pub sweep: dispatch::Sweep,
    pub frames: &'a [wgpu::BindGroup],
    pub timer: Option<(&'a profiling::GpuTimer, u32)>,
    pub inline_aov: Option<&'a ScheduledAov>,
}

// Keep every split under sampling ownership for timing and checkpoint replay.
pub(crate) struct Commands<'a> {
    scene: &'a GpuScene,
    target: &'a Target,
    pub(crate) encoder: wgpu::CommandEncoder,
    pub(super) finished: Vec<wgpu::CommandBuffer>,
}
impl<'a> Commands<'a> {
    pub(super) fn new(scene: &'a GpuScene, target: &'a Target) -> Self {
        Self {
            scene,
            target,
            encoder: scene.trace_encoder(target),
            finished: Vec::new(),
        }
    }
    pub(crate) fn split(&mut self) {
        let next = self.scene.trace_encoder(self.target);
        self.finished
            .push(std::mem::replace(&mut self.encoder, next).finish());
    }
}

pub(crate) type StripQueue = std::collections::VecDeque<Strip>;
pub(crate) enum Strip {
    Ready(wgpu::CommandBuffer),
    Material(Box<dyn FnOnce() -> wgpu::CommandBuffer + Send + Sync>),
}
impl Strip {
    pub(crate) fn finish(self) -> wgpu::CommandBuffer {
        match self {
            Self::Ready(command) => command,
            Self::Material(encode) => encode(),
        }
    }
}

impl Uploads<'_> {
    // Each material strip contains many Metal passes. Submit the checkpoint
    // and uniforms once before streaming strips inside this same recording.
    pub(super) fn begin_material_stream(
        &mut self,
        target: &Target,
        start: u32,
        sweep: dispatch::Sweep,
    ) -> bool {
        if !target.verifying_material() || target.sample_strips(sweep).len() == 1 {
            return false;
        }
        target.submit_sampling(
            self.gpu,
            start,
            self.encoder.take().map(wgpu::CommandEncoder::finish),
        );
        true
    }
}

impl SamplePass<'_> {
    pub(super) fn encode(
        self,
        commands: &mut Commands<'_>,
        mut tail: Option<&mut StripQueue>,
    ) -> bool {
        let target = commands.target;
        let strips = target.sample_strips(self.sweep);
        let n = strips.len();
        commands
            .finished
            .reserve(n - usize::from(!target.batched()));
        let count = self.frames.len() / n;
        debug_assert!(count > 0 && self.frames.len() == count * n);
        let batched = target.batched();
        let mut aov_merged = false;
        for (i, (_, grid)) in strips.enumerate() {
            let last = i + 1 == n;
            let label = if batched {
                "MuTracer batched path trace"
            } else {
                "MuTracer path trace"
            };
            let mut readbacks =
                crate::continuation::MaterialReadbacks::new(self.trace.queue, count);
            let strip_frames = &self.frames[i * count..(i + 1) * count];
            if let crate::RayPipeline::Fragment(pipeline) = self.trace.pipeline {
                // A paced flight must retain its cancellation window. Keep only
                // bindings for later strips: pre-encoding all waves of a 4K
                // frame can exhaust Metal's unsubmitted command buffer limit.
                if i >= target.raster.ahead()
                    && let Some(tail) = tail.as_mut()
                {
                    debug_assert!(count == 1 && self.timer.is_none() && self.inline_aov.is_none());
                    let pipeline = pipeline.clone();
                    let groups = self.trace.groups(&strip_frames[0]).map(Clone::clone);
                    let queue = self.trace.queue.cloned();
                    let device = commands.scene.gpu.device.clone();
                    tail.push_back(Strip::Material(Box::new(move || {
                        let mut encoder =
                            device.create_command_encoder(&wgpu::CommandEncoderDescriptor {
                                label: Some(label),
                            });
                        pipeline.trace(
                            &mut encoder,
                            groups.each_ref(),
                            grid.extent,
                            label,
                            None,
                            &mut crate::continuation::MaterialReadbacks::new(queue.as_ref(), 1),
                        );
                        encoder.finish()
                    })));
                    continue;
                }
                // Separate passes order storage accumulation between samples.
                for (j, frame) in strip_frames.iter().enumerate() {
                    let writes = self.timer.and_then(|(t, pair)| {
                        t.segment(pair, i == 0 && j == 0, last && j + 1 == count)
                    });
                    pipeline.trace(
                        &mut commands.encoder,
                        self.trace.groups(frame),
                        grid.extent,
                        label,
                        writes,
                        &mut readbacks,
                    );
                }
            } else if target.verifying_material() {
                for (j, frame) in strip_frames.iter().enumerate() {
                    let timestamp_writes = self.timer.and_then(|(t, pair)| {
                        t.segment(pair, i == 0 && j == 0, last && j + 1 == count)
                    });
                    let mut pass =
                        commands
                            .encoder
                            .begin_compute_pass(&wgpu::ComputePassDescriptor {
                                label: Some(label),
                                timestamp_writes,
                            });
                    self.trace
                        .encode(&mut pass, grid, std::slice::from_ref(frame));
                    drop(pass);
                    readbacks.capture(
                        &commands.scene.gpu.device,
                        &mut commands.encoder,
                        1,
                        grid.extent,
                    );
                }
            } else {
                let timestamp_writes = self
                    .timer
                    .and_then(|(t, pair)| t.segment(pair, i == 0, last));
                let mut pass = commands
                    .encoder
                    .begin_compute_pass(&wgpu::ComputePassDescriptor {
                        label: Some(label),
                        timestamp_writes,
                    });
                self.trace.encode(&mut pass, grid, strip_frames);
                if n == 1 {
                    return ScheduledAov::try_encode_in_pass(
                        self.inline_aov,
                        &mut pass,
                        self.timer.is_none(),
                    );
                }
            }
            // When beauty is split into strips, tile merged AOV onto the same
            // strip grid in its own bounded command buffer so neither pass can
            // exceed the per-command-buffer ray budget.
            if let Some(aov) = self.inline_aov {
                commands.split();
                aov.encode_strip(&mut commands.encoder, &strip_frames[0], grid);
                aov_merged = true;
            }
            if last {
                return aov_merged;
            }
            if tail.is_some() && i + 1 == target.raster.ahead() {
                continue;
            }
            commands.split();
            if batched && tail.is_none() && target.verifying_material() {
                commands.scene.gpu.queue.submit(commands.finished.drain(..));
            }
        }
        debug_assert!(tail.is_some());
        aov_merged
    }
}

impl GpuScene {
    pub(super) fn trace_encoder(&self, target: &Target) -> wgpu::CommandEncoder {
        // Preserve sampling ownership before wgpu relabels the final mirror.
        self.gpu
            .device
            .create_command_encoder(&wgpu::CommandEncoderDescriptor {
                label: Some(if target.batched() {
                    "MuTracer path trace batch"
                } else {
                    "MuTracer path trace sample"
                }),
            })
    }

    pub(super) fn encode_samples(
        &self,
        target: &Target,
        bindings: &Bindings,
        first: u32,
        until: u32,
        timer: Option<&profiling::GpuTimer>,
        aov: Option<&ScheduledAov>,
    ) -> (Vec<wgpu::CommandBuffer>, wgpu::CommandEncoder, bool) {
        let slots = target.sample_strips(bindings.sweep).len() * (until - first) as usize;
        let pass = SamplePass {
            trace: dispatch::Trace::target(self, target),
            sweep: bindings.sweep,
            frames: &bindings.groups[..slots],
            timer: timer.map(|t| (t, 0)),
            inline_aov: aov.filter(|_| first == 0),
        };
        let mut commands = Commands::new(self, target);
        let merged = pass.encode(&mut commands, None);
        let mut encoder = commands.encoder;
        if first == 0
            && let Some(queue) = &target.continuation
        {
            queue.readback(&mut encoder);
        }
        if let Some(timer) = timer {
            timer.resolve(&mut encoder);
        }
        (commands.finished, encoder, merged)
    }
}
