//! Scene lighting, material and texture content revisions for temporal history.
use crate::layout::{extension, graph, header as h, light, material as m, mesh, texture};
use std::{
    collections::BTreeMap,
    hash::{DefaultHasher, Hash, Hasher},
    sync::Arc,
    sync::atomic::{AtomicUsize, Ordering},
};

const PARALLEL_THRESHOLD_BYTES: usize = 4 * 1024 * 1024;
const MAX_HASH_THREADS: usize = 12;

#[inline]
fn mix64(mut x: u64) -> u64 {
    x ^= x >> 30;
    x = x.wrapping_mul(0xbf58476d1ce4e5b9);
    x ^= x >> 27;
    x = x.wrapping_mul(0x94d049bb133111eb);
    x ^ (x >> 31)
}

/// Fast, deterministic non-cryptographic 64-bit hash using four independent
/// accumulators to saturate memory bandwidth on large texture payloads.
pub(crate) fn fast_hash_bytes(bytes: &[u8]) -> u64 {
    const P1: u64 = 0x9e3779b185ebca87;
    const P2: u64 = 0xc2b2ae3d27d4eb4f;
    const P3: u64 = 0x165667b19e3779f9;
    const P4: u64 = 0x85ebca77c2b2ae63;

    let mut s0 = P1.wrapping_add(bytes.len() as u64);
    let mut s1 = P2;
    let mut s2 = P3;
    let mut s3 = P4;

    let mut chunks = bytes.chunks_exact(32);
    for chunk in &mut chunks {
        let w0 = u64::from_le_bytes(chunk[0..8].try_into().unwrap());
        let w1 = u64::from_le_bytes(chunk[8..16].try_into().unwrap());
        let w2 = u64::from_le_bytes(chunk[16..24].try_into().unwrap());
        let w3 = u64::from_le_bytes(chunk[24..32].try_into().unwrap());
        s0 = (s0 ^ w0.wrapping_mul(P2)).rotate_left(31).wrapping_mul(P1);
        s1 = (s1 ^ w1.wrapping_mul(P3)).rotate_left(29).wrapping_mul(P2);
        s2 = (s2 ^ w2.wrapping_mul(P4)).rotate_left(27).wrapping_mul(P3);
        s3 = (s3 ^ w3.wrapping_mul(P1)).rotate_left(23).wrapping_mul(P4);
    }
    let mut acc = mix64(s0 ^ s1.rotate_left(17)) ^ mix64(s2 ^ s3.rotate_left(41));
    let mut tail = chunks.remainder().chunks_exact(8);
    for word in &mut tail {
        let w = u64::from_le_bytes(word.try_into().unwrap());
        acc = (acc ^ w.wrapping_mul(P2)).rotate_left(27).wrapping_mul(P1);
    }
    for &byte in tail.remainder() {
        acc = (acc ^ u64::from(byte)).wrapping_mul(P3);
    }
    mix64(acc ^ (bytes.len() as u64).wrapping_mul(P4))
}

fn hash_texture(scene: &[u8], at: usize, stride: usize) -> (u64, usize) {
    let word = |i: usize| u32::from_le_bytes(scene[i * 4..i * 4 + 4].try_into().unwrap()) as usize;
    let table = |i: usize, count: usize| &scene[i * 4..(i + count) * 4];
    let mut hash = DefaultHasher::new();
    table(at, 3).hash(&mut hash);
    table(at + texture::FLIP_Y, stride - texture::FLIP_Y).hash(&mut hash);
    let pixels = word(at + texture::WIDTH) * word(at + texture::HEIGHT);
    let words = pixels
        * if word(at + texture::STORAGE) == 0 {
            1
        } else {
            4
        };
    let payload = table(word(at + texture::PIXELS), words);
    fast_hash_bytes(payload).hash(&mut hash);
    (hash.finish(), payload.len())
}

