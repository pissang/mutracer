use super::*;
use std::path::Path;
use wgpu::util::DeviceExt;

/// Replay a directory of consecutive frame folders containing the Web capture buffers.
#[test]
#[ignore = "requires frozen temporal inputs and a real GPU"]
fn frozen_offline_replay() {
    let dir = PathBuf::from(std::env::var_os("MUTRACER_TEMPORAL_REPLAY").unwrap());
    let output = PathBuf::from(std::env::var_os("MUTRACER_TEMPORAL_OUTPUT").unwrap());
    std::fs::create_dir_all(&output).unwrap();
    let engine =
        super::super::aov_tests::aov_engine(if std::env::var_os("MUTRACER_AOV_HWRT").is_some() {
            crate::api::Backend::Hardware
        } else {
            crate::api::Backend::Software
        });
    let weights = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../oidn/weights/rt_hdr_calb_cnrm_large.tza");
    let mut denoiser = TemporalDenoiser::new(
        &engine,
        Default::default(),
        TemporalSpatial::Oidn(Some(weights)),
    )
    .unwrap();
    let mut frames = std::fs::read_dir(&dir)
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .filter(|p| p.is_dir())
        .collect::<Vec<_>>();
    frames.sort();
    for folder in frames {
        let j: serde_json::Value =
            serde_json::from_slice(&std::fs::read(folder.join("meta.json")).unwrap()).unwrap();
        let index: u32 = folder
            .file_name()
            .unwrap()
            .to_str()
            .unwrap()
            .trim_start_matches("frame_")
            .parse()
            .unwrap();
        let size = [
            j["width"].as_u64().unwrap() as u32,
            j["height"].as_u64().unwrap() as u32,
        ];
        let mut camera = [0.; 20];
        for (dst, value) in camera
            .iter_mut()
            .zip(j["viewProjection"].as_array().unwrap())
        {
            *dst = value.as_f64().unwrap() as f32;
        }
        camera[16] = size[1] as f32 * j["projection"][5].as_f64().unwrap() as f32 * 0.5;
        camera[17] = j["apertureRadius"].as_f64().unwrap() as f32;
        camera[18] = j["focusDistance"].as_f64().unwrap() as f32;
        let revisions = serde_json::from_value(
            j.get("revisions")
                .cloned()
                .unwrap_or_else(|| serde_json::json!([])),
        )
        .unwrap();
        let display = DisplaySettings {
            tone_mapping_exposure: j["display"]["toneMappingExposure"].as_f64().unwrap_or(1.9)
                as f32,
            ..Default::default()
        };
        let guides = [
            "centerDepth",
            "centerNormal",
            "roughness",
            "albedo",
            "hdr",
            "motion",
            "id",
            "normal",
            "centerPosition",
        ]
        .map(|name| {
            let data = std::fs::read(folder.join(format!("{name}.bin"))).unwrap();
            assert_eq!(data.len(), (size[0] * size[1] * 16) as usize);
            engine
                .inner
                .gpu
                .device
                .create_buffer_init(&wgpu::util::BufferInitDescriptor {
                    label: Some(name),
                    contents: &data,
                    usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_SRC,
                })
        });
        denoiser
            .push_capture(
                index,
                Capture {
                    raw: false,
                    reflections: None,
                    check_camera: j["frameSequence"].is_number(),
                    size,
                    sample_tiles: None,
                    window: None,
                    samples: j["samples"].as_u64().unwrap() as u32,
                    camera,
                    display,
                    metadata: Metadata {
                        revisions,
                        scene_key: j["sceneRevision"].as_u64().unwrap_or(0),
                        lighting_key: j["lightingRevision"].as_u64().unwrap_or(0),
                        ..Default::default()
                    },
                    guides,
                },
            )
            .unwrap();
        while let Some(f) = denoiser.drain() {
            save(&output, f);
        }
    }
    while let Some(f) = denoiser.flush().unwrap() {
        save(&output, f);
    }
}
fn save(output: &Path, frame: OfflineFrame) {
    let image = frame.read_pixels(false).unwrap();
    if std::env::var("MUTRACER_TEMPORAL_DUMP")
        .ok()
        .and_then(|s| s.parse().ok())
        == Some(frame.index)
    {
        for (name, data) in [
            ("denoised", image.data.clone()),
            ("accumulated", frame.read_pixels(true).unwrap().data),
        ] {
            std::fs::write(
                output.join(format!("{name}.f32")),
                bytemuck::cast_slice(&data),
            )
            .unwrap();
        }
    }
    let mut rgb = Vec::with_capacity((image.width * image.height * 3) as usize);
    for p in image.data.chunks_exact(4) {
        for &v in &p[..3] {
            let s = if v <= 0.0031308 {
                12.92 * v
            } else {
                1.055 * v.powf(1. / 2.4) - 0.055
            };
            rgb.push((s.clamp(0., 1.) * 255.).round() as u8);
        }
    }
    let file = std::fs::File::create(output.join(format!("frame_{:04}.png", frame.index))).unwrap();
    let mut encoder = png::Encoder::new(file, image.width, image.height);
    encoder.set_color(png::ColorType::Rgb);
    encoder.set_depth(png::BitDepth::Eight);
    encoder
        .write_header()
        .unwrap()
        .write_image_data(&rgb)
        .unwrap();
}

#[test]
#[ignore = "requires exported sequence descriptors and a real GPU"]
fn render_offline_sequence() {
    use crate::api::{
        Backend, Camera, CausticSettings, ConvergeOptions, RenderSettings, RenderSize,
    };
    crate::logging::stderr();
    let dir = PathBuf::from(std::env::var_os("MUTRACER_TEMPORAL_SCENE").unwrap());
    let output = PathBuf::from(std::env::var_os("MUTRACER_TEMPORAL_OUTPUT").unwrap());
    std::fs::create_dir_all(&output).unwrap();
    let engine =
        super::super::aov_tests::aov_engine(if std::env::var_os("MUTRACER_AOV_HWRT").is_some() {
            Backend::Hardware
        } else {
            Backend::Software
        });
    let dining = dir.join("descriptor.bin").is_file();
    let control = std::env::var("MUTRACER_TEMPORAL_CONTROL").ok();
    let spp = control
        .as_deref()
        .and_then(|s| s.parse::<u32>().ok())
        .unwrap_or(32);
    let (width, height) = if std::env::var_os("MUTRACER_TEMPORAL_1080").is_some() {
        (1920, 1080)
    } else if dining || std::env::var_os("MUTRACER_TEMPORAL_720").is_some() {
        (1280, 720)
    } else {
        (640, 368)
    };
    let weights = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../oidn/weights/rt_hdr_calb_cnrm_large.tza");
    let mut denoiser = TemporalDenoiser::new(
        &engine,
        Default::default(),
        TemporalSpatial::Oidn(Some(weights.clone())),
    )
    .unwrap();
    let render = Render::new(
        &engine,
        RenderSettings {
            size: RenderSize::Fixed { width, height },
            max_samples: spp,
            aovs: TemporalDenoiser::AOVS,
            bounces: if dining { 10 } else { 6 },
            caustics: CausticSettings {
                light_tracing: dining,
                photon_mapping: dining,
                ..Default::default()
            },
            ..Default::default()
        },
    )
    .unwrap();
    engine
        .display()
        .set_settings(DisplaySettings {
            tone_mapping_exposure: if dining { 1.9 } else { 1. },
            ..Default::default()
        })
        .unwrap();
    if control.is_some() && spp == 32 {
        render
            .set_viewer_denoiser(Some(crate::api::DenoiserOptions {
                backend: crate::api::DENOISE_OIDN_WEBGPU,
                library: Some(weights.clone()),
                max_tile_size: 432,
                ..Default::default()
            }))
            .unwrap();
    }
    // Reuse the exact samples and guides on both sides of the dining highlight comparison.
    let mut highlight_control =
        if dining && std::env::var_os("MUTRACER_TEMPORAL_HIGHLIGHT").is_some() {
            Some(
                TemporalDenoiser::new(
                    &engine,
                    TemporalOptions {
                        stabilize_sparkle: false,
                        ..Default::default()
                    },
                    TemporalSpatial::Oidn(Some(weights)),
                )
                .unwrap(),
            )
        } else {
            None
        };
    let mut peak = 0;
    if dining {
        engine
            .set_scene(&std::fs::read(dir.join("descriptor.bin")).unwrap())
            .unwrap();
    }
    for i in if dining { 76..192 } else { 0..54 } {
        if std::env::var("MUTRACER_TEMPORAL_LIMIT")
            .ok()
            .and_then(|s| s.parse().ok())
            .is_some_and(|last: u32| i > last)
        {
            break;
        }
        if spp > 32 && !(18..44).contains(&i) {
            continue;
        }
        eprintln!("Rendering input frame {i}");
        if dining {
            let bytes = std::fs::read(dir.join(format!("frame_{i:04}.camera"))).unwrap();
            engine
                .set_camera(Some(Camera::from_bytes(&bytes).unwrap()))
                .unwrap();
        } else {
            let bytes = std::fs::read(dir.join(format!("frame_{i:04}.bin"))).unwrap();
            engine.set_scene(&bytes).unwrap();
        }
        engine.update().unwrap();
        let mut options = ConvergeOptions::new(spp);
        options.sample_sequence_offset = if spp == 32 {
            i * 32
        } else {
            (1 << 22) + i * 1024 + if spp == 256 { 1 << 22 } else { 0 }
        };
        if control.is_some() {
            render.converge(options).unwrap();
        } else {
            denoiser.converge(&render, options).unwrap();
        }
        if control.is_some() {
            std::fs::write(
                output.join(format!("frame_{i:04}.png")),
                engine.display().encode_png(&render).unwrap(),
            )
            .unwrap();
            if spp > 32 {
                let hdr = render.read_pixels(crate::api::PixelKind::Hdr).unwrap();
                std::fs::write(
                    output.join(format!("frame_{i:04}.f32")),
                    bytemuck::cast_slice(&hdr.data),
                )
                .unwrap();
            }
            if [1, 18, 24, 30].contains(&i) && spp == 32 {
                let motion = render.read_pixels(crate::api::PixelKind::Motion).unwrap();
                std::fs::write(
                    output.join(format!("motion_{i:04}.f32")),
                    bytemuck::cast_slice(&motion.data),
                )
                .unwrap();
            }
            continue;
        }
        if let Some(control) = &mut highlight_control {
            if (130..=169).contains(&i) {
                control.push(i, &render).unwrap();
                while let Some(frame) = control.drain() {
                    if frame.index == 150 {
                        let path = output.join("sparkle-disabled");
                        std::fs::create_dir_all(&path).unwrap();
                        save(&path, frame);
                    }
                }
            }
        }
        denoiser.push(i, &render).unwrap();
        #[cfg(target_os = "macos")]
        {
            use objc2_metal::MTLDevice;
            let device =
                unsafe { engine.inner.gpu.device.as_hal::<wgpu::hal::api::Metal>() }.unwrap();
            peak = peak.max(device.raw_device().currentAllocatedSize());
        }
        while let Some(f) = denoiser.drain() {
            save(&output, f);
        }
    }
    println!("Metal peak sampled after push: {peak} bytes at {width}x{height}");
    while let Some(f) = denoiser.flush().unwrap() {
        save(&output, f);
    }
}

