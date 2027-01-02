//! Word-span scene descriptor transport.
use anyhow::{Context, Result, ensure};

// Full imports already own the upload allocation. Remove just its framing instead
// of holding a second multi-GB descriptor while the SDK admits the new scene.
pub fn decode_packet(previous: Option<&[u8]>, mut packet: Vec<u8>) -> Result<Vec<u8>> {
    ensure!(
        packet.len() % 4 == 0 && packet.len() >= 16,
        "Invalid delta header"
    );
    let word = |i: usize| u32::from_le_bytes(packet[i * 4..i * 4 + 4].try_into().unwrap()) as usize;
    ensure!(word(0) == 1 && word(1) <= 1, "Unsupported delta version");
    let length = word(2).checked_mul(4).context("Descriptor size overflow")?;
    if word(1) == 1 {
        ensure!(
            packet.len() >= 24
                && length > 0
                && word(3) == 1
                && word(4) == 0
                && word(5) == word(2)
                && packet.len() - 24 == length,
            "Invalid full descriptor"
        );
        packet.copy_within(24.., 0);
        packet.truncate(length);
        return Ok(packet);
    }
    let prior = previous.context("Delta needs a committed descriptor")?;
    ensure!(prior.len() == length, "Delta base length mismatch");
    let mut result = prior.to_vec();
    let mut at = 4;
    let mut end = 0;
    for _ in 0..word(3) {
        ensure!(at + 2 <= packet.len() / 4, "Truncated span");
        let offset = word(at);
        let count = word(at + 1);
        at += 2;
        ensure!(
            count > 0
                && offset >= end
                && offset <= length / 4
                && count <= length / 4 - offset
                && count <= packet.len() / 4 - at,
            "Invalid delta span"
        );
        result[offset * 4..(offset + count) * 4].copy_from_slice(&packet[at * 4..(at + count) * 4]);
        at += count;
        end = offset + count;
    }
    ensure!(at * 4 == packet.len(), "Trailing delta bytes");
    Ok(result)
}

/// Changes from recent descriptors of one scene to the descriptor it travels
/// with. A weak entry never matches a descriptor other than the one it names.
#[derive(Default)]
pub(crate) struct SceneDelta {
    pub(super) records: Vec<(std::sync::Weak<Vec<u8>>, super::Changes)>,
    pub(super) validated: Option<(std::sync::Weak<Vec<u8>>, Vec<u8>)>,
}
impl SceneDelta {
    /// Changes since `previous`, or None when it is not a recent descriptor.
    pub(crate) fn since(&self, previous: &std::sync::Arc<Vec<u8>>) -> Option<&super::Changes> {
        self.records
            .iter()
            .find(|(base, _)| std::ptr::eq(base.as_ptr(), std::sync::Arc::as_ptr(previous)))
            .map(|(_, changes)| changes)
    }

    pub(crate) fn validation_hints(&self, previous: &std::sync::Arc<Vec<u8>>) -> Option<&[u8]> {
        self.validated
            .as_ref()
            .filter(|(base, _)| std::ptr::eq(base.as_ptr(), std::sync::Arc::as_ptr(previous)))
            .map(|(_, hints)| hints.as_slice())
    }
}

/// A validated immutable descriptor used by descriptor transports.
pub struct ValidatedDescriptor {
    bytes: std::sync::Arc<Vec<u8>>,
    delta: std::sync::Arc<SceneDelta>,
}

impl ValidatedDescriptor {
    /// Decode a complete packet or apply a delta to an accepted descriptor.
    pub fn from_packet(base: Option<&Self>, packet: Vec<u8>) -> crate::api::Result<Self> {
        let bytes = decode_packet(base.map(|descriptor| &**descriptor), packet)
            .map_err(|e| crate::api::error(crate::api::Status::InvalidArgument, e.to_string()))?;
        Self::from_shared(base, std::sync::Arc::new(bytes))
    }

    /// Validate a complete descriptor, reusing unchanged geometry and texture
    /// payloads from the previous validated snapshot. A viewer may first hydrate
    /// its host-owned resources before submitting the complete descriptor.
    pub fn from_shared(
        previous: Option<&Self>,
        bytes: std::sync::Arc<Vec<u8>>,
    ) -> crate::api::Result<Self> {
        use crate::layout::{geometry as g, header as h, texture as t};
        let mut hints = Vec::new();
        if let Some(previous) = previous {
            let base = &previous.bytes;
            let word =
                |i: usize| u32::from_le_bytes(base[i * 4..i * 4 + 4].try_into().unwrap()) as usize;
            let same_table = |offset, count, stride| {
                let start = word(offset) * 4;
                let end = start + word(count) * stride * 4;
                base.get(start..end) == bytes.get(start..end)
            };
            if base.get(..h::WORDS * 4) == bytes.get(..h::WORDS * 4)
                && same_table(h::GEOMETRY_OFFSET, h::GEOMETRY_COUNT, g::WORDS)
                && same_table(
                    h::TEXTURE_OFFSET,
                    h::TEXTURE_COUNT,
                    if word(h::VERSION) >= 7 {
                        t::WORDS
                    } else {
                        t::WORDS - 1
                    },
                )
            {
                hints = crate::commit_plan::unchanged_records(base, &bytes);
            }
        }
        crate::scene::validate_changed(&bytes, &hints)
            .map_err(|e| crate::api::error(crate::api::Status::InvalidArgument, e.to_string()))?;
        let delta = SceneDelta {
            records: Vec::new(),
            validated: previous
                .filter(|_| !hints.is_empty())
                .map(|base| (std::sync::Arc::downgrade(&base.bytes), hints)),
        };
        Ok(Self {
            bytes,
            delta: std::sync::Arc::new(delta),
        })
    }

