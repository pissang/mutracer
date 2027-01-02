//! AOV identity/history packet framing, static body reuse and motion reprojection.
use crate::{Result, aov::counters};
use std::{collections::HashMap, sync::Arc};

pub(crate) const HEADER_WORDS: usize = 52;
const ENVELOPE_BYTES: usize = 16;
const FLAG_HEADER_ONLY: u32 = 1;
const FLAG_REFIT: u32 = 2;
const INSTANCE: usize = 24;
type Spans = HashMap<usize, Arc<[u32]>>;

/// Parsed response from `mt_core_scene_aov`.
pub(crate) enum Packet {
    Full {
        body_revision: u32,
        words: Arc<Vec<u32>>,
    },
    Refit {
        body_revision: u32,
        base: u32,
        header: [u32; HEADER_WORDS],
        spans: Spans,
    },
    HeaderOnly {
        body_revision: u32,
        header: [u32; HEADER_WORDS],
    },
}

impl Packet {
    #[cfg(test)]
    pub(crate) fn into_full_words(self) -> Result<Vec<u32>> {
        match self {
            Self::Full { words, .. } => Ok(Arc::unwrap_or_clone(words)),
            _ => Err("Unexpected compact AOV metadata".into()),
        }
    }
}

/// Revisions the caller already holds. A nonzero `scene` is the engine scene
/// revision the AOV target was published for; while it and the retained scene
/// objects are unchanged, the core skips walking the scene for its cache key.
#[derive(Clone, Copy, Default)]
pub(crate) struct Known {
    pub(crate) body: u32,
    pub(crate) scene: u32,
}

/// Encodes the request payload for `mt_core_scene_aov`.
pub(crate) fn build_request(
    camera: &[u8],
    size: [u32; 2],
    capture_positions: bool,
    window: Option<crate::api::RenderWindow>,
    known: Known,
) -> Vec<u8> {
    let mut input: Vec<u8> = Vec::with_capacity(160);
    input.extend_from_slice(bytemuck::cast_slice(&size));
    input.extend_from_slice(camera);
    if let Some(window) = window {
        input.extend_from_slice(bytemuck::cast_slice(&window.raster));
    }
    input.extend_from_slice(&u32::from(capture_positions).to_le_bytes());
    input.extend_from_slice(&known.body.to_le_bytes());
    input.extend_from_slice(&known.scene.to_le_bytes());
    input
}