#[cfg(target_os = "macos")]
fn execution_fixture() -> (Engine, Render) {
    use crate::api::{Backend, RenderSettings, RenderSize};
    let engine = super::super::aov_tests::aov_engine(Backend::Hardware);
    engine.set_scene(&super::super::tests::lit_scene()).unwrap();
    engine.update().unwrap();
    let render = Render::new(
        &engine,
        RenderSettings {
            size: RenderSize::Fixed {
                width: 32,
                height: 24,
            },
            max_samples: 2,
            aovs: TemporalDenoiser::AOVS,
            ..Default::default()
        },
    )
    .unwrap();
    (engine, render)
}

#[cfg(target_os = "macos")]
#[test]
#[ignore = "requires a real Metal GPU"]
fn converge_rejects_failed_auxiliary_submissions() {
    use crate::api::{ConvergeOptions, DENOISE_OIDN_WEBGPU, DenoiserOptions};
    for stage in [
        "surface AOV",
        "display capture",
        "converge denoising",
        "display readback",
    ] {
        let (engine, render) = execution_fixture();
        if stage == "converge denoising" {
            render
                .set_viewer_denoiser(Some(DenoiserOptions {
                    backend: DENOISE_OIDN_WEBGPU,
                    ..Default::default()
                }))
                .unwrap();
        }
        engine
            .inner
            .gpu
            .completion_test
            .lock()
            .unwrap()
            .failed_stage = Some(stage);
        let result = render
            .converge(ConvergeOptions::new(2))
            .and_then(|_| engine.display().encode_png(&render));
        let error = result.unwrap_err();
        assert_eq!(error.status, crate::Status::ContextFailed, "{error}");
        assert!(error.to_string().contains(stage), "{error}");
        if stage != "display readback" {
            assert!(!render.converged());
            assert!(render.read_pixels(crate::api::PixelKind::Denoised).is_err());
        }
    }
}

#[cfg(target_os = "macos")]
#[test]
#[ignore = "requires a real Metal GPU"]
fn cached_temporal_frames_survive_rejected_inputs_and_exclude_failed_outputs() {
    use crate::api::ConvergeOptions;
    let (engine, render) = execution_fixture();
    let shot = || {
        TemporalDenoiser::new(
            &engine,
            TemporalOptions {
                history_radius: HistoryRadius::Fixed(2),
                post_radius: 1,
                ..Default::default()
            },
            TemporalSpatial::None,
        )
        .unwrap()
    };
    let (mut reference, mut history, mut damaged, mut tail) = (shot(), shot(), shot(), shot());
    for i in 0..3 {
        let mut options = ConvergeOptions::new(2);
        options.sample_sequence_offset = i * 2;
        render.converge(options).unwrap();
        for denoiser in [&mut reference, &mut history, &mut damaged, &mut tail] {
            denoiser.push(i, &render).unwrap();
        }
    }
    let fail = |stage| {
        engine
            .inner
            .gpu
            .completion_test
            .lock()
            .unwrap()
            .failed_stage = Some(stage)
    };
    fail("temporal input capture");
    assert!(
        history
            .push(3, &render)
            .unwrap_err()
            .to_string()
            .contains("temporal input capture")
    );
    fail("temporal window");
    assert!(
        damaged
            .push(3, &render)
            .unwrap_err()
            .to_string()
            .contains("temporal window")
    );
    assert!(damaged.drain().is_none());
    assert!(damaged.flush().is_err());
    fail("temporal flush");
    assert!(tail.flush().is_err());
    assert!(tail.drain().is_none());

    fail("surface AOV");
    assert!(render.converge(ConvergeOptions::new(2)).is_err());
    assert!(history.push(3, &render).is_err());
    for i in 0..3 {
        let a = reference.flush().unwrap().unwrap();
        let b = history.flush().unwrap().unwrap();
        assert_eq!((a.index, b.index), (i, i));
        for accumulated in [true, false] {
            let bits = |f: &OfflineFrame| {
                f.read_pixels(accumulated)
                    .unwrap()
                    .data
                    .into_iter()
                    .map(f32::to_bits)
                    .collect::<Vec<_>>()
            };
            assert_eq!(bits(&a), bits(&b));
        }
    }
    assert!(history.flush().unwrap().is_none());
}

#[cfg(target_os = "macos")]
#[test]
#[ignore = "requires a real Metal GPU"]
fn metal_hangs_replay_once_without_changing_temporal_output() {
    use crate::api::{Camera, PixelKind};
    let sequence = |inject| {
        let (engine, render) = execution_fixture();
        let mut shot = TemporalDenoiser::new(
            &engine,
            TemporalOptions {
                history_radius: HistoryRadius::Fixed(2),
                post_radius: 1,
                ..Default::default()
            },
            TemporalSpatial::None,
        )
        .unwrap();
        let mut images = Vec::new();
        let mut output = Vec::new();
        for i in 0..6 {
            let mut camera = Camera::default();
            camera.world_matrix[12] = i as f32 * 0.03;
            camera.world_matrix[14] = 4.;
            let mut options = ConvergeOptions::new(14);
            options.camera = Some(camera);
            options.sample_sequence_offset = i * 14;
            options.samples_per_batch = 4;
            let hook = engine.inner.gpu.completion_test.clone();
            let progress = Arc::new(std::sync::Mutex::new(Vec::new()));
            let events = progress.clone();
            options.on_progress = Some(Box::new(move |p| {
                events.lock().unwrap().push(p.samples);
                if inject && p.samples == 4 && i > 0 {
                    let stage = if i % 2 == 0 {
                        "sampling"
                    } else {
                        "surface AOV"
                    };
                    hook.lock().unwrap().hangs.push_back(stage);
                }
            }));
            shot.converge(&render, options).unwrap();
            assert_eq!(*progress.lock().unwrap(), [4, 8, 12, 14]);
            let hook = engine.inner.gpu.completion_test.lock().unwrap();
            assert!(hook.hangs.is_empty());
            drop(hook);
            for kind in [PixelKind::Hdr, PixelKind::Motion, PixelKind::Roughness] {
                images.push(render.read_pixels(kind).unwrap().data);
            }
            shot.push(i, &render).unwrap();
            while let Some(frame) = shot.drain() {
                output.push(frame);
            }
        }
        while let Some(frame) = shot.flush().unwrap() {
            output.push(frame);
        }
        assert_eq!(output.len(), 6);
        for (i, frame) in output.into_iter().enumerate() {
            assert_eq!(frame.index, i as u32);
            images.push(frame.read_pixels(false).unwrap().data);
        }
        images
    };
    for (actual, expected) in sequence(true).iter().zip(sequence(false)) {
        assert_eq!(
            bytemuck::cast_slice::<_, u8>(actual),
            bytemuck::cast_slice::<_, u8>(&expected)
        );
    }
}

#[cfg(target_os = "macos")]
#[test]
#[ignore = "requires a real Metal GPU"]
fn repeated_metal_hangs_fail_without_publishing() {
    // A verified sampling replay rearms the shared allowance once.
    // The next AOV failure may recover. A failed AOV replay must not.
    for first in ["sampling", "sample upload"] {
        let (engine, render) = execution_fixture();
        let hook = &engine.inner.gpu.completion_test;
        hook.lock().unwrap().hangs = [first, "surface AOV"].into();
        assert_eq!(render.converge(ConvergeOptions::new(2)).unwrap().samples, 2);
        assert!(hook.lock().unwrap().hangs.is_empty());
    }
    for stages in [
        &["surface AOV"; 2][..],
        &["sampling"; 2],
        &["sampling", "surface AOV", "surface AOV"],
        &["sample upload", "surface AOV", "surface AOV"],
    ] {
        let (engine, render) = execution_fixture();
        let hook = &engine.inner.gpu.completion_test;
        hook.lock().unwrap().hangs = stages.iter().copied().collect();
        let error = render.converge(ConvergeOptions::new(2)).unwrap_err();
        assert_eq!(error.status, Status::ContextFailed);
        assert!(error.message.contains("controlled Metal hang"));
        assert!(hook.lock().unwrap().hangs.is_empty());
        assert_eq!(render.samples(), 0);
        assert!(!render.converged());
        assert!(render.read_pixels(crate::api::PixelKind::Hdr).is_err());
    }
}

