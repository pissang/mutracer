//! Deterministic per-frame complexity guards for AOV metadata reuse, FFI framing
//! and scene revision hashing.
use super::*;
use crate::aov::{counters, metadata};

fn synthetic_aov_packet(instance_count: usize, include_singular: bool) -> Vec<u32> {
    let instances_end = metadata::HEADER_WORDS + instance_count * 24;
    let material_offset = instances_end;
    let primitive_offset = material_offset + 2;
    let base_end = primitive_offset + 16;
    let mut words = vec![0u32; base_end + 9];
    for i in 0..16 {
        words[i] = ((i + 1) as f32).to_bits();
        words[20 + i] = ((i + 101) as f32).to_bits();
    }
    words[16] = material_offset as u32;
    words[17] = primitive_offset as u32;
    words[18] = 0x1234_5678;
    words[19] = base_end as u32;
    for i in 0..8 {
        words[36 + i] = ((i + 50) as f32).to_bits();
    }
    for idx in 0..instance_count {
        let offset = metadata::HEADER_WORDS + idx * 24;
        words[offset] = idx as u32 + 1;
        words[offset + 1] = 0;
        let mat = if include_singular && idx == instance_count - 1 {
            glam::Mat4::ZERO
        } else {
            glam::Mat4::from_translation(glam::Vec3::new(idx as f32, -0.5, 2.0))
                * glam::Mat4::from_scale(glam::Vec3::splat(1.25))
        };
        for (k, value) in mat.to_cols_array().iter().enumerate() {
            words[offset + 4 + k] = value.to_bits();
        }
        words[offset + 20] = 0xaaaa_0000 + idx as u32;
        words[offset + 21] = 0xbbbb_0000 + idx as u32;
        words[offset + 22] = 9;
        words[offset + 23] = base_end as u32;
    }
    words
}

#[test]
fn stationary_instance_words_match_full_reprojection() {
    let mut frame_a = synthetic_aov_packet(8, true);
    let mut frame_b = frame_a.clone();
    // Perturb only the camera header words in frame_b.
    for i in 0..16 {
        frame_b[i] = ((i + 200) as f32).to_bits();
        frame_b[20 + i] = ((i + 300) as f32).to_bits();
    }
    for i in 0..8 {
        frame_b[36 + i] = ((i + 70) as f32).to_bits();
    }
    frame_a.copy_within(20..36, 0);

    let full = metadata::reproject_metadata(&frame_b, Some(&frame_a));
    let header_a = metadata::BodyCache::header_from_slice(&frame_a);
    let header_b = metadata::BodyCache::header_from_slice(&frame_b);
    let header = metadata::reprojected_header(&header_b, &header_a);
    let instances = metadata::stationary_instance_words(&frame_b);

    assert_eq!(&header[..], &full[..metadata::HEADER_WORDS]);
    let instances_end = frame_b[16] as usize;
    assert_eq!(instances.len(), instances_end - metadata::HEADER_WORDS);
    for idx in 0..8 {
        let rel = idx * 24;
        let full_off = metadata::HEADER_WORDS + rel;
        // Identity validity and snapshot flags must match exactly.
        assert_eq!(instances[rel..rel + 4], full[full_off..full_off + 4]);
        // Non-singular instances carry identity within 1e-6; singular stays zero.
        for k in 0..16 {
            let a = f32::from_bits(instances[rel + 4 + k]);
            let b = f32::from_bits(full[full_off + 4 + k]);
            assert!((a - b).abs() < 1e-5, "instance {idx} word {k}: {a} vs {b}");
        }
        assert_eq!(
            instances[rel + 20..rel + 24],
            full[full_off + 20..full_off + 24]
        );
    }
}

