use super::*;
use crate::scene_api::{Geometry, Light, Mesh, OpenPbrMaterial, Scene, SceneVolume, VolumeBounds};
use glam::{Mat4, Quat, Vec3};
fn plane_geometry() -> Geometry {
    let mut geometry = Geometry::new(
        vec![-1., 0., -1., -1., 0., 1., 1., 0., -1., 1., 0., 1.],
        vec![0, 1, 2, 2, 1, 3],
    );
    geometry.normals = vec![0., 1., 0., 0., 1., 0., 0., 1., 0., 0., 1., 0.].into();
    geometry.uv[0] = vec![0., 0., 1., 0., 0., 1., 1., 1.].into();
    geometry
}

#[test]
#[ignore = "requires a real GPU"]
fn light_tracing_covers_images_beyond_one_dispatch_row() {
    check_light_tracing_rows(Backend::Software);
}

#[cfg(target_os = "macos")]
#[test]
#[ignore = "requires real Metal ray queries"]
fn metal_light_tracing_covers_images_beyond_one_dispatch_row() {
    check_light_tracing_rows(Backend::Hardware);
}

fn check_light_tracing_rows(backend: Backend) {
    // 2736×1536 needs 65,664 workgroups, just above the WebGPU per-dimension limit.
    const WIDTH: usize = 2736;
    const HEIGHT: usize = 1536;
    let mut scene = Scene::new();
    let geometry = plane_geometry();
    let geometry = scene.add_geometry(geometry).unwrap();
    let mut floor = OpenPbrMaterial::default();
    floor.values.color = [0.6; 3];
    let floor = scene.add_material(floor).unwrap();
    let mut glass = OpenPbrMaterial::default();
    glass.values.transmission = 1.;
    glass.values.roughness = 0.;
    let glass = scene.add_material(glass).unwrap();
    let mut floor_mesh = Mesh::new(geometry, floor);
    floor_mesh.transform = Mat4::from_scale(Vec3::new(8., 1., 8.));
    // All floor light crosses the glass, and the camera below it sees the floor directly.
    scene.add_mesh(floor_mesh).unwrap();
    let mut caster = Mesh::new(geometry, glass);
    caster.transform = Mat4::from_scale_rotation_translation(
        Vec3::new(8., 1., 8.),
        Quat::IDENTITY,
        Vec3::new(0., 3., 0.),
    );
    scene.add_mesh(caster).unwrap();
    scene
        .add_light(Light::Rect {
            color: [1.; 3],
            intensity: 32.,
            width: 1.,
            height: 1.,
            spread: 1.,
            texture: None,
            transform: Mat4::from_rotation_translation(
                Quat::from_rotation_x(-std::f32::consts::FRAC_PI_2),
                Vec3::new(0., 6., 0.),
            ),
        })
        .unwrap();
    let mut camera = Camera::default();
    camera.fov = 50.;
    camera.world_matrix = Mat4::look_at_rh(Vec3::new(0., 2.5, 0.), Vec3::ZERO, Vec3::NEG_Z)
        .inverse()
        .to_cols_array();
    scene.set_default_camera(Some(camera));
    let engine = Engine::new(EngineOptions { backend }).unwrap();
    engine.set_scene_object(&scene).unwrap();
    engine.set_camera(Some(camera)).unwrap();
    engine.update().unwrap();
    let render_with = |light_tracing| {
        let render = Render::new(
            &engine,
            RenderSettings {
                bounces: 8,
                bevel: false,
                max_samples: 4,
                size: RenderSize::Fixed {
                    width: WIDTH as u32,
                    height: HEIGHT as u32,
                },
                caustics: CausticSettings {
                    light_tracing,
                    light_photons: 1 << 20,
                    ..Default::default()
                },
                ..Default::default()
            },
        )
        .unwrap();
        render.converge(ConvergeOptions::new(4)).unwrap();
        render.read_pixels(PixelKind::Hdr).unwrap().data
    };
    let plain = render_with(false);
    let traced = render_with(true);
    assert!(traced.iter().all(|v| v.is_finite()));
    // Compose must cover every pixel, including the end of the linear buffer.
    let alpha_differences = plain
        .chunks_exact(4)
        .zip(traced.chunks_exact(4))
        .filter(|(a, b)| a[3] != b[3])
        .count();
    assert_eq!(alpha_differences, 0);
    // Light tracing replaces these paths, so each end of the linear buffer keeps its energy.
    for rows in [0..HEIGHT / 8, HEIGHT - HEIGHT / 8..HEIGHT] {
        let span = rows.start * WIDTH * 4..rows.end * WIDTH * 4;
        let energy = |image: &[f32]| {
            image
                .chunks_exact(4)
                .map(|p| f64::from(p[0] + p[1] + p[2]))
                .sum::<f64>()
        };
        let ratio = energy(&traced[span.clone()]) / energy(&plain[span.clone()]);
        println!("rows {rows:?}: traced/plain {ratio}");
        assert!((ratio - 1.).abs() < 0.25, "rows {rows:?}: {ratio}");
        assert_ne!(traced[span.clone()], plain[span]);
    }
}