/// Use the same moving footprint and packed guide inputs as exerciseForwardMotionSeed on Web.
#[test]
#[ignore = "requires a hardware ray-query GPU"]
fn window_guides_match_web_packed_guides() {
    let engine = super::super::aov_tests::aov_engine(crate::api::Backend::Hardware);
    let gpu = engine.inner.gpu.clone();
    let size = [16, 8];
    let options = TemporalOptions {
        history_radius: HistoryRadius::Fixed(8),
        post_radius: 0,
        stabilize_sparkle: false,
        ..Default::default()
    };
    let plan = options.plan(size, 0, &gpu.device.limits()).unwrap();
    let passes = Passes::new(
        gpu.clone(),
        Storage::default(),
        size,
        plan,
        0,
        0,
        false,
        true,
        false,
        false,
        0,
        false,
        false,
    )
    .unwrap();
    let mut camera = [0.; 20];
    for i in [0, 5, 10, 15, 18] {
        camera[i] = 1.;
    }
    camera[16] = 4.;
    for (frame, start, brightness) in [(0, 4, 1.), (1, 7, 3.)] {
        let data: [Vec<[f32; 4]>; 9] = std::array::from_fn(|kind| {
            (0..128)
                .map(|i| {
                    let inside = (start..start + 2).contains(&(i % 16));
                    let grey = if inside { brightness / 4. } else { 0. };
                    match kind {
                        0 => [1., 0., 0., 1.],
                        1 => [0., 0., 1., 1.],
                        2 => [0.5, 0., 0., 1.],
                        3 if i < 16 => [1.; 4],
                        3 => [grey, grey, grey, if frame == 0 { 0.5 } else { 1. }],
                        4 => [brightness, brightness, brightness, 1.],
                        5 if inside => [-3., 0., 1., 3.],
                        5 => [0.; 4],
                        6 => [
                            f32::from_bits(if inside { 1 } else { 9 }),
                            0.,
                            f32::from_bits(1),
                            0.,
                        ],
                        7 if inside => [0.5, 0.5, 0.5 + grey / 2., 1.],
                        7 => [0.; 4],
                        _ => [0., 0., 0., 1.],
                    }
                })
                .collect()
        });
        let resources = data.map(|values| {
            Resource::Buffer(
                gpu.device
                    .create_buffer_init(&wgpu::util::BufferInitDescriptor {
                        label: Some("Window guide parity input"),
                        contents: bytemuck::cast_slice(&values),
                        usage: wgpu::BufferUsages::STORAGE,
                    }),
            )
        });
        passes.capture(frame, &resources, &camera, &[], false);
    }
    passes.clear("rejects", 0, 64);
    passes.window(0, 0, 0, true, false);
    passes.window(0, 1, 1, true, false);
    passes.window(0, 0, 2, true, false);
    let output = ["Color", "Albedo", "Normal"].map(|name| passes.alloc(name, passes.bytes));
    passes.pack(0, 2, &passes["window"], &output);
    let albedo = passes.read::<[f32; 4]>(&output[1]).unwrap()[4 * 16 + 4];
    let normal = passes.read::<[f32; 4]>(&output[2]).unwrap()[4 * 16 + 4];
    let expected = (1. + 3. * 8. / 9.) / (1. + 8. / 9.) / 2.;
    // Guides are stored as 8-bit unorm, like the Web renderer's guide targets.
    let tolerance = 4. / 255.;
    assert!(albedo[..3].iter().all(|c| (c - expected).abs() < tolerance));
    assert_eq!(albedo[3], 1.);
    assert!(normal[..2].iter().all(|c| c.abs() < tolerance));
    assert!((normal[2] - expected).abs() < tolerance);
    assert_eq!(normal[3], 2.);
    println!(
        "Packed guide parity: {}",
        serde_json::json!({ "albedo": albedo, "normal": normal })
    );
    passes.window(0, 0, 0, true, false);
    passes.window(0, 1, 1, true, true);
    passes.window(0, 0, 2, true, false);
    let checked = passes.read::<[f32; 4]>(&passes["sum"]).unwrap();
    assert_eq!(checked[4 * 16 + 4][3], 1., "lighting step accepted a tap");
}

/// Center-only supplements raise the current frame's center weight by their
/// count relative to the base count. History and its weights stay base-only.
#[test]
#[ignore = "requires a hardware ray-query GPU"]
fn supplement_samples_join_only_their_own_center() {
    let engine = super::super::aov_tests::aov_engine(crate::api::Backend::Hardware);
    let gpu = engine.inner.gpu.clone();
    let size = [16, 8];
    let pixels = 128;
    let options = TemporalOptions {
        history_radius: HistoryRadius::Fixed(1),
        post_radius: 0,
        stabilize_sparkle: false,
        ..Default::default()
    };
    let plan = options.plan(size, 0, &gpu.device.limits()).unwrap();
    let passes = Passes::new(
        gpu.clone(),
        Storage::default(),
        size,
        plan,
        0,
        0,
        false,
        false,
        false,
        false,
        0,
        true,
        false,
    )
    .unwrap();
    let mut camera = [0.; 20];
    for i in [0, 5, 10, 15, 18] {
        camera[i] = 1.;
    }
    camera[16] = 4.;
    let buffer = |values: &[[f32; 4]]| {
        gpu.device
            .create_buffer_init(&wgpu::util::BufferInitDescriptor {
                label: Some("Supplement test input"),
                contents: bytemuck::cast_slice(values),
                usage: wgpu::BufferUsages::STORAGE,
            })
    };
    // A static surface whose base radiance is 1, 2 and 1 in three frames.
    for (frame, brightness) in [(0, 1.), (1, 2.), (2, 1.)] {
        let data: [Vec<[f32; 4]>; 9] = std::array::from_fn(|kind| {
            vec![
                match kind {
                    0 => [1., 0., 0., 1.],
                    1 => [0., 0., 1., 1.],
                    2 => [0.5, 0., 0., 1.],
                    3 => [0.5, 0.5, 0.5, 1.],
                    4 => [brightness, brightness, brightness, 1.],
                    5 => [0., 0., 1., 3.],
                    6 => [f32::from_bits(1), 0., f32::from_bits(1), 0.],
                    7 => [0.5, 0.5, 1., 1.],
                    _ => [0., 0., 0., 1.],
                };
                pixels
            ]
        });
        passes.capture(
            frame,
            &data.map(|values| Resource::Buffer(buffer(&values))),
            &camera,
            &[],
            false,
        );
    }
    // The past half of frame 2 sees one neighbor at weight 1/2. Mirrored, the
    // pixel reaches two frames, so a goal of three frames at 3 spp needs 3 more.
    passes.window(2, 2, 0, true, false);
    passes.window(2, 1, 1, true, false);
    let (list, info) = passes
        .supplement_need(2, 3, 16, 3., 2., 0, None, false, true)
        .unwrap();
    let info = info.unwrap();
    assert_eq!(list.len(), pixels);
    assert!(list.iter().all(|packed| packed >> 24 == 3));
    assert_eq!(info[..4], [1.5, 1.5, 0., 3.]);
    // Held counts follow the static motion: the next frame keeps floor(0.7 · 3)
    // samples on each surface although its own support meets a goal of one.
    passes
        .supplement_need(2, 3, 16, 3., 2., 0, Some((0.7, false)), false, false)
        .unwrap();
    let (held, _) = passes
        .supplement_need(1, 3, 16, 1., 2., 0, Some((0.7, true)), false, false)
        .unwrap();
    assert_eq!(held.len(), pixels);
    assert!(held.iter().all(|packed| packed >> 24 == 2));
    let (fresh, _) = passes
        .supplement_need(1, 3, 16, 1., 2., 0, Some((0.7, false)), false, false)
        .unwrap();
    assert!(fresh.is_empty());
    // The sparse estimate visits even pixels only. Every pixel still finds a
    // visited neighbor and requests the same samples.
    passes.window_estimate(2, 2, 0, false, true);
    passes.window_estimate(2, 1, 1, false, true);
    let (sparse, _) = passes
        .supplement_need(2, 3, 16, 3., 2., 0, None, true, false)
        .unwrap();
    assert_eq!(sparse.len(), pixels);
    assert!(sparse.iter().all(|packed| packed >> 24 == 3));
    // Uniform support has no edge, so a feather changes nothing.
    let (feathered, _) = passes
        .supplement_need(2, 3, 16, 3., 2., 2 << 16, None, false, false)
        .unwrap();
    assert_eq!(feathered.len(), pixels);
    assert!(feathered.iter().all(|packed| packed >> 24 == 3));
    // Six supplemental samples with mean 4 at one pixel of frame 1 (base 3 spp).
    let [x, y] = [5u32, 3u32];
    let mut colors = vec![[0.; 4]; pixels];
    let mut counts = vec![[0.; 4]; pixels];
    let source = ((size[1] - 1 - y) * size[0] + x) as usize;
    colors[source] = [24., 24., 24., 6.];
    counts[source] = [0., 0., 0., 6.];
    let raw = [buffer(&colors), buffer(&counts), buffer(&counts)];
    let entries = passes.supplement_gather(&[x | y << 12 | 6 << 24], 3, &raw, None);
    let window = |i: u32, neighbors: &[u32], supplement: bool| {
        passes.clear("rejects", 0, 64);
        passes.window(i, i, 0, true, false);
        for &j in neighbors {
            passes.window(i, j, 1, true, false);
        }
        if supplement {
            passes.supplement_blend(&entries, 1);
        }
        passes.window(i, i, 2, true, false);
        passes.read::<[f32; 4]>(&passes["window"]).unwrap()
    };
    let center = window(1, &[0, 2], true);
    let at = (y * size[0] + x) as usize;
    // (2 + ½ + ½ + 2·4) / (1 + ½ + ½ + 2): the supplement weighs 6/3.
    assert!((center[at][0] - 2.75).abs() < 1e-5, "{:?}", center[at]);
    assert!((center[0][0] - 1.5).abs() < 1e-5, "{:?}", center[0]);
    // Frame 0 still reuses frame 1's base radiance at its base weight.
    let neighbor = window(0, &[1], false);
    assert!(
        (neighbor[at][0] - 4. / 3.).abs() < 1e-5,
        "{:?}",
        neighbor[at]
    );
}