#[test]
fn aov_packet_header_only_roundtrip_and_counter_accounting() {
    let mut raw = vec![0u32; 4 + metadata::HEADER_WORDS];
    raw[0] = 1;
    raw[1] = metadata::HEADER_WORDS as u32;
    raw[2] = 42;
    raw[3] = 1;
    for i in 0..metadata::HEADER_WORDS {
        raw[4 + i] = 0x100 + i as u32;
    }
    let bytes: &[u8] = bytemuck::cast_slice(&raw);
    let before = counters::snapshot();
    let parsed = metadata::parse_packet(bytes).unwrap();
    let delta = counters::snapshot().since(before);
    assert_eq!(delta.aov_ffi_bytes, (4 + metadata::HEADER_WORDS) as u64 * 4);
    match parsed {
        metadata::Packet::HeaderOnly {
            body_revision,
            header,
        } => {
            assert_eq!(body_revision, 42);
            assert_eq!(header[0], 0x100);
            assert_eq!(header[metadata::HEADER_WORDS - 1], 0x100 + 51);
        }
        metadata::Packet::Full { .. } => panic!("expected compact HeaderOnly packet"),
    }

    // Reject a compact packet with zero revision or wrong length.
    raw[2] = 0;
    assert!(metadata::parse_packet(bytemuck::cast_slice(&raw)).is_err());
    raw[2] = 42;
    raw[1] = 10;
    assert!(metadata::parse_packet(bytemuck::cast_slice(&raw)).is_err());
}

#[test]
fn scene_revisions_fast_hash_detects_single_byte_change_and_skips_unreferenced() {
    use crate::scene_api::{Geometry, Mesh, OpenPbrMaterial, Scene, Texture, TexturePixels};

    let mut scene = Scene::new();
    let g = scene
        .add_geometry(Geometry::new(
            vec![-1.0f32, -1.0, 0.0, 1.0, -1.0, 0.0, 0.0, 1.0, 0.0],
            vec![0u32, 1, 2],
        ))
        .unwrap();

    let mut ref_pixels = vec![128u8; 64 * 64 * 4];
    ref_pixels[1234] = 10;
    let ref_tex = scene
        .add_texture(Texture::rgba8(64, 64, ref_pixels.clone()))
        .unwrap();

    let mut unref_pixels = vec![64u8; 128 * 128 * 4];
    unref_pixels[4321] = 20;
    let unref_tex = scene
        .add_texture(Texture::rgba8(128, 128, unref_pixels.clone()))
        .unwrap();

    let mut mat = OpenPbrMaterial::default();
    mat.textures[0] = Some(ref_tex);
    let mat_id = scene.add_material(mat).unwrap();
    scene.add_mesh(Mesh::new(g, mat_id)).unwrap();
    let base = (*scene.descriptor().unwrap()).clone();

    unref_pixels[4321] = 99;
    scene.texture_mut(unref_tex).unwrap().pixels = TexturePixels::Rgba8(unref_pixels.into());
    let unref_changed = (*scene.descriptor().unwrap()).clone();

    ref_pixels[1234] = 11;
    scene.texture_mut(ref_tex).unwrap().pixels = TexturePixels::Rgba8(ref_pixels.into());
    let ref_changed = (*scene.descriptor().unwrap()).clone();

    let before = counters::snapshot();
    let rev_base = offline::scene_revisions(&base);
    let delta = counters::snapshot().since(before);
    // Only the 64x64 RGBA8 referenced texture (16,384 B) should be hashed.
    assert_eq!(delta.scene_revision_hash_bytes, 64 * 64 * 4);
    assert_eq!(rev_base, offline::scene_revisions(&base));
    assert_eq!(rev_base, offline::scene_revisions(&unref_changed));
    assert_ne!(rev_base.2, offline::scene_revisions(&ref_changed).2);
}

fn procedural_multi_mesh_scene(mesh_count: usize, shift_x: f32) -> Vec<u8> {
    use crate::scene_api::{Geometry, Light, Mesh, OpenPbrMaterial, Scene, Texture};
    let mut scene = Scene::new();
    let mut geo = Geometry::new(
        vec![
            -0.3f32, -0.3, 0.0, 0.3, -0.3, 0.0, 0.3, 0.3, 0.0, -0.3, 0.3, 0.0,
        ],
        vec![0u32, 1, 2, 0, 2, 3],
    );
    geo.uv[0] = vec![0.0f32, 0.0, 1.0, 0.0, 1.0, 1.0, 0.0, 1.0].into();
    let g = scene.add_geometry(geo).unwrap();

    let tex = scene
        .add_texture(Texture::rgba8(64, 64, vec![180u8; 64 * 64 * 4]))
        .unwrap();
    let mut mat = OpenPbrMaterial::default();
    mat.textures[0] = Some(tex);
    let mat_id = scene.add_material(mat).unwrap();

    let side = (mesh_count as f32).sqrt().ceil() as usize;
    for idx in 0..mesh_count {
        let mut mesh = Mesh::new(g, mat_id);
        let x = (idx % side) as f32 - side as f32 * 0.5 + if idx == 0 { shift_x } else { 0.0 };
        let y = (idx / side) as f32 - side as f32 * 0.5;
        mesh.transform = glam::Mat4::from_translation(glam::Vec3::new(x * 0.8, y * 0.8, 0.0));
        scene.add_mesh(mesh).unwrap();
    }
    scene
        .add_light(Light::Directional {
            color: [1.0, 1.0, 1.0],
            intensity: 3.0,
            transform: glam::Mat4::look_at_rh(
                glam::Vec3::new(4.0, 8.0, 5.0),
                glam::Vec3::ZERO,
                glam::Vec3::Y,
            )
            .inverse(),
        })
        .unwrap();
    (*scene.descriptor().unwrap()).clone()
}