pub(super) fn caustic_plane() -> (Scene, Camera) {
    let mut scene = Scene::new();
    let geometry = plane_geometry();
    let geometry = scene.add_geometry(geometry.clone()).unwrap();
    let mut floor = OpenPbrMaterial::default();
    floor.values.color = [0.6; 3];
    let floor = scene.add_material(floor).unwrap();
    let mut glass = OpenPbrMaterial::default();
    glass.values.transmission = 1.;
    glass.values.roughness = 0.;
    let glass = scene.add_material(glass).unwrap();
    let mut floor_mesh = Mesh::new(geometry, floor);
    floor_mesh.transform = Mat4::from_scale(Vec3::new(6., 1., 6.));
    scene.add_mesh(floor_mesh).unwrap();
    let caster_geometry = if std::env::var_os("MUTRACER_SHARED_GEOMETRY").is_some() {
        geometry
    } else {
        scene
            .add_geometry(scene.geometry(geometry).unwrap().clone())
            .unwrap()
    };
    let mut caster = Mesh::new(caster_geometry, glass);
    caster.transform = Mat4::from_scale_rotation_translation(
        Vec3::new(2.5, 1., 2.5),
        Quat::IDENTITY,
        Vec3::new(0., 1., 0.),
    );
    scene.add_mesh(caster).unwrap();
    scene
        .add_light(Light::Rect {
            color: [1.; 3],
            intensity: 8.,
            width: 3.,
            height: 3.,
            spread: 1.,
            texture: None,
            transform: Mat4::from_rotation_translation(
                Quat::from_rotation_x(-std::f32::consts::FRAC_PI_2),
                Vec3::new(0., 3., 0.),
            ),
        })
        .unwrap();
    let mut camera = Camera::default();
    camera.fov = 50.;
    camera.world_matrix = Mat4::look_at_rh(Vec3::new(0., 0.75, 3.), Vec3::ZERO, Vec3::Y)
        .inverse()
        .to_cols_array();
    scene.set_default_camera(Some(camera));
    (scene, camera)
}