#[test]
#[ignore = "requires real GPU"]
fn reflection_window_accumulates_a_translating_highlight_in_both_directions() {
    let engine =
        super::super::aov_tests::aov_engine(if std::env::var_os("MUTRACER_AOV_HWRT").is_some() {
            crate::api::Backend::Hardware
        } else {
            crate::api::Backend::Software
        });
    let gpu = engine.inner.gpu.clone();
    let size = [16, 8];
    let pixels = 128;
    let options = TemporalOptions {
        history_radius: HistoryRadius::Fixed(1),
        post_radius: 0,
        stabilize_sparkle: false,
        reflection_motion: true,
        ..Default::default()
    };
    let plan = options.plan(size, 0, &gpu.device.limits()).unwrap();
    let passes = Passes::new(
        gpu.clone(),
        Storage::default(),
        size,
        plan,
        0,
        0,
        false,
        false,
        true,
        false,
        0,
        false,
        false,
    )
    .unwrap();
    let mut camera = [0.; 20];
    for i in [0, 5, 10, 15, 18] {
        camera[i] = 1.;
    }
    camera[16] = 4.;
    let buffer = |values: &[[f32; 4]]| {
        gpu.device
            .create_buffer_init(&wgpu::util::BufferInitDescriptor {
                label: Some("Synthetic reflection window input"),
                contents: bytemuck::cast_slice(values),
                usage: wgpu::BufferUsages::STORAGE,
            })
    };
    for (frame, at, intensity) in [(0, 8, 3.), (1, 6, 1.)] {
        let color: Vec<_> = (0..pixels)
            .map(|i| {
                let highlight = if [1, 2, 3].contains(&(i / 16)) {
                    10
                } else {
                    at
                };
                let v = if i % 16 == highlight { intensity } else { 0. };
                [v, v, v, 1.]
            })
            .collect();
        let mut records = vec![[0.; 4]; pixels * 6];
        for (i, entry) in records[4 * pixels..].chunks_exact_mut(2).enumerate() {
            entry[0] = [
                f32::from_bits(1),
                f32::from_bits(2),
                6.,
                f32::from_bits(0x3c000000),
            ];
            // Center capture is bottom-first. The dielectric and one metal
            // row have invalid optical motion. Another has valid zero motion.
            entry[1] = if frame == 0 || [5, 6].contains(&(i / 16)) {
                [1e20; 4]
            } else if i / 16 == 4 {
                [0.; 4]
            } else {
                [2., 0., 2., 0.]
            };
        }
        let guides = [
            vec![[1., 0., 0., 1.]; pixels],
            vec![[0., 0., 1., 1.]; pixels],
            (0..pixels)
                .map(|i| [0., if i / 16 == 1 { 0. } else { 1. }, 0., 1.])
                .collect(),
            vec![[1.; 4]; pixels],
            color.clone(),
            vec![[0., 0., 1., 3.]; pixels],
            vec![[f32::from_bits(1), 0., 0., 0.]; pixels],
            vec![[0.5, 0.5, 1., 1.]; pixels],
            vec![[0., 0., 0., 1.]; pixels],
        ]
        .map(|values| Resource::Buffer(buffer(&values)));
        passes.capture(frame, &guides, &camera, &[], false);
        let reflected: Vec<_> = color.chunks_exact(16).rev().flatten().copied().collect();
        passes.capture_reflections(
            frame,
            1,
            buffer(&reflected),
            buffer(&records),
            &guides[3],
            &guides[4],
        );
        if frame == 1 {
            assert!(!passes.camera_cut(frame, &guides[8]).unwrap());
        }
    }
    for (frame, at, expected, current) in [(0, 8, 7. / 3., 3.), (1, 6, 5. / 3., 1.)] {
        passes.window(frame, frame, 0, true, false);
        passes.window(frame, 1 - frame, 1, true, false);
        passes.window(frame, frame, 2, true, false);
        let result = passes.read::<[f32; 4]>(&passes["window"]).unwrap();
        for (index, expected) in [
            (4 * 16 + at, expected),
            (3 * 16 + 10, expected),
            (2 * 16 + 10, current),
            (16 + 10, expected),
        ] {
            let pixel = result[index];
            assert!(
                pixel[..3].iter().all(|v| (v - expected).abs() < 1e-6),
                "frame {frame}, pixel {index}: expected {expected}, got {pixel:?}"
            );
            assert_eq!(pixel[3], 1.);
        }
    }
}

/// A rough metal surface window with a mirror reflection lobe whose virtual
/// image moves two pixels per frame while the surface is static. With
/// `garbage`, every history slot and window buffer first holds stale values.
fn curved_mirror_window(
    gpu: &crate::GpuDevice,
    reflection_motion: bool,
    curvature: f32,
    garbage: bool,
) -> [Vec<[f32; 4]>; 2] {
    let size = [16, 8];
    let pixels = 128;
    let buffer = |values: &[[f32; 4]]| {
        gpu.device
            .create_buffer_init(&wgpu::util::BufferInitDescriptor {
                label: Some("Synthetic curved reflection input"),
                contents: bytemuck::cast_slice(values),
                usage: wgpu::BufferUsages::STORAGE,
            })
    };
    let options = TemporalOptions {
        history_radius: HistoryRadius::Fixed(1),
        post_radius: 0,
        stabilize_sparkle: false,
        reflection_motion,
        ..Default::default()
    };
    let plan = options.plan(size, 0, &gpu.device.limits()).unwrap();
    let passes = Passes::new(
        gpu.clone(),
        Storage::default(),
        size,
        plan,
        0,
        0,
        false,
        false,
        reflection_motion,
        false,
        0,
        false,
        false,
    )
    .unwrap();
    let mut camera = [0.; 20];
    for i in [0, 5, 10, 15, 18] {
        camera[i] = 1.;
    }
    // Four pixels per world unit, so the curvature is in inverse world units.
    camera[16] = 4.;
    let normals: Vec<_> = (0..pixels)
        .map(|i| {
            let angle = (curvature * ((i % 16) as f32 - 8.) / 4.).clamp(-1.5, 1.5);
            [angle.sin(), 0., angle.cos(), 1.]
        })
        .collect();
    let capture = |frame: u32, at: usize, stale: bool| {
        let value = |i: usize| match (stale, i % 16 == at) {
            (true, _) => f32::NAN,
            (false, true) => 3.,
            (false, false) => 0.5,
        };
        let color: Vec<_> = (0..pixels)
            .map(|i| {
                let v = value(i);
                [v, v, v, 1.]
            })
            .collect();
        let mut records = vec![[0.; 4]; pixels * 6];
        for entry in records[4 * pixels..].chunks_exact_mut(2) {
            entry[0] = [
                f32::from_bits(1),
                f32::from_bits(2),
                if stale { 0.5 } else { 6. },
                f32::from_bits(0x3c000000),
            ];
            entry[1] = if frame == 0 && !stale {
                [1e20; 4]
            } else {
                [2., 0., 2., 0.]
            };
        }
        let guides = [
            vec![[1., 0., 0., 1.]; pixels],
            normals.clone(),
            vec![[0.3, 1., 0., 1.]; pixels],
            vec![[1.; 4]; pixels],
            color.clone(),
            vec![[0., 0., 1., 3.]; pixels],
            vec![[f32::from_bits(1), 0., 0., 0.]; pixels],
            vec![[0.5, 0.5, 1., 1.]; pixels],
            vec![[0., 0., 0., 1.]; pixels],
        ]
        .map(|values| Resource::Buffer(buffer(&values)));
        passes.capture(frame, &guides, &camera, &[], false);
        if reflection_motion {
            let reflected: Vec<_> = color.chunks_exact(16).rev().flatten().copied().collect();
            passes.capture_reflections(
                frame,
                1,
                buffer(&reflected),
                buffer(&records),
                &guides[3],
                &guides[4],
            );
        }
    };
    if garbage {
        for frame in 0..plan.slots() {
            capture(frame, 0, true);
        }
        let stale = vec![[f32::NAN; 4]; pixels];
        for name in ["window", "sum"]
            .into_iter()
            .chain(reflection_motion.then_some("reflectedTotal"))
        {
            passes.write(name, 0, &stale);
        }
    }
    for (frame, at) in [(0, 8), (1, 6)] {
        capture(frame, at, false);
    }
    [0, 1].map(|frame| {
        passes.window(frame, frame, 0, true, false);
        passes.window(frame, 1 - frame, 1, true, false);
        passes.window(frame, frame, 2, true, false);
        passes.read::<[f32; 4]>(&passes["window"]).unwrap()
    })
}

fn gpu_test_engine() -> Engine {
    super::super::aov_tests::aov_engine(if std::env::var_os("MUTRACER_AOV_HWRT").is_some() {
        crate::api::Backend::Hardware
    } else {
        crate::api::Backend::Software
    })
}

#[test]
#[ignore = "requires a real GPU"]
fn display_parity_offline_oidn_preserves_flat_background() {
    use crate::api::{RenderSettings, RenderSize};
    use crate::layout::header::BACKGROUND_COLOR;
    let table: serde_json::Value = serde_json::from_str(include_str!(
        "../../../../../tests/fixtures/display-order.json"
    ))
    .unwrap();
    let sky: [f32; 4] =
        serde_json::from_value(table["temporalPresentation"]["opaqueBackground"].clone()).unwrap();
    let engine = gpu_test_engine();
    let mut scene = lighting_scene(1.);
    scene[4 * BACKGROUND_COLOR..4 * (BACKGROUND_COLOR + 4)]
        .copy_from_slice(bytemuck::bytes_of(&sky));
    engine.set_scene(&scene).unwrap();
    engine.update().unwrap();
    let render = Render::new(
        &engine,
        RenderSettings {
            size: RenderSize::Fixed {
                width: 64,
                height: 48,
            },
            max_samples: 8,
            aovs: TemporalDenoiser::AOVS,
            ..Default::default()
        },
    )
    .unwrap();
    // At zero exposure the geometry is black. Only background coverage can
    // contribute to a mixed pixel, independent of the spatial filter.
    engine
        .display()
        .set_settings(DisplaySettings {
            tone_mapping_exposure: 0.,
            ..Default::default()
        })
        .unwrap();
    let single = |strength, history_invalidation| {
        let options = TemporalRequest {
            strength: Some(strength),
            history_invalidation: Some(history_invalidation),
            ..Default::default()
        }
        .resolve_for(&engine)
        .unwrap();
        let mut filter =
            TemporalDenoiser::new(&engine, options, TemporalSpatial::Oidn(None)).unwrap();
        filter.converge(&render, ConvergeOptions::new(8)).unwrap();
        filter.push(0, &render).unwrap();
        let image = filter.flush().unwrap().unwrap().read_pixels(false).unwrap();
        for (actual, expected) in image.data[..3].iter().zip(sky) {
            assert!(
                (actual - expected).abs() < 0.005,
                "sky {actual} expected {expected}"
            );
        }
        image.data
    };
    // The fixture must exercise fractional coverage as well as pure sky.
    let regular = single(DEFAULT_TEMPORAL_STRENGTH, HistoryInvalidation::Auto);
    assert!(
        regular
            .chunks_exact(4)
            .any(|p| p[2] > 0.01 && p[2] < sky[2] - 0.01)
    );
    let manual = single(DEFAULT_TEMPORAL_STRENGTH, HistoryInvalidation::Manual);
    assert!(regular == manual, "manual cuts changed frame composition");
    let stable = single(0.75, HistoryInvalidation::Auto);
    let peak = regular
        .iter()
        .zip(stable)
        .map(|(a, b)| (a - b).abs())
        .fold(0f32, f32::max);
    assert!(peak < 0.01, "single-frame edge mismatch {peak}");
}

