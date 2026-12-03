use super::*;
use std::time::{Duration, Instant};

fn refine_to(engine: &Engine, render: &Render, samples: u32) {
    let deadline = Instant::now() + Duration::from_secs(30);
    render.refine().unwrap();
    while render.samples() < samples {
        render.refine().unwrap();
        assert_ne!(
            render.status(),
            RenderStatus::Error,
            "{:?}",
            engine.last_error()
        );
        assert!(
            Instant::now() < deadline,
            "{:?} {:?}",
            render.status(),
            engine.last_error()
        );
        std::thread::yield_now();
    }
}

fn table(render: &Render) -> Option<wgpu::Buffer> {
    render.audit_context_id().and_then(|id| {
        crate::context::blocking(|| crate::context::radiance_cache_buffer(id)).unwrap()
    })
}

#[test]
#[ignore = "requires a real GPU; run npm run native:ci:gpu"]
fn radiance_cache_shares_across_targets_and_stops_at_cutoff() {
    let _lock = crate::abi_test_lock();
    for backend in [Backend::Software, Backend::Hardware] {
        eprintln!("Testing {backend:?}");
        let engine = Engine::new(EngineOptions { backend }).unwrap();
        use crate::scene_api::{Geometry, Mesh, OpenPbrMaterial, Scene};
        let mut scene = Scene::new();
        let room = scene
            .add_geometry(Geometry::new(
                vec![
                    -2., -2., -2., 2., -2., -2., 2., 2., -2., -2., 2., -2., -2., -2., 2., 2., -2.,
                    2., 2., 2., 2., -2., 2., 2.,
                ],
                vec![
                    0, 1, 2, 0, 2, 3, 4, 7, 6, 4, 6, 5, 0, 3, 7, 0, 7, 4, 1, 5, 6, 1, 6, 2, 0, 4,
                    5, 0, 5, 1, 3, 2, 6, 3, 6, 7,
                ],
            ))
            .unwrap();
        let mut diffuse = OpenPbrMaterial::default();
        diffuse.values.color = [0.7; 3];
        diffuse.values.layers.specular_weight = 0.;
        let diffuse = scene.add_material(diffuse).unwrap();
        scene.add_mesh(Mesh::new(room, diffuse)).unwrap();
        let light = scene
            .add_geometry(Geometry::new(
                vec![-0.5, 1.9, -1.5, 0.5, 1.9, -1.5, 0., 1.9, -0.5],
                vec![0, 1, 2],
            ))
            .unwrap();
        let mut emission = OpenPbrMaterial::default();
        emission.values.emission_strength = 5.;
        let emission = scene.add_material(emission).unwrap();
        scene.add_mesh(Mesh::new(light, emission)).unwrap();
        engine.set_scene_object(&scene).unwrap();
        engine.update().unwrap();
        let settings = RenderSettings {
            size: RenderSize::Fixed {
                width: 40,
                height: 32,
            },
            max_samples: 12,
            radiance_cache_samples: DEFAULT_RADIANCE_CACHE_SAMPLES,
            ..Default::default()
        };
        let preview = Render::new(&engine, settings.clone()).unwrap();
        refine_to(&engine, &preview, 8);
        assert_eq!(preview.backend().unwrap().0, backend);
        let warm = table(&preview).unwrap();
        let gpu = &engine.inner.gpu;
        let bytes = || gpu.queue.read_buffer(&gpu.device, warm.slice(..)).unwrap();
        let trained = bytes();
        let cell_bytes = crate::layout::radiance_cache::CELL_BYTES as usize;
        assert!(
            trained
                .chunks_exact(cell_bytes)
                .any(|cell| cell[4..8] != [0; 4])
        );
        refine_to(&engine, &preview, 9);
        assert_eq!(trained, bytes(), "the ninth sample updated the table");

        let final_render = Render::new(
            &engine,
            RenderSettings {
                bounces: 6,
                radiance_cache_samples: 4,
                ..settings.clone()
            },
        )
        .unwrap();
        let inject_replay = backend == Backend::Hardware
            && gpu.info.backend == wgpu::Backend::Metal
            && gpu.queue.observed.available();
        let repairs_before = gpu.recovery_test.lock().unwrap().repairs;
        if inject_replay {
            gpu.recovery_test.lock().unwrap().silent_sample = Some(0);
        }
        refine_to(&engine, &final_render, 1);
        final_render.read_pixels(PixelKind::Hdr).unwrap();
        assert_eq!(table(&final_render).unwrap(), warm);
        if inject_replay {
            assert!(gpu.recovery_test.lock().unwrap().repairs > repairs_before);
            let replayed = bytes();
            for (before, after) in trained
                .chunks_exact(cell_bytes)
                .zip(replayed.chunks_exact(cell_bytes))
            {
                if before[4..8] != [0; 4] {
                    assert_eq!(before[4..8], after[4..8], "replay lost a trained cache key");
                }
            }
        }

        let isolated = Render::new(
            &engine,
            RenderSettings {
                radiance_cache_share_across_renders: false,
                ..settings.clone()
            },
        )
        .unwrap();
        refine_to(&engine, &isolated, 1);
        let isolated_table = table(&isolated).unwrap();
        assert_ne!(isolated_table, warm);

        let clamped = Render::new(
            &engine,
            RenderSettings {
                clamping: 1.,
                ..settings.clone()
            },
        )
        .unwrap();
        refine_to(&engine, &clamped, 1);
        let clamped_table = table(&clamped).unwrap();
        assert_ne!(clamped_table, warm);

        let mut camera = Camera::default();
        camera.world_matrix[12] += 0.025;
        engine.set_camera(Some(camera)).unwrap();
        engine.update().unwrap();
        refine_to(&engine, &preview, 1);
        refine_to(&engine, &isolated, 1);
        assert_eq!(table(&preview).unwrap(), warm);
        assert_eq!(table(&isolated).unwrap(), isolated_table);

        // The older key becomes idle while the newer key still has a user.
        // Releasing that older key must keep it warm for the next render.
        drop(final_render);
        drop(preview);
        let resumed = Render::new(&engine, settings.clone()).unwrap();
        refine_to(&engine, &resumed, 1);
        assert_eq!(table(&resumed).unwrap(), warm);

        // Releasing A after B retires the older idle table (B).
        drop(clamped);
        drop(resumed);
        let clamped = Render::new(
            &engine,
            RenderSettings {
                clamping: 1.,
                ..settings.clone()
            },
        )
        .unwrap();
        refine_to(&engine, &clamped, 1);
        assert_ne!(table(&clamped).unwrap(), clamped_table);
        let preview = Render::new(&engine, settings.clone()).unwrap();
        refine_to(&engine, &preview, 1);
        assert_eq!(table(&preview).unwrap(), warm);

        // An incremental material publication must retire both cache scopes.
        scene
            .material_mut(emission)
            .unwrap()
            .values
            .emission_strength = 6.;
        engine.set_scene_object(&scene).unwrap();
        engine.update().unwrap();
        refine_to(&engine, &preview, 1);
        assert_ne!(table(&preview).unwrap(), warm);
        let off = Render::new(
            &engine,
            RenderSettings {
                radiance_cache_samples: 0,
                ..settings
            },
        )
        .unwrap();
        refine_to(&engine, &off, 1);
        assert!(table(&off).is_none());
    }
}
