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
    let header_a = frame_a[..metadata::HEADER_WORDS].try_into().unwrap();
    let header_b = frame_b[..metadata::HEADER_WORDS].try_into().unwrap();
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
    let _lock = crate::abi_test_lock();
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
        _ => panic!("expected compact HeaderOnly packet"),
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
    multi_mesh_scene(mesh_count, shift_x, false)
}

fn multi_mesh_scene(mesh_count: usize, shift_x: f32, packed: bool) -> Vec<u8> {
    use crate::scene_api::{Geometry, Instances, Light, Mesh, OpenPbrMaterial, Scene, Texture};
    let mut scene = Scene::new();
    let mut geo = Geometry::new(
        vec![
            -0.3f32, -0.3, 0.0, 0.3, -0.3, 0.0, 0.3, 0.3, 0.0, -0.3, 0.3, 0.0,
        ],
        vec![0u32, 1, 2, 0, 2, 3],
    );
    geo.uv[0] = vec![0.0f32, 0.0, 1.0, 0.0, 1.0, 1.0, 0.0, 1.0].into();
    let foreground = scene.add_geometry(geo.clone()).unwrap();
    let g = scene.add_geometry(geo).unwrap();

    let tex = scene
        .add_texture(Texture::rgba8(64, 64, vec![180u8; 64 * 64 * 4]))
        .unwrap();
    let mut mat = OpenPbrMaterial::default();
    mat.textures[0] = Some(tex);
    let mat_id = scene.add_material(mat).unwrap();

    let side = (mesh_count as f32).sqrt().ceil() as usize;
    let mut matrices = Vec::new();
    for idx in 0..mesh_count {
        let mut mesh = Mesh::new(if idx == 0 { foreground } else { g }, mat_id);
        let x = (idx % side) as f32 - side as f32 * 0.5 + if idx == 0 { shift_x } else { 0.0 };
        let y = (idx / side) as f32 - side as f32 * 0.5;
        mesh.transform = glam::Mat4::from_translation(glam::Vec3::new(x * 0.8, y * 0.8, 0.0));
        if packed && idx > 0 {
            matrices.push(mesh.transform);
        } else {
            scene.add_mesh(mesh).unwrap();
        }
    }
    if packed {
        let mut mesh = Mesh::new(g, mat_id);
        mesh.instances = Some(Instances {
            transforms: matrices.into(),
            colors: None,
        });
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

#[test]
fn retained_aov_animation_cost() {
    let _lock = crate::abi_test_lock();
    for hardware in [false, true] {
        for count in [8, 2048] {
            for packed in [false, true] {
                animation(hardware, count, packed, None);
            }
        }
    }
}

#[test]
#[ignore = "requires a real GPU with ray queries"]
fn incremental_aov_upload_matches_full_motion_history() {
    let _lock = crate::abi_test_lock();
    for hardware in [false, true] {
        let gpu = crate::GpuDevice::with_backend(u32::from(hardware)).unwrap();
        for count in [8, 2048] {
            animation(hardware, count, true, Some(&gpu));
        }
    }
}

// Compare against another retained scene that never receives a known revision.
// The GPU comparison includes previous position snapshots after deformation.
fn animation(hardware: bool, count: usize, packed: bool, gpu: Option<&crate::GpuDevice>) {
    let source = multi_mesh_scene(count, 0., packed);
    let (_, _, scene) = crate::scene::prepare_retained(&source, hardware).unwrap();
    let (_, _, reference) = crate::scene::prepare_retained(&source, hardware).unwrap();
    let mut last: Option<metadata::Frame> = None;
    let mut resident: Option<metadata::Resident> = None;
    let mut accepted: Option<metadata::Frame> = None;
    let mut revision = 1;
    for (i, (rigid, deform)) in [
        (0, false),
        (0, false),
        (0, false),
        (1, false),
        (1, false),
        (4, false),
        (0, false),
        (0, true),
        (1, true),
        (0, false),
        (0, false),
        (0, false),
        (0, false),
        (1, true), // Prepared but not accepted. The next pose must skip this one.
        (1, true),
        (0, false),
        (0, false),
    ]
    .into_iter()
    .enumerate()
    {
        let now = std::time::Instant::now();
        let mut upload = 0;
        let mut transform = None;
        let mut geometry = None;
        if rigid > 0 {
            let mut x = vec![2, rigid, 0, 0];
            for j in 1..=rigid {
                x.extend(if packed { [1, j, 0, 0] } else { [j, 0, 0, 0] });
                x.extend(
                    glam::Mat4::from_rotation_translation(
                        glam::Quat::from_rotation_y(i as f32 * 0.1),
                        glam::vec3(j as f32, 0., i as f32 * 0.1),
                    )
                    .to_cols_array()
                    .map(f32::to_bits),
                );
            }
            let writes = scene.transform(bytemuck::cast_slice(&x)).unwrap();
            upload += writes.iter().map(|w| w.4.len()).sum::<usize>();
            scene.accept_transform().unwrap();
            transform = Some(x);
        }
        if deform {
            let mut x = vec![1, 0, 4, 0];
            x.extend(
                [
                    -0.3f32,
                    -0.3,
                    0.,
                    0.3,
                    -0.3,
                    0.,
                    0.3,
                    0.3,
                    i as f32 * 0.01,
                    -0.3,
                    0.3,
                    0.,
                ]
                .map(f32::to_bits),
            );
            let writes = scene.geometry(bytemuck::cast_slice(&x)).unwrap();
            upload += writes.iter().map(|w| w.4.len()).sum::<usize>();
            scene.accept_geometry(&writes).unwrap();
            geometry = Some(x);
        }
        if rigid > 0 || deform {
            revision += 1;
        }
        let update = now.elapsed();
        let camera = orbit_camera(i as f32 * 0.05).to_bytes();
        let query = |body| {
            scene
                .aov_metadata_for(
                    &camera,
                    [128, 96],
                    true,
                    None,
                    metadata::Known {
                        body,
                        scene: revision,
                    },
                )
                .unwrap()
        };
        let before = counters::snapshot();
        let packet = query(last.as_ref().map_or(0, |f| f.revision));
        let current = packet.resolve(last.as_ref()).unwrap();
        let delta = counters::snapshot().since(before);
        let elapsed = now.elapsed() - update;
        let label = format!(
            "hwrt={hardware} packed={packed} instances={count} frame={i} rigid={rigid} deform={deform}"
        );
        println!(
            "ANIM {label} updateBytes={upload} ffi={} copy={} allocations={} updateUs={} aovUs={}",
            delta.aov_ffi_bytes,
            delta.aov_body_copy_bytes,
            delta.aov_body_allocations,
            update.as_micros(),
            elapsed.as_micros()
        );
        assert_eq!(delta.aov_calls, 1);
        if i == 0 {
            assert_eq!(delta.aov_body_copy_bytes, delta.aov_ffi_bytes - 16);
            assert_eq!(delta.aov_body_allocations, 1);
        } else if rigid == 0 && !deform {
            assert_eq!(delta.aov_ffi_bytes, 224, "{label}");
            assert_eq!(delta.aov_body_copy_bytes, 0);
            assert_eq!(delta.aov_body_allocations, 0);
            assert!(current.same_body(last.as_ref().unwrap()));
        } else {
            let records = u64::from(rigid) + u64::from(deform);
            assert_eq!(
                delta.aov_ffi_bytes,
                228 + records * 104 + u64::from(deform) * 56,
                "{label}"
            );
            assert_eq!(
                delta.aov_body_copy_bytes,
                records * 96 + u64::from(deform) * 48
            );
            assert!(upload < 4096, "{label}");
        }
        if let Some(x) = transform {
            reference.transform(bytemuck::cast_slice(&x)).unwrap();
            reference.accept_transform().unwrap();
        }
        if let Some(x) = geometry {
            let writes = reference.geometry(bytemuck::cast_slice(&x)).unwrap();
            reference.accept_geometry(&writes).unwrap();
        }
        // Change the capture layout to force a fresh pack, even on a cache hit.
        let fresh = |capture| {
            reference
                .aov_metadata_for(&camera, [128, 96], capture, None, Default::default())
                .unwrap()
        };
        drop(fresh(false));
        let full = fresh(true).into_full_words().unwrap();
        let actual = current.materialize();
        assert_eq!(actual.len(), full.len());
        assert_eq!(
            actual.iter().zip(&full).position(|(a, b)| a != b),
            None,
            "{label}"
        );
        if i == 11 {
            accepted = None;
        }
        if let Some(gpu) = gpu {
            let before = counters::snapshot();
            let next = metadata::Resident::sync(
                gpu,
                resident.as_ref(),
                current.clone(),
                accepted.as_ref(),
                false,
                |_| {},
            )
            .unwrap();
            let delta = counters::snapshot().since(before);
            println!(
                "GPU {label} visits={} upload={}",
                delta.aov_instance_visits, delta.aov_upload_bytes
            );
            if (2..=10).contains(&i) {
                assert!(
                    delta.aov_instance_visits <= 5 && delta.aov_upload_bytes <= 208 + 5 * 96 + 48,
                    "{label} {delta:?}"
                );
                if i == 2 || i == 10 {
                    assert_eq!(delta.aov_upload_bytes, 208);
                    assert_eq!(delta.aov_instance_visits, 0);
                }
            }
            if i == 11 || i == 12 {
                assert_eq!(delta.aov_upload_bytes, 208 + count as u64 * 96);
            }
            if i == 16 {
                assert_eq!(delta.aov_upload_bytes, 208);
            }
            let old = accepted.as_ref().map(metadata::Frame::materialize);
            let projected = metadata::reproject_metadata(&full, old.as_deref());
            let bytes = gpu
                .queue
                .read_buffer(
                    &gpu.device,
                    next.buffer.slice(..(projected.len() * 4) as u64),
                )
                .unwrap();
            assert_eq!(
                bytes
                    .iter()
                    .zip(bytemuck::cast_slice::<u32, u8>(&projected))
                    .position(|(a, b)| a != b),
                None,
                "{label}"
            );
            resident = Some(next);
        }
        if i != 13 {
            accepted = Some(current.clone());
        }
        last = Some(current);
    }
}

#[test]
fn full_aov_packet_keeps_one_owned_copy_across_history_and_unaligned_reads() {
    let _lock = crate::abi_test_lock();
    let raw = synthetic_aov_packet(4096, false);
    let envelope = [1u32, raw.len() as u32, 7, 0];
    for pad in [0, 1] {
        let mut bytes = vec![0; pad];
        bytes.extend_from_slice(bytemuck::cast_slice(&envelope));
        bytes.extend_from_slice(bytemuck::cast_slice(&raw));
        let before = counters::snapshot();
        let current = metadata::parse_packet(&bytes[pad..])
            .unwrap()
            .resolve(None)
            .unwrap();
        bytes.fill(0);
        let history = current.clone();
        let delta = counters::snapshot().since(before);
        assert_eq!(delta.aov_calls, 1);
        assert_eq!(delta.aov_body_allocations, 1);
        assert_eq!(delta.aov_body_copy_bytes, (raw.len() * 4) as u64);
        assert_eq!(delta.aov_ffi_bytes, delta.aov_body_copy_bytes + 16);
        assert!(history.same_body(&current));
        assert_eq!(history.materialize(), raw);
        let mismatch = metadata::Packet::HeaderOnly {
            body_revision: 8,
            header: history.header,
        };
        assert!(mismatch.resolve(Some(&history)).is_err());
    }
}

#[test]
#[ignore = "requires a real GPU with ray queries and OIDN 3"]
fn oidn3_sequence_reuses_aov_body_for_camera_and_batched_frames() {
    let _lock = crate::abi_test_lock();
    for backend in [Backend::Software, Backend::Hardware] {
        let engine = aov_tests::aov_engine(backend);
        engine.display().set_size(32, 24).unwrap();
        for count in [8, 2048] {
            engine
                .set_scene(&multi_mesh_scene(count, 0., true))
                .unwrap();
            engine.set_camera(Some(orbit_camera(0.))).unwrap();
            engine.update().unwrap();
            let render = Render::new(
                &engine,
                RenderSettings {
                    max_samples: 4,
                    ..RenderSettings::fixed(32, 24)
                },
            )
            .unwrap();
            let mut sequence = Oidn3TemporalOptions::default()
                .begin_with_warmup(&render, 0)
                .unwrap();
            for i in 0..6 {
                let mut options = ConvergeOptions::new(if i % 2 == 0 { 1 } else { 4 });
                options.camera = Some(orbit_camera(i as f32 * 0.03));
                let before = counters::snapshot();
                sequence.render_frame(options).unwrap();
                let delta = counters::snapshot().since(before);
                assert_eq!(render.backend().unwrap().0, backend);
                if i >= 2 {
                    assert_eq!(
                        delta,
                        counters::Snapshot {
                            aov_calls: 1,
                            aov_ffi_bytes: 224,
                            aov_upload_bytes: 208,
                            ..Default::default()
                        },
                        "{backend:?} count={count} frame={i}"
                    );
                }
            }
        }
    }
}

#[test]
#[ignore = "requires a real GPU with ray queries and OIDN 3"]
fn export_profile_tracks_in_flight_oidn3_frames_and_warmup() {
    use crate::profiling::frame::capture_frame;
    let _lock = crate::abi_test_lock();
    for backend in [Backend::Hardware, Backend::Software] {
        let engine = aov_tests::aov_engine(backend);
        engine.display().set_size(128, 72).unwrap();
        engine.set_scene(&multi_mesh_scene(8, 0., true)).unwrap();
        engine.set_camera(Some(orbit_camera(0.))).unwrap();
        engine.update().unwrap();
        let render = Render::new(
            &engine,
            RenderSettings {
                max_samples: 4,
                ..RenderSettings::fixed(128, 72)
            },
        )
        .unwrap();
        let mut sequence = Oidn3TemporalOptions::default()
            .begin_with_warmup(&render, 2)
            .unwrap();
        let mut jobs = Vec::new();
        for (index, samples) in [1, 1, 4].into_iter().enumerate() {
            let mut options = ConvergeOptions::new(samples);
            options.camera = Some(orbit_camera(index as f32 * 0.03));
            let ((frame, job), profile) = capture_frame(&engine, || {
                sequence.render_frame_png(options, PngCompression::Fast)
            })
            .unwrap();
            assert_eq!(frame, index as u32);
            assert_eq!(render.backend().unwrap().0, backend);
            jobs.push((job, profile));
        }
        // Deliberately consume the frames out of submission order.
        let supported = profile_device(&engine)
            .device
            .features()
            .contains(wgpu::Features::TIMESTAMP_QUERY);
        let mut passes = Vec::new();
        for (job, profile) in jobs.into_iter().rev() {
            assert!(!job.wait().unwrap().is_empty());
            let timing = profile.finish();
            println!("{backend:?} {timing}");
            if !supported {
                assert_eq!(timing["status"], "unsupported");
                assert!(timing["gpuRenderMs"].is_null());
                continue;
            }
            assert_eq!(timing["status"], "ok", "{timing}");
            for key in [
                "gpuRenderMs",
                "gpuAovMs",
                "gpuDenoiseMs",
                "gpuTemporalMs",
                "gpuDisplayMs",
            ] {
                assert!(timing[key].as_f64().unwrap() > 0., "{key}: {timing}");
            }
            let waits: f64 = timing["cpuWait"]
                .as_object()
                .unwrap()
                .values()
                .map(|v| v.as_f64().unwrap())
                .sum();
            assert!((timing["cpuWaitMs"].as_f64().unwrap() - waits).abs() < 1e-6);
            passes.push(timing["passes"].as_u64().unwrap());
        }
        if supported {
            assert!(passes[0] > passes[1] && passes[2] > passes[1], "{passes:?}");
            drop(sequence);
            let (_, plain) =
                capture_frame(&engine, || render.converge(ConvergeOptions::new(1))).unwrap();
            let timing = plain.finish();
            assert_eq!(timing["status"], "ok", "{timing}");
            assert!(timing["samplingBatches"].as_u64().unwrap() > 0);
            assert!(timing["gpuRenderMs"].as_f64().unwrap() > 0.);
            assert_eq!(timing["gpuDenoiseMs"], 0.);
            assert_eq!(timing["gpuTemporalMs"], 0.);
            let (_, empty) = capture_frame(&engine, || Ok::<_, ()>(())).unwrap();
            let timing = empty.finish();
            assert_eq!(timing["status"], "noPasses");
            assert!(timing["gpuRenderMs"].is_null());
        }
    }
}