#[test]
#[ignore = "requires a real GPU"]
fn offline_post_preserves_scene_hdr_and_coverage() {
    let engine = gpu_test_engine();
    let mut filter =
        TemporalDenoiser::new(&engine, TemporalOptions::default(), TemporalSpatial::None).unwrap();
    let size = [8, 8];
    let color = [4.0_f32, 2., 0.2, 0.5];
    let guides = std::array::from_fn(|channel| {
        let pixel = if channel == 4 { color } else { [0.; 4] };
        engine
            .inner
            .gpu
            .device
            .create_buffer_init(&wgpu::util::BufferInitDescriptor {
                label: Some("Temporal HDR background"),
                contents: bytemuck::cast_slice(&[pixel; 64]),
                usage: wgpu::BufferUsages::STORAGE,
            })
    });
    let mut camera = [0.; 20];
    for i in [0, 5, 10, 15, 18] {
        camera[i] = 1.;
    }
    filter
        .push_capture(
            0,
            Capture {
                raw: false,
                reflections: None,
                check_camera: false,
                size,
                samples: 1,
                sample_tiles: None,
                window: None,
                camera,
                display: Default::default(),
                metadata: Metadata::default(),
                guides,
            },
        )
        .unwrap();
    assert!(filter.plan().unwrap().post_radius > 0);
    let frame = filter.flush().unwrap().unwrap();
    for accumulated in [true, false] {
        let image = frame.read_pixels(accumulated).unwrap();
        for (actual, expected) in image.data.iter().zip(color.iter().cycle()) {
            assert!((actual - expected).abs() < 0.01, "{actual} vs {expected}");
        }
    }
}

#[test]
#[ignore = "requires real GPU"]
fn reflection_window_falls_back_to_the_surface_window_on_curved_mirrors() {
    let engine = gpu_test_engine();
    let gpu = &engine.inner.gpu;
    let differs = |a: &[[f32; 4]], b: &[[f32; 4]]| {
        (7..=9).any(|x| (0..3).any(|c| (a[3 * 16 + x][c] - b[3 * 16 + x][c]).abs() > 1e-3))
    };
    // On a flat mirror the virtual image replaces the surface fallback.
    let flat = curved_mirror_window(gpu, true, 0., false);
    let surface = curved_mirror_window(gpu, false, 0., false);
    assert!(differs(&flat[1], &surface[1]));
    // With a three-per-unit curvature the planar landing would miss by more
    // than a pixel, so both frames use the default surface window.
    let curved = curved_mirror_window(gpu, true, 3., false);
    let surface = curved_mirror_window(gpu, false, 3., false);
    for frame in 0..2 {
        for x in 7..=9 {
            let (a, b) = (curved[frame][3 * 16 + x], surface[frame][3 * 16 + x]);
            assert!(
                (0..4).all(|c| (a[c] - b[c]).abs() < 1e-5),
                "frame {frame}, x {x}: reflection motion {a:?}, surface window {b:?}"
            );
        }
    }
}

#[test]
#[ignore = "requires real GPU"]
fn reflection_window_ignores_unwritten_history() {
    let engine = gpu_test_engine();
    let gpu = &engine.inner.gpu;
    for (reflection_motion, curvature) in [(true, 0.), (true, 3.), (false, 0.)] {
        let fresh = curved_mirror_window(gpu, reflection_motion, curvature, false);
        let stale = curved_mirror_window(gpu, reflection_motion, curvature, true);
        for frame in 0..2 {
            assert!(
                fresh[frame]
                    .iter()
                    .zip(&stale[frame])
                    .all(|(a, b)| a.iter().zip(b).all(|(a, b)| a.to_bits() == b.to_bits())),
                "reflection motion {reflection_motion}, curvature {curvature}, frame {frame}"
            );
        }
    }
}

#[test]
#[ignore = "requires a real hardware ray-query GPU"]
fn offline_sample_tiles_count_each_pixel_and_reset_for_uniform_convergence() {
    use crate::api::{Backend, ConvergeOptions, RenderSettings, RenderSize};

    let engine = super::super::aov_tests::aov_engine(Backend::Hardware);
    engine.set_scene(&super::super::tests::lit_scene()).unwrap();
    engine.update().unwrap();
    let (width, height) = (10, 6);
    let render = Render::new(
        &engine,
        RenderSettings {
            size: RenderSize::Fixed { width, height },
            max_samples: 3,
            ..Default::default()
        },
    )
    .unwrap();
    let counts = || {
        let ([_, _, normal], _, _) =
            crate::context::denoise_buffers(render.test_context_id().unwrap()).unwrap();
        let gpu = &engine.inner.gpu;
        let bytes = gpu
            .queue
            .read_buffer(&gpu.device, normal.slice(..))
            .unwrap();
        bytemuck::pod_collect_to_vec::<u8, f32>(&bytes)
            .chunks_exact(4)
            .map(|value| value[3] as u32)
            .collect::<Vec<_>>()
    };
    let tiles = [3, 4, 5, 6, 7, 8];
    let mut options = ConvergeOptions::new(3);
    options.sample_sequence_offset = 32;
    render
        .experimental_converge_tiles(options, tiles.to_vec())
        .unwrap();
    assert_eq!(render.backend().unwrap().0, Backend::Hardware);
    let expected = (0..height)
        .rev()
        .flat_map(|y| (0..width).map(move |x| tiles[(y / 4 * width.div_ceil(4) + x / 4) as usize]))
        .collect::<Vec<_>>();
    assert_eq!(counts(), expected);

    render.converge(ConvergeOptions::new(3)).unwrap();
    assert_eq!(counts(), vec![3; (width * height) as usize]);
}

#[test]
#[ignore = "requires a real hardware ray-query GPU"]
fn offline_window_rejects_unexplained_bright_history_behind_foreground() {
    use crate::api::Backend;
    let engine = super::super::aov_tests::aov_engine(Backend::Hardware);
    let gpu = &engine.inner.gpu;
    let options = TemporalOptions {
        history_radius: HistoryRadius::Fixed(1),
        post_radius: 0,
        stabilize_sparkle: false,
        ..Default::default()
    };
    let mut filter = TemporalDenoiser::new(&engine, options, TemporalSpatial::None).unwrap();
    let size = [11, 4];
    let mut camera = [0.; 20];
    for i in [0, 5, 10, 15, 18] {
        camera[i] = 1.;
    }
    for index in 0..2 {
        let guides = std::array::from_fn(|channel| {
            let pixels = (0..size[0] * size[1])
                .flat_map(|pixel| {
                    let x = pixel % size[0];
                    let foreground = index == 0 && matches!(x, 6 | 9);
                    let depth = if foreground { 0.5 } else { 1. };
                    let value = if index == 0 && x == 6 {
                        48.
                    } else if x == 1 || index == 0 && matches!(x, 3 | 5 | 8) {
                        24.
                    } else {
                        0.2
                    };
                    match channel {
                        0 => [depth, 0., 0., 1.],
                        1 => [0., 0., 1., 1.],
                        2 => [0.7, 0., 0., 1.],
                        3 => [0.3, 0.3, 0.3, 1.],
                        4 => [value, value, value, 1.],
                        5 => [0., 0., 1., 3.],
                        6 => [
                            f32::from_bits(1 + u32::from(foreground)),
                            0.,
                            f32::from_bits(1),
                            0.,
                        ],
                        _ => [0., 0., 1., 1.],
                    }
                })
                .collect::<Vec<f32>>();
            gpu.device
                .create_buffer_init(&wgpu::util::BufferInitDescriptor {
                    label: Some("Bright history at an occlusion edge"),
                    contents: bytemuck::cast_slice(&pixels),
                    usage: wgpu::BufferUsages::STORAGE,
                })
        });
        filter
            .push_capture(
                index,
                Capture {
                    raw: false,
                    reflections: None,
                    check_camera: false,
                    size,
                    samples: 3,
                    sample_tiles: None,
                    window: None,
                    camera,
                    display: Default::default(),
                    metadata: Metadata::default(),
                    guides,
                },
            )
            .unwrap();
    }
    assert_eq!(filter.drain().unwrap().index, 0);
    let frame = filter.flush().unwrap().unwrap();
    assert_eq!(frame.index, 1);
    let pixels = frame.read_pixels(true).unwrap().data;
    assert_eq!(pixels[1 * 4], 24.);
    assert!(
        pixels[3 * 4] > 5.,
        "Retain the bright tap away from the edge"
    );
    assert!((pixels[5 * 4] - 0.2).abs() < 0.001);
    assert!(
        pixels[8 * 4] > 5.,
        "Retain the bright tap next to a dim foreground"
    );
}

#[test]
fn emission_steps_distinguish_cuts_from_small_or_dim_changes() {
    let before = BTreeMap::from([(1, [0.5, 2., 0.8]), (2, [60., 46., 25.])]);
    let gradual = BTreeMap::from([(1, [0.4, 1.9, 0.7]), (2, [55., 43., 22.])]);
    let slide = BTreeMap::from([(1, [2., 1.2, 0.3]), (2, [60., 46., 25.])]);
    let off = BTreeMap::from([(2, [60., 46., 25.])]);
    assert!(!has_emission_step(&before, &gradual));
    assert!(has_emission_step(&before, &slide));
    assert!(has_emission_step(&before, &off));
    assert!(has_emission_step(&off, &before));
    assert!(!has_emission_step(
        &BTreeMap::new(),
        &BTreeMap::from([(1, [0.001, 0., 0.])])
    ));
}

fn lighting_scene(power: f32) -> Vec<u8> {
    use crate::layout::{header as h, light};
    let mut scene = super::super::tests::lit_scene();
    let offset = lighting::word(&scene, h::LIGHT_OFFSET) + light::INTENSITY;
    scene[offset * 4..offset * 4 + 4].copy_from_slice(&power.to_le_bytes());
    scene
}