/// Validates and decodes an AOV metadata packet returned across FFI.
pub(crate) fn parse_packet(packet: &[u8]) -> Result<Packet> {
    counters::record_aov_calls(1);
    counters::record_aov_ffi_bytes(packet.len() as u64);
    if packet.len() < ENVELOPE_BYTES + HEADER_WORDS * 4 || packet.len() % 4 != 0 {
        return Err("Invalid AOV metadata".into());
    }
    let header_u32 = |i: usize| u32::from_le_bytes(packet[i * 4..i * 4 + 4].try_into().unwrap());
    let version = header_u32(0);
    let word_count = header_u32(1) as usize;
    let body_revision = header_u32(2);
    let flags = header_u32(3);
    if version != 1 || packet.len() != ENVELOPE_BYTES + word_count * 4 {
        return Err("Invalid AOV metadata".into());
    }
    if flags == FLAG_HEADER_ONLY || flags == FLAG_REFIT {
        if body_revision == 0 {
            return Err("Invalid compact AOV revision".into());
        }
        let header = bytemuck::pod_read_unaligned(
            &packet[ENVELOPE_BYTES..ENVELOPE_BYTES + HEADER_WORDS * 4],
        );
        if flags == FLAG_HEADER_ONLY && word_count == HEADER_WORDS {
            return Ok(Packet::HeaderOnly {
                body_revision,
                header,
            });
        }
        if flags != FLAG_REFIT || word_count <= HEADER_WORDS + 1 {
            return Err("Invalid AOV refit".into());
        }
        let mut at = ENVELOPE_BYTES / 4 + HEADER_WORDS;
        let base = header_u32(at);
        at += 1;
        let mut spans = Spans::new();
        while at < packet.len() / 4 {
            if at + 2 > packet.len() / 4 {
                return Err("Truncated AOV refit".into());
            }
            let offset = header_u32(at) as usize;
            let len = header_u32(at + 1) as usize;
            at += 2;
            if len == 0 || len > packet.len() / 4 - at {
                return Err("Invalid AOV refit length".into());
            }
            let src = &packet[at * 4..(at + len) * 4];
            let words: Arc<[u32]> = match bytemuck::try_cast_slice::<u8, u32>(src) {
                Ok(words) => Arc::from(words),
                Err(_) => src
                    .chunks_exact(4)
                    .map(bytemuck::pod_read_unaligned)
                    .collect(),
            };
            if spans.insert(offset, words).is_some() {
                return Err("Duplicate AOV refit span".into());
            }
            counters::record_aov_body_copy_bytes(src.len() as u64);
            counters::record_aov_body_allocations(1);
            at += len;
        }
        return Ok(Packet::Refit {
            body_revision,
            base,
            header,
            spans,
        });
    }
    if flags != 0 || word_count < HEADER_WORDS {
        return Err("Invalid AOV metadata".into());
    }
    let payload = &packet[ENVELOPE_BYTES..];
    // AOT owns the bytes until reset. Retain one aligned copy, even when
    // the FFI returns an unaligned view into the arena.
    let words = match bytemuck::try_cast_slice::<u8, u32>(payload) {
        Ok(words) => words.to_vec(),
        Err(_) => bytemuck::pod_collect_to_vec(payload),
    };
    let end = base_end(&words);
    let materials = words[16] as usize;
    let primitives = words[17] as usize;
    if materials < HEADER_WORDS
        || !(materials - HEADER_WORDS).is_multiple_of(INSTANCE)
        || primitives < materials
        || primitives > end
        || end > words.len()
    {
        return Err("Invalid AOV layout".into());
    }
    counters::record_aov_body_allocations(1);
    counters::record_aov_body_copy_bytes(payload.len() as u64);
    Ok(Packet::Full {
        body_revision,
        words: Arc::new(words),
    })
}

/// State of the instance/history words currently resident in the GPU `scene` buffer.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum GpuBodyState {
    /// Initial frame with no prior frame (`valid = 0` for all instances).
    Unreprojected,
    /// Stationary scene where every non-singular instance carries identity motion.
    StationaryIdentity,
    /// Scene changed between frames; buffer holds custom per-instance motion/snapshots.
    Custom,
}

/// The camera belongs to the frame. The unmodified body (including CPU
/// snapshots after word 19's boundary) can outlive any GPU submission.
#[derive(Clone)]
pub(crate) struct Frame {
    pub(crate) revision: u32,
    pub(crate) header: [u32; HEADER_WORDS],
    raw_words: Arc<Vec<u32>>,
    // Only edited records and vertex arrays differ from the shared publication.
    // No frame points to its predecessor, so discarded poses release their data.
    edits: Arc<Spans>,
    base_revision: u32,
    changed: Arc<[usize]>,
}