fn orbit_camera(yaw: f32) -> Camera {
    let eye = glam::Vec3::new(yaw.sin() * 8.0, 2.0, yaw.cos() * 8.0);
    Camera {
        world_matrix: glam::Mat4::look_at_rh(eye, glam::Vec3::ZERO, glam::Vec3::Y)
            .inverse()
            .to_cols_array(),
        fov: 45.0,
        near_clip: 0.1,
        far_clip: 100.0,
        ..Default::default()
    }
}

#[test]
#[ignore = "requires real GPU"]
fn camera_orbit_temporal_preview_is_o1_per_frame() {
    let _guard = crate::abi_test_lock();
    let engine = aov_tests::aov_engine(aov_tests::aov_test_backend());
    engine.display().set_size(128, 96).unwrap();
    let scene = procedural_multi_mesh_scene(64, 0.0);
    engine.set_scene(&scene).unwrap();
    engine.set_camera(Some(orbit_camera(0.0))).unwrap();
    engine.update().unwrap();

    let preview = Render::new(
        &engine,
        RenderSettings {
            max_samples: 1,
            size: RenderSize::Scale(1.0),
            bounces: 2,
            ..Default::default()
        },
    )
    .unwrap();
    preview.set_viewer_temporal_preview(None, 0, 0).unwrap();

    let step = |yaw: f32| {
        engine.set_camera(Some(orbit_camera(yaw))).unwrap();
        engine.update().unwrap();
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
        // Finish the frame only once its temporal result is accepted; the next
        // camera move would otherwise cancel the filter before it lands.
        while preview.samples() == 0
            || preview
                .diagnostics()
                .is_none_or(|d| d.denoised_samples < preview.samples())
        {
            preview.refine().unwrap();
            assert!(std::time::Instant::now() < deadline);
        }
        engine.display().present(&preview).unwrap().unwrap();
    };

    // Frame 0 (initial full upload) + Frame 1 (Unreprojected -> StationaryIdentity).
    step(0.0);
    step(0.05);

    // Steady-state camera orbit: every frame must be strictly O(1) across FFI and GPU.
    for i in 2..7 {
        let before = counters::snapshot();
        step(i as f32 * 0.05);
        let delta = counters::snapshot().since(before);
        assert_eq!(
            delta.aov_ffi_bytes,
            56 * 4,
            "steady-state orbit frame {i} copied full AOV body across FFI: {delta:?}"
        );
        assert!(
            delta.aov_upload_bytes <= 256,
            "steady-state orbit frame {i} uploaded full AOV body to GPU: {delta:?}"
        );
        assert_eq!(
            delta.aov_buffer_creates, 0,
            "steady-state orbit frame {i} reallocated AOV GPU buffers: {delta:?}"
        );
        assert_eq!(
            delta.aov_submits, 0,
            "steady-state orbit frame {i} issued extra AOV submits: {delta:?}"
        );
        assert_eq!(
            delta.scene_revision_hash_bytes, 0,
            "steady-state orbit frame {i} rehashed scene textures: {delta:?}"
        );
    }

    // Scene edit must invalidate the body revision once, then return to O(1) orbit.
    let edited = procedural_multi_mesh_scene(64, 0.25);
    engine.set_scene(&edited).unwrap();
    let before_edit = counters::snapshot();
    step(0.40);
    let edit_delta = counters::snapshot().since(before_edit);
    assert!(
        edit_delta.aov_ffi_bytes > 56 * 4,
        "scene edit should transmit updated full AOV metadata: {edit_delta:?}"
    );
    // Transition Custom -> StationaryIdentity once, then verify O(1) again.
    step(0.45);
    let before_after = counters::snapshot();
    step(0.50);
    let after_delta = counters::snapshot().since(before_after);
    assert_eq!(after_delta.aov_ffi_bytes, 56 * 4, "{after_delta:?}");
    assert!(after_delta.aov_upload_bytes <= 256, "{after_delta:?}");
    assert_eq!(after_delta.aov_buffer_creates, 0, "{after_delta:?}");
    assert_eq!(after_delta.aov_submits, 0, "{after_delta:?}");
    assert_eq!(after_delta.scene_revision_hash_bytes, 0, "{after_delta:?}");
}

