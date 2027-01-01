//! The queue is reused across strips. Verify each header before crediting a flight.
use super::*;
use std::sync::atomic::{AtomicU8, AtomicUsize, Ordering};

pub(super) fn capacity(bytes: usize, stride: usize) -> u32 {
    let slots = (bytes - wire::GRAPH_HEADER) / stride;
    (slots - slots % wire::GRAPH_BLOCK) as u32
}

// prepareDraw and the raster viewport enclose the smallest possible record.
// A new or reused queue takes its actual tile capacity from the target packet.
pub(crate) fn material_slots(bytes: usize) -> (usize, usize) {
    let slots = (bytes - wire::GRAPH_HEADER) / wire::GRAPH_MIN_STRIDE;
    (slots, capacity(bytes, wire::GRAPH_STRIDE) as usize)
}

#[test]
fn material_tiles_fit_whole_blocks_inside_the_resume_viewport() {
    for mib in TIERS {
        let bytes = mib * MIB - argument_bytes(true, wire::MATERIAL);
        let (viewport, smallest) = material_slots(bytes);
        for stride in (wire::GRAPH_MIN_STRIDE..=wire::GRAPH_STRIDE).step_by(16) {
            let slots = capacity(bytes, stride) as usize;
            assert!((smallest..=viewport).contains(&slots));
            assert_eq!(slots % wire::GRAPH_BLOCK, 0);
            assert!(wire::GRAPH_HEADER + slots * stride <= bytes);
            assert!(wire::GRAPH_HEADER + (slots + wire::GRAPH_BLOCK) * stride > bytes);
        }
    }
}

// Strips grow as the scheduler learns their cost. Compare hit density,
// not the absolute hit count of a potentially much smaller strip.
const COVERAGE_SCALE: u64 = u32::MAX as u64;
fn coverage(hits: usize, extent: [u32; 2]) -> usize {
    let area = u64::from(extent[0]) * u64::from(extent[1]);
    (hits.min(u32::MAX as usize) as u64 * COVERAGE_SCALE)
        .div_ceil(area.max(1))
        .min(COVERAGE_SCALE) as usize
}
fn sparse_limit(slots: u32, peak: usize) -> u32 {
    if peak == 0 {
        return slots;
    }
    (u64::from(slots) * COVERAGE_SCALE / peak as u64).min(u64::from(u32::MAX)) as u32
}

impl Dispatch {
    // Relax only the queue subdivision. The scheduler still limits the
    // enclosing work, including cold starts and recovery.
    pub(crate) fn tile_limit(&self) -> u32 {
        self.slots.max(self.sparse_limit)
    }

    pub(crate) fn waves(&self, stages: usize) -> usize {
        if stages == 0 {
            1
        } else if self.wave_budget > 0 {
            self.wave_limit.min(self.wave_budget)
        } else {
            self.wave_limit
        }
    }
}

#[derive(Default)]
pub(super) struct Guard {
    retry: Arc<std::sync::Mutex<Option<scene::TargetPacket>>>,
    pending: AtomicUsize,
    status: AtomicU8,
    coverage: AtomicUsize,
    waves: AtomicUsize,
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

    // A submitted map can outlive a cancelled strip. Only the inline
    // fallback belongs to the target. Each attempt owns its own receipts.
    fn restart(&self) -> Self {
        Self {
            retry: self.retry.clone(),
            ..Self::default()
        }
    }