#[test]
#[ignore = "requires a real GPU"]
fn caustics_shared_wgsl_modes_render_and_restart() {
    let (scene, camera) = caustic_plane();
    if let Ok(out) = std::env::var("MUTRACER_CAUSTICS_EVIDENCE") {
        std::fs::create_dir_all(&out).unwrap();
        std::fs::write(
            format!("{out}/scene-input.bin"),
            scene.descriptor().unwrap().as_ref(),
        )
        .unwrap();
    }
    let engine = Engine::new(EngineOptions {
        backend: if std::env::var_os("MUTRACER_CAUSTIC_HWRT").is_some() {
            Backend::Hardware
        } else {
            Backend::Software
        },
    })
    .unwrap();
    engine.set_scene_object(&scene).unwrap();
    engine.update().unwrap();
    engine.set_camera(Some(camera)).unwrap();
    let base = RenderSettings {
        bounces: 8,
        bevel: false,
        max_samples: 1024,
        size: RenderSize::Fixed {
            width: 64,
            height: 48,
        },
        ..Default::default()
    };
    let render = Render::new(&engine, base.clone()).unwrap();
    let mut results = Vec::new();
    let mut original = None;
    let modes = std::env::var("MUTRACER_CAUSTIC_FLAGS")
        .ok()
        .map(|v| {
            v.split(',')
                .map(|s| s.parse::<u32>().unwrap())
                .collect::<Vec<_>>()
        })
        .unwrap_or_else(|| vec![0, 2, 4, 6, 0]);
    for flags in modes {
        let caustics = CausticSettings {
            light_tracing: flags & 2 != 0,
            photon_mapping: flags & 4 != 0,
            light_photons: 16384,
            photon_map_photons: 16384,
            photon_map_radius: 0.1,
            ..Default::default()
        };
        render
            .set_settings(RenderSettings {
                caustics,
                ..base.clone()
            })
            .unwrap();
        let mut options = ConvergeOptions::new(1024);
        options.sample_sequence_offset = 17;
        render.converge(options).unwrap();
        let image = render.read_pixels(PixelKind::Hdr).unwrap();
        let mean = image
            .data
            .chunks_exact(4)
            .map(|p| f64::from(p[0] + p[1] + p[2]) / 3.)
            .sum::<f64>()
            / (64. * 48.);
        if flags == 0 {
            if let Some(ref first) = original {
                if std::env::var_os("MUTRACER_CAUSTIC_HWRT").is_none() {
                    assert_eq!(&image.data, first);
                }
            } else {
                original = Some(image.data.clone());
            }
        }
        assert!(image.data.iter().all(|v| v.is_finite()));
        assert!(mean > 0.60 && mean < 0.65, "flags {flags}: {mean}");
        if let Ok(out) = std::env::var("MUTRACER_CAUSTICS_EVIDENCE") {
            std::fs::create_dir_all(&out).unwrap();
            std::fs::write(
                format!("{out}/plane-{flags}.f32"),
                bytemuck::cast_slice(&image.data),
            )
            .unwrap();
        }
        results.push(serde_json::json!({"flags":flags,"mean":mean}));
        println!("caustics {flags}: {mean}");
    }
    if let Ok(out) = std::env::var("MUTRACER_CAUSTICS_EVIDENCE") {
        std::fs::write(
            format!("{out}/results.json"),
            serde_json::to_vec_pretty(&results).unwrap(),
        )
        .unwrap();
    }
}

#[test]
#[ignore = "requires OIDN 3 weights and a real GPU"]
fn oidn3_temporal_tracks_caustic_beauty_at_one_and_multiple_samples() {
    let _lock = crate::abi_test_lock();
    let engine = tests::software_engine(Backend::Software).expect("GPU");
    let (scene, camera) = caustic_plane();
    engine.set_scene_object(&scene).unwrap();
    engine.set_camera(Some(camera)).unwrap();
    engine.update().unwrap();
    // Keep the camera samples fixed. Only the main target sees a change
    // in photon budget, so the filtered image must follow it.
    for (light_tracing, samples) in [(true, 1), (false, 4)] {
        let capture = |photons, extras: bool| {
            let render = Render::new(
                &engine,
                RenderSettings {
                    aovs: if extras {
                        PixelKind::Depth.aov_mask()
                    } else {
                        0
                    },
                    capture_reflections: extras,
                    caustics: CausticSettings {
                        light_tracing,
                        photon_mapping: !light_tracing,
                        light_photons: photons,
                        photon_map_photons: photons,
                        photon_map_radius: 0.1,
                    },
                    ..RenderSettings::fixed(64, 48)
                },
            )
            .unwrap();
            if extras {
                render
                    .set_jnlm_display_filter(Some(JnlmOptions::default()))
                    .unwrap();
            }
            let mut sequence = Oidn3TemporalOptions::default()
                .begin_with_warmup(&render, 0)
                .unwrap();
            let mut options = ConvergeOptions::new(samples);
            options.sample_sequence_offset = 17;
            sequence.render_frame(options).unwrap();
            if extras {
                let depth = render.read_pixels(PixelKind::Depth).unwrap();
                assert!(depth.data.iter().any(|&v| v.is_finite() && v > 0.));
                let ([_, normal, albedo], reflected, size) =
                    render.offline_supplement(&engine).unwrap();
                let extended = crate::denoiser_inputs::guide_bytes(size, true);
                assert_eq!((normal.size(), albedo.size()), (extended, extended));
                assert!(reflected.is_some());
            }
            [PixelKind::Hdr, PixelKind::Denoised].map(|kind| {
                let image = render.read_pixels(kind).unwrap();
                assert!(image.data.iter().all(|v| v.is_finite()));
                image.data
            })
        };
        let low = capture(256, false);
        let high = capture(16384, false);
        let extras = capture(16384, true);
        for (a, b) in high.iter().zip(&extras) {
            let mae = a.iter().zip(b).map(|(x, y)| (x - y).abs()).sum::<f32>() / a.len() as f32;
            assert!(mae < 1e-4, "{samples} spp: additional outputs MAE {mae}");
        }
        for (a, b) in low.iter().zip(&high) {
            let changed = a
                .chunks_exact(4)
                .zip(b.chunks_exact(4))
                .filter(|(x, y)| (x[0] - y[0]).abs() > 0.001)
                .count();
            assert!(
                changed > 10,
                "{samples} spp: {changed} pixels responded to caustics"
            );
        }
    }
}

