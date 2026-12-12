//! AOV identity/history packet framing, static body reuse and motion reprojection.
use crate::{Result, aov::counters};
use std::{collections::HashMap, sync::Arc};

pub(crate) const HEADER_WORDS: usize = 52;
const ENVELOPE_BYTES: usize = 16;
const FLAG_HEADER_ONLY: u32 = 1;

/// Parsed response from `mt_core_scene_aov`.
pub(crate) enum Packet {
    Full {
        body_revision: u32,
        words: Arc<Vec<u32>>,
    },
    HeaderOnly {
        body_revision: u32,
        header: [u32; HEADER_WORDS],
    },
}

impl Packet {
    pub(crate) fn into_full_words(self) -> Result<Vec<u32>> {
        match self {
            Self::Full { words, .. } => Ok(Arc::unwrap_or_clone(words)),
            Self::HeaderOnly { .. } => Err("Unexpected compact AOV metadata".into()),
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
    if flags == FLAG_HEADER_ONLY {
        if word_count != HEADER_WORDS || body_revision == 0 {
            return Err("Invalid compact AOV metadata".into());
        }
        let mut header = [0u32; HEADER_WORDS];
        let payload = &packet[ENVELOPE_BYTES..];
        for (i, slot) in header.iter_mut().enumerate() {
            *slot = u32::from_le_bytes(payload[i * 4..i * 4 + 4].try_into().unwrap());
        }
        return Ok(Packet::HeaderOnly {
            body_revision,
            header,
        });
    }
    if flags != 0 || word_count < HEADER_WORDS {
        return Err("Invalid AOV metadata".into());
    }
    Ok(Packet::Full {
        body_revision,
        words: Arc::new(bytemuck::pod_collect_to_vec::<u8, u32>(
            &packet[ENVELOPE_BYTES..],
        )),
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

/// CPU-side record of the last uploaded AOV scene body.
pub(crate) struct BodyCache {
    pub(crate) revision: u32,
    pub(crate) current_header: [u32; HEADER_WORDS],
    pub(crate) raw_words: Arc<Vec<u32>>,
    pub(crate) gpu_state: GpuBodyState,
    pub(crate) gpu_capacity_bytes: u64,
}

/// Metadata of the last center records a trace completed. Later frames
/// reproject against it until another trace completes, so a frame cancelled
/// before it ran never becomes motion history.
#[derive(Clone)]
pub(crate) struct TracedFrame {
    pub(crate) generation: u64,
    pub(crate) revision: u32,
    pub(crate) header: [u32; HEADER_WORDS],
    pub(crate) raw_words: Arc<Vec<u32>>,
}

impl BodyCache {
    pub(crate) fn traced(&self, generation: u64) -> TracedFrame {
        TracedFrame {
            generation,
            revision: self.revision,
            header: self.current_header,
            raw_words: self.raw_words.clone(),
        }
    }

    pub(crate) fn view_projection(&self) -> glam::Mat4 {
        glam::Mat4::from_cols_slice(bytemuck::cast_slice(&self.current_header[..16]))
    }

    pub(crate) fn header_from_slice(words: &[u32]) -> [u32; HEADER_WORDS] {
        let mut header = [0u32; HEADER_WORDS];
        let count = words.len().min(HEADER_WORDS);
        header[..count].copy_from_slice(&words[..count]);
        header
    }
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

/// Builds the instance records (`52..words[16]`) for a stationary scene where
/// previous and current geometry/transforms are identical.
pub(crate) fn stationary_instance_words(raw_words: &[u32]) -> Vec<u32> {
    let instances_end = raw_words.get(16).copied().unwrap_or(0) as usize;
    if instances_end <= HEADER_WORDS || instances_end > raw_words.len() {
        return Vec::new();
    }
    let mut records = HashMap::with_capacity((instances_end - HEADER_WORDS) / 24);
    for offset in (HEADER_WORDS..instances_end).step_by(24) {
        records.insert((raw_words[offset], raw_words[offset + 1]), offset);
    }
    let mut out = raw_words[HEADER_WORDS..instances_end].to_vec();
    let identity = glam::Mat4::IDENTITY.to_cols_array().map(f32::to_bits);
    for offset in (HEADER_WORDS..instances_end).step_by(24) {
        let rel = offset - HEADER_WORDS;
        let Some(&prior) = records.get(&(raw_words[offset], raw_words[offset + 1])) else {
            continue;
        };
        if prior == offset {
            let matrix = glam::Mat4::from_cols_array(&std::array::from_fn(|i| {
                f32::from_bits(raw_words[offset + 4 + i])
            }));
            if matrix.determinant().abs() > 1e-20 {
                out[rel + 2] = 1;
                out[rel + 3] = 0;
                out[rel + 4..rel + 20].copy_from_slice(&identity);
            }
        } else if raw_words[offset + 20] == raw_words[prior + 20]
            && raw_words[offset + 22] == raw_words[prior + 22]
            && raw_words[offset + 21] == raw_words[prior + 21]
        {
            let matrix = glam::Mat4::from_cols_array(&std::array::from_fn(|i| {
                f32::from_bits(raw_words[offset + 4 + i])
            }));
            let before = glam::Mat4::from_cols_array(&std::array::from_fn(|i| {
                f32::from_bits(raw_words[prior + 4 + i])
            }));
            if matrix.determinant().abs() > 1e-20 {
                for (i, value) in (before * matrix.inverse())
                    .to_cols_array()
                    .iter()
                    .enumerate()
                {
                    out[rel + 4 + i] = value.to_bits();
                }
                out[rel + 2] = 1;
                out[rel + 3] = 0;
            }
        }
    }
    out
}

pub(crate) fn reproject_metadata(current: &[u32], previous: Option<&[u32]>) -> Vec<u32> {
    let previous = previous.filter(|p| p.len() >= HEADER_WORDS).map(|p| {
        let mut header = [0u32; HEADER_WORDS];
        header.copy_from_slice(&p[..HEADER_WORDS]);
        (header, p)
    });
    reproject_metadata_with_header(current, previous.as_ref().map(|(h, raw)| (h, *raw)))
}

pub(crate) fn reproject_metadata_with_header(
    current: &[u32],
    previous: Option<(&[u32; HEADER_WORDS], &[u32])>,
) -> Vec<u32> {
    // The input tail holds this frame's snapshots on the CPU. Upload only the
    // previous positions actually used by changed, topology-compatible geometry.
    let end = current.get(19).copied().unwrap_or(0) as usize;
    let mut words = current[..if end == 0 { current.len() } else { end }].to_vec();
    let mut snapshots = HashMap::new();
    if words.len() >= 16 {
        words[..16].fill(0);
    }
    if let Some((old_header, old)) = previous.filter(|(_, p)| p.len() >= HEADER_WORDS) {
        words[..16].copy_from_slice(&old_header[20..36]);
        words[44..52].copy_from_slice(&old_header[36..44]);
        let mut records = HashMap::new();
        for offset in (HEADER_WORDS..old[16] as usize).step_by(24) {
            records.insert((old[offset], old[offset + 1]), offset);
        }
        for offset in (HEADER_WORDS..words[16] as usize).step_by(24) {
            if let Some(&prior) = records.get(&(words[offset], words[offset + 1])) {
                if words[offset + 20] != old[prior + 20] || words[offset + 22] != old[prior + 22] {
                    continue;
                }
                if words[offset + 21] != old[prior + 21] {
                    let start = old[prior + 23] as usize;
                    if start == 0 || words[offset + 23] == 0 {
                        continue;
                    }
                    let snapshot = *snapshots.entry(start).or_insert_with(|| {
                        let destination = words.len() as u32;
                        words.extend_from_slice(&old[start..start + old[prior + 22] as usize]);
                        destination
                    });
                    words[offset + 2] = 1;
                    words[offset + 3] = snapshot;
                    words[offset + 4..offset + 20].copy_from_slice(&old[prior + 4..prior + 20]);
                } else {
                    let matrix = glam::Mat4::from_cols_array(&std::array::from_fn(|i| {
                        f32::from_bits(words[offset + 4 + i])
                    }));
                    let before = glam::Mat4::from_cols_array(&std::array::from_fn(|i| {
                        f32::from_bits(old[prior + 4 + i])
                    }));
                    if matrix.determinant().abs() > 1e-20 {
                        for (i, value) in (before * matrix.inverse())
                            .to_cols_array()
                            .iter()
                            .enumerate()
                        {
                            words[offset + 4 + i] = value.to_bits();
                        }
                        words[offset + 2] = 1;
                    }
                }
            }
        }
    }
    words
}