    fn new(retry: scene::TargetPacket, previous: Option<&Guard>) -> Self {
        let previous = previous.filter(|g| {
            g.pending.load(Ordering::Acquire) == 0
                && g.status.load(Ordering::Acquire) <= Receipt::Repeated as u8
        });
        Self {
            retry: Arc::new(std::sync::Mutex::new(Some(retry))),
            pending: AtomicUsize::new(0),
            waves: AtomicUsize::new(previous.map_or(0, |g| g.waves.load(Ordering::Acquire))),
            coverage: AtomicUsize::new(previous.map_or(0, |g| g.coverage.load(Ordering::Acquire))),
            status: AtomicU8::new(
                previous.map_or(Receipt::Empty as u8, |g| g.status.load(Ordering::Acquire)),
            ),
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
    Overflow,
    More,
    Invalid,
}

fn retry_history(status: u8) -> Option<u8> {
    match status {
        s if s == Receipt::Overflow as u8 => Some(Receipt::Single as u8),
        s if s == Receipt::More as u8 => Some(Receipt::Repeated as u8),
        _ => None,
    }
}

#[derive(Default)]
struct BatchPeak {
    hits: usize,
    waves: usize,
    overflow: bool,
}

impl BatchPeak {
    fn density(&self, extent: [u32; 2]) -> usize {
        if self.overflow {
            COVERAGE_SCALE as usize
        } else {
            coverage(self.hits, extent)
        }
    }
}

// First visits consume one slot each. Repeated hits reuse those slots.
// Every sample has its own reset, even if the readback spans several samples.
fn check_batch(
    data: &[u8],
    budget: usize,
    parts: usize,
    sparse_slots: Option<u32>,
    peak: &mut BatchPeak,
) -> Receipt {
    let mut status = Receipt::Empty;
    let size = wire::GRAPH_RECEIPT * parts;
    if data.is_empty() || size == 0 || !data.len().is_multiple_of(size) {
        return Receipt::Invalid;
    }
    for row in data.chunks_exact(wire::GRAPH_RECEIPT) {
        let header: &[u32] = bytemuck::cast_slice(row);
        let result = match header {
            // prepare stops before any evaluation on overflow. Only a
            // replayable first wave may retry with conservative tiles.
            &[count, resume, 0, 0, excess, 0, 0, 0, 0, 0, 0, 0]
                if live_waves(resume) == 1
                    && excess != 0
                    && sparse_slots
                        .is_some_and(|slots| count.checked_sub(excess) == Some(slots)) =>
            {
                // Capacity is per part. An extrapolated strip total may
                // exceed it even when every individual part fits.
                peak.overflow = true;
                // Overflow precedes evaluation, so it cannot supply
                // evidence of another bounce on a single-wave flight.
                if budget == 1 {
                    Receipt::Overflow
                } else {
                    Receipt::More
                }
            }
            _ => check(header, budget),
        };
        if result == Receipt::Invalid {
            return result;
        }
        status = status.max(result);
        peak.waves = peak.waves.max(live_waves(header[1]));
        // A strip can include a short final part. Bound it by filling
        // all parts as densely as the busiest one.
        peak.hits = peak.hits.max((header[0] - header[7]) as usize * parts);
    }
    status
}

fn live_waves(resume: u32) -> usize {
    let n = resume as usize;
    if n >= wire::RESUME_WIDTH {
        n - wire::RESUME_WIDTH + 1
    } else {
        n
    }
}

fn check(header: &[u32], budget: usize) -> Receipt {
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
    let waves = live_waves(resume);
    if waves == 0
        || waves > wire::GRAPH_WAVES
        || (budget != 0 && waves > budget)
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
        // Every later wave consumes at least one repeat, and no more
        // than one per original ticket.
        if waves - 1 > repeated as usize
            || u64::from(count) > u64::from(count - repeated) * waves as u64
        {
            return Receipt::Invalid;
        }
        if repeated != 0 {
            Receipt::Repeated
        } else if count != 0 {
            Receipt::Single
        } else {
            Receipt::Empty
        }
    } else if budget != 0
        && waves == budget
        && count > attempted
        && count - attempted <= attempted - first
        && repeated < count
        && if budget == 1 {
            first == 0 && count - attempted == repeated
        } else {
            first > 0 && count - first <= repeated
        }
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
            let peak = g.coverage.load(Ordering::Acquire);
            dispatch.sparse_limit = if replayable {
                sparse_limit(dispatch.slots, peak)
            } else {
                0
            };
            let status = g.status.load(Ordering::Acquire);
            let waves = g.waves.load(Ordering::Acquire);
            dispatch.wave_budget = if !replayable {
                0
            } else if status == Receipt::Single as u8 {
                1
            } else if status == Receipt::Repeated as u8 && waves > 1 {
                waves + 1
            } else {
                0
            };
        }
    }

    pub(crate) fn take_wave_retry(&self) -> bool {
        self.guard.as_ref().is_some_and(|g| {
            g.status
                .fetch_update(Ordering::AcqRel, Ordering::Acquire, retry_history)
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

    pub(crate) fn discard_material(&mut self, gpu: &GpuDevice) -> Result<()> {
        if let Some(guard) = &mut self.guard {
            if guard.pending.load(Ordering::Acquire) != 0 {
                GpuDevice::wait(&gpu.device)?;
            }
            *guard = Arc::new(guard.restart());
        }
        Ok(())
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
        extent: [u32; 2],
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
            let budget = queue.dispatch().map_or(0, |d| d.wave_budget);
            let sparse_slots = queue
                .dispatch()
                .filter(|d| d.sparse_limit > d.slots)
                .map(|d| d.slots);
            guard.pending.fetch_add(1, Ordering::Relaxed);
            // The map starts on submission, after every copy in this encoder.
            encoder.map_buffer_on_submit(&copy, wgpu::MapMode::Read, .., move |result| {
                let status = result
                    .ok()
                    .and_then(|_| buffer.slice(..).get_mapped_range().ok())
                    .map_or(Receipt::Invalid, |data| {
                        let mut peak = BatchPeak::default();
                        let result = check_batch(&data, budget, parts, sparse_slots, &mut peak);
                        guard
                            .coverage
                            .fetch_max(peak.density(extent), Ordering::Release);
                        guard.waves.fetch_max(peak.waves, Ordering::Release);
                        result
                    });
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
    pub(crate) fn plan_material(&mut self, replayable: bool) {
        if let Some(queue) = &mut self.continuation {
            queue.plan_material(replayable);
            self.raster = self.raster.with_queue(Some(queue));
        }
    }

    pub(crate) fn single_material_wave(&self) -> bool {
        self.continuation
            .as_ref()
            .and_then(|q| q.dispatch())
            .is_some_and(|d| d.wave_budget == 1)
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
                target.rollback_wave(&self.gpu)?;
                target.plan_material(false);
                return Ok(true);
            }
            target.plan_material(checkpoint);
            return Ok(false);
        };
        let compiled = self.target_compiler().compile(&mut packet, false, None)?;
        *target =
            self.target_with_list(packet, [target.width, target.height], None, false, compiled)?;
        native_log!("Material queue verification failed, restarting with inline shading");
        Ok(true)
    }
}

#[cfg(test)]
const RASTER_START: u32 = wire::RESUME_WIDTH as u32;

#[test]
fn material_receipts_require_all_restores_and_no_unsupported_hits() {
    let complete = |h: &[u32]| check(h, 0) != Receipt::Invalid;
    let good = [3, RASTER_START + 1, 3, 3, 0, 3, 2, 1, 3, 0, 0, 0];
    assert!(complete(&good));
    assert_eq!(check(&good, 1), Receipt::Invalid);
    for waves in [1, 3, wire::GRAPH_WAVES + 1] {
        let mut bad = good;
        bad[1] = waves as u32;
        assert!(!complete(&bad));
    }
    assert!(complete(&[0, RASTER_START, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]));
    for i in [0, 2, 3, 4, 5, 8, 9, 10, 11] {
        let mut bad = good;
        bad[i] += 1;
        assert!(!complete(&bad));
    }
}

#[test]
fn only_unfinished_repeats_can_retry_the_same_queue() {
    let more = [5, RASTER_START, 3, 3, 0, 3, 0, 2, 3, 0, 0, 0];
    assert_eq!(check(&more, 1), Receipt::More);
    assert_eq!(check(&more, 0), Receipt::Invalid);
    for i in [0, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11] {
        let mut bad = more;
        bad[i] += 1;
        assert_eq!(check(&bad, 1), Receipt::Invalid);
    }
}

#[test]
fn batch_checks_every_header_and_prioritizes_faults_over_replay() {
    let ok = [3u32, 1, 3, 3, 0, 3, 0, 0, 3, 0, 0, 0];
    let more = [5, 1, 3, 3, 0, 3, 0, 2, 3, 0, 0, 0];
    let mut rows = [ok, more, ok];
    let mut peak = BatchPeak::default();
    assert_eq!(
        check_batch(bytemuck::cast_slice(&rows), 1, 3, None, &mut peak),
        Receipt::More
    );
    rows[1][4] = 1;
    rows[2] = more;
    assert_eq!(
        check_batch(bytemuck::cast_slice(&rows), 1, 3, None, &mut peak),
        Receipt::Invalid
    );
    assert_eq!(check_batch(&[], 0, 1, None, &mut peak), Receipt::Invalid);
}

#[test]
fn sparse_batches_measure_live_paths_and_retry_only_clean_overflows() {
    let mut peak = BatchPeak::default();
    let complete = [7u32, 3, 7, 7, 0, 7, 6, 2, 7, 0, 0, 0];
    let mut rows = [complete; 6];
    rows[1][7] = 4;
    assert_eq!(
        check_batch(bytemuck::cast_slice(&rows), 0, 2, None, &mut peak),
        Receipt::Repeated
    );
    assert_eq!(peak.hits, 10);
    let overflow = [15u32, RASTER_START, 0, 0, 3, 0, 0, 0, 0, 0, 0, 0];
    let classify = |row: &[u32], slots| {
        check_batch(
            bytemuck::cast_slice(row),
            0,
            1,
            slots,
            &mut BatchPeak::default(),
        )
    };
    assert_eq!(classify(&overflow, Some(12)), Receipt::More);

    assert_eq!(classify(&overflow, None), Receipt::Invalid);
    assert_eq!(classify(&overflow, Some(11)), Receipt::Invalid);
    let more = [3u32, 1, 2, 2, 0, 2, 0, 1, 2, 0, 0, 0];
    let replay = |rows: &[[u32; 12]]| {
        let status = check_batch(
            bytemuck::cast_slice(rows),
            1,
            1,
            Some(12),
            &mut BatchPeak::default(),
        );
        retry_history(status as u8)
    };
    assert_eq!(replay(&[overflow]), Some(Receipt::Single as u8));
    assert_eq!(replay(&[more, overflow]), Some(Receipt::Repeated as u8));
    let mut broken = overflow;
    broken[11] = 1;
    assert_eq!(classify(&broken, Some(12)), Receipt::Invalid);
    assert_eq!(replay(&[overflow, broken, more]), None);
}

#[test]
fn incomplete_later_waves_must_fit_the_last_active_wave() {
    for base in [1, RASTER_START] {
        let mut later = [8, base + 1, 7, 7, 0, 7, 5, 3, 7, 0, 0, 0];
        assert_eq!(check(&later, 2), Receipt::More);
        assert_eq!(check(&later, 0), Receipt::Invalid);
        assert_eq!(check(&later, 1), Receipt::Invalid);
        later[0] += 2;
        later[7] += 2;
        assert_eq!(check(&later, 2), Receipt::Invalid);
    }
}

#[test]
fn larger_strips_reuse_observed_coverage() {
    assert_eq!(sparse_limit(120, 0), 120);
    assert_eq!(sparse_limit(120, coverage(25, [5, 5])), 120);
    let partial = coverage(10, [5, 8]);
    assert_eq!(partial, coverage(50, [10, 20]));
    assert!((479..=480).contains(&sparse_limit(120, partial)));
}

#[test]
fn abandoned_attempt_cannot_change_replay_receipts() {
    for stale in [Receipt::More, Receipt::Overflow, Receipt::Invalid] {
        let old = Arc::new(Guard::default());
        old.pending.store(1, Ordering::Release);
        old.status.store(stale as u8, Ordering::Release);
        let current = old.restart();
        assert!(Arc::ptr_eq(&old.retry, &current.retry));
        old.status
            .fetch_max(Receipt::Invalid as u8, Ordering::Release);
        old.coverage
            .store(COVERAGE_SCALE as usize, Ordering::Release);
        old.pending.fetch_sub(1, Ordering::AcqRel);
        assert_eq!(current.pending.load(Ordering::Acquire), 0);
        assert_eq!(current.status.load(Ordering::Acquire), Receipt::Empty as u8);
        assert_eq!(current.coverage.load(Ordering::Acquire), 0);
        assert!(current.retry_packet().unwrap().is_none());
        // A real failure on the new attempt must still request fallback.
        current
            .status
            .store(Receipt::Invalid as u8, Ordering::Release);
        assert!(current.retry_packet().is_err());
    }
}

#[test]
fn sparse_density_tracks_part_overflow_even_when_another_wave_is_required() {
    let complete = [7u32, 3, 7, 7, 0, 7, 6, 2, 7, 0, 0, 0];
    let mut peak = BatchPeak::default();
    let rows = [complete; 3];
    assert_eq!(
        check_batch(bytemuck::cast_slice(&rows), 0, 3, Some(12), &mut peak),
        Receipt::Repeated
    );
    assert_eq!(peak.density([100, 1]), coverage(15, [100, 1]));
    for budget in [0, 1] {
        let mut peak = BatchPeak::default();
        let overflow = [15u32, RASTER_START, 0, 0, 3, 0, 0, 0, 0, 0, 0, 0];
        let status = check_batch(
            bytemuck::cast_slice(&overflow),
            budget,
            1,
            Some(12),
            &mut peak,
        );
        assert_eq!(
            status,
            if budget == 1 {
                Receipt::Overflow
            } else {
                Receipt::More
            }
        );
        assert_eq!(peak.density([100, 1]), COVERAGE_SCALE as usize);
    }
}