#[test]
fn caustic_target_packet_preserves_plain_independent_frame_guides() {
    for fog in [false, true] {
        check_caustic_target(fog);
    }
}

fn check_caustic_target(fog: bool) {
    let mut scene = Scene::new();
    let geometry = scene
        .add_geometry(Geometry::new(
            vec![-1., 0., -1., -1., 0., 1., 1., 0., -1.],
            vec![0, 1, 2],
        ))
        .unwrap();
    let mut glass = OpenPbrMaterial::default();
    glass.values.transmission = 1.;
    glass.values.roughness = 0.;
    let material = scene.add_material(glass).unwrap();
    scene.add_mesh(Mesh::new(geometry, material)).unwrap();
    scene.set_default_camera(Some(Camera::default()));
    if fog {
        scene
            .set_volumes(&[absorbing_slab(-1., 1., 0., 1.)])
            .unwrap();
    }
    let input = scene.descriptor().unwrap();
    let settings = crate::settings::RenderSettings {
        caustic_flags: 6,
        ..Default::default()
    };
    let (_, _, retained) =
        crate::scene::prepare_retained_with_settings(input.as_ref(), false, 0, &settings).unwrap();
    let field = crate::layout::header::CAMERA_OFFSET * 4;
    let offset = u32::from_le_bytes(input[field..field + 4].try_into().unwrap()) as usize * 4;
    let camera = &input[offset..offset + 128];
    let loss = crate::device_loss::DeviceLossNotifier::default();
    for hardware in [false, true] {
        let beauty = retained
            .target(&settings, [9, 7], 0, 0, hardware, camera, &loss, false)
            .unwrap();
        assert!(!beauty.captures_viewport());
        let shared = retained
            .target_with_reflections(
                &settings,
                [9, 7],
                0,
                0,
                hardware,
                camera,
                &loss,
                crate::scene::TargetInputs::Viewport,
                false,
                false,
                None,
                0,
            )
            .unwrap();
        assert_eq!(shared.captures_viewport(), !fog);
        assert_eq!(shared.caustics.unwrap().metadata.flags, 6);
        let packet = beauty.caustics.unwrap();
        assert_eq!(packet.metadata.flags, 6);
        assert_eq!(packet.metadata.workgroup_size, 8);
        assert_eq!(packet.uniform.len(), 112);
    }
    let guides = retained
        .target(&settings, [9, 7], 0, 0, false, camera, &loss, true)
        .unwrap();
    let plain = retained
        .target(
            &crate::settings::RenderSettings::default(),
            [9, 7],
            0,
            0,
            false,
            camera,
            &loss,
            true,
        )
        .unwrap();
    assert!(guides.caustics.is_none());
    assert_eq!(guides.shader, plain.shader);
    assert_eq!(guides.trace, plain.trace);
}