impl Packet {
    pub(crate) fn resolve(self, cached: Option<&Frame>) -> Result<Frame> {
        match self {
            Self::Full {
                body_revision,
                words,
            } => Ok(Frame {
                revision: body_revision,
                header: words[..HEADER_WORDS].try_into().unwrap(),
                raw_words: words,
                edits: Default::default(),
                base_revision: 0,
                changed: Default::default(),
            }),
            Self::Refit {
                base,
                body_revision,
                header,
                spans,
            } => {
                let old = cached
                    .filter(|f| {
                        base != 0
                            && body_revision != base
                            && f.revision == base
                            && header[16..18] == f.header[16..18]
                            && header[19] == f.header[19]
                    })
                    .ok_or("AOV refit base mismatch")?;
                let mut changed = Vec::new();
                let mut edits = (*old.edits).clone();
                let mut positions = HashMap::new();
                for (&start, data) in &spans {
                    if start >= HEADER_WORDS
                        && start < header[16] as usize
                        && data.len() == INSTANCE
                        && data[23] != 0
                    {
                        let start = data[23] as usize;
                        if spans
                            .get(&start)
                            .is_some_and(|s| s.len() == data[22] as usize)
                        {
                            positions.insert(start, data[22] as usize);
                        }
                    }
                }
                for (start, data) in spans {
                    if start < HEADER_WORDS || start + data.len() > old.raw_words.len() {
                        return Err("Invalid AOV span".into());
                    }
                    if start < base_end(&old.raw_words) {
                        if start >= header[16] as usize
                            || !(start - HEADER_WORDS).is_multiple_of(INSTANCE)
                            || data.len() != INSTANCE
                        {
                            return Err("Invalid AOV instance span".into());
                        }
                        let prior = old.span(start, INSTANCE);
                        if prior[..4] != data[..4]
                            || prior[20] != data[20]
                            || prior[22..] != data[22..]
                        {
                            return Err("AOV refit changed topology".into());
                        }
                        if prior[21] != data[21]
                            && data[23] != 0
                            && !positions.contains_key(&(data[23] as usize))
                        {
                            return Err("Missing AOV position span".into());
                        }
                        changed.push(start);
                    } else if positions.get(&start) != Some(&data.len()) {
                        return Err("Invalid AOV position span".into());
                    }
                    edits.insert(start, data);
                }
                changed.sort_unstable();
                Ok(Frame {
                    revision: body_revision,
                    header,
                    raw_words: old.raw_words.clone(),
                    edits: Arc::new(edits),
                    base_revision: base,
                    changed: changed.into(),
                })
            }
            Self::HeaderOnly {
                body_revision,
                header,
            } => {
                let frame = cached
                    .filter(|c| {
                        c.revision == body_revision
                            && body_revision != 0
                            && header[16..18] == c.header[16..18]
                            && header[19] == c.header[19]
                    })
                    .ok_or("AOV body revision mismatch on compact packet")?;
                Ok(Frame {
                    header,
                    ..frame.clone()
                })
            }
        }
    }
}

impl Frame {
    fn span(&self, start: usize, len: usize) -> &[u32] {
        self.edits
            .get(&start)
            .map_or_else(|| &self.raw_words[start..start + len], |v| v.as_ref())
    }
    #[cfg(test)]
    pub(crate) fn materialize(&self) -> Vec<u32> {
        let mut out = (*self.raw_words).clone();
        out[..HEADER_WORDS].copy_from_slice(&self.header);
        for (&at, span) in self.edits.iter() {
            out[at..at + span.len()].copy_from_slice(span);
        }
        out
    }
    pub(crate) fn same_body(&self, other: &Self) -> bool {
        self.same_layout(other) && self.revision == other.revision
    }
    fn same_layout(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.raw_words, &other.raw_words)
    }

    pub(crate) fn topology_changed(&self, previous: &Self) -> bool {
        if self.same_layout(previous) {
            return false;
        }
        let old = &previous.raw_words;
        let words = &self.raw_words;
        let mut topology = HashMap::new();
        counters::record_aov_topology_visits(
            ((old[16] + words[16]) as usize).saturating_sub(2 * HEADER_WORDS) as u64 / 24,
        );
        for o in (HEADER_WORDS..old[16] as usize).step_by(24) {
            topology.insert((old[o], old[o + 1]), (old[o + 20], old[o + 22]));
        }
        (HEADER_WORDS..words[16] as usize).step_by(24).any(|o| {
            topology
                .get(&(words[o], words[o + 1]))
                .is_some_and(|v| *v != (words[o + 20], words[o + 22]))
        })
    }
}

#[derive(Clone)]
pub(crate) struct TracedFrame {
    pub(crate) generation: u64,
    pub(crate) frame: Frame,
}