#[test]
#[ignore = "requires real GPU"]
fn unrendered_aov_frames_never_become_motion_history() {
    let _guard = crate::abi_test_lock();
    let descriptor = tests::lit_scene();
    let camera_offset = u32::from_le_bytes(
        descriptor[crate::layout::header::CAMERA_OFFSET * 4
            ..crate::layout::header::CAMERA_OFFSET * 4 + 4]
            .try_into()
            .unwrap(),
    ) as usize
        * 4;
    let camera = |dx: f32| {
        let mut camera = descriptor[camera_offset..camera_offset + 128].to_vec();
        let x = (crate::layout::camera::TRANSFORM + 12) * 4;
        let moved = f32::from_le_bytes(camera[x..x + 4].try_into().unwrap()) + dx;
        camera[x..x + 4].copy_from_slice(&moved.to_le_bytes());
        camera
    };
    let settings = RenderSettings::default();
    let raw_settings = settings.l0(settings.sample_cap(1), 0);
    let mut handle = 0;
    let mut error = [0i8; 1024];
    unsafe {
        assert_eq!(
            crate::context::mt_context_create_with_backend(
                super::aov_tests::aov_test_backend() as u32,
                &mut handle,
                error.as_mut_ptr(),
                error.len(),
            ),
            0
        );
        assert_eq!(
            crate::context::mt_context_commit_with_settings(
                handle,
                descriptor.as_ptr(),
                descriptor.len(),
                &raw_settings,
                error.as_mut_ptr(),
                error.len(),
            ),
            0
        );
    }
    let query = crate::context::aov_query(handle).unwrap();
    let layout = crate::aov::Layout {
        size: query.size(),
        display: false,
        compact: false,
        primary: false,
        reflections: false,
    };
    let mask = PixelKind::Id.aov_mask() | PixelKind::Motion.aov_mask();
    // A frame whose merged AOV work is cancelled advances metadata but never
    // traces. The next traced frame must reproject against the last traced one.
    let records = |cancelled: bool| {
        let mut slot = None;
        let sync = |slot: &mut Option<crate::aov::Output>, generation, dx| {
            crate::aov::Output::sync(slot, &query, generation, layout, &camera(dx), true, None, 0)
                .unwrap()
        };
        sync(&mut slot, 1, 0.0);
        slot.as_mut().unwrap().render(&query, 1, mask).unwrap();
        if cancelled {
            sync(&mut slot, 2, 0.3);
            assert_eq!(slot.as_ref().unwrap().motion_source(), Some(1));
        }
        sync(&mut slot, 3, 0.6);
        slot.as_mut().unwrap().render(&query, 1, mask).unwrap();
        slot.unwrap().read_center_records().unwrap()
    };
    let direct = records(false);
    let after_cancel = records(true);
    let motion = bytemuck::cast_slice::<u8, [f32; 8]>(&direct)
        .iter()
        .filter(|record| record[4] != 0.0 || record[5] != 0.0)
        .count();
    assert!(motion > 0, "Fixture must produce camera motion");
    let mismatched = after_cancel
        .chunks(32)
        .zip(direct.chunks(32))
        .filter(|(a, b)| a != b)
        .count();
    assert_eq!(
        mismatched, 0,
        "Cancelled frame changed the next motion records"
    );
    drop(query);
    assert_eq!(
        unsafe { crate::context::mt_context_destroy(handle, error.as_mut_ptr(), error.len()) },
        0
    );
}