#[test]
#[cfg(target_os = "macos")]
#[ignore = "requires a real Metal GPU"]
fn repeated_caustic_flights_preserve_hdr() {
    let (scene, camera) = caustic_plane();
    let engine = Engine::new(EngineOptions {
        backend: Backend::Hardware,
    })
    .unwrap();
    engine.set_scene_object(&scene).unwrap();
    engine.set_camera(Some(camera)).unwrap();
    engine.update().unwrap();
    for (light_tracing, photon_mapping) in [(true, false), (false, true), (true, true)] {
        let render = Render::new(
            &engine,
            RenderSettings {
                size: RenderSize::Fixed {
                    width: 64,
                    height: 48,
                },
                bounces: 8,
                max_samples: 8,
                caustics: CausticSettings {
                    light_tracing,
                    photon_mapping,
                    light_photons: 16384,
                    photon_map_photons: 16384,
                    ..Default::default()
                },
                ..Default::default()
            },
        )
        .unwrap();
        let capture = || {
            let mut options = ConvergeOptions::new(8);
            options.samples_per_batch = 4;
            options.sample_sequence_offset = 17;
            render.converge(options).unwrap();
            render.read_pixels(PixelKind::Hdr).unwrap().data
        };
        let reference = capture();
        for iteration in 0..64 {
            for (pixel, (actual, expected)) in capture()
                .chunks_exact(4)
                .zip(reference.chunks_exact(4))
                .enumerate()
            {
                assert_eq!(actual[3], expected[3]);
                assert!(
                    actual[..3]
                        .iter()
                        .zip(expected)
                        .all(|(a, b)| (a - b).abs() < 1e-5),
                    "LT={light_tracing} PM={photon_mapping} iteration={iteration} pixel={pixel}: {actual:?} vs {expected:?}"
                );
            }
        }
    }
}

fn absorbing_slab(left: f32, right: f32, bottom: f32, top: f32) -> SceneVolume {
    let mut slab = SceneVolume::new(
        VolumeBounds {
            min: [left, bottom, -3.],
            max: [right, top, 3.],
        },
        std::f32::consts::LN_2 / (top - bottom),
    );
    slab.color = [0.; 3];
    slab
}

// A vertical sun crosses an index-matched solid. The orthographic lens
// sees the floor from below the glass. Four columns isolate clear air,
// a slab above the photon launch disk, a slab traversed twice (sun and
// lens) and a slab entirely inside the solid.
fn fog_caustic_scene() -> (Scene, Camera) {
    let mut scene = Scene::new();
    let plane = scene.add_geometry(plane_geometry()).unwrap();
    let floor = scene.add_material(OpenPbrMaterial::default()).unwrap();
    let mut glass = OpenPbrMaterial::default();
    glass.values.transmission = 1.;
    glass.values.roughness = 0.;
    glass.values.ior = 1.;
    glass.values.double_sided = true;
    let glass = scene.add_material(glass).unwrap();
    for (material, y, rotation) in [
        (floor, 0., Quat::IDENTITY),
        (glass, 2., Quat::IDENTITY),
        (glass, 1., Quat::from_rotation_x(std::f32::consts::PI)),
    ] {
        let mut mesh = Mesh::new(plane, material);
        mesh.transform =
            Mat4::from_scale_rotation_translation(Vec3::splat(1.25), rotation, Vec3::Y * y);
        scene.add_mesh(mesh).unwrap();
    }
    scene
        .add_light(Light::Directional {
            color: [1.; 3],
            intensity: std::f32::consts::PI,
            transform: Mat4::from_rotation_x(-std::f32::consts::FRAC_PI_2),
        })
        .unwrap();
    scene
        .set_volumes(&[
            absorbing_slab(-0.5, 0., 8., 9.),
            absorbing_slab(0., 0.5, 0.25, 0.5),
            absorbing_slab(0.5, 1., 1.25, 1.75),
        ])
        .unwrap();
    let camera = Camera {
        projection: 1,
        world_matrix: Mat4::look_at_rh(Vec3::Y * 0.75, Vec3::ZERO, Vec3::NEG_Z)
            .inverse()
            .to_cols_array(),
        ..Default::default()
    };
    scene.set_default_camera(Some(camera));
    (scene, camera)
}