pub(in crate::api) fn scene_revisions(scene: &[u8]) -> (u64, u64, Vec<[u32; 2]>) {
    // Inspect only the identity, lighting and material tables of a committed descriptor.
    let word = |i: usize| u32::from_le_bytes(scene[i * 4..i * 4 + 4].try_into().unwrap()) as usize;
    let table = |i: usize, count: usize| &scene[i * 4..(i + count) * 4];
    let stride = if word(h::VERSION) >= 7 {
        texture::WORDS
    } else {
        texture::WORDS - 1
    };
    let texture_count = word(h::TEXTURE_COUNT);
    let texture_offset = word(h::TEXTURE_OFFSET);
    let mut referenced = vec![false; texture_count];
    let mut mark = |idx: usize| {
        if let Some(slot) = referenced.get_mut(idx) {
            *slot = true;
        }
    };
    for field in [h::ENVIRONMENT_TEXTURE, h::BACKGROUND_TEXTURE] {
        if let Some(idx) = word(field).checked_sub(1) {
            mark(idx);
        }
    }
    let lights = word(h::LIGHT_COUNT);
    for light_index in 0..lights {
        let at = word(h::LIGHT_OFFSET) + light_index * light::WORDS;
        if let Some(idx) = word(at + light::TEXTURE).checked_sub(1) {
            mark(idx);
        }
    }
    let material_count = word(h::MATERIAL_COUNT);
    for i in 0..material_count {
        let offset = word(h::MATERIAL_OFFSET) + i * m::WORDS;
        for field in m::MAP..=m::EMISSIVE_MAP {
            mark(word(offset + field));
        }
        let graph = word(offset + m::GRAPH);
        if graph != 0 {
            for k in 0..word(graph + graph::TEXTURE_COUNT) {
                mark(word(word(graph + graph::TEXTURES) + k));
            }
        }
        let extensions = word(offset + m::EXTENSION_OFFSET);
        let count = word(offset + m::EXTENSION_COUNT);
        for k in 0..count {
            let at = extensions + k * extension::WORDS;
            let kind =
                crate::material_properties::MATERIAL_PROPERTIES.get(word(at + extension::ID));
            if kind.is_some_and(|&(kind, _)| kind == crate::commit_plan::TEXTURE_PROPERTY) {
                mark(word(at + extension::X));
            }
        }
    }

    let work: Vec<(usize, usize)> = referenced
        .iter()
        .enumerate()
        .filter_map(|(i, &used)| {
            if !used {
                return None;
            }
            let at = texture_offset + i * stride;
            let pixels = word(at + texture::WIDTH) * word(at + texture::HEIGHT);
            let bytes = pixels
                * if word(at + texture::STORAGE) == 0 {
                    4
                } else {
                    16
                };
            Some((i, bytes))
        })
        .collect();
    let total_bytes: usize = work.iter().map(|&(_, b)| b).sum();
    crate::aov::counters::record_scene_revision_hash_bytes(total_bytes as u64);

    let mut textures = vec![0u64; texture_count];
    if total_bytes >= PARALLEL_THRESHOLD_BYTES && work.len() > 1 {
        let threads = std::thread::available_parallelism()
            .map(|n| n.get())
            .unwrap_or(1)
            .clamp(1, MAX_HASH_THREADS)
            .min(work.len());
        let cursor = AtomicUsize::new(0);
        let results: Vec<Vec<(usize, u64)>> = std::thread::scope(|scope| {
            let handles: Vec<_> = (0..threads)
                .map(|_| {
                    let cursor = &cursor;
                    let work = &work;
                    scope.spawn(move || {
                        let mut local = Vec::new();
                        loop {
                            let idx = cursor.fetch_add(1, Ordering::Relaxed);
                            let Some(&(tex, _)) = work.get(idx) else {
                                break;
                            };
                            let (digest, _) =
                                hash_texture(scene, texture_offset + tex * stride, stride);
                            local.push((tex, digest));
                        }
                        local
                    })
                })
                .collect();
            handles.into_iter().map(|h| h.join().unwrap()).collect()
        });
        for chunk in results {
            for (tex, digest) in chunk {
                textures[tex] = digest;
            }
        }
    } else {
        for &(tex, _) in &work {
            let (digest, _) = hash_texture(scene, texture_offset + tex * stride, stride);
            textures[tex] = digest;
        }
    }

    let mut global = DefaultHasher::new();
    for field in [h::ENVIRONMENT_TEXTURE, h::BACKGROUND_TEXTURE] {
        word(field)
            .checked_sub(1)
            .and_then(|i| textures.get(i))
            .hash(&mut global);
    }
    for (field, count) in [
        (h::VOLUMES, crate::layout::volume_table::WORDS),
        (h::ENVIRONMENT_SETTINGS, 4),
        (h::GROUNDED_BACKGROUND, 6),
    ] {
        if word(field) != 0 {
            table(word(field), count).hash(&mut global);
        }
    }
    (word(h::QUALITY_FLAGS) & 4).hash(&mut global);
    table(h::BACKGROUND_COLOR, 6).hash(&mut global);
    let mut lighting = DefaultHasher::new();
    table(word(h::LIGHT_OFFSET), lights * light::WORDS).hash(&mut lighting);
    for light_index in 0..lights {
        let at = word(h::LIGHT_OFFSET) + light_index * light::WORDS;
        word(at + light::TEXTURE)
            .checked_sub(1)
            .and_then(|i| textures.get(i))
            .hash(&mut lighting);
    }
    let meshes = word(h::MESH_COUNT);
    if word(h::MESH_AOV_IDS) != 0 {
        table(word(h::MESH_AOV_IDS), meshes).hash(&mut global);
    }
    for i in 0..meshes {
        let offset = word(h::MESH_OFFSET) + i * mesh::WORDS;
        word(offset + mesh::FLAGS).hash(&mut global);
    }
    let mut revisions = Vec::new();
    let ids = word(h::MATERIAL_AOV_IDS);
    for i in 0..material_count {
        let offset = word(h::MATERIAL_OFFSET) + i * m::WORDS;
        let mut hash = DefaultHasher::new();
        table(offset, m::EXTENSION_COUNT).hash(&mut hash);
        for field in m::MAP..=m::EMISSIVE_MAP {
            textures.get(word(offset + field)).hash(&mut hash);
        }
        let graph = word(offset + m::GRAPH);
        if graph != 0 {
            for (count, ptr, stride) in [
                (graph::NODE_COUNT, graph::NODES, 5),
                (graph::INPUT_COUNT, graph::INPUTS, 5),
                (graph::TERMINAL_COUNT, graph::TERMINALS, 3),
                (graph::PARAMETER_COUNT, graph::PARAMETERS, 4),
                (graph::TEXTURE_COUNT, graph::TEXTURES, 1),
            ] {
                table(word(graph + ptr), word(graph + count) * stride).hash(&mut hash);
            }
            for k in 0..word(graph + graph::TEXTURE_COUNT) {
                textures
                    .get(word(word(graph + graph::TEXTURES) + k))
                    .hash(&mut hash);
            }
        }
        let extensions = word(offset + m::EXTENSION_OFFSET);
        let count = word(offset + m::EXTENSION_COUNT);
        table(extensions, count * extension::WORDS).hash(&mut hash);
        for k in 0..count {
            let at = extensions + k * extension::WORDS;
            let kind =
                crate::material_properties::MATERIAL_PROPERTIES.get(word(at + extension::ID));
            if kind.is_some_and(|&(kind, _)| kind == crate::commit_plan::TEXTURE_PROPERTY) {
                textures.get(word(at + extension::X)).hash(&mut hash);
            }
        }
        revisions.push([
            if ids == 0 {
                i as u32
            } else {
                word(ids + i) as u32
            },
            hash.finish() as u32,
        ]);
    }
    revisions.sort_unstable();
    (global.finish(), lighting.finish(), revisions)
}

