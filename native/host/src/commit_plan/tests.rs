use super::*;
use crate::scene::{tests::input, validate_changed};

fn word(bytes: &[u8], index: usize) -> usize {
    u32::from_le_bytes(bytes[index * 4..index * 4 + 4].try_into().unwrap()) as usize
}
fn set(bytes: &mut [u8], index: usize, value: u32) {
    bytes[index * 4..index * 4 + 4].copy_from_slice(&value.to_le_bytes());
}
fn position(bytes: &[u8]) -> usize {
    word(bytes, word(bytes, h::GEOMETRY_OFFSET) + g::POSITION)
}

#[test]
fn unchanged_records_mark_identical_geometry_and_textures() {
    let base = input();
    let (geometries, textures) = (
        word(&base, h::GEOMETRY_COUNT),
        word(&base, h::TEXTURE_COUNT),
    );
    assert_eq!(
        unchanged_records(&base, &base),
        vec![1; geometries + textures]
    );
    let mut moved = base.clone();
    set(&mut moved, position(&base), 0.5f32.to_bits());
    let hints = unchanged_records(&base, &moved);
    assert_eq!(hints[0], 0);
    assert!(hints[1..].iter().all(|&same| same == 1));
    let mut fewer = base.clone();
    set(&mut fewer, h::GEOMETRY_COUNT, geometries as u32 - 1);
    assert!(unchanged_records(&base, &fewer).is_empty());
}

#[test]
fn appended_geometry_hints_preserve_only_the_identical_prefix() {
    use crate::scene_api::{Geometry, Mesh, OpenPbrMaterial, Scene};
    let mut scene = Scene::new();
    let material = scene.add_material(OpenPbrMaterial::default()).unwrap();
    let triangle = || Geometry::new(vec![0., 0., 0., 1., 0., 0., 0., 1., 0.], vec![0, 1, 2]);
    let old = scene.add_geometry(triangle()).unwrap();
    scene.add_mesh(Mesh::new(old, material)).unwrap();
    let before = scene.descriptor().unwrap();
    let added = scene.add_geometry(triangle()).unwrap();
    scene.add_mesh(Mesh::new(added, material)).unwrap();
    let after = scene.descriptor().unwrap();
    let hints = unchanged_records(&before, &after);
    assert_eq!(hints, vec![1, 0]);
    assert!(validate_changed(&after, &hints).is_ok());
    let mut invalid = after.as_ref().clone();
    let record = word(&invalid, h::GEOMETRY_OFFSET) + g::WORDS;
    let position = word(&invalid, record + g::POSITION);
    set(&mut invalid, position, f32::NAN.to_bits());
    assert!(validate_changed(&invalid, &hints).is_err());
}

#[test]
fn validation_scans_every_geometry_not_marked_unchanged() {
    let base = input();
    let mut invalid = base.clone();
    set(&mut invalid, position(&base), f32::NAN.to_bits());
    let hints = unchanged_records(&base, &invalid);
    assert_eq!(hints[0], 0);
    assert!(validate_changed(&invalid, &hints).is_err());
    // A hint is trusted: element scans of hinted records are skipped.
    assert!(validate_changed(&invalid, &vec![1; hints.len()]).is_ok());
}

#[test]
fn pre_udim_texture_records_compare_by_their_own_stride() {
    // The same 1x1 texture as a 12-word v6 record and a 13-word v7 record.
    let scene = |version: u32, udim: u32| {
        let mut bytes = input();
        let offset = bytes.len() / 4;
        let words = if version < 7 { t::WORDS - 1 } else { t::WORDS };
        let mut record = vec![0u32; words];
        record[t::WIDTH] = 1;
        record[t::HEIGHT] = 1;
        record[t::PIXELS] = (offset + words) as u32;
        if version >= 7 {
            record[t::UDIM] = udim;
        }
        for value in record.iter().chain(&[u32::MAX]) {
            bytes.extend_from_slice(&value.to_le_bytes());
        }
        set(&mut bytes, h::VERSION, version);
        set(&mut bytes, h::TEXTURE_COUNT, 1);
        set(&mut bytes, h::TEXTURE_OFFSET, offset as u32);
        let length = (bytes.len() / 4) as u32;
        set(&mut bytes, h::LENGTH, length);
        bytes
    };
    let (v6, v7, udim) = (scene(6, 0), scene(7, 0), scene(7, 1));
    assert_eq!(texture_unchanged(&Words(&v6), &Words(&v7), 0), Some(true));
    assert_eq!(texture_unchanged(&Words(&v7), &Words(&v6), 0), Some(true));
    assert_eq!(
        texture_unchanged(&Words(&v6), &Words(&udim), 0),
        Some(false)
    );
}
