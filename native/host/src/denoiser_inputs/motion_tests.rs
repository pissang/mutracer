use super::producer_tests::*;
use super::*;
use crate::*;

fn motion_scene(ortho: bool, fog: bool) -> Vec<u8> {
    use layout::{header as h, volume as v, volume_table as table};
    let mut words: Vec<u32> = bytemuck::pod_collect_to_vec(&plane(false, ortho, false));
    // Leave both surfaces and misses in view, even at the narrower perspective FOV.
    let positions = words[words[h::GEOMETRY_OFFSET] as usize + layout::geometry::POSITION] as usize;
    words[positions] = (-2.8f32).to_bits();
    words[positions + 3] = 2.8f32.to_bits();
    if fog {
        // In the optically thick limit the first collision approaches z = -2.
        let start = words.len();
        words[h::VOLUMES] = start as u32;
        words.resize(start + table::WORDS, 0);
        words[h::LENGTH] = words.len() as u32;
        words[start + table::COUNT] = 1;
        let base = start + table::DATA;
        for c in 0..3 {
            words[base + v::MIN + c] = (-10f32).to_bits();
            words[base + v::MAX + c] = 10f32.to_bits();
        }
        words[base + v::MAX + 2] = (-2f32).to_bits();
        words[base + v::DENSITY] = 10000f32.to_bits();
    }
    bytemuck::cast_slice(&words).to_vec()
}