#[test]
fn light_path_tracks_ramps_flashes_and_emission_fades() {
    let mut path = lighting::LightPath::default();
    for (i, power) in [1., 0.98, 0.96, 4., 0.96, 0.96].into_iter().enumerate() {
        let same = path.record(
            i as u32,
            0,
            &lighting_scene(power),
            i as u64,
            &Default::default(),
            false,
        );
        assert_eq!(same, i == 5);
    }
    assert!(path.weight(0, 1, false) < 1.);
    assert!(path.weight(0, 2, false) < path.weight(0, 1, false));
    assert!(path.weight(2, 0, false) > 0.);
    assert_eq!(path.weight(2, 4, false), 0.);
    assert_eq!(path.weight(2, 4, true), 0.);
    assert_eq!(path.weight(4, 5, false), 1.);
    assert!(!path.record(6, 1, &lighting_scene(0.96), 5, &Default::default(), false));
    assert_eq!(path.weight(5, 6, true), 0.);
    let mut path = lighting::LightPath::default();
    for (i, power) in [0., 0.5, 1.5, 2.5, 2.5, 0., 0.].into_iter().enumerate() {
        let mut emissions = BTreeMap::new();
        if power > 0. {
            emissions.insert(5, [power, power / 2., 0.]);
        }
        path.record(i as u32, 0, &lighting_scene(1.), 1, &emissions, true);
    }
    assert_eq!(path.weight(0, 2, false), 0.);
    assert!(path.weight(0, 2, true) > 0.);
    assert_eq!(path.weight(4, 6, true), 0.);
}

#[test]
fn stationary_intervals_exclude_motion_and_geometry_edits() {
    use crate::layout::{geometry, header as h, mesh};
    let mut surfaces = stability::Surfaces::default();
    let original = Arc::new(lighting_scene(1.));
    let first = surfaces.capture(original.clone());
    assert_eq!(first.len(), 2);
    assert_eq!(surfaces.capture(Arc::new(lighting_scene(2.))), first);
    let edit = |field: usize, value: u32| {
        let mut scene = original.as_ref().clone();
        scene[field * 4..field * 4 + 4].copy_from_slice(&value.to_le_bytes());
        Arc::new(scene)
    };
    let at = lighting::word(&original, h::MESH_OFFSET);
    let moved = edit(at + mesh::TRANSFORM + 12, 1f32.to_bits());
    assert_eq!(surfaces.capture(moved), first[1..]);
    assert_eq!(surfaces.capture(original.clone()), first[1..]);
    let stopped = surfaces.capture(original.clone());
    assert_ne!(stopped[0], first[0]);
    let geo = lighting::word(&original, h::GEOMETRY_OFFSET);
    let deformed = edit(
        lighting::word(&original, geo + geometry::POSITION),
        2f32.to_bits(),
    );
    assert!(surfaces.capture(deformed.clone()).is_empty());
    assert_ne!(surfaces.capture(deformed), stopped);
    assert!(surfaces.capture(edit(at + mesh::FLAGS, 1)).is_empty());
}

#[test]
fn stationary_batch_tracks_payloads_across_repacking() {
    use crate::layout::{batch, header as h};
    let scene = |padding: usize, x: f32, red: f32, count: u32| {
        let mut w = bytemuck::cast_slice::<u8, u32>(&lighting_scene(1.)).to_vec();
        let at = w.len() + padding;
        let transforms = at + 2 * batch::WORDS;
        w.resize(transforms, 0);
        w[h::BATCH_OFFSET] = at as u32;
        w[at + batch::WORDS + batch::COUNT] = u32::MAX;
        w[at + batch::COUNT] = count;
        if count > 0 {
            w[at + batch::TRANSFORMS] = transforms as u32;
            let mut matrix = glam::Mat4::IDENTITY.to_cols_array();
            matrix[12] = x;
            w.extend(matrix.map(f32::to_bits));
            w[at + batch::COLORS] = w.len() as u32;
            w.extend([red, 1., 1.].map(f32::to_bits));
        }
        w[h::LENGTH] = w.len() as u32;
        Arc::new(bytemuck::cast_slice(&w).to_vec())
    };
    let mut surfaces = stability::Surfaces::default();
    let first = surfaces.capture(scene(0, 0., 1., 1));
    assert_eq!(first.len(), 2);
    assert_eq!(surfaces.capture(scene(3, 0., 1., 1)), first);
    for edit in [
        scene(0, 1., 1., 1),
        scene(0, 1., 0., 1),
        scene(0, 1., 0., 0),
    ] {
        assert_eq!(surfaces.capture(edit.clone()), first[1..]);
        let settled = surfaces.capture(edit);
        assert_ne!(settled[0], first[0]);
        assert_eq!(settled[1], first[1]);
    }
}

#[test]
#[ignore = "requires a real GPU"]
fn offline_stability_uses_shared_schedule_and_isolates_flash() {
    use crate::api::{RenderSettings, RenderSize};
    let schedule: serde_json::Value = serde_json::from_str(include_str!(
        "../../../../../tests/fixtures/display-schedule.json"
    ))
    .unwrap();
    let case = &schedule["offlineStability"];
    let options: TemporalOptions = serde_json::from_value(case["options"].clone()).unwrap();
    let engine = gpu_test_engine();
    assert!(TemporalDenoiser::new(&engine, options, TemporalSpatial::None).is_err());
    let request = TemporalRequest::default().resolve(true).unwrap();
    let plain = TemporalDenoiser::new(&engine, request, TemporalSpatial::None).unwrap();
    assert_eq!(plain.options().stabilization_radius, 0);
    assert!(plain.options().reflection_motion);
    assert_eq!(plain.latency(), 19);
    let mut filter = TemporalDenoiser::new(&engine, options, TemporalSpatial::Oidn(None)).unwrap();
    let render = Render::new(
        &engine,
        RenderSettings {
            size: RenderSize::Fixed {
                width: 64,
                height: 48,
            },
            max_samples: 1,
            aovs: TemporalDenoiser::AOVS,
            ..Default::default()
        },
    )
    .unwrap();
    let push = |filter: &mut TemporalDenoiser, i: usize| {
        engine
            .set_scene(&lighting_scene(
                case["intensities"][i].as_f64().unwrap() as f32
            ))
            .unwrap();
        engine.update().unwrap();
        let mut samples = ConvergeOptions::new(1);
        samples.sample_sequence_offset = 400 + i as u32;
        filter.converge(&render, samples).unwrap();
        filter.push(i as u32, &render).unwrap();
    };
    let mut frames = Vec::new();
    let count = case["intensities"].as_array().unwrap().len();
    for i in 0..count {
        if case["cut"] == i {
            filter.cut();
        }
        push(&mut filter, i);
        while let Some(f) = filter.drain() {
            frames.push(f);
        }
        assert_eq!(
            frames.len(),
            case["afterPush"][i].as_u64().unwrap() as usize
        );
    }
    let before = frames.len();
    while let Some(f) = filter.flush().unwrap() {
        frames.push(f);
    }
    assert_eq!(
        frames.len() - before,
        case["tail"].as_u64().unwrap() as usize
    );
    assert_eq!(frames.len(), count);
    for (i, f) in frames.iter().enumerate() {
        assert_eq!(f.index, i as u32);
        let data = f.read_pixels(false).unwrap().data;
        assert!(data.iter().all(|x| x.is_finite()));
        assert!(data.chunks_exact(4).any(|p| p[0] > 0.));
    }
    for i in [case["flash"].as_u64().unwrap() as usize, 1] {
        push(&mut filter, i);
        let single = filter.flush().unwrap().unwrap();
        assert!(filter.flush().unwrap().is_none());
        assert_eq!(single.index, i as u32);
        let a = frames[i].read_pixels(false).unwrap().data;
        let b = single.read_pixels(false).unwrap().data;
        assert_eq!(
            a == b,
            case["flash"] == i,
            "flash must be isolated and ramp must borrow history"
        );
    }
    let mut filter = TemporalDenoiser::new(
        &engine,
        TemporalOptions {
            history_radius: HistoryRadius::Fixed(1),
            ..options
        },
        TemporalSpatial::Oidn(None),
    )
    .unwrap();
    let [base, tiny, jump]: [f32; 3] = serde_json::from_value(case["exposures"].clone()).unwrap();
    let mut pair = |start, second, cut| {
        for (i, exposure) in [start, second].into_iter().enumerate() {
            if i == 1 && cut {
                filter.cut();
            }
            engine
                .display()
                .set_settings(DisplaySettings {
                    tone_mapping_exposure: exposure,
                    ..Default::default()
                })
                .unwrap();
            push(&mut filter, i);
        }
        let first = filter
            .flush()
            .unwrap()
            .unwrap()
            .read_pixels(false)
            .unwrap()
            .data;
        let frame = filter.flush().unwrap().unwrap();
        assert!(filter.flush().unwrap().is_none());
        (
            frame.read_pixels(true).unwrap().data,
            frame.read_pixels(false).unwrap().data,
            first,
        )
    };
    let (fixed, dark, _) = pair(base, base, false);
    let (varied, bright, first) = pair(base, jump, false);
    let (cut, _, _) = pair(base, jump, true);
    assert!(
        first == pair(base, tiny, false).2,
        "future exposure leaked into post history"
    );
    assert!(
        bright == pair(jump, jump, false).1,
        "previous exposure changed stabilization"
    );
    let (_, gradual, _) = pair(base, tiny, false);
    let error = gradual
        .iter()
        .zip(&dark)
        .map(|(a, b)| (a - b).abs())
        .sum::<f32>()
        / dark.len() as f32;
    assert!(
        error > 0. && error < 0.0002,
        "tiny exposure change error {error}"
    );
    assert!(fixed == varied, "exposure reset HDR history");
    assert!(varied != cut, "cut retained HDR history");
    assert!(bright.iter().zip(dark).any(|(&a, b)| a > b));
}

#[test]
#[ignore = "requires a real GPU"]
fn offline_stability_rejects_moving_edges_and_revised_materials() {
    let engine = gpu_test_engine();
    for tracking in [false, true] {
        check_stationary_history(&engine, tracking);
    }
}