#[test]
#[ignore = "requires a hardware ray query GPU"]
fn fog_attenuates_surface_caustics() {
    let (scene, camera) = fog_caustic_scene();
    for backend in [Backend::Software, Backend::Hardware] {
        let engine = Engine::new(EngineOptions { backend }).unwrap();
        engine.set_scene_object(&scene).unwrap();
        engine.set_camera(Some(camera)).unwrap();
        engine.update().unwrap();
        for (light_tracing, photon_mapping) in [(true, false), (false, true), (true, true)] {
            let render = Render::new(
                &engine,
                RenderSettings {
                    size: RenderSize::Fixed {
                        width: 48,
                        height: 48,
                    },
                    bounces: 6,
                    max_samples: 64,
                    bevel: false,
                    caustics: CausticSettings {
                        light_tracing,
                        photon_mapping,
                        light_photons: 32768,
                        photon_map_photons: 32768,
                        photon_map_radius: 0.075,
                    },
                    ..Default::default()
                },
            )
            .unwrap();
            render.converge(ConvergeOptions::new(64)).unwrap();
            assert_eq!(render.backend().unwrap().0, backend);
            let image = render.read_pixels(PixelKind::Hdr).unwrap();
            let mut energy = [0.; 4];
            for (i, pixel) in image.data.chunks_exact(4).enumerate() {
                assert!(pixel.iter().all(|v| v.is_finite()));
                let x = i % 48;
                if (3..9).contains(&(x % 12)) {
                    energy[x / 12] += pixel[0] / (6. * 48.);
                }
            }
            eprintln!("{backend:?} LT={light_tracing} PM={photon_mapping} fog columns {energy:?}");
            assert!(energy[0] > 0.2);
            for (value, expected) in energy[1..].iter().zip([0.5, 0.25, 1.]) {
                assert!((value / energy[0] - expected).abs() < 0.055);
            }
        }
    }
}

// Uniform slab, black receiver and a vertical sun. Tiny albedo suppresses
// multiple scattering. The single-scatter integral is (1 - exp(-2*tau))/2.
#[test]
#[ignore = "requires a hardware ray query GPU"]
fn fog_light_samples_reduce_variance_at_one_spp() {
    let mut scene = Scene::new();
    let plane = scene.add_geometry(plane_geometry()).unwrap();
    let mut floor = OpenPbrMaterial::default();
    floor.values.color = [0.; 3];
    floor.values.ior = 1.;
    let floor = scene.add_material(floor).unwrap();
    scene.add_mesh(Mesh::new(plane, floor)).unwrap();
    let mut slab = absorbing_slab(-2., 2., 0.25, 0.5);
    const ALBEDO: f32 = 0.001;
    slab.color = [ALBEDO; 3];
    scene.set_volumes(&[slab]).unwrap();
    scene
        .add_light(Light::Directional {
            color: [1.; 3],
            intensity: 4. * std::f32::consts::PI / ALBEDO,
            transform: Mat4::from_rotation_x(-std::f32::consts::FRAC_PI_2),
        })
        .unwrap();
    let camera = Camera {
        projection: 1,
        world_matrix: Mat4::look_at_rh(Vec3::Y * 0.75, Vec3::ZERO, Vec3::NEG_Z)
            .inverse()
            .to_cols_array(),
        ..Default::default()
    };
    scene.set_default_camera(Some(camera));
    for backend in [Backend::Software, Backend::Hardware] {
        let engine = Engine::new(EngineOptions { backend }).unwrap();
        engine.set_scene_object(&scene).unwrap();
        engine.set_camera(Some(camera)).unwrap();
        engine.update().unwrap();
        let render = Render::new(
            &engine,
            RenderSettings {
                max_samples: 1,
                bounces: 1,
                ..RenderSettings::fixed(96, 96)
            },
        )
        .unwrap();
        let measure = |budget: Option<u32>| {
            if let Some(n) = budget {
                render.set_volume_light_samples(n).unwrap();
            }
            render.converge(ConvergeOptions::new(1)).unwrap();
            let image = render.read_pixels(PixelKind::Hdr).unwrap();
            let red = image.data.iter().step_by(4).copied();
            let count = red.len() as f32;
            let mean = red.clone().sum::<f32>() / count;
            let variance = red.map(|v| (v - mean).powi(2)).sum::<f32>() / count;
            eprintln!("{backend:?} fog budget={budget:?} mean={mean} variance={variance}");
            assert!((mean - 0.375).abs() < 0.01);
            variance
        };
        let default = measure(None);
        let single = measure(Some(1));
        let adaptive = measure(Some(0));
        let four = measure(Some(4));
        assert_eq!(default, adaptive);
        assert!(default < single && four < 0.7 * default);
    }
}
