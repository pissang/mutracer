//! Release-profile camera orbit benchmark for temporal preview and AOV reuse.
use glam::{Mat4, Vec3};
use mutracer_native::{
    api::{Backend, Camera, Engine, EngineOptions, Render, RenderLoop, RenderSettings},
    scene_api::{Geometry, Instances, Light, Mesh, OpenPbrMaterial, Scene, Texture},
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
            "--frames" => opts.frames = next(&mut args, "--frames").parse().unwrap(),
            "--temporal" => {
                opts.temporal = match next(&mut args, "--temporal").as_str() {
                    "on" | "true" | "1" => true,
                    "off" | "false" | "0" => false,
                    other => panic!("unknown temporal value: {other}"),
                };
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

fn orbit_camera(target: Vec3, radius: f32, yaw: f32) -> Camera {
    let eye = target + Vec3::new(yaw.sin(), 0.25, yaw.cos()) * radius;
    Camera {
        world_matrix: Mat4::look_at_rh(eye, target, Vec3::Y)
            .inverse()
            .to_cols_array(),
        fov: 45.0,
        near_clip: (radius * 0.005).max(0.01),
        far_clip: (radius * 20.0).max(200.0),
        ..Default::default()
    }
}

fn main() {
    let opts = parse_args();
    let load_start = Instant::now();
    let (scene, target, radius) = if let Some(path) = &opts.model {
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
    let load_ms = load_start.elapsed().as_secs_f64() * 1e3;

    let engine = Engine::new(EngineOptions {
        backend: opts.backend,
    })
    .expect("create engine");
    engine.display().set_size(opts.width, opts.height).unwrap();
    engine.set_scene_object(&scene).unwrap();
    engine
        .set_camera(Some(orbit_camera(target, radius, 0.0)))
        .unwrap();
    let commit_start = Instant::now();
    engine.update().unwrap();
    let commit_ms = commit_start.elapsed().as_secs_f64() * 1e3;

    let preview = Render::new(
        &engine,
        RenderSettings {
            max_samples: 1,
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
        let yaw = step as f32 * 0.06;
        let t0 = Instant::now();
        engine
            .set_camera(Some(orbit_camera(target, radius, yaw)))
            .unwrap();
        engine.update().unwrap();
        while preview.samples() == 0 {
            preview.refine().unwrap();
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