fn check_stationary_history(engine: &Engine, tracking: bool) {
    let gpu = engine.inner.gpu.clone();
    let size = [32, 8];
    let plan = TemporalOptions {
        history_radius: HistoryRadius::Fixed(0),
        post_radius: 1,
        stabilization_radius: 1,
        reflection_motion: tracking,
        ..Default::default()
    }
    .plan(size, 2, &gpu.device.limits())
    .unwrap();
    let p = Passes::new(
        gpu.clone(),
        Storage::default(),
        size,
        plan,
        2,
        2,
        false,
        false,
        tracking,
        true,
        0,
        false,
        false,
    )
    .unwrap();
    use crate::layout::ray_uniform as u;
    let mut trace = vec![0u8; u::SCENE_FEATURE_FLAGS + 4];
    trace[u::BACKGROUND_FLAGS] = 1;
    trace[u::BACKGROUND_COLOR + 12..u::BACKGROUND_COLOR + 16].copy_from_slice(&1f32.to_le_bytes());
    let mut frames = BTreeMap::new();
    let mut lights = lighting::LightPath::default();
    let mut meta = [0f32; 20];
    meta[..16].copy_from_slice(&glam::Mat4::IDENTITY.to_cols_array());
    for i in 0..3 {
        let moving = |x: u32| x == 4 + i * 4;
        let guides = std::array::from_fn(|kind| {
            let values = (0..256)
                .map(|j| {
                    let x = j % 32;
                    match kind {
                        0 => [1., 0., 0., 1.],
                        1 => [0., 0., 1., 1.],
                        5 => [0., 0., 1., 3.],
                        6 => [
                            f32::from_bits(moving(x) as u32),
                            0.,
                            f32::from_bits(u32::from(x == 18)),
                            0.,
                        ],
                        _ => [1.; 4],
                    }
                })
                .collect::<Vec<_>>();
            Resource::Buffer(
                gpu.device
                    .create_buffer_init(&wgpu::util::BufferInitDescriptor {
                        label: None,
                        contents: bytemuck::cast_slice(&values),
                        usage: wgpu::BufferUsages::STORAGE,
                    }),
            )
        });
        p.capture(i, &guides, &meta, &[[0, 1], [1, i]], false);
        if tracking {
            // The surface stays still. Only the mirror image moves at column 22.
            let mut records = vec![[0f32; 4]; 6 * 256];
            for (pixel, record) in records[4 * 256..].chunks_exact_mut(2).enumerate() {
                record[0] = [
                    f32::from_bits(1),
                    f32::from_bits(2),
                    6.,
                    f32::from_bits(0x3c000000),
                ];
                record[1][0] = if pixel % 32 == 22 { 2. } else { 0. };
            }
            let data = gpu
                .device
                .create_buffer_init(&wgpu::util::BufferInitDescriptor {
                    label: Some("Stationary mirror records"),
                    contents: bytemuck::cast_slice(&records),
                    usage: wgpu::BufferUsages::STORAGE,
                });
            p.capture_reflections(
                i,
                1,
                guides[4].buffer().clone(),
                data,
                &guides[3],
                &guides[4],
            );
        }
        let post = (0..256)
            .map(|j| {
                let rgb = if moving(j % 32) {
                    140f32
                } else if i == 1 {
                    100.
                } else {
                    110.
                };
                let coverage = if i == 1 && j < 32 { 0.5 } else { 1. };
                [rgb, rgb, rgb, coverage]
            })
            .collect::<Vec<_>>();
        p.write("postOutput", 0, &post);
        p.store_stability(i, &[[0, 1]]);
        lights.record(
            i,
            0,
            &lighting_scene(1. + i as f32 * 0.02),
            i.into(),
            &Default::default(),
            false,
        );
        frames.insert(
            i,
            State {
                camera: Some(
                    stability::Camera::new(glam::Mat4::IDENTITY, glam::Mat4::IDENTITY).unwrap(),
                ),
                intervals: vec![],
                frame: i,
                epoch: 0,
                continuous_motion: i > 0,
                post_distance: 0.,
                background: crate::display::Metadata::from_trace(&trace),
                lighting_revision: i.into(),
                samples: 1,
                base: 1,
                display: Default::default(),
                revisions: vec![],
                custom: None,
                accumulated: None,
                spatial: None,
                supplement: None,
            },
        );
    }
    let pixels = p
        .read::<[f32; 4]>(&p.stabilize(1, 3, &frames, &lights, false))
        .unwrap();
    let linear = |code: f32| ((code / 255. + 0.055) / 1.055).powf(2.4);
    let mask = p.read::<[f32; 4]>(&p["postOutput"]).unwrap();
    // Native display inputs are bottom-up. Moving or revised pixels keep the center coverage.
    let top = &mask[7 * 32..];
    assert_eq!(top[8][3], 0.5);
    assert_eq!(top[18][3], 0.5);
    assert!(top[25][3] > 0.5 && top[25][3] < 1.);
    for row in pixels[..7 * 32].chunks_exact(32) {
        assert!((row[8][0] - linear(140.)).abs() < 1e-6);
        for x in [6, 7, 9, 10, 18] {
            assert!((row[x][0] - linear(100.)).abs() < 1e-6);
        }
        if tracking {
            assert!((row[22][0] - linear(100.)).abs() < 1e-6);
        } else {
            assert!(row[22][0] > linear(101.));
        }
        assert!(row[25][0] > linear(101.) && row[25][0] < linear(110.));
    }
    eprintln!(
        "Stabilized ramp profile {:?}",
        pixels[..32].iter().map(|v| v[0]).collect::<Vec<_>>()
    );
}

#[cfg(target_os = "macos")]
#[test]
#[ignore = "requires a real Metal GPU"]
fn temporal_compute_replays_preserve_history_and_stop_after_one_retry() {
    let (engine, render) = execution_fixture();
    let hook = &engine.inner.gpu.completion_test;
    let shot = || {
        let weights = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../oidn/weights/rt_hdr_calb_cnrm_large.tza");
        TemporalDenoiser::new(
            &engine,
            TemporalOptions {
                history_radius: HistoryRadius::Fixed(2),
                post_radius: 1,
                stabilization_radius: 1,
                ..Default::default()
            },
            TemporalSpatial::Oidn(Some(weights)),
        )
        .unwrap()
    };
    let (mut reference, mut retry) = (shot(), shot());
    let compare = |a: OfflineFrame, b: OfflineFrame| {
        assert_eq!(a.index, b.index);
        for accumulated in [true, false] {
            let left = a.read_pixels(accumulated).unwrap().data;
            let right = b.read_pixels(accumulated).unwrap().data;
            assert_eq!(
                bytemuck::cast_slice::<_, u8>(&left),
                bytemuck::cast_slice::<_, u8>(&right)
            );
        }
    };
    // Include any shared uploads in the injected faults. All four
    // stages must succeed with their own inputs isolated.
    hook.lock().unwrap().discard_pending_writes = true;
    let stages = [
        "temporal accumulation",
        "temporal OIDN",
        "temporal post",
        "temporal stabilization",
    ];
    for i in 0..9 {
        let mut options = ConvergeOptions::new(2);
        options.sample_sequence_offset = 2 * i;
        let mut camera = crate::api::Camera::default();
        camera.world_matrix[12] = i as f32 * 0.03;
        camera.world_matrix[14] = 4.;
        options.camera = Some(camera);
        reference.converge(&render, options).unwrap();
        reference.push(i, &render).unwrap();
        if i >= 5 {
            hook.lock()
                .unwrap()
                .hangs
                .push_back(stages[(i - 5) as usize]);
        }
        retry.push(i, &render).unwrap();
        assert!(hook.lock().unwrap().hangs.is_empty());
        if let Some(frame) = reference.drain() {
            compare(frame, retry.drain().unwrap());
        }
        assert!(retry.drain().is_none());
    }
    let expected = reference.flush().unwrap().unwrap();
    hook.lock().unwrap().hangs = stages.into();
    compare(expected, retry.flush().unwrap().unwrap());
    assert!(hook.lock().unwrap().hangs.is_empty());
    hook.lock().unwrap().hangs = ["temporal OIDN"; 2].into();
    assert!(
        retry
            .flush()
            .err()
            .unwrap()
            .to_string()
            .contains("controlled Metal hang")
    );
    assert!(hook.lock().unwrap().hangs.is_empty());
    assert!(retry.drain().is_none());
    assert!(retry.flush().is_err());

    // Another producer's queued write is not owned by this stream.
    let gpu = &engine.inner.gpu;
    let other = gpu.device.create_buffer(&wgpu::BufferDescriptor {
        label: None,
        size: 4,
        usage: wgpu::BufferUsages::COPY_DST,
        mapped_at_creation: false,
    });
    gpu.queue.write_buffer(&other, 0, &[1; 4]);
    hook.lock()
        .unwrap()
        .hangs
        .push_back("temporal accumulation");
    assert!(reference.flush().is_err());
    assert!(hook.lock().unwrap().hangs.is_empty());
    assert!(reference.drain().is_none());
}

#[cfg(target_os = "macos")]
#[test]
#[ignore = "requires a real Metal GPU"]
fn builtin_sequence_pushes_fresh_inputs_and_flushes_subranges() {
    let (engine, render) = execution_fixture();
    let filter = || TemporalDenoiser::new(
        &engine,
        TemporalOptions {
            history_radius: HistoryRadius::Fixed(1),
            post_radius: 0,
            stabilize_sparkle: false,
            ..Default::default()
        },
        TemporalSpatial::None,
    ).unwrap();
    let mut settings = render.settings().unwrap();
    settings.aovs = 0;
    render.set_settings(settings).unwrap();
    let mut shot = filter().begin_at(&render, 17).unwrap();
    assert!(filter().begin(&render).is_err());
    assert!(shot.push().is_err());
    let mut indices = Vec::new();
    for i in 0..5 {
        if i == 2 { shot.reset(); }
        render.converge(ConvergeOptions::new(1 + i % 2)).unwrap();
        if let Some(frame) = shot.push().unwrap() { indices.push(frame.index); }
        assert!(shot.push().is_err());
    }
    assert!(!indices.is_empty());
    while let Some(frame) = shot.flush().unwrap() { indices.push(frame.index); }
    assert_eq!(indices, [17, 18, 19, 20, 21]);
    assert!(shot.push().is_err());
    let mut next = filter().begin(&render).unwrap();
    render.converge(ConvergeOptions::new(2)).unwrap();
    assert!(next.push().unwrap().is_none());
    assert_eq!(next.flush().unwrap().unwrap().index, 0);
    assert!(next.flush().unwrap().is_none());
    let mut bounded = filter().begin_bounded(&render, 9, 1).unwrap();
    render.converge(ConvergeOptions::new(1)).unwrap();
    assert!(bounded.push().unwrap().is_none());
    bounded.reset();
    render.converge(ConvergeOptions::new(1)).unwrap();
    assert!(
        bounded
            .push()
            .err()
            .unwrap()
            .to_string()
            .contains("frame count")
    );
    assert_eq!(bounded.flush().unwrap().unwrap().index, 9);
    assert!(bounded.flush().unwrap().is_none());
}

