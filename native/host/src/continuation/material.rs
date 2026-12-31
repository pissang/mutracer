//! The queue is reused across strips. Verify each header before crediting a flight.
use super::*;
use std::sync::atomic::{AtomicU8, AtomicUsize, Ordering};

// prepareDraw reads the physical number of records for the resume height.
// Ticket allocation is restricted to complete blocks of hits and tails.
pub(crate) fn material_slots(bytes: usize) -> (usize, usize) {
    let slots = (bytes - wire::GRAPH_HEADER) / wire::GRAPH_STRIDE;
    (slots, slots - slots % wire::GRAPH_BLOCK)
}

impl Dispatch {
    pub(crate) fn waves(&self, stages: usize) -> usize {
        if self.single_wave {
            return 1;
        }
        match stages {
            0 => 1,
            // Primary, each opaque scatter and the final query. Longer
            // walks are retried inline if the last range is still live.
            1 => wire::GRAPH_WAVES.min(self.bounces + 2),
            // Surface tracing queues at most one hit per event, plus the
            // final query. Volume primary layers have an independent budget.
            _ if self.surface => {
                wire::GRAPH_WAVES.min(self.bounces * wire::PATH_EVENTS_PER_BOUNCE + 1)
            }
            _ => wire::GRAPH_WAVES,
        }
    }
}

pub(super) struct Guard {
    retry: std::sync::Mutex<Option<scene::TargetPacket>>,
    pending: AtomicUsize,
    status: AtomicU8,
}

impl Guard {
    fn retry_packet(&self) -> Result<Option<scene::TargetPacket>> {
        if self.pending.load(Ordering::Acquire) == 0
            && self.status.load(Ordering::Acquire) != Receipt::Invalid as u8
        {
            return Ok(None);
        }
        let packet = self
            .retry
            .lock()
            .map_err(|_| "Material retry lock failed")?
            .take()
            .ok_or("Material retry unavailable")?;
        Ok(Some(packet))
    }

    fn new(retry: scene::TargetPacket, previous: Option<&Guard>) -> Self {
        Self {
            retry: std::sync::Mutex::new(Some(retry)),
            pending: AtomicUsize::new(0),
            status: AtomicU8::new(previous.map_or(Receipt::Empty as u8, |g| {
                g.status
                    .load(Ordering::Acquire)
                    .min(Receipt::Repeated as u8)
            })),
        }
    }
}

// Reduce receipts by priority. Only the hit history survives a restart.
// A real error in any strip always outranks a request for another wave.
#[repr(u8)]
#[derive(PartialEq, Eq, PartialOrd, Ord, Debug)]
enum Receipt {
    Empty,
    Single,
    Repeated,
    More,
    Invalid,
}

fn check_batch(data: &[u8], single_wave: bool) -> Receipt {
    data.chunks(wire::GRAPH_RECEIPT)
        .map(|row| check(bytemuck::cast_slice(row), single_wave))
        .max()
        .unwrap_or(Receipt::Invalid)
}

fn check(header: &[u32], single_wave: bool) -> Receipt {
    let &[
        count,
        resume,
        attempted,
        evaluated,
        overflow,
        resumed,
        first,
        repeated,
        restored,
        missed,
        lights,
        mismatch,
    ] = header
    else {
        return Receipt::Invalid;
    };
    if resume == 0
        || first > attempted
        || repeated > count
        || attempted != evaluated
        || attempted != resumed
        || attempted != restored
        || (overflow | missed | lights | mismatch) != 0
    {
        return Receipt::Invalid;
    }
    if count == attempted {
        if repeated != 0 {
            Receipt::Repeated
        } else if count != 0 {
            Receipt::Single
        } else {
            Receipt::Empty
        }
    } else if single_wave
        && first == 0
        && repeated > 0
        && repeated <= attempted
        && attempted.checked_add(repeated) == Some(count)
    {
        Receipt::More
    } else {
        Receipt::Invalid
    }
}

impl Queue {
    pub(super) fn start_material(&mut self, retry: scene::TargetPacket) {
        self.guard = Some(Arc::new(Guard::new(retry, self.guard.as_deref())));
        self.plan_material(true);
    }

    // Only speculate if the current flight can be rolled back. Keep its
    // budget fixed across strips even if callbacks arrive mid-flight.
    pub(crate) fn plan_material(&mut self, replayable: bool) {
        if let (Some(dispatch), Some(g)) = (&mut self.dispatch, &self.guard) {
            dispatch.single_wave =
                replayable && g.status.load(Ordering::Acquire) == Receipt::Single as u8;
        }
    }

    pub(crate) fn take_wave_retry(&self) -> bool {
        self.guard.as_ref().is_some_and(|g| {
            g.status
                .compare_exchange(
                    Receipt::More as u8,
                    Receipt::Repeated as u8,
                    Ordering::AcqRel,
                    Ordering::Acquire,
                )
                .is_ok()
        })
    }

    // Guide rays have no saved beauty hit. Compile their entry points from
    // the existing inline retry source, without compiling inline beauty.
    pub(crate) fn guide_source(&self) -> Result<Option<String>> {
        let Some(guard) = &self.guard else {
            return Ok(None);
        };
        let packet = guard
            .retry
            .lock()
            .map_err(|_| "Material retry lock failed")?;
        // An ordinary target may use the scene's default inline shader.
        Ok(packet
            .as_ref()
            .ok_or("Missing material retry")?
            .shader
            .clone())
    }

