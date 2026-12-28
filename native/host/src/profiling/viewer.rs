//! Optional viewer pass timestamps. Capture only encoders built on the loop
//! thread. Sampling already has its own query writes and completion accounting.
use super::GpuTimer;
use std::cell::RefCell;

#[derive(Clone, Copy, Debug)]
pub(crate) enum Stage {
    Trace,
    Temporal,
    Denoise,
    Present,
    Auxiliary,
}

struct Batch {
    timer: GpuTimer,
    stages: Vec<Stage>,
    marker: std::cell::OnceCell<wgpu::ComputePipeline>,
}

thread_local! {
    static ACTIVE: RefCell<Option<Batch>> = const { RefCell::new(None) };
}

pub(crate) fn record<T>(
    stage: Stage,
    encode: impl FnOnce(Option<wgpu::ComputePassTimestampWrites<'_>>) -> T,
) -> T {
    ACTIVE.with_borrow_mut(|slot| {
        let writes = slot.as_mut().and_then(|batch| {
            let index = batch.stages.len() as u32;
            batch.stages.push(stage);
            (index < batch.timer.count / 2).then(|| batch.timer.pass(index))
        });
        encode(writes)
    })
}

pub(crate) fn pass(encoder: &mut wgpu::CommandEncoder, stage: Stage) -> wgpu::ComputePass<'_> {
    named_pass(encoder, stage, None)
}

pub(crate) fn named_pass<'a>(
    encoder: &'a mut wgpu::CommandEncoder,
    stage: Stage,
    label: Option<&'static str>,
) -> wgpu::ComputePass<'a> {
    record(stage, |timestamp_writes| {
        encoder.begin_compute_pass(&wgpu::ComputePassDescriptor {
            label,
            timestamp_writes,
        })
    })
}

pub(crate) fn present(encoder: &mut wgpu::CommandEncoder) -> wgpu::ComputePass<'_> {
    pass(encoder, Stage::Present)
}

pub(crate) fn draw<'a>(
    encoder: &'a mut wgpu::CommandEncoder,
    descriptor: wgpu::RenderPassDescriptor<'_>,
) -> wgpu::RenderPass<'a> {
    record(Stage::Present, |writes| {
        encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
            timestamp_writes: writes.map(|w| wgpu::RenderPassTimestampWrites {
                query_set: w.query_set,
                beginning_of_pass_write_index: w.beginning_of_pass_write_index,
                end_of_pass_write_index: w.end_of_pass_write_index,
            }),
            ..descriptor
        })
    })
}

// Prepared OIDN filters own their passes. Empty passes can be elided on
// Metal, so bracket inference with one workgroup on each side.
pub(crate) fn inference<T>(
    device: &wgpu::Device,
    encoder: &mut wgpu::CommandEncoder,
    encode: impl FnOnce(&mut wgpu::CommandEncoder) -> T,
) -> T {
    let pipeline = ACTIVE.with_borrow(|slot| {
        slot.as_ref().map(|batch| {
            batch
                .marker
                .get_or_init(|| {
                    let module = device.create_shader_module(wgpu::ShaderModuleDescriptor {
                        label: Some("Viewer timing marker"),
                        source: wgpu::ShaderSource::Wgsl(
                            "@compute @workgroup_size(1) fn main() {}".into(),
                        ),
                    });
                    device.create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
                        label: Some("Viewer timing marker"),
                        module: &module,
                        layout: None,
                        entry_point: None,
                        compilation_options: Default::default(),
                        cache: None,
                    })
                })
                .clone()
        })
    });
    let Some(pipeline) = pipeline else {
        return encode(encoder);
    };
    record(Stage::Denoise, |writes| {
        let mark = |encoder: &mut wgpu::CommandEncoder, writes| {
            let mut pass = encoder.begin_compute_pass(&wgpu::ComputePassDescriptor {
                label: None,
                timestamp_writes: Some(writes),
            });
            pass.set_pipeline(&pipeline);
            pass.dispatch_workgroups(1, 1, 1);
        };
        let Some(mut end) = writes else {
            return encode(encoder);
        };
        mark(
            encoder,
            wgpu::ComputePassTimestampWrites {
                end_of_pass_write_index: None,
                ..end.clone()
            },
        );
        let result = encode(encoder);
        end.beginning_of_pass_write_index = None;
        mark(encoder, end);
        result
    })
}

#[cfg(feature = "viewer-support")]
mod capture {
    use super::*;
    use std::sync::mpsc;

    const MAX_PASSES: u32 = 512;
    #[derive(Default, Debug)]
    pub struct Times {
        pub trace: f64,
        pub temporal: f64,
        pub denoise: f64,
        pub present: f64,
        pub auxiliary: f64,
    }

    pub struct Capture(Option<Batch>);
    impl Capture {
        pub fn new(device: &wgpu::Device) -> Option<Self> {
            Some(Self(Some(Batch {
                timer: GpuTimer::realtime(device, MAX_PASSES, false)?,
                stages: vec![],
                marker: Default::default(),
            })))
        }

        pub fn during<T>(&mut self, run: impl FnOnce() -> T) -> T {
            struct Reset;
            impl Drop for Reset {
                fn drop(&mut self) {
                    ACTIVE.take();
                }
            }
            ACTIVE.set(self.0.take());
            let _reset = Reset;
            let result = run();
            self.0 = ACTIVE.take();
            result
        }

        pub fn resolve(self, device: &wgpu::Device, queue: &wgpu::Queue) -> Option<Pending> {
            let batch = self.0?;
            let count = batch.stages.len() as u32 * 2;
            if count == 0 || count > batch.timer.count {
                return None;
            }
            let timer = &batch.timer;
            let mut encoder = device.create_command_encoder(&Default::default());
            encoder.resolve_query_set(&timer.queries, 0..count, &timer.resolved, 0);
            encoder.copy_buffer_to_buffer(
                &timer.resolved,
                0,
                &timer.readback,
                0,
                u64::from(count) * 8,
            );
            queue.submit([encoder.finish()]);
            let ready = timer.map();
            Some(Pending {
                batch,
                ready,
                period: queue.get_timestamp_period(),
            })
        }
    }

    pub struct Pending {
        batch: Batch,
        ready: mpsc::Receiver<Result<(), wgpu::BufferAsyncError>>,
        period: f32,
    }
    impl Pending {
        pub fn read(&self) -> Option<Result<Times, ()>> {
            match self.ready.try_recv() {
                Err(mpsc::TryRecvError::Empty) => None,
                Ok(Ok(())) => Some(self.times().ok_or(())),
                _ => Some(Err(())),
            }
        }
        pub fn recycle(mut self) -> Capture {
            self.batch.timer.readback.unmap();
            self.batch.stages.clear();
            Capture(Some(self.batch))
        }
        fn times(&self) -> Option<Times> {
            let mut times = Times::default();
            let bytes = self.batch.timer.readback.get_mapped_range(..).ok()?;
            for (stage, pair) in self.batch.stages.iter().zip(bytes.chunks_exact(16)) {
                let ms = super::super::timestamp_milliseconds(pair, self.period).ok()?;
                match stage {
                    Stage::Trace => times.trace += ms,
                    Stage::Temporal => times.temporal += ms,
                    Stage::Denoise => times.denoise += ms,
                    Stage::Present => times.present += ms,
                    Stage::Auxiliary => times.auxiliary += ms,
                }
            }
            Some(times)
        }
    }
}
#[cfg(feature = "viewer-support")]
pub use capture::*;
