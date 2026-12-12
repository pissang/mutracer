//! Release-profile camera orbit benchmark for temporal preview and AOV reuse.
use glam::{Mat4, Vec3};
use mutracer_native::{
    api::{Backend, Camera, Engine, EngineOptions, Render, RenderLoop, RenderSettings},
    scene_api::{
        Environment, Geometry, Instances, Light, Mesh, OpenPbrMaterial, Scene, Texture,
        TexturePixels,
    },
};
use serde_json::json;
use std::{path::PathBuf, time::Instant};

struct Options {
    model: Option<PathBuf>,
    instances: usize,
    backend: Backend,
    width: u32,
    height: u32,
    frames: usize,
    temporal: bool,
    fixed_resolution: bool,
    /// Equirectangular Radiance HDR lighting the scene.
    environment: Option<PathBuf>,
    /// Eye and target: pan the view from `eye` instead of orbiting the scene.
    view: Option<(Vec3, Vec3)>,
    fov: f32,
    yaw_step: f32,
}

fn parse_args() -> Options {
    let mut opts = Options {
        model: None,
        instances: 4096,
        backend: Backend::Hardware,
        width: 1280,
        height: 720,
        frames: 24,
        temporal: true,
        fixed_resolution: false,
        environment: None,
        view: None,
        fov: 45.0,
        yaw_step: 0.06,
    };
    let vec3 = |value: String| {
        let v: Vec<f32> = value
            .split(',')
            .map(|x| x.trim().parse().unwrap())
            .collect();
        assert_eq!(v.len(), 3, "expected x,y,z");
        Vec3::new(v[0], v[1], v[2])
    };
    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        let next = |args: &mut std::iter::Skip<std::env::Args>, flag: &str| {
            args.next()
                .unwrap_or_else(|| panic!("missing value for {flag}"))
        };
        match arg.as_str() {
            "--model" => opts.model = Some(PathBuf::from(next(&mut args, "--model"))),
            "--instances" => opts.instances = next(&mut args, "--instances").parse().unwrap(),
            "--backend" => {
                opts.backend = match next(&mut args, "--backend").as_str() {
                    "software" => Backend::Software,
                    "hardware" => Backend::Hardware,
                    other => panic!("unknown backend: {other}"),
                };
            }
            "--width" => opts.width = next(&mut args, "--width").parse().unwrap(),
            "--height" => opts.height = next(&mut args, "--height").parse().unwrap(),
            "--frames" => {
                opts.frames = next(&mut args, "--frames").parse().unwrap();
                assert!(opts.frames > 0, "--frames must be at least 1");
            }
            "--temporal" => {
                opts.temporal = match next(&mut args, "--temporal").as_str() {
                    "on" | "true" | "1" => true,
                    "off" | "false" | "0" => false,
                    other => panic!("unknown temporal value: {other}"),
                };
            }
            "--fixed-resolution" => opts.fixed_resolution = true,
            "--environment" => {
                opts.environment = Some(PathBuf::from(next(&mut args, "--environment")))
            }
            "--view" => {
                let eye = vec3(next(&mut args, "--view"));
                let target = vec3(next(&mut args, "--view"));
                opts.view = Some((eye, target));
            }
            "--fov" => opts.fov = next(&mut args, "--fov").parse().unwrap(),
            "--yaw-step" => {
                opts.yaw_step = next(&mut args, "--yaw-step").parse().unwrap();
                // A still camera leaves the previous frame finished, so nothing renders.
                assert!(opts.yaw_step != 0.0, "--yaw-step must be nonzero");
            }
            other => panic!("unknown argument: {other}"),
        }
    }
    opts
}

