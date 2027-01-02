//! Optional pass timestamps for the viewer and individual export jobs.
//! Ordinary sampling has its own query writes and completion accounting.
use super::GpuTimer;
use std::{
    cell::RefCell,
    sync::{Arc, Mutex, OnceLock},
};

#[derive(Clone, Copy, Debug)]
pub(crate) enum Stage {
    Trace,
    Guides,
    Temporal,
    Denoise,
    Present,
    Auxiliary,
}

struct Batch {
    timer: GpuTimer,
    stages: Mutex<Vec<Stage>>,
    export: bool,
    marker: OnceLock<wgpu::ComputePipeline>,
}

thread_local! {
    static ACTIVE: RefCell<Option<Arc<Batch>>> = const { RefCell::new(None) };
}

// Explicit OIDN sequences encode inference on a worker. Its command buffers
// are submitted before the result is sent back. Retiring frames may outlive
// the capture, so keep ownership separate from the next frame's query set.
pub(crate) fn worker<T>(run: impl FnOnce() -> T) -> impl FnOnce() -> T {
    let batch = ACTIVE.with_borrow(|slot| slot.as_ref().filter(|b| b.export).cloned());
    move || {
        ACTIVE.set(batch);
        run()
    }
}

pub(crate) fn record<T>(
    stage: Stage,
    encode: impl FnOnce(Option<wgpu::ComputePassTimestampWrites<'_>>) -> T,
) -> T {
    ACTIVE.with_borrow(|slot| {
        let writes = slot.as_ref().and_then(|batch| {
            let mut stages = batch.stages.lock().unwrap();
            let index = stages.len() as u32;
            stages.push(stage);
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
    // OIDN's spatial API owns its compute passes. When possible, measure
    // the whole invocation without compiling or dispatching marker kernels.
    if ACTIVE.with_borrow(Option::is_some)
        && device
            .features()
            .contains(wgpu::Features::TIMESTAMP_QUERY_INSIDE_ENCODERS)
    {
        return record(Stage::Denoise, |writes| {
            let Some(writes) = writes else {
                return encode(encoder);
            };
            encoder.write_timestamp(
                writes.query_set,
                writes.beginning_of_pass_write_index.unwrap(),
            );
            let result = encode(encoder);
            encoder.write_timestamp(writes.query_set, writes.end_of_pass_write_index.unwrap());
            result
        });
    }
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

#[cfg(any(test, feature = "viewer-support"))]
mod capture {
    use super::*;
    use std::sync::mpsc;

    #[cfg(feature = "viewer-support")]
    const MAX_PASSES: u32 = 512;
    #[derive(Default, Debug)]
    pub struct Times {
        pub trace: f64,
        pub temporal: f64,
        pub denoise: f64,
        pub present: f64,
        pub auxiliary: f64,
    }

    pub struct Capture(Option<Arc<Batch>>);
    impl Capture {
        #[cfg(feature = "viewer-support")]
        pub fn new(device: &wgpu::Device) -> Option<Self> {
            Self::allocate(device, MAX_PASSES, false)
        }

        pub(crate) fn for_export(device: &wgpu::Device) -> Option<Self> {
            // Include OIDN warmup, multiple samples and paced Metal strips.
            Self::allocate(device, wgpu::QUERY_SET_MAX_QUERIES / 2, true)
        }

        fn allocate(device: &wgpu::Device, capacity: u32, export: bool) -> Option<Self> {
            Some(Self(Some(Arc::new(Batch {
                export,
                timer: GpuTimer::realtime(device, capacity, false)?,
                stages: Mutex::default(),
                marker: Default::default(),
            }))))
        }

        pub fn during<T>(&mut self, run: impl FnOnce() -> T) -> T {
            struct Reset(Option<Arc<Batch>>);
            impl Drop for Reset {
                fn drop(&mut self) {
                    ACTIVE.set(self.0.take());
                }
            }
            let _reset = Reset(ACTIVE.replace(self.0.take()));
            let result = run();
            self.0 = ACTIVE.take();
            result
        }

        pub(crate) fn passes(&self) -> usize {
            self.0
                .as_ref()
                .map_or(0, |batch| batch.stages.lock().unwrap().len())
        }

        #[cfg(feature = "viewer-support")]
        pub fn resolve(self, device: &wgpu::Device, queue: &wgpu::Queue) -> Option<Pending> {
            self.submit(device, queue, |commands| {
                queue.submit([commands]);
            })
        }

        pub(crate) fn submit(
            self,
            device: &wgpu::Device,
            queue: &wgpu::Queue,
            submit: impl FnOnce(wgpu::CommandBuffer),
        ) -> Option<Pending> {
            let batch = self.0?;
            let count = batch.stages.lock().unwrap().len() as u32 * 2;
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
            submit(encoder.finish());
            let ready = timer.map();
            Some(Pending {
                batch,
                ready,
                period: queue.get_timestamp_period(),
            })
        }
    }

    pub struct Pending {
        batch: Arc<Batch>,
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
        #[cfg(feature = "viewer-support")]
        pub fn recycle(self) -> Capture {
            self.batch.timer.readback.unmap();
            self.batch.stages.lock().unwrap().clear();
            Capture(Some(self.batch))
        }
        fn times(&self) -> Option<Times> {
            let mut times = Times::default();
            let bytes = self.batch.timer.readback.get_mapped_range(..).ok()?;
            for (stage, pair) in self
                .batch
                .stages
                .lock()
                .unwrap()
                .iter()
                .zip(bytes.chunks_exact(16))
            {
                let ms = super::super::timestamp_milliseconds(pair, self.period).ok()?;
                match stage {
                    Stage::Trace => times.trace += ms,
                    // The viewer includes AOV guides in its temporal total.
                    Stage::Guides if self.batch.export => times.auxiliary += ms,
                    Stage::Guides | Stage::Temporal => times.temporal += ms,
                    Stage::Denoise => times.denoise += ms,
                    Stage::Present => times.present += ms,
                    Stage::Auxiliary => times.auxiliary += ms,
                }
            }
            Some(times)
        }
    }
}
#[cfg(any(test, feature = "viewer-support"))]
pub use capture::*;