pub(in crate::api) fn scene_emissions(scene: &[u8]) -> BTreeMap<u32, [f32; 3]> {
    let word = |i: usize| u32::from_le_bytes(scene[i * 4..i * 4 + 4].try_into().unwrap()) as usize;
    let float = |i| f32::from_bits(word(i) as u32);
    let ids = word(h::MATERIAL_AOV_IDS);
    let mut entries = BTreeMap::new();
    let mut capture = |material| {
        let offset = word(h::MATERIAL_OFFSET) + material * m::WORDS;
        let luminance = float(offset + m::EMISSION_LUMINANCE);
        if luminance > 0. {
            let key = if ids == 0 {
                material
            } else {
                word(ids + material)
            };
            let rgb = [0, 1, 2]
                .map(|channel| (float(offset + m::EMISSION_COLOR + channel) * luminance).max(0.));
            entries.insert(key as u32, rgb);
        }
    };
    for i in 0..word(h::MESH_COUNT) {
        let offset = word(h::MESH_OFFSET) + i * mesh::WORDS;
        if word(offset + mesh::FLAGS) & 1 != 0 {
            continue;
        }
        let count = word(offset + mesh::MATERIAL_COUNT);
        if count == 0 {
            capture(word(offset + mesh::MATERIAL));
        } else {
            let start = word(offset + mesh::MATERIAL_TABLE);
            for slot in start..start + count {
                capture(word(slot));
            }
        }
    }
    entries
}