#[test]
fn bounded_storage_keeps_radii_and_promotes_keys_independently() {
    use plan::SpatialCost;
    let options = TemporalOptions {
        reflection_motion: true,
        stabilization_radius: 4,
        ..Default::default()
    };
    let plan = options.requested();
    let compact = |count| Storage::select(Some(Default::default()), count, plan, 256).unwrap();
    let limits = wgpu::Limits::default();
    let estimate = |storage, memory_budget| {
        TemporalOptions {
            memory_budget,
            ..options
        }
        .storage_plans([640, 360], 2, 2, SpatialCost::Oidn, &limits, Some(storage))
        .unwrap()[0]
    };
    let full = estimate(compact(None), None);
    for n in [1, 2, 7, 8, 9, 16, 17, 18, 32, 33, 34, 1000] {
        let layout = compact(Some(n));
        let p = estimate(layout, None);
        assert!(!p.is_reduced(options));
        assert_eq!(p.bytes < full.bytes, n < plan.slots());
        assert_eq!(estimate(layout, Some(p.bytes)), p);
        assert!(estimate(layout, Some(p.bytes - 1)).is_reduced(options));
        let wide = layout.widen(Storage::default());
        assert_eq!(wide.widen(layout), wide);
        let pixels = u64::from(n.min(plan.slots())) * 640 * 360;
        assert_eq!(estimate(wide, None).bytes - p.bytes, pixels * 12);
        assert_eq!(layout.migration_bytes(wide, p, [640, 360]), pixels * 20);
    }
}

#[cfg(target_os = "macos")]
#[test]
#[ignore = "requires a real Metal GPU"]
fn bounded_reflection_history_matches_full_width_across_promotion_and_wrap() {
    let (engine, render) = execution_fixture();
    let mut settings = render.settings().unwrap();
    settings.capture_reflections = true;
    settings.max_samples = 4;
    render.set_settings(settings).unwrap();
    let options = TemporalOptions {
        reflection_motion: true,
        stabilization_radius: 4,
        ..Default::default()
    };
    let new_filter =
        || TemporalDenoiser::new(&engine, options, TemporalSpatial::Oidn(None)).unwrap();
    assert!(new_filter().begin_bounded(&render, 0, 0).is_err());
    for count in [4, 36] {
        let mut wide = new_filter();
        let mut narrow = new_filter();
        narrow.frame_count = Some(count);
        let mut outputs = 0;
        let mut compare = |a: Option<OfflineFrame>, b: Option<OfflineFrame>| {
            assert_eq!(a.is_some(), b.is_some());
            let Some(a) = a else {
                return false;
            };
            let b = b.unwrap();
            assert_eq!(a.index, b.index);
            for channel in [true, false] {
                let lhs = a.read_pixels(channel).unwrap().data;
                let rhs = b.read_pixels(channel).unwrap().data;
                assert!(lhs == rhs, "frame {}, accumulated {channel}", a.index);
            }
            outputs += 1;
            true
        };
        for i in 0..count {
            let mut input = ConvergeOptions::new(4);
            input.sample_sequence_offset = i * 4;
            narrow.converge(&render, input).unwrap();
            for (filter, force_wide) in [(&mut wide, true), (&mut narrow, i >= count - 1)] {
                let mut frame = render.offline_capture(&engine, true, true, true).unwrap();
                if force_wide {
                    frame.metadata.bounds = None;
                }
                filter.push_capture(i, frame).unwrap();
                let p = filter.passes.as_ref().unwrap();
                assert_eq!(p.storage.ids == 0, force_wide);
                assert_eq!(p.storage.endpoints == 0, force_wide);
                assert!(!p.plan.is_reduced(options));
                if i == 0 {
                    eprintln!("frames={count} wide={force_wide} plan={:?}", p.plan);
                }
            }
            compare(wide.drain(), narrow.drain());
        }
        assert!(narrow.check_push().is_err());
        while compare(wide.flush().unwrap(), narrow.flush().unwrap()) {}
        assert_eq!(outputs, count);
        assert!(narrow.plan().is_none());
    }
}

#[test]
fn vector_blur_budgets_scratch_and_retains_motion_until_publication() {
    let size = [128, 64];
    let off = TemporalOptions::default();
    let mut on = TemporalOptions {
        motion_blur: MotionBlur {
            shutter_angle: 120.,
        },
        ..off
    };
    let estimate = |o: TemporalOptions| o.estimate(size, 1).unwrap();
    let cost = 128 * 64 * 32 + 32;
    assert_eq!(estimate(on).bytes, estimate(off).bytes + cost);
    assert_eq!(estimate(on).latency(), estimate(off).latency());
    on.stabilization_radius = 16;
    assert_eq!(estimate(on).slots(), 36);
    let minimum = estimate(TemporalOptions {
        history_radius: HistoryRadius::Fixed(1),
        post_radius: 0,
        stabilize_sparkle: false,
        ..off
    })
    .bytes;
    on.memory_budget = Some(minimum + cost);
    assert_eq!(estimate(on).motion_blur.shutter_angle, 120.);
    assert_eq!(estimate(on).bytes, minimum + cost);
    on.memory_budget = Some(minimum + cost - 1);
    assert!(on.estimate(size, 1).is_err());
    for angle in [f64::NAN, -1., 360.1] {
        on.motion_blur.shutter_angle = angle;
        assert!(on.validate().is_err());
    }
}

#[test]
#[ignore = "requires a real GPU"]
fn offline_vector_blur_matches_web_moving_edge_and_cuts() {
    use crate::api::Camera;
    use crate::scene_api::{Geometry, Mesh, OpenPbrMaterial, Scene};
    use glam::{Mat4, Vec3};
    let engine = gpu_test_engine();
    engine.display().set_size(128, 64).unwrap();
    let mut scene = Scene::new();
    let quad = scene
        .add_geometry(Geometry::new(
            vec![-1., 1., 0., 1., 1., 0., -1., -1., 0., 1., -1., 0.],
            vec![0, 2, 1, 2, 3, 1],
        ))
        .unwrap();
    let mut black = OpenPbrMaterial::default();
    black.values.color = [0.; 3];
    black.values.metalness = 1.;
    let dark = scene.add_material(black).unwrap();
    let mut white = OpenPbrMaterial::default();
    white.values.color = [0.; 3];
    white.values.emission_strength = 1.;
    let bright = scene.add_material(white).unwrap();
    let edge = scene.add_mesh(Mesh::new(quad, bright)).unwrap();
    for (position, scale) in [
        (Vec3::new(0., 0., -2.), Vec3::splat(4.)),
        (
            Vec3::new(1. / 64., 0.25, 0.5),
            Vec3::new(1. / 64., 0.125, 1.),
        ),
    ] {
        let mut mesh = Mesh::new(quad, dark);
        mesh.transform = Mat4::from_translation(position) * Mat4::from_scale(scale);
        scene.add_mesh(mesh).unwrap();
    }
    let mut camera = Camera {
        projection: 1,
        left: -1.,
        right: 1.,
        top: 0.5,
        bottom: -0.5,
        ..Default::default()
    };
    camera.world_matrix[14] = 2.;
    scene.set_default_camera(Some(camera));
    engine.set_scene_object(&scene).unwrap();
    engine.update().unwrap();
    let render = Render::new(&engine, Default::default()).unwrap();
    // Same 24 px and 12 px steps as tests/gpu/vectorBlur.ts. Also exercise
    // the minimum budget ring, where spatial and accumulated share a buffer.
    for short in [false, true] {
        let options = TemporalOptions {
            history_invalidation: HistoryInvalidation::Manual,
            motion_blur: MotionBlur {
                shutter_angle: 120.,
            },
            ..if short {
                TemporalOptions {
                    history_radius: HistoryRadius::Fixed(1),
                    post_radius: 0,
                    stabilize_sparkle: false,
                    ..Default::default()
                }
            } else {
                Default::default()
            }
        };
        let filter = TemporalDenoiser::new(&engine, options, TemporalSpatial::None).unwrap();
        let edges = [40, 64, 76, 36, 36];
        let mut sequence = filter
            .begin_bounded(&render, 0, edges.len() as u32)
            .unwrap();
        let mut widths = Vec::new();
        let mut check = |frame: OfflineFrame| {
            let x = edges[frame.index as usize];
            let row = |image: Image| {
                (x - 12..x + 12)
                    .map(|col| image.data[4 * (32 * 128 + col)])
                    .collect::<Vec<f32>>()
            };
            let before = row(frame.read_pixels(true).unwrap());
            let image = frame.read_pixels(false).unwrap();
            if frame.index == 1 {
                assert!(image.data[4 * (16 * 128 + 64)] < 0.01);
            }
            let after = row(image);
            assert!(
                before
                    .iter()
                    .enumerate()
                    .all(|(i, &v)| (v - if i < 12 { 1. } else { 0. }).abs() < 0.01),
                "{before:?}"
            );
            assert!(after.windows(2).all(|p| p[1] <= p[0] + 0.01), "{after:?}");
            if frame.index == 1 {
                assert!(
                    after[8] < 0.99 && after[7] > 0.99 && after[13] > 0.01 && after[14] < 0.01,
                    "{after:?}"
                );
            }
            widths.push(after.iter().filter(|&&v| v > 0.01 && v < 0.99).count());
        };
        for (i, x) in edges.into_iter().enumerate() {
            if i == 3 {
                sequence.reset();
            }
            scene.mesh_mut(edge).unwrap().transform =
                Mat4::from_translation(Vec3::new(x as f32 / 64. - 3., 0., 0.))
                    * Mat4::from_scale(Vec3::splat(2.));
            engine.set_scene_object(&scene).unwrap();
            engine.update().unwrap();
            render.converge(ConvergeOptions::new(4)).unwrap();
            if let Some(frame) = sequence.push().unwrap() {
                check(frame);
            }
        }
        while let Some(frame) = sequence.flush().unwrap() {
            check(frame);
        }
        assert_eq!(widths, [8, 6, 4, 0, 0]);
    }
}