/// Builds the 52-word AOV header carrying previous camera projection/origin.
pub(crate) fn reprojected_header(
    current: &[u32; HEADER_WORDS],
    previous: &[u32; HEADER_WORDS],
) -> [u32; HEADER_WORDS] {
    let mut header = *current;
    header[..16].copy_from_slice(&previous[20..36]);
    header[44..52].copy_from_slice(&previous[36..44]);
    header
}

/// Only the instance prefix is rewritten. The primitive map and any previous
/// position slices go straight from the owning frame into upload memory.
struct Projection<'a> {
    instances: Vec<u32>,
    snapshots: Vec<&'a [u32]>,
    offsets: HashMap<usize, u32>,
    end: usize,
}

fn base_end(words: &[u32]) -> usize {
    if words[19] == 0 {
        words.len()
    } else {
        words[19] as usize
    }
}

impl<'a> Projection<'a> {
    fn new(frame: &Frame) -> Self {
        Self {
            instances: Vec::new(),
            snapshots: Vec::new(),
            end: base_end(&frame.raw_words),
            offsets: HashMap::new(),
        }
    }
    fn append(
        &mut self,
        current: &Frame,
        offset: usize,
        previous: Option<(&'a Frame, usize)>,
        identity: bool,
    ) {
        let at = self.instances.len();
        self.instances
            .extend_from_slice(current.span(offset, INSTANCE));
        let record = &mut self.instances[at..];
        let Some((old, prior)) = previous else {
            return;
        };
        let before = old.span(prior, INSTANCE);
        if record[20] != before[20] || record[22] != before[22] {
            return;
        }
        if record[21] != before[21] {
            let start = before[23] as usize;
            if start == 0 || record[23] == 0 || start + before[22] as usize > old.raw_words.len() {
                return;
            }
            record[3] = *self.offsets.entry(start).or_insert_with(|| {
                let destination = self.end as u32;
                let positions = old.span(start, before[22] as usize);
                self.snapshots.push(positions);
                self.end += positions.len();
                destination
            });
            record[4..20].copy_from_slice(&before[4..20]);
        } else {
            let matrix =
                |words: &[u32]| glam::Mat4::from_cols_slice(bytemuck::cast_slice(&words[4..20]));
            let current = matrix(record);
            if !(current.determinant().abs() > 1e-20) {
                return;
            }
            // Ordinary AOVs use exact identity for stationary objects. Preserve
            // the independent producer's original floating-point multiplication.
            let transform = if identity && record[4..20] == before[4..20] {
                glam::Mat4::IDENTITY
            } else {
                matrix(before) * current.inverse()
            };
            record[4..20].copy_from_slice(&transform.to_cols_array().map(f32::to_bits));
        }
        record[2] = 1;
    }
}

fn project<'a>(current: &Frame, old: Option<&'a Frame>, identity: bool) -> Projection<'a> {
    let mut result = Projection::new(current);
    let mut records = HashMap::new();
    if let Some(old) = old.filter(|o| !current.same_layout(o)) {
        for offset in (HEADER_WORDS..old.header[16] as usize).step_by(INSTANCE) {
            records.insert((old.raw_words[offset], old.raw_words[offset + 1]), offset);
        }
    }
    result
        .instances
        .reserve((current.header[16] as usize).saturating_sub(HEADER_WORDS));
    for offset in (HEADER_WORDS..current.header[16] as usize).step_by(INSTANCE) {
        let prior = old.and_then(|o| {
            if current.same_layout(o) {
                Some((o, offset))
            } else {
                records
                    .get(&(current.raw_words[offset], current.raw_words[offset + 1]))
                    .map(|&i| (o, i))
            }
        });
        result.append(current, offset, prior, identity);
    }
    counters::record_aov_instance_visits(
        (records.len() + result.instances.len() / INSTANCE) as u64,
    );
    result
}