pub(in crate::api) fn has_emission_step(
    previous: &BTreeMap<u32, [f32; 3]>,
    current: &BTreeMap<u32, [f32; 3]>,
) -> bool {
    // Keep this in sync with the Web offline emission comparison.
    const DARK: [f32; 3] = [0.; 3];
    let changed = |before: &[f32; 3], after: &[f32; 3]| {
        let scale = before.iter().chain(after).copied().fold(0.01, f32::max);
        before
            .iter()
            .zip(after)
            .any(|(a, b)| (a - b).abs() >= scale / 3.)
    };
    current
        .iter()
        .any(|(id, after)| changed(previous.get(id).unwrap_or(&DARK), after))
        || previous
            .iter()
            .any(|(id, before)| !current.contains_key(id) && changed(before, &DARK))
}

#[derive(Default)]
pub(in crate::api) struct Metadata {
    pub background: crate::display::Metadata,
    pub(super) bounds: Option<super::storage::Bounds>,
    pub scene_key: u64,
    pub lighting_key: u64,
    pub revisions: Vec<[u32; 2]>,
    pub emissions: BTreeMap<u32, [f32; 3]>,
    pub stability: Option<(Arc<Vec<u8>>, super::stability::Camera)>,
}
impl Metadata {
    pub fn capture(
        scene: Option<&Arc<Vec<u8>>>,
        auto: bool,
        stabilize: bool,
        projection: glam::Mat4,
        world: &[f32],
        background: crate::display::Metadata,
    ) -> crate::api::Result<Self> {
        use crate::api::{Status, error};
        let bounds = scene.map(|s| super::storage::Bounds::scene(s));
        if !auto {
            // Manual cuts skip revision tracking, not frame composition.
            return Ok(Self {
                bounds,
                background,
                ..Default::default()
            });
        }
        let scene = scene.ok_or_else(|| error(Status::InvalidState, "Missing temporal scene"))?;
        let (scene_key, lighting_key, revisions) = scene_revisions(scene);
        let stability = if stabilize {
            let camera =
                super::stability::Camera::new(projection, glam::Mat4::from_cols_slice(world))
                    .map_err(|e| error(Status::InvalidArgument, e.to_string()))?;
            Some((scene.clone(), camera))
        } else {
            None
        };
        Ok(Self {
            bounds,
            background,
            scene_key,
            lighting_key,
            revisions,
            emissions: scene_emissions(scene),
            stability,
        })
    }
}
