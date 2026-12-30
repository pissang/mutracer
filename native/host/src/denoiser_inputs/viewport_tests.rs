use super::producer_tests::{camera_metadata, read_texture, values};
use super::*;
use crate::{
    GpuDevice, GpuScene, RenderOptions, api::Camera, hardware, scene, scene_api, settings,
};

fn quad() -> scene_api::Geometry {
    let mut geometry = scene_api::Geometry::new(
        vec![-20., -20., 0., 20., -20., 0., 20., 20., 0., -20., 20., 0.],
        vec![0, 1, 2, 0, 2, 3],
    );
    geometry.normals = vec![0., 0., 1.].repeat(4).into();
    geometry
}

#[test]
#[ignore = "requires real GPU and hardware ray queries"]
fn viewport_depth_of_field_keeps_center_correspondence_and_samples_aperture() {
    let _lock = crate::abi_test_lock();
    for (backend, records) in [(0, false), (1, false), (0, true), (1, true)] {
        let gpu = GpuDevice::with_backend(backend).unwrap();
        let mut scene_object = scene_api::Scene::new();
        let plane = scene_object.add_geometry(quad()).unwrap();
        for (i, color) in [[1., 0., 0.], [0., 0., 1.]].into_iter().enumerate() {
            let mut material = scene_api::OpenPbrMaterial::default();
            material.values.color = color;
            material.values.emission = color;
            material.values.emission_strength = 1.;
            material.values.layers.specular_weight = 0.;
            let material = scene_object.add_material(material).unwrap();
            let mut mesh = scene_api::Mesh::new(plane, material);
            mesh.transform = glam::Mat4::from_translation(glam::Vec3::new(
                if i == 0 { -20. } else { 20. },
                0.,
                0.,
            ));
            scene_object.add_mesh(mesh).unwrap();
        }
        let descriptor = scene_object.descriptor().unwrap();
        let (mut description, mut assets, retained) =
            scene::prepare_retained(&descriptor, backend == 1).unwrap();
        if backend == 1 {
            description.hwrt = Some(
                hardware::capture_from_resources(
                    &mut assets,
                    description.native_layout.as_ref().unwrap(),
                )
                .unwrap(),
            );
        }
        let (scene_gpu, _) = GpuScene::new(
            description,
            &RenderOptions {
                flags: if backend == 1 { 4 } else { 0 },
                ..Default::default()
            },
            &assets,
            gpu.clone(),
        )
        .unwrap();
        let mut snapshot = ProducerScene::snapshot(&scene_gpu);
        let size = [64, 64];
        let settings = settings::RenderSettings::default();
        let mut camera = Camera {
            fov: 90.,
            focus_distance: 10.,
            meters_per_unit: 0.005,
            ..Default::default()
        };
        camera.world_matrix[14] = 3.;
        let mut history = GpuFrameHistory::new(gpu.frame_device, size);
        let mut producer = None;
        let mut pinhole = Vec::new();
        for i in 0..4 {
            camera.f_stop = if i == 0 { 0. } else { 1. };
            camera.world_matrix[12] = if i >= 2 { 0.1 } else { 0. };
            let camera_bytes = camera.to_bytes();
            let packet = retained
                .target_with_reflections(
                    &settings,
                    size,
                    0,
                    0,
                    backend == 1,
                    &camera_bytes,
                    &gpu.loss,
                    if records {
                        crate::scene::TargetInputs::Independent
                    } else {
                        crate::scene::TargetInputs::ViewportFrame
                    },
                    false,
                    false,
                    None,
                    0,
                )
                .unwrap();
            let words = retained
                .aov_metadata_for(&camera_bytes, size, false, None, Default::default())
                .unwrap()
                .into_full_words()
                .unwrap();
            let mut metadata = super::tests::metadata();
            metadata.input_extent = size;
            metadata.output_extent = size;
            metadata.camera = camera_metadata(&packet.camera, false);
            metadata.sample_index = i;
            metadata.sample_count = if i == 3 { 4 } else { 1 };
            metadata.jitter_pixels = [0.17 - 0.2 * i as f32, 0.1 - 0.2 * i as f32];
            assert_eq!(metadata.camera.aperture_radius > 0., i != 0);
            let producer = producer.get_or_insert_with(|| {
                FrameProducer::with_outputs(
                    &snapshot,
                    packet.shader.clone().unwrap(),
                    true,
                    records,
                )
                .unwrap()
            });
            let (frame, dependency, _) = producer
                .produce_snapshot(
                    &mut snapshot,
                    &mut history,
                    metadata,
                    GeometrySnapshot {
                        aov_words: words,
                        ..Default::default()
                    },
                    &packet.camera,
                    &packet.trace,
                    None,
                    crate::api::RenderSettings::default().aov_samples,
                )
                .unwrap();
            let read = |kind| {
                values(&read_texture(
                    &gpu,
                    &frame.current.resources.guide(kind).unwrap().texture,
                ))
            };
            let resources = &frame.current.resources;
            assert_eq!(resources.pixel_records.is_some(), records);
            assert_eq!(resources.stable_ids.is_some(), records);
            assert_eq!(resources.compact_for_history().gpu_bytes == 0, !records);
            let color = read(Guide::NoisyColor);
            if i == 3 {
                let buffers = &frame.current.resources.producer_buffers;
                let plane = u64::from(size[0]) * u64::from(size[1]) * 16;
                let raw = |index: usize| {
                    values(
                        &gpu.queue
                            .read_buffer(&gpu.device, buffers[index].slice(..plane))
                            .unwrap(),
                    )
                };
                let sums = raw(2);
                let counts = raw(3);
                let hits = raw(4);
                let diffuse = read(Guide::DiffuseAlbedo);
                let mut mixed_pixels = 0;
                for y in 0..size[1] as usize {
                    for x in 0..size[0] as usize {
                        let src = 4 * (x + (size[1] as usize - 1 - y) * size[0] as usize);
                        let dst = 4 * (x + y * size[0] as usize);
                        assert_eq!(counts[src + 3], 4.);
                        assert_eq!(hits[src + 3], 4.);
                        for c in 0..3 {
                            assert!((color[dst + c] - sums[src + c] / 4.).abs() < 1e-6);
                        }
                        assert_eq!(color[dst + 3], sums[src + 3] / 4.);
                        // The lens sample straddles two emissive materials. The
                        // fallback guide must include the same four lens rays.
                        let r = color[dst];
                        let b = color[dst + 2];
                        if r > 0.1 && b > 0.1 {
                            mixed_pixels += 1;
                            let dr = diffuse[dst];
                            let db = diffuse[dst + 2];
                            assert!(dr > 0. && db > 0., "fallback guide lost lens coverage");
                            assert!((dr / (dr + db) - r / (r + b)).abs() < 0.05);
                        }
                    }
                }
                assert!(mixed_pixels > 0, "test must straddle the material boundary");
                if records {
                    let records = gpu
                        .queue
                        .read_buffer(&gpu.device, buffers[6].slice(..))
                        .unwrap();
                    for bytes in records.chunks_exact(std::mem::size_of::<FramePixelRecord>()) {
                        let at = std::mem::offset_of!(FramePixelRecord, rng_dimensions) + 2 * 4;
                        let index = u32::from_le_bytes(bytes[at..at + 4].try_into().unwrap());
                        assert_eq!(index, 3, "first-sample position/RNG record");
                    }
                }
            }
            let depth = read(Guide::LinearDepth);
            let motion = read(Guide::ViewportMotion);
            let center = (size[0] * (size[1] / 2) + size[0] / 2) as usize;
            assert!((depth[center] - 3.).abs() < 0.002);
            if i == 0 {
                pinhole = color;
            } else {
                assert!(frame.reset_reasons.is_empty());
                let expected = if i == 2 {
                    size[0] as f32 * 0.1 / 6.
                } else {
                    0.
                };
                assert!(
                    (motion[center * 4] - expected).abs() < 0.02,
                    "backend={backend}, motion={:?}",
                    &motion[center * 4..center * 4 + 3]
                );
                assert!(motion[center * 4 + 1].abs() < 0.01);
                if i == 1 {
                    let changed = pinhole
                        .chunks_exact(4)
                        .zip(color.chunks_exact(4))
                        .enumerate()
                        .filter(|(pixel, (a, b))| {
                            let x = (pixel % size[0] as usize) as f32;
                            (x - size[0] as f32 * 0.5 + 0.5).abs() >= 3.
                                && (a[0] > a[2]) != (b[0] > b[2])
                        })
                        .count();
                    assert!(
                        changed >= 20,
                        "backend={backend}: only {changed} pixels crossed the material boundary with aperture sampling"
                    );
                }
            }
            history
                .evaluate_and_submit(&gpu, dependency, |_| {
                    Ok(EvaluatedCommands {
                        native: vec![],
                        consumer: vec![],
                    })
                })
                .unwrap();
        }
    }
}