    pub(crate) fn frame_retry(&self, gpu: &GpuDevice) -> Result<Option<scene::TargetPacket>> {
        let Some(guard) = &self.guard else {
            return Ok(None);
        };
        // The temporal scheduler has drained the beauty strips. Deliver map
        // callbacks before allowing any of this frame into temporal history.
        if guard.pending.load(Ordering::Acquire) != 0 {
            GpuDevice::wait(&gpu.device)?;
        }
        guard.retry_packet()
    }
}

// One buffer per encoded strip. A copy is recorded immediately after each
// trace, before the next sample or row range can overwrite the queue header.
pub(crate) struct MaterialReadbacks<'a> {
    pub(crate) queue: Option<&'a Queue>,
    samples: usize,
    copy: Option<wgpu::Buffer>,
    offset: u64,
}

impl<'a> MaterialReadbacks<'a> {
    pub(crate) fn new(queue: Option<&'a Queue>, samples: usize) -> Self {
        Self {
            queue,
            samples,
            copy: None,
            offset: 0,
        }
    }

    pub(crate) fn capture(
        &mut self,
        device: &wgpu::Device,
        encoder: &mut wgpu::CommandEncoder,
        parts: usize,
    ) {
        let Some(queue) = self.queue else { return };
        let Some(guard) = &queue.guard else { return };
        let bytes = wire::GRAPH_RECEIPT as u64;
        let copy = self.copy.get_or_insert_with(|| {
            let copy = device.create_buffer(&wgpu::BufferDescriptor {
                label: Some("Material queue receipts"),
                size: bytes * self.samples as u64 * parts as u64,
                usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ,
                mapped_at_creation: false,
            });
            let guard = guard.clone();
            let buffer = copy.clone();
            let single_wave = queue.dispatch().is_some_and(|d| d.single_wave);
            guard.pending.fetch_add(1, Ordering::Relaxed);
            // The map starts on submission, after every copy in this encoder.
            encoder.map_buffer_on_submit(&copy, wgpu::MapMode::Read, .., move |result| {
                let status = result
                    .ok()
                    .and_then(|_| buffer.slice(..).get_mapped_range().ok())
                    .map_or(Receipt::Invalid, |data| check_batch(&data, single_wave));
                guard.status.fetch_max(status as u8, Ordering::Release);
                guard.pending.fetch_sub(1, Ordering::AcqRel);
            });
            copy
        });
        encoder.copy_buffer_to_buffer(&queue.paths, 0, copy, self.offset, bytes);
        self.offset += bytes;
    }
}

impl Target {
    pub(crate) fn single_material_wave(&self) -> bool {
        self.continuation
            .as_ref()
            .and_then(|q| q.dispatch())
            .is_some_and(|d| d.single_wave)
    }

    pub(crate) fn pending_material(&self) -> bool {
        self.continuation
            .as_ref()
            .and_then(|q| q.guard.as_ref())
            .is_some_and(|g| g.pending.load(Ordering::Acquire) != 0)
    }

    pub(crate) fn verifying_material(&self) -> bool {
        self.continuation
            .as_ref()
            .is_some_and(|q| q.guard.is_some())
    }
}

impl GpuScene {
    pub(crate) fn retry_material(&self, target: &mut Target) -> Result<bool> {
        let checkpoint = target.can_checkpoint(&self.gpu) && !target.recovering();
        let Some(queue) = target.continuation.as_mut() else {
            return Ok(false);
        };
        let Some(guard) = &queue.guard else {
            return Ok(false);
        };
        let Some(mut packet) = guard.retry_packet()? else {
            if queue.take_wave_retry() {
                // Later flights may reuse the hardware safety checkpoint.
                // No extra copy is made for the material queue.
                target.abandon_strips(&self.gpu)?;
                return Ok(true);
            }
            queue.plan_material(checkpoint);
            return Ok(false);
        };
        let compiled = self.target_pipeline(&mut packet, false, None)?;
        *target =
            self.target_with_list(packet, [target.width, target.height], None, false, compiled)?;
        native_log!("Material queue verification failed, restarting with inline shading");
        Ok(true)
    }
}

#[test]
fn material_receipts_require_all_restores_and_no_unsupported_hits() {
    let complete = |h: &[u32]| check(h, false) != Receipt::Invalid;
    let good = [3, 1024, 3, 3, 0, 3, 2, 1, 3, 0, 0, 0];
    assert!(complete(&good));
    assert!(complete(&[0, 1024, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]));
    for i in [0, 2, 3, 4, 5, 8, 9, 10, 11] {
        let mut bad = good;
        bad[i] += 1;
        assert!(!complete(&bad));
    }
}

#[test]
fn only_unfinished_repeats_can_retry_the_same_queue() {
    let more = [5, 1024, 3, 3, 0, 3, 0, 2, 3, 0, 0, 0];
    assert_eq!(check(&more, true), Receipt::More);
    assert_eq!(check(&more, false), Receipt::Invalid);
    for i in [0, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11] {
        let mut bad = more;
        bad[i] += 1;
        assert_eq!(check(&bad, true), Receipt::Invalid);
    }
}

#[test]
fn batch_checks_every_header_and_prioritizes_faults_over_replay() {
    let ok = [3u32, 1, 3, 3, 0, 3, 0, 0, 3, 0, 0, 0];
    let more = [5, 1, 3, 3, 0, 3, 0, 2, 3, 0, 0, 0];
    let mut rows = [ok, more, ok];
    assert_eq!(
        check_batch(bytemuck::cast_slice(&rows), true),
        Receipt::More
    );
    rows[1][4] = 1;
    rows[2] = more;
    assert_eq!(
        check_batch(bytemuck::cast_slice(&rows), true),
        Receipt::Invalid
    );
    assert_eq!(check_batch(&[], false), Receipt::Invalid);
}