#[test]
#[ignore = "requires Metal, Vulkan or DX12; run npm run native:ci:gpu"]
fn camera_motion_uses_accepted_unjittered_frames_and_checks_previous_coverage() {
    let _lock = crate::abi_test_lock();
    for backend in if cfg!(target_os = "macos") {
        vec![wgpu::Backends::METAL]
    } else {
        vec![wgpu::Backends::VULKAN, wgpu::Backends::DX12]
    } {
        let Some(gpu) = test_gpu(backend) else {
            continue;
        };
        for (ortho, fog) in [(false, false), (true, false), (false, true)] {
            for (translation, yaw) in [([0f32, 0.], 0.), ([0.21, -0.16], 0.), ([0.07, -0.05], 0.12)]
            {
                let input = motion_scene(ortho, fog);
                let (description, assets) =
                    scene::prepare_frame_inputs(&input, &settings::RenderSettings::default())
                        .unwrap();
                let source = String::from_utf8(
                    assets[&AssetId::Packet(layout::resource::SOFTWARE_FRAME_SHADER)].clone(),
                )
                .unwrap();
                let camera = &assets[&AssetId::Packet(layout::resource::CAMERA)];
                let trace = &assets[&AssetId::Packet(layout::resource::TRACE_UNIFORM)];
                let (scene, _) =
                    GpuScene::new(description, &RenderOptions::default(), &assets, gpu.clone())
                        .unwrap();
                let producer = FrameProducer::new(&scene, source).unwrap();
                let publication = Arc::new(());
                let geometry = || GeometrySnapshot {
                    publication: publication.clone(),
                    ..Default::default()
                };
                let mut history = GpuFrameHistory::new(gpu.frame_device, [8, 8]);
                let mut metadata = super::tests::metadata();
                metadata.camera = camera_metadata(camera, ortho);
                let previous_matrix =
                    glam::DMat4::from_cols_array(&metadata.camera.projection.map(f64::from))
                        * glam::DMat4::from_cols_array(&metadata.camera.view.map(f64::from));
                let old_jitter = metadata.jitter_pixels;
                let (first, dependency) = producer
                    .produce(
                        &scene,
                        &mut history,
                        metadata.clone(),
                        geometry(),
                        camera,
                        trace,
                    )
                    .unwrap();
                history
                    .evaluate_and_submit(&gpu, dependency, |_| {
                        Ok(EvaluatedCommands {
                            native: vec![],
                            consumer: vec![],
                        })
                    })
                    .unwrap();
                let previous_validity = read_texture(
                    &gpu,
                    &first
                        .current
                        .resources
                        .guide(Guide::Validity)
                        .unwrap()
                        .texture,
                );
                let mut moved = input.clone();
                let camera_transform = u32::from_le_bytes(
                    input[layout::header::CAMERA_OFFSET * 4..][..4]
                        .try_into()
                        .unwrap(),
                ) as usize
                    + layout::camera::TRANSFORM;
                for (i, value) in glam::Mat4::from_rotation_y(yaw)
                    .to_cols_array()
                    .into_iter()
                    .enumerate()
                {
                    set(&mut moved, camera_transform + i, value.to_bits());
                }
                set(&mut moved, camera_transform + 12, translation[0].to_bits());
                set(&mut moved, camera_transform + 13, translation[1].to_bits());
                let (_, moved_assets) =
                    scene::prepare_frame_inputs(&moved, &settings::RenderSettings::default())
                        .unwrap();
                let moved_camera = &moved_assets[&AssetId::Packet(layout::resource::CAMERA)];
                metadata.camera = camera_metadata(moved_camera, ortho);
                metadata.jitter_pixels = [-0.31, 0.28];
                metadata.sample_index += 1;
                let (frame, _) = producer
                    .produce(
                        &scene,
                        &mut history,
                        metadata.clone(),
                        geometry(),
                        moved_camera,
                        trace,
                    )
                    .unwrap();
                assert_eq!(frame.previous_frame_id(), Some(first.key().frame));
                assert!(frame.reset_reasons.is_empty());
                let motion = values(&read_texture(
                    &gpu,
                    &frame
                        .current
                        .resources
                        .guide(Guide::Motion)
                        .unwrap()
                        .texture,
                ));
                let viewport = values(&read_texture(
                    &gpu,
                    &frame
                        .current
                        .resources
                        .guide(Guide::ViewportMotion)
                        .unwrap()
                        .texture,
                ));
                let validity = read_texture(
                    &gpu,
                    &frame
                        .current
                        .resources
                        .guide(Guide::Validity)
                        .unwrap()
                        .texture,
                );
                // FP64 ray/plane intersection and previous-camera projection.
                // Translation also has an independent closed-form constant MV.
                let projection = metadata.camera.projection;
                let denominator = if ortho { 1. } else { 3. };
                let translation_motion = [
                    translation[0] as f64 * projection[0] as f64 * 4. / denominator,
                    -translation[1] as f64 * projection[5] as f64 * 4. / denominator,
                ];
                let packed = values(moved_camera);
                let inverse =
                    glam::DMat4::from_cols_array(&std::array::from_fn(|i| packed[i] as f64));
                let mut valid_count = 0;
                let mut misses = 0;
                let mut error = 0f64;
                for index in 0..64 {
                    let flags =
                        u32::from_le_bytes(validity[index * 4..index * 4 + 4].try_into().unwrap());
                    let current = glam::DVec2::new(
                        index as f64 % 8. + 0.5 + metadata.jitter_pixels[0] as f64,
                        (index / 8) as f64 + 0.5 + metadata.jitter_pixels[1] as f64,
                    );
                    let ndc = glam::DVec2::new(current.x / 4. - 1., 1. - current.y / 4.);
                    let a = inverse * glam::DVec4::new(ndc.x, ndc.y, -1., 1.);
                    let b = inverse * glam::DVec4::new(ndc.x, ndc.y, 1., 1.);
                    let origin = a.truncate() / a.w;
                    let direction = b.truncate() / b.w - origin;
                    if flags & validity::PRIMARY_HIT == 0 {
                        misses += 1;
                        let expected = if ortho {
                            glam::DVec2::ZERO
                        } else {
                            let background = if fog {
                                (origin + direction * ((-2. - origin.z) / direction.z)).extend(1.)
                            } else {
                                direction.extend(0.)
                            };
                            let clip = previous_matrix * background;
                            glam::DVec2::new(clip.x / clip.w * 4. + 4., 4. - clip.y / clip.w * 4.)
                                - current
                        };
                        let actual = glam::Vec2::from_slice(&viewport[index * 4..]).as_dvec2();
                        assert!(
                            (actual - expected).length() < 2e-4,
                            "miss {index}, fog={fog}, ortho={ortho}: {actual} vs {expected}"
                        );
                        assert_eq!(viewport[index * 4 + 2], 0.);
                    }
                    let point = origin + direction * ((-3. - origin.z) / direction.z);
                    let clip = previous_matrix * point.extend(1.);
                    let previous =
                        glam::DVec2::new(clip.x / clip.w * 4. + 4., 4. - clip.y / clip.w * 4.);
                    let expected = (previous - current).to_array();
                    if yaw == 0. {
                        for channel in 0..2 {
                            assert!((expected[channel] - translation_motion[channel]).abs() < 1e-5);
                        }
                    }
                    let lookup = [
                        previous.x - old_jitter[0] as f64,
                        previous.y - old_jitter[1] as f64,
                    ];
                    let inside = lookup.iter().all(|v| *v >= 0. && *v < 8.);
                    let previous_hit = if inside {
                        let previous = lookup[0].floor() as usize + lookup[1].floor() as usize * 8;
                        u32::from_le_bytes(
                            previous_validity[previous * 4..previous * 4 + 4]
                                .try_into()
                                .unwrap(),
                        ) & validity::PRIMARY_HIT
                            != 0
                    } else {
                        false
                    };
                    let should_match = flags & validity::PRIMARY_HIT != 0 && previous_hit;
                    assert_eq!(
                        flags & validity::MOTION != 0,
                        should_match,
                        "motion coverage at {index}"
                    );
                    if should_match {
                        valid_count += 1;
                        for channel in 0..2 {
                            error = error.max(
                                (motion[index * 2 + channel] as f64 - expected[channel]).abs(),
                            );
                        }
                    } else {
                        assert_eq!(&motion[index * 2..index * 2 + 2], &[0., 0.]);
                    }
                }
                assert!(misses > 0);
                assert!(valid_count > 16, "only {valid_count} matches");
                assert!(error < 1e-4, "camera motion error {error} pixels");
                history.reject(frame.key()).unwrap();
                let (foreign, _) = producer
                    .produce(
                        &scene,
                        &mut history,
                        metadata.clone(),
                        GeometrySnapshot::default(),
                        moved_camera,
                        trace,
                    )
                    .unwrap();
                let flags = read_texture(
                    &gpu,
                    &foreign
                        .current
                        .resources
                        .guide(Guide::Validity)
                        .unwrap()
                        .texture,
                );
                assert!(
                    flags
                        .chunks_exact(4)
                        .all(|b| u32::from_le_bytes(b.try_into().unwrap()) & validity::MOTION == 0)
                );
                println!(
                    "camera motion {:?}, ortho={ortho}, fog={fog}, misses={misses}, translation={translation:?}, yaw={yaw}: {valid_count} matches, max error {error} pixels",
                    gpu.info.backend
                );
                if let Ok(root) = std::env::var("MUTRACER_FRAME_EVIDENCE") {
                    let directory = Path::new(&root).join(format!(
                        "motion-{:?}-ortho{ortho}-fog{fog}-x{}-yaw{yaw}",
                        gpu.info.backend, translation[0]
                    ));
                    fs::create_dir_all(&directory).unwrap();
                    fs::write(
                        directory.join("motion.rg32f"),
                        motion
                            .iter()
                            .flat_map(|v| v.to_le_bytes())
                            .collect::<Vec<_>>(),
                    )
                    .unwrap();
                    fs::write(directory.join("validity.u32"), &validity).unwrap();
                    fs::write(directory.join("parameters.json"), serde_json::to_vec_pretty(&json!({"adapter":format!("{:?}",gpu.info),"translation":translation,"yaw":yaw,"orthographic":ortho,"currentJitter":metadata.jitter_pixels,"previousJitter":old_jitter,"validCount":valid_count,"maximumErrorPixels":error,"foreignPublicationRejected":true})).unwrap()).unwrap();
                }
            }
        }
    }
}