fn build_procedural_scene(instances: usize) -> (Scene, Vec3, f32) {
    let mut scene = Scene::new();
    let mut geo = Geometry::new(
        vec![
            -0.4f32, -0.4, 0.0, 0.4, -0.4, 0.0, 0.4, 0.4, 0.0, -0.4, 0.4, 0.0,
        ],
        vec![0u32, 1, 2, 0, 2, 3],
    );
    geo.uv[0] = vec![0.0f32, 0.0, 1.0, 0.0, 1.0, 1.0, 0.0, 1.0].into();
    let g = scene.add_geometry(geo).unwrap();
    let tex = scene
        .add_texture(Texture::rgba8(256, 256, vec![180u8; 256 * 256 * 4]))
        .unwrap();
    let mut mat = OpenPbrMaterial::default();
    mat.textures[0] = Some(tex);
    let m = scene.add_material(mat).unwrap();
    let side = (instances as f32).cbrt().ceil().max(1.0) as usize;
    let mut matrices = Vec::with_capacity(instances);
    for idx in 0..instances {
        let x = (idx % side) as f32 - side as f32 * 0.5;
        let y = ((idx / side) % side) as f32 - side as f32 * 0.5;
        let z = (idx / (side * side)) as f32 - side as f32 * 0.5;
        matrices.push(Mat4::from_translation(Vec3::new(x, y, z)));
    }
    let mut mesh = Mesh::new(g, m);
    mesh.instances = Some(Instances {
        transforms: matrices.into(),
        colors: None,
    });
    scene.add_mesh(mesh).unwrap();
    scene
        .add_light(Light::Directional {
            color: [1.0, 1.0, 1.0],
            intensity: 3.0,
            transform: Mat4::look_at_rh(Vec3::new(8.0, 12.0, 10.0), Vec3::ZERO, Vec3::Y).inverse(),
        })
        .unwrap();
    (scene, Vec3::ZERO, (side as f32).max(4.0) * 1.6)
}

fn frame_finished(preview: &Render, temporal: bool) -> bool {
    let samples = preview.samples();
    samples > 0
        && (!temporal
            || preview
                .diagnostics()
                .is_some_and(|d| d.denoised_samples >= samples))
}

fn orbit_camera(target: Vec3, radius: f32, yaw: f32, fov: f32) -> Camera {
    let eye = target + Vec3::new(yaw.sin(), 0.25, yaw.cos()) * radius;
    camera_at(eye, target, fov, radius)
}

fn camera_at(eye: Vec3, target: Vec3, fov: f32, distance: f32) -> Camera {
    Camera {
        world_matrix: Mat4::look_at_rh(eye, target, Vec3::Y)
            .inverse()
            .to_cols_array(),
        fov,
        near_clip: (distance * 0.005).max(0.01),
        far_clip: (distance * 20.0).max(200.0),
        ..Default::default()
    }
}