/// Producer-only storage. All reads are submitted on the same queue before
/// the next update. Consumers retain independent output buffers and CPU frames.
pub(crate) struct Resident {
    pub(crate) buffer: wgpu::Buffer,
    pub(crate) frame: Frame,
    state: GpuBodyState,
    moving: Option<Arc<[usize]>>,
}

impl Resident {
    pub(crate) fn traced(&self, generation: u64) -> TracedFrame {
        TracedFrame {
            generation,
            frame: self.frame.clone(),
        }
    }

    pub(crate) fn sync(
        gpu: &crate::GpuDevice,
        cached: Option<&Self>,
        frame: Frame,
        previous: Option<&Frame>,
        identity: bool,
        adjust: impl FnOnce(&mut [u32; HEADER_WORDS]),
    ) -> Result<Self> {
        let raw = &frame.raw_words;
        let mut header = frame.header;
        let state = match previous {
            Some(old) => {
                header = reprojected_header(&header, &old.header);
                if frame.same_body(old) {
                    GpuBodyState::StationaryIdentity
                } else {
                    GpuBodyState::Custom
                }
            }
            None => {
                header[..16].fill(0);
                header[44..].fill(0);
                GpuBodyState::Unreprojected
            }
        };
        adjust(&mut header);
        if let Some(cache) = cached.filter(|c| frame.same_layout(&c.frame)) {
            return cache.update(gpu, frame, previous, identity, header, state);
        }
        let projection = previous.map(|old| project(&frame, Some(old), identity));
        let base = base_end(raw);
        let size = (projection.as_ref().map_or(base, |p| p.end) * 4) as u64;
        let fill = |copy: &mut dyn FnMut(usize, &[u8])| {
            let mut offset = 0;
            let mut append = |words: &[u32]| {
                let data: &[u8] = bytemuck::cast_slice(words);
                copy(offset, data);
                offset += data.len();
            };
            append(&header);
            if let Some(p) = &projection {
                append(&p.instances);
                append(&raw[raw[16] as usize..base]);
                for positions in &p.snapshots {
                    append(positions);
                }
            } else {
                append(&raw[HEADER_WORDS..base]);
            }
        };
        counters::record_aov_upload_bytes(size);
        let buffer = if let Some(cache) = cached.filter(|c| c.buffer.size() >= size) {
            let mut upload = gpu
                .queue
                .write_buffer_with(&cache.buffer, 0, size.try_into().unwrap())
                .ok_or("AOV staging allocation failed")?;
            fill(&mut |at, data| upload.slice(at..at + data.len()).copy_from_slice(data));
            cache.buffer.clone()
        } else {
            counters::record_aov_buffer_create();
            let buffer = gpu.device.create_buffer(&wgpu::BufferDescriptor {
                label: Some("AOV identities/history"),
                size,
                usage: wgpu::BufferUsages::STORAGE
                    | wgpu::BufferUsages::COPY_DST
                    | wgpu::BufferUsages::COPY_SRC,
                mapped_at_creation: true,
            });
            {
                let mut view = buffer.slice(..).get_mapped_range_mut()?;
                fill(&mut |at, data| view.slice(at..at + data.len()).copy_from_slice(data));
            }
            buffer.unmap();
            buffer
        };
        Ok(Self {
            buffer,
            frame,
            state,
            moving: None,
        })
    }