    /// Record this validated immutable descriptor for the next engine update.
    pub fn publish(&self, engine: &crate::api::Engine) -> crate::api::Result<()> {
        engine.set_scene_delta(self.bytes.clone(), Some(self.delta.clone()))
    }
}

impl std::ops::Deref for ValidatedDescriptor {
    type Target = [u8];
    fn deref(&self) -> &[u8] {
        &self.bytes
    }
}

#[cfg(test)]
mod tests {
    fn packet(words: &[u32]) -> Vec<u8> {
        words.iter().flat_map(|v| v.to_le_bytes()).collect()
    }
    #[test]
    fn full_upload_reuses_its_allocation_and_rejects_bad_framing() {
        let full = packet(&[1, 1, 3, 1, 0, 3, 1, 2, 3]);
        let allocation = full.as_ptr();
        let decoded = decode_packet(None, full).unwrap();
        assert_eq!(decoded.as_ptr(), allocation);
        assert_eq!(decoded, packet(&[1, 2, 3]));
        assert!(decode_packet(None, packet(&[1, 1, 3, 1, 0, 3, 1, 2])).is_err());
    }
    #[test]
    fn patches_are_transactional_and_validate_ranges() {
        let full = packet(&[1, 1, 3, 1, 0, 3, 1, 2, 3]);
        let base = decode_packet(None, full).unwrap();
        assert_eq!(
            decode_packet(Some(&base), packet(&[1, 0, 3, 1, 1, 1, 9])).unwrap(),
            packet(&[1, 9, 3])
        );
        for words in [
            &[1, 0, 3, 1, 2, 2, 1, 2][..],
            &[1, 0, 3, 1, 0, 1][..],
            &[1, 1, 3, 0][..],
            &[1, 0, 3, 2, 1, 1, 5, 0, 1, 6][..],
        ] {
            assert!(decode_packet(Some(&base), packet(words)).is_err());
        }
        assert_eq!(base, packet(&[1, 2, 3]));
    }

    use super::*;
    use crate::layout::{header as h, mesh as m};
    use crate::scene_api::{Geometry, Mesh, OpenPbrMaterial, Scene};

    #[test]
    fn validated_delta_preserves_the_base_and_rejects_invalid_transforms() {
        let mut scene = Scene::new();
        let geometry = scene
            .add_geometry(Geometry::new(
                vec![0., 0., 0., 1., 0., 0., 0., 1., 0.],
                vec![0, 1, 2],
            ))
            .unwrap();
        let material = scene.add_material(OpenPbrMaterial::default()).unwrap();
        scene.add_mesh(Mesh::new(geometry, material)).unwrap();
        let original = scene.descriptor().unwrap();
        let length = (original.len() / 4) as u32;
        let mut full = packet(&[1, 1, length, 1, 0, length]);
        full.extend_from_slice(&original);
        let base = ValidatedDescriptor::from_packet(None, full).unwrap();
        let offset = u32::from_le_bytes(
            original[h::MESH_OFFSET * 4..h::MESH_OFFSET * 4 + 4]
                .try_into()
                .unwrap(),
        ) + m::TRANSFORM as u32
            + 12;
        let packet = |value: f32| {
            [1, 0, (base.len() / 4) as u32, 1, offset, 1, value.to_bits()]
                .into_iter()
                .flat_map(u32::to_le_bytes)
                .collect::<Vec<_>>()
        };
        assert!(ValidatedDescriptor::from_packet(None, packet(2.)).is_err());
        let next = ValidatedDescriptor::from_packet(Some(&base), packet(2.)).unwrap();
        assert_eq!(
            &next[offset as usize * 4..offset as usize * 4 + 4],
            &2f32.to_le_bytes()
        );
        assert_eq!(&*base, original.as_slice());
        assert!(ValidatedDescriptor::from_packet(Some(&base), packet(f32::NAN)).is_err());
        assert_eq!(&*base, original.as_slice());
    }
}