fn main() {
    let opts = parse_args();
    let load_start = Instant::now();
    let (mut scene, target, radius) = if let Some(path) = &opts.model {
        let model =
            mutracer_native::scene_api::viewer_support::Model::load(path).expect("load glTF");
        let mut min = Vec3::splat(f32::INFINITY);
        let mut max = Vec3::splat(f32::NEG_INFINITY);
        for mesh in &model.meshes {
            let Some(geo) = model.geometries.get(mesh.geometry) else {
                continue;
            };
            for corner in 0..8 {
                let p = Vec3::new(
                    if corner & 1 == 0 {
                        geo.min.x
                    } else {
                        geo.max.x
                    },
                    if corner & 2 == 0 {
                        geo.min.y
                    } else {
                        geo.max.y
                    },
                    if corner & 4 == 0 {
                        geo.min.z
                    } else {
                        geo.max.z
                    },
                );
                let w = mesh.transform.transform_point3(p);
                min = min.min(w);
                max = max.max(w);
            }
        }
        let imported = mutracer_native::scene_api::viewer_support::scene_from_gltf_model(&model)
            .expect("import glTF");
        let center = if min.is_finite() && max.is_finite() {
            min.midpoint(max)
        } else {
            Vec3::ZERO
        };
        let extent = if min.is_finite() && max.is_finite() {
            (max - min).length().max(1.0)
        } else {
            8.0
        };
        (imported.scene, center, extent * 0.9)
    } else {
        build_procedural_scene(opts.instances)
    };
    if let Some(path) = &opts.environment {
        let image = image::open(path).expect("load environment").into_rgba32f();
        let (width, height) = image.dimensions();
        let mut texture = Texture::rgba8(1, 1, vec![0u8; 4]);
        (texture.width, texture.height) = (width, height);
        texture.pixels = TexturePixels::Rgba32F(image.into_raw().into());
        let texture = scene.add_texture(texture).unwrap();
        scene
            .set_environment(Environment {
                texture: Some(texture),
                ..Default::default()
            })
            .unwrap();
    }
    let load_ms = load_start.elapsed().as_secs_f64() * 1e3;

    let engine = Engine::new(EngineOptions {
        backend: opts.backend,
    })
    .expect("create engine");
    engine.display().set_size(opts.width, opts.height).unwrap();
    engine.set_scene_object(&scene).unwrap();
    let camera = |yaw: f32| match opts.view {
        Some((eye, look)) => {
            let (sin, cos) = yaw.sin_cos();
            let d = look - eye;
            let turned = Vec3::new(d.x * cos + d.z * sin, d.y, d.z * cos - d.x * sin);
            camera_at(eye, eye + turned, opts.fov, d.length())
        }
        None => orbit_camera(target, radius, yaw, opts.fov),
    };
    engine.set_camera(Some(camera(0.0))).unwrap();
    let commit_start = Instant::now();
    engine.update().unwrap();
    let commit_ms = commit_start.elapsed().as_secs_f64() * 1e3;

    let preview = Render::new(
        &engine,
        RenderSettings {
            max_samples: 1,
            adaptive_resolution: if opts.fixed_resolution {
                None
            } else {
                RenderLoop::preview_settings().adaptive_resolution
            },
            ..RenderLoop::preview_settings()
        },
    )
    .unwrap();
    if opts.temporal {
        preview.set_viewer_temporal_preview(None, 0, 0).unwrap();
    }

    let mut frame_ms = Vec::with_capacity(opts.frames);
    let mut sizes = Vec::new();
    let mut last_size = [0u32; 2];
    for step in 0..(opts.frames + 2) {
        let yaw = step as f32 * opts.yaw_step;
        let t0 = Instant::now();
        engine.set_camera(Some(camera(yaw))).unwrap();
        engine.update().unwrap();
        // A temporal frame is finished once its filtered image is accepted,
        // not when the beauty sample lands while the filter still runs.
        let deadline = Instant::now() + std::time::Duration::from_secs(30);
        while !frame_finished(&preview, opts.temporal) {
            preview.refine().unwrap();
            assert!(Instant::now() < deadline, "orbit frame did not finish");
        }
        engine.display().present(&preview).unwrap().unwrap();
        let elapsed = t0.elapsed().as_secs_f64() * 1e3;
        let size = [preview.width(), preview.height()];
        if step >= 2 {
            frame_ms.push(elapsed);
            if size != last_size {
                sizes.push(size);
                last_size = size;
            }
        } else {
            last_size = size;
        }
    }
    let mut sorted = frame_ms.clone();
    sorted.sort_by(f64::total_cmp);
    let median = sorted[sorted.len() / 2];
    let p90 = sorted[((sorted.len() * 9) / 10).min(sorted.len() - 1)];
    let mean = frame_ms.iter().sum::<f64>() / frame_ms.len().max(1) as f64;
    println!(
        "{}",
        json!({
            "adapter": engine.info().adapter_name,
            "backend": format!("{:?}", engine.info().backend),
            "temporal": opts.temporal,
            "frames": opts.frames,
            "loadMs": load_ms,
            "commitMs": commit_ms,
            "medianMs": median,
            "p90Ms": p90,
            "meanMs": mean,
            "fps": 1000.0 / mean.max(1e-6),
            "finalPreviewSize": last_size,
            "sizeChanges": sizes.len(),
        })
    );
}