    // Refit and history never reorder the primitive table. Retire last
    // frame's motion as well as updating the slots that changed this frame.
    fn update(
        &self,
        gpu: &crate::GpuDevice,
        frame: Frame,
        previous: Option<&Frame>,
        identity: bool,
        header: [u32; HEADER_WORDS],
        state: GpuBodyState,
    ) -> Result<Self> {
        let mut buffer = self.buffer.clone();
        let write = |buffer: &wgpu::Buffer, offset: usize, words: &[u32]| {
            if !words.is_empty() {
                gpu.queue
                    .write_buffer(buffer, (offset * 4) as u64, bytemuck::cast_slice(words));
                counters::record_aov_upload_bytes(std::mem::size_of_val(words) as u64);
            }
        };
        let same = frame.same_body(&self.frame);
        let accepted = previous.is_some_and(|p| self.frame.same_body(p));
        let refit = !same && accepted && frame.base_revision == self.frame.revision;
        let stationary = same && state == GpuBodyState::StationaryIdentity;
        let moving = if refit {
            Some(frame.changed.clone())
        } else {
            None
        };
        let mut slots = Vec::new();
        let sparse = (refit || stationary)
            && (self.state == GpuBodyState::StationaryIdentity || self.moving.is_some());
        let projection =
            if sparse || (same && state == self.state && state == GpuBodyState::Unreprojected) {
                if let Some(changed) = &moving {
                    slots.extend_from_slice(changed);
                }
                if let Some(changed) = &self.moving {
                    slots.extend_from_slice(changed);
                }
                slots.sort_unstable();
                slots.dedup();
                counters::record_aov_instance_visits(slots.len() as u64);
                let mut result = Projection::new(&frame);
                for &at in &slots {
                    result.append(
                        &frame,
                        at,
                        previous.map(|old| (old, at)),
                        identity && stationary,
                    );
                }
                result
            } else {
                project(&frame, previous, identity && stationary)
            };
        let size = (projection.end * 4) as u64;
        if size > buffer.size() {
            // Only a larger deformation tail needs growth. Preserve the resident
            // primitive map on device before queueing the new frame's writes.
            let next = gpu.device.create_buffer(&wgpu::BufferDescriptor {
                label: Some("AOV deformation history"),
                size,
                usage: buffer.usage(),
                mapped_at_creation: false,
            });
            let mut encoder = gpu.device.create_command_encoder(&Default::default());
            encoder.copy_buffer_to_buffer(&buffer, 0, &next, 0, buffer.size());
            gpu.queue.submit([encoder.finish()]);
            counters::record_aov_buffer_create();
            counters::record_aov_submit();
            buffer = next;
        }
        write(&buffer, 0, &header);
        if slots.is_empty() {
            write(&buffer, HEADER_WORDS, &projection.instances);
        } else {
            let mut start = 0;
            for end in 1..=slots.len() {
                if end == slots.len() || slots[end] != slots[end - 1] + INSTANCE {
                    write(
                        &buffer,
                        slots[start],
                        &projection.instances[start * INSTANCE..end * INSTANCE],
                    );
                    start = end;
                }
            }
        }
        let mut offset = base_end(&frame.raw_words);
        for snapshot in projection.snapshots {
            write(&buffer, offset, snapshot);
            offset += snapshot.len();
        }
        Ok(Self {
            buffer,
            frame,
            state,
            moving,
        })
    }
}

#[cfg(test)]
pub(crate) fn reproject_metadata(current: &[u32], previous: Option<&[u32]>) -> Vec<u32> {
    let mut words = current[..base_end(current)].to_vec();
    words[..16].fill(0);
    if let Some(old) = previous {
        let old_frame = test_frame(old);
        let p = project(&test_frame(current), Some(&old_frame), false);
        words[..HEADER_WORDS].copy_from_slice(&reprojected_header(
            current[..HEADER_WORDS].try_into().unwrap(),
            old[..HEADER_WORDS].try_into().unwrap(),
        ));
        words[HEADER_WORDS..current[16] as usize].copy_from_slice(&p.instances);
        for snapshot in p.snapshots {
            words.extend_from_slice(snapshot);
        }
    }
    words
}

#[cfg(test)]
pub(crate) fn stationary_instance_words(raw: &[u32]) -> Vec<u32> {
    let frame = test_frame(raw);
    project(&frame, Some(&frame), true).instances
}

#[cfg(test)]
fn test_frame(raw: &[u32]) -> Frame {
    Packet::Full {
        body_revision: 1,
        words: Arc::new(raw.to_vec()),
    }
    .resolve(None)
    .unwrap()
}