#[test]
#[ignore = "requires real GPU and hardware ray queries"]
fn viewport_guides_reproject_coated_surface_and_flat_mirror_receiver() {
    let _lock = crate::abi_test_lock();
    for backend in [0, 1] {
        let gpu = GpuDevice::with_backend(backend).unwrap();
        for mirror in [false, true] {
            let mut scene_object = scene_api::Scene::new();
            scene_object
                .add_light(scene_api::Light::Directional {
                    color: [1.; 3],
                    intensity: 2.,
                    transform: glam::Mat4::IDENTITY,
                })
                .unwrap();
            let mut surface = scene_api::OpenPbrMaterial::default();
            if mirror {
                surface.values.metalness = 1.;
                surface.values.roughness = 0.;
            } else {
                surface.values.color = [0.8, 0.2, 0.1];
                surface.values.roughness = 0.17;
                surface.values.metalness = 0.48;
                surface.values.layers.coat_weight = 1.;
                surface.values.layers.coat_roughness = 0.095;
            }
            let surface = scene_object.add_material(surface).unwrap();
            let plane = scene_object.add_geometry(quad()).unwrap();
            scene_object
                .add_mesh(scene_api::Mesh::new(plane, surface))
                .unwrap();
            if mirror {
                let mut receiver = scene_api::OpenPbrMaterial::default();
                receiver.values.color = [0.1, 0.8, 0.2];
                receiver.values.layers.specular_weight = 0.;
                receiver.values.double_sided = true;
                let receiver = scene_object.add_material(receiver).unwrap();
                let mut mesh = scene_api::Mesh::new(plane, receiver);
                mesh.transform = glam::Mat4::from_translation(glam::Vec3::new(0., 0., 4.));
                scene_object.add_mesh(mesh).unwrap();
            }
            let descriptor = scene_object.descriptor().unwrap();
            let (mut description, mut assets, retained) =
                scene::prepare_retained(&descriptor, backend == 1).unwrap();
            if backend == 1 {
                description.hwrt = Some(
                    hardware::capture_from_resources(
                        &mut assets,
                        description.native_layout.as_ref().unwrap(),
                    )
                    .unwrap(),
                );
            }
            let (scene_gpu, _) = GpuScene::new(
                description,
                &RenderOptions {
                    flags: if backend == 1 { 4 } else { 0 },
                    ..Default::default()
                },
                &assets,
                gpu.clone(),
            )
            .unwrap();
            let mut snapshot = ProducerScene::snapshot(&scene_gpu);
            // Odd dimensions exercise the record-copy path without an aligned binding offset.
            let size = [9, 9];
            let settings = settings::RenderSettings {
                bounces: 6,
                ..Default::default()
            };
            let mut camera = Camera::default();
            camera.world_matrix[14] = 3.;
            let mut history = GpuFrameHistory::new(gpu.frame_device, size);
            let mut producer = None;
            for i in 0..2 {
                camera.world_matrix[12] = 0.1 * i as f32;
                let camera_bytes = camera.to_bytes();
                let packet = retained
                    .target_with_reflections(
                        &settings,
                        size,
                        0,
                        0,
                        backend == 1,
                        &camera_bytes,
                        &gpu.loss,
                        crate::scene::TargetInputs::ViewportFrame,
                        false,
                        false,
                        None,
                        0,
                    )
                    .unwrap();
                let words = retained
                    .aov_metadata_for(&camera_bytes, size, false, None, Default::default())
                    .unwrap()
                    .into_full_words()
                    .unwrap();
                let mut metadata = super::tests::metadata();
                metadata.input_extent = size;
                metadata.output_extent = size;
                metadata.camera = camera_metadata(&packet.camera, false);
                metadata.sample_index = i;
                metadata.sample_count = if i == 1 { 4 } else { 1 };
                // Avoid the diagonal shared edge of the two plane triangles.
                metadata.jitter_pixels = [0.17 - 0.2 * i as f32, 0.10 + 0.3 * i as f32];
                if producer.is_none() {
                    producer = Some(
                        FrameProducer::new_snapshot(
                            &snapshot,
                            packet.shader.clone().unwrap(),
                            true,
                        )
                        .unwrap(),
                    );
                }
                let frame_geometry = GeometrySnapshot {
                    aov_words: words,
                    ..Default::default()
                };
                let (frame, dependency, _) = producer
                    .as_ref()
                    .unwrap()
                    .produce_snapshot(
                        &mut snapshot,
                        &mut history,
                        metadata.clone(),
                        frame_geometry,
                        &packet.camera,
                        &packet.trace,
                        None,
                        crate::api::RenderSettings::default().aov_samples,
                    )
                    .unwrap();
                let read = |kind| {
                    values(&read_texture(
                        &gpu,
                        &frame.current.resources.guide(kind).unwrap().texture,
                    ))
                };
                let depth = read(Guide::LinearDepth);
                let diffuse = read(Guide::DiffuseAlbedo);
                let specular = read(Guide::SpecularAlbedo);
                let normal = read(Guide::NormalRoughness);
                let motion = read(Guide::ViewportMotion);
                let center = (size[0] * size[1] / 2) as usize;
                let expected_depth = if mirror { 7. } else { 3. };
                assert!(
                    (depth[center] - expected_depth).abs() < 0.02,
                    "backend={backend}, mirror={mirror}: depth {}",
                    depth[center]
                );
                if mirror {
                    for (actual, expected) in diffuse[center * 4..center * 4 + 3]
                        .iter()
                        .zip([0.08, 0.64, 0.16])
                    {
                        assert!(
                            (actual - expected).abs() < 0.02,
                            "mirror receiver diffuse {actual}, expected {expected}"
                        );
                    }
                    assert!(
                        (normal[center * 4 + 2] + 1.).abs() < 0.02,
                        "mirror receiver normal"
                    );
                } else {
                    assert!(
                        diffuse[center * 4] > 0.05 && specular[center * 4] > 0.05,
                        "coated material guide is empty"
                    );
                }
                if i == 1 {
                    assert!(frame.reset_reasons.is_empty());
                    let expected_x =
                        0.1 * metadata.camera.projection[0] * size[0] as f32 * 0.5 / expected_depth;
                    let actual = &motion[center * 4..center * 4 + 3];
                    assert!(
                        (actual[0] - expected_x).abs() < 0.03
                            && actual[1].abs() < 0.03
                            && actual[2].abs() < 0.03,
                        "backend={backend}, mirror={mirror}: expected {expected_x}, motion {actual:?}"
                    );
                }
                history
                    .evaluate_and_submit(&gpu, dependency, |_| {
                        Ok(EvaluatedCommands {
                            native: vec![],
                            consumer: vec![],
                        })
                    })
                    .unwrap();
            }
        }
    }
}
