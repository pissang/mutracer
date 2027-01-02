use super::*;
fn finish(engine: &crate::api::Engine, render: &crate::api::Render) {
    let start = std::time::Instant::now();
    loop {
        let status = render.refine().unwrap();
        assert_ne!(
            status,
            crate::api::RenderStatus::Error,
            "{:?}",
            engine.diagnostics()
        );
        if !matches!(
            status,
            crate::api::RenderStatus::Preparing | crate::api::RenderStatus::Compiling
        ) {
            break;
        }
        assert!(
            start.elapsed().as_secs() < 60,
            "graph preparation timed out"
        );
        std::thread::sleep(std::time::Duration::from_millis(1));
    }
}
fn center(render: &crate::api::Render) -> f32 {
    let image = render.read_pixels(crate::api::PixelKind::Hdr).unwrap();
    image.data[((image.height / 2) * image.width + image.width / 2) as usize * 4]
}
#[test]
#[ignore = "requires a real GPU; run separately"]
fn material_graph_queued_edit_reuses_queries() {
    for graph in [large_graph(), scaled_graph(360)] {
        check_queued_edit(&graph);
    }
}

fn check_queued_edit(source_graph: &MaterialGraph) {
    use crate::api::{
        Backend, Camera, ConvergeOptions, Engine, EngineOptions, PixelKind, Render, RenderSettings,
    };
    let _lock = crate::abi_test_lock();
    for backend in [Backend::Software, Backend::Hardware] {
        let mut scene = Scene::new();
        let geometry = scene.add_geometry(graph_plane(1, true)).unwrap();
        let material = scene.add_material(OpenPbrMaterial::default()).unwrap();
        scene.add_mesh(Mesh::new(geometry, material)).unwrap();
        let mut graph = source_graph.clone();
        graph.terminals[1].port = terminal::SPECULAR_ROUGHNESS;
        let original = graph.clone();
        // A new opcode family must change roughness without invalidating the query pipelines.
        graph.nodes.push(GraphNode {
            category: category::SQRT,
            implementation: 1,
            port_type: port_type::FLOAT,
            first_input: graph.inputs.len() as u32,
            input_count: 1,
        });
        graph.inputs.push(GraphInput {
            port: port::IN,
            port_type: port_type::FLOAT,
            source_kind: source::NODE,
            source: graph.terminals[1].node,
            output: output::OUT,
        });
        graph.terminals[1].node = graph.nodes.len() as u32 - 1;
        graph.author_ids.push("root".into());
        let engine = Engine::new(EngineOptions { backend }).unwrap();
        let mut camera = Camera::default();
        camera.world_matrix[14] = 3.;
        engine.set_camera(Some(camera)).unwrap();
        let settings = RenderSettings {
            aovs: PixelKind::Roughness.aov_mask() | PixelKind::CenterDepth.aov_mask(),
            max_samples: 4,
            ..RenderSettings::fixed(48, 32)
        };
        let render = Render::new(&engine, settings).unwrap();
        let mut initial = None;
        for (g, expected) in [
            (original.clone(), 0.37),
            (graph, 0.37_f32.sqrt()),
            (original, 0.37),
        ] {
            let start = std::time::Instant::now();
            scene.material_mut(material).unwrap().graph = Some(g);
            engine.set_scene_object(&scene).unwrap();
            engine.update().unwrap();
            finish(&engine, &render);
            render.converge(ConvergeOptions::new(4)).unwrap();
            let cached = engine.diagnostics().cached_pipelines;
            let pixels = render.read_pixels(PixelKind::Roughness).unwrap().data;
            eprintln!("{backend:?} {:?} cached={cached}", start.elapsed());
            assert!(engine.diagnostics().material_graphs.is_empty());
            assert!(
                pixels
                    .chunks_exact(4)
                    .any(|p| (p[0] - expected).abs() < 0.001)
            );
            // Only the new graph evaluator adds a variant. Undo reuses the first one.
            if let Some(count) = initial {
                assert_eq!(cached, count + 1);
            } else {
                initial = Some(cached);
            }
        }
    }
}

#[test]
#[ignore = "requires a real GPU; run separately"]
fn material_graph_region_matches_full_raster() {
    use crate::api::{
        Backend, ConvergeOptions, Engine, EngineOptions, PixelKind, Render, RenderRegion,
        RenderSettings,
    };
    let _lock = crate::abi_test_lock();
    let (mut scene, material) = scene();
    let m = scene.material_mut(material).unwrap();
    m.graph = Some(emission_graph(0.4, false));
    m.values.emission_strength = 1.;
    let region = RenderRegion {
        x: 265,
        y: 197,
        width: 113,
        height: 71,
    };
    for backend in [Backend::Software, Backend::Hardware] {
        let engine = Engine::new(EngineOptions { backend }).unwrap();
        engine.display().set_size(640, 480).unwrap();
        engine.set_scene_object(&scene).unwrap();
        let render = |region| {
            let settings = RenderSettings {
                region,
                max_samples: 4,
                ..RenderSettings::fixed(640, 480)
            };
            let r = Render::new(&engine, settings).unwrap();
            engine.update().unwrap();
            r.converge(ConvergeOptions::new(4)).unwrap();
            r.read_pixels(PixelKind::Hdr).unwrap()
        };
        let full = render(None);
        let part = render(Some(region));
        assert_eq!([part.width, part.height], region.size());
        assert!(part.data.chunks_exact(4).any(|p| p[0] > 0.));
        for y in 0..part.height {
            let start = (((region.y + y) * full.width + region.x) * 4) as usize;
            let width = part.width as usize * 4;
            let local = y as usize * width;
            assert_eq!(
                &part.data[local..local + width],
                &full.data[start..start + width],
                "{backend:?}, row {y}"
            );
        }
    }
}

#[test]
#[ignore = "requires a real GPU; run separately"]
fn material_graph_display_aovs_preserve_graph_surface() {
    use crate::api::{
        AovResolution, Backend, ConvergeOptions, EasuOptions, Engine, EngineOptions, PixelKind,
        Render, RenderSettings, RenderSize,
    };
    let _lock = crate::abi_test_lock();
    for backend in [Backend::Software, Backend::Hardware] {
        let (mut scene, material) = scene();
        let values = scene.material_mut(material).unwrap();
        // Keep emission constant and let the graph drive display albedo.
        const EXPECTED: f32 = 0.2;
        values.values.emission = [EXPECTED; 3];
        values.values.emission_strength = 1.;
        let mut graph = emission_graph(EXPECTED, false);
        graph.terminals[0].port = terminal::BASE_COLOR;
        values.graph = Some(graph);
        let engine = Engine::new(EngineOptions { backend }).unwrap();
        let display = engine.display();
        display.set_size(48, 32).unwrap();
        let render = Render::new(
            &engine,
            RenderSettings {
                max_samples: 8,
                size: RenderSize::Scale(0.5),
                aovs: 1 | 8 | 16,
                aov_resolution: AovResolution::Display,
                ..Default::default()
            },
        )
        .unwrap();
        engine.set_scene_object(&scene).unwrap();
        engine.update().unwrap();
        render.converge(ConvergeOptions::new(8)).unwrap();
        let actual = center(&render);
        assert!(
            (actual - EXPECTED).abs() < 1e-4,
            "{backend:?} HDR: {actual}"
        );
        let depth = render.read_pixels(PixelKind::Depth).unwrap();
        assert_eq!([depth.width, depth.height], [48, 32]);
        assert!(depth.data.iter().all(|v| v.is_finite()));
        assert!(depth.data.chunks_exact(4).any(|p| p[0] > 0. && p[3] > 0.));
        let diffuse = render.read_pixels(PixelKind::DiffuseAlbedo).unwrap();
        let center = ((diffuse.height / 2) * diffuse.width + diffuse.width / 2) as usize * 4;
        for value in &diffuse.data[center..center + 3] {
            assert!(
                (*value - EXPECTED).abs() < 2e-3,
                "graph display albedo: {backend:?} {value}"
            );
        }
        let _upscale = display
            .add_upscale(EasuOptions {
                albedo_detail: true,
                ..Default::default()
            })
            .unwrap();
        let (width, height, pixels) = display.read_rgba8(&render).unwrap();
        assert_eq!([width, height], [48, 32]);
        assert!(pixels.chunks_exact(4).any(|p| p[0] > 0));
        assert!(engine.last_error().is_none());
    }
}
#[test]
#[ignore = "requires a real GPU; run separately"]
fn material_graph_gpu_incremental_retention_and_superseded_installations() {
    use crate::api::{
        Backend, ConvergeOptions, Engine, EngineOptions, PixelKind, Render, RenderSettings,
        RenderSize,
    };
    let _lock = crate::abi_test_lock();
    crate::logging::stderr();
    for backend in [Backend::Software, Backend::Hardware] {
        let (mut scene, material) = scene();
        {
            let m = scene.material_mut(material).unwrap();
            m.values.unlit = true;
            m.values.emission_strength = 1.;
            m.values.emission = [0.1; 3];
            m.graph = Some(emission_graph(0.2, false));
        }
        let engine = Engine::new(EngineOptions { backend }).unwrap();
        let settings = RenderSettings {
            max_samples: 64,
            aovs: 32,
            aov_samples: 1,
            size: RenderSize::Fixed {
                width: 32,
                height: 24,
            },
            ..Default::default()
        };
        let render = Render::new(&engine, settings.clone()).unwrap();
        engine.set_scene_object(&scene).unwrap();
        engine.update().unwrap();
        finish(&engine, &render);
        render.converge(ConvergeOptions::new(4)).unwrap();
        assert!(
            (center(&render) - 0.2).abs() < 1e-6,
            "initial graph {:?}: {}",
            backend,
            center(&render)
        );
        let compiled = engine.diagnostics().compilations_started;
        scene
            .material_mut(material)
            .unwrap()
            .graph
            .as_mut()
            .unwrap()
            .parameters[0] = [0.6, 0.6, 0.6, 0.];
        assert_eq!(
            scene.pending_commit_kind().unwrap(),
            CommitKind::Incremental
        );
        engine.set_scene_object(&scene).unwrap();
        engine.update().unwrap();
        finish(&engine, &render);
        render.converge(ConvergeOptions::new(4)).unwrap();
        assert_eq!(render.last_commit().unwrap(), Some(CommitKind::Incremental));
        assert_eq!(engine.diagnostics().compilations_started, compiled);
        assert!((center(&render) - 0.6).abs() < 1e-6);
        let fresh = Engine::new(EngineOptions { backend }).unwrap();
        let reference = Render::new(&fresh, settings.clone()).unwrap();
        fresh.set_scene_object(&scene).unwrap();
        fresh.update().unwrap();
        finish(&fresh, &reference);
        reference.converge(ConvergeOptions::new(4)).unwrap();
        for kind in [PixelKind::Hdr, PixelKind::Id] {
            let a = render.read_pixels(kind).unwrap();
            let b = reference.read_pixels(kind).unwrap();
            assert_eq!(
                a.data.iter().map(|v| v.to_bits()).collect::<Vec<_>>(),
                b.data.iter().map(|v| v.to_bits()).collect::<Vec<_>>(),
                "{backend:?}/{kind:?}"
            );
            assert_eq!(a.id_data, b.id_data);
        }
        // The independent browser fixture describes the same logical event trace.
        let fixture: serde_json::Value = serde_json::from_str(include_str!(
            "../../../../tests/fixtures/display-schedule.json"
        ))
        .unwrap();
        scene.material_mut(material).unwrap().graph = Some(emission_graph(0.2, false));
        engine.set_scene_object(&scene).unwrap();
        engine.update().unwrap();
        finish(&engine, &render);
        render.converge(ConvergeOptions::new(4)).unwrap();
        let (resume, resumed) = std::sync::mpsc::sync_channel(1);
        *crate::context::PREPARATION_GATE.lock().unwrap() = Some(resumed);
        let mut resume = Some(resume);
        let mut sampled = Vec::new();
        let mut old_captured = 0;
        for event in fixture["materialGraphPreparation"]["events"]
            .as_array()
            .unwrap()
        {
            match event.as_str().unwrap() {
                "sample" => sampled.push(center(&render)),
                "request-structure" => {
                    old_captured = engine.diagnostics().renders[0].captured_samples;
                    scene.material_mut(material).unwrap().graph = Some(emission_graph(0.4, true));
                    assert_eq!(scene.pending_commit_kind().unwrap(), CommitKind::Full);
                    engine.set_scene_object(&scene).unwrap();
                    engine.update().unwrap();
                    let start = std::time::Instant::now();
                    while engine.diagnostics().renders[0].captured_samples <= old_captured {
                        render.refine().unwrap();
                        assert!(start.elapsed().as_secs() < 10, "old graph stopped sampling");
                        std::thread::sleep(std::time::Duration::from_millis(1));
                    }
                    eprintln!(
                        "GRAPH_PENDING {:?} captured {} -> {}",
                        backend,
                        old_captured,
                        engine.diagnostics().renders[0].captured_samples
                    );
                }
                "request-newer" => {
                    scene.material_mut(material).unwrap().graph = Some(emission_graph(0.8, true));
                    engine.set_scene_object(&scene).unwrap();
                    engine.update().unwrap();
                }
                "complete-obsolete" => {}
                "complete-current" => {
                    resume.take().unwrap().send(()).unwrap();
                    finish(&engine, &render);
                    render.converge(ConvergeOptions::new(4)).unwrap();
                    assert_eq!(render.last_commit().unwrap(), Some(CommitKind::Full));
                }
                "request-invalid" => {
                    let mut graph = emission_graph(0.9, true);
                    graph.nodes[0].category = 999;
                    scene.material_mut(material).unwrap().graph = Some(graph);
                    engine.set_scene_object(&scene).unwrap();
                    engine.update().unwrap();
                    finish(&engine, &render);
                    render.converge(ConvergeOptions::new(4)).unwrap();
                    assert!(
                        engine
                            .diagnostics()
                            .material_graphs
                            .iter()
                            .any(|d| d.code == "unsupported-node" && d.node == "/Material/value")
                    );
                }
                _ => unreachable!(),
            }
        }
        let expected: Vec<f32> = fixture["materialGraphPreparation"]["sampledValues"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_f64().unwrap() as f32)
            .collect();
        assert_eq!(sampled.len(), expected.len());
        for (a, b) in sampled.iter().zip(&expected) {
            assert!((a - b).abs() < 1e-6, "{backend:?}: {sampled:?}");
        }
        eprintln!(
            "GRAPH_SCHEDULE {:?} old samples {} -> {}, values {:?}",
            backend,
            old_captured,
            engine.diagnostics().renders[0].captured_samples,
            sampled
        );
    }
}
#[test]
#[ignore = "requires a real GPU; run separately"]
fn material_graph_gpu_node_matrix_matches_cpu_and_constant_material() {
    use crate::api::{
        Backend, Camera, ConvergeOptions, Engine, EngineOptions, PixelKind, Render, RenderSettings,
        RenderSize,
    };
    use crate::scene_api::{Texture, TexturePixels};
    let _lock = crate::abi_test_lock();
    crate::logging::stderr();
    let rows: serde_json::Value = serde_json::from_str(include_str!(
        "../../../tests/fixtures/material-graph-matrix.json"
    ))
    .unwrap();
    let destination =
        std::env::var_os("MUTRACER_GRAPH_MATRIX_OUTPUT").map(std::path::PathBuf::from);
    if let Some(path) = &destination {
        std::fs::create_dir_all(path).unwrap();
    }
    for backend in [Backend::Software, Backend::Hardware] {
        let engine = Engine::new(EngineOptions { backend }).unwrap();
        let settings = RenderSettings {
            seed: 0,
            bounces: 1,
            max_samples: 4,
            aovs: 32,
            aov_samples: 1,
            size: RenderSize::Fixed {
                width: 32,
                height: 32,
            },
            ..Default::default()
        };
        let render = Render::new(&engine, settings).unwrap();
        let mut camera = Camera {
            projection: 1,
            ..Default::default()
        };
        camera.world_matrix[14] = 3.;
        engine.set_camera(Some(camera)).unwrap();
        let mut results = Vec::new();
        for row in rows.as_array().unwrap() {
            if let Ok(filter) = std::env::var("MUTRACER_GRAPH_MATRIX_FILTER") {
                let name = row["name"].as_str().unwrap();
                if !filter.split(',').any(|part| name.contains(part)) {
                    continue;
                }
            }
            let name = row["name"].as_str().unwrap();
            let mut scene = Scene::new();
            let mut geometry = Geometry::new(
                vec![-1., -1., 0., 1., -1., 0., -1., 1., 0., 1., 1., 0.],
                vec![0, 1, 2, 2, 1, 3],
            );
            geometry.normals = vec![0., 0., 1., 0., 0., 1., 0., 0., 1., 0., 0., 1.].into();
            geometry.uv[0] = vec![0.37, 0.61, 0.37, 0.61, 0.37, 0.61, 0.37, 0.61].into();
            let geometry = scene.add_geometry(geometry).unwrap();
            let mut textures = Vec::new();
            for t in row["textures"].as_array().unwrap() {
                let mut texture = Texture::rgba8(
                    t["width"].as_u64().unwrap() as u32,
                    t["height"].as_u64().unwrap() as u32,
                    vec![],
                );
                texture.pixels = TexturePixels::Rgba32F(
                    t["data"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .map(|v| v.as_f64().unwrap() as f32)
                        .collect::<Vec<_>>()
                        .into(),
                );
                texture.scale = std::array::from_fn(|i| t["scale"][i].as_f64().unwrap() as f32);
                texture.offset = std::array::from_fn(|i| t["offset"][i].as_f64().unwrap() as f32);
                texture.wrap = std::array::from_fn(|i| t["wrap"][i].as_u64().unwrap() as u32);
                texture.udim = t["udim"].as_bool().unwrap();
                texture.flip_y = t["flipY"].as_bool().unwrap();
                textures.push(Some(scene.add_texture(texture).unwrap()));
            }
            let ir = &row["ir"];
            let integers = |key: &str| {
                ir[key]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|v| v.as_u64().unwrap() as u32)
                    .collect::<Vec<_>>()
            };
            let graph = MaterialGraph {
                version: 1,
                nodes: integers("nodes")
                    .chunks_exact(5)
                    .map(|v| GraphNode {
                        category: v[0],
                        implementation: v[1],
                        port_type: v[2],
                        first_input: v[3],
                        input_count: v[4],
                    })
                    .collect(),
                inputs: integers("inputs")
                    .chunks_exact(5)
                    .map(|v| GraphInput {
                        port: v[0],
                        port_type: v[1],
                        source_kind: v[2],
                        source: v[3],
                        output: v[4],
                    })
                    .collect(),
                terminals: integers("terminal")
                    .chunks_exact(3)
                    .map(|v| GraphTerminal {
                        port: v[0],
                        node: v[1],
                        output: v[2],
                    })
                    .collect(),
                parameters: ir["parameters"]
                    .as_array()
                    .unwrap()
                    .chunks_exact(4)
                    .map(|v| std::array::from_fn(|i| v[i].as_f64().unwrap() as f32))
                    .collect(),
                textures,
                author_ids: row["authorIds"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|v| v.as_str().unwrap().into())
                    .collect(),
            };
            let mut material = OpenPbrMaterial::default();
            material.values.unlit = true;
            material.values.emission_strength = 1.;
            material.graph = Some(graph);
            let material = scene.add_material(material).unwrap();
            let mesh = scene.add_mesh(Mesh::new(geometry, material)).unwrap();
            scene.aov_handles.insert(mesh.0, 1);
            scene.aov_handles.insert(material.0, 2);
            let started = std::time::Instant::now();
            engine.set_scene_object(&scene).unwrap();
            engine.update().unwrap();
            finish(&engine, &render);
            render.converge(ConvergeOptions::new(4)).unwrap();
            let first_ms = started.elapsed().as_secs_f64() * 1000.;
            assert!(
                engine.diagnostics().material_graphs.is_empty(),
                "{name}: {:?}",
                engine.diagnostics().material_graphs
            );
            assert_eq!(
                render.backend().unwrap().0,
                backend,
                "{name}: traversal backend"
            );
            let actual = render.read_pixels(PixelKind::Hdr).unwrap();
            let ids = render.read_pixels(PixelKind::Id).unwrap();
            if let Some(path) = &destination {
                let prefix = format!("{backend:?}-{name}");
                std::fs::write(
                    path.join(format!("{prefix}.f32")),
                    actual
                        .data
                        .iter()
                        .flat_map(|v| v.to_le_bytes())
                        .collect::<Vec<_>>(),
                )
                .unwrap();
                std::fs::write(
                    path.join(format!("{prefix}-id.json")),
                    serde_json::to_vec(&ids.id_data).unwrap(),
                )
                .unwrap();
            }
            let expected: [f32; 3] =
                std::array::from_fn(|i| row["expected"][i].as_f64().unwrap() as f32);
            {
                let m = scene.material_mut(material).unwrap();
                m.graph = None;
                m.values.emission = expected;
            }
            engine.set_scene_object(&scene).unwrap();
            engine.update().unwrap();
            finish(&engine, &render);
            render.converge(ConvergeOptions::new(4)).unwrap();
            let reference = render.read_pixels(PixelKind::Hdr).unwrap();
            let max_error = actual
                .data
                .iter()
                .zip(&reference.data)
                .map(|(a, b)| (a - b).abs())
                .fold(0f32, f32::max);
            assert!(
                actual.data.iter().all(|v| v.is_finite()) && actual.data.iter().any(|v| *v > 1.),
                "{backend:?}/{name}: invalid/black output"
            );
            eprintln!("GRAPH_MATRIX {backend:?}/{name}: error={max_error} first_ms={first_ms}");
            results.push(serde_json::json!({"name":name,"maxError":max_error,"firstMs":first_ms,"expected":expected,"passed":max_error<0.003}));
        }
        if let Some(path) = &destination {
            std::fs::write(
                path.join(format!("{backend:?}-matrix.json")),
                serde_json::to_vec_pretty(&results).unwrap(),
            )
            .unwrap();
        }
        assert!(
            results.iter().all(|r| r["passed"].as_bool().unwrap()),
            "{backend:?} matrix differences: {}",
            serde_json::to_string(
                &results
                    .iter()
                    .filter(|r| !r["passed"].as_bool().unwrap())
                    .collect::<Vec<_>>()
            )
            .unwrap()
        );
    }
}
#[test]
#[ignore = "requires a real GPU; run separately"]
fn material_graph_gpu_pipeline_failure_keeps_installed_graph_or_first_constants() {
    use crate::api::{
        Backend, ConvergeOptions, Engine, EngineOptions, Render, RenderSettings, RenderSize,
    };
    let _lock = crate::abi_test_lock();
    crate::logging::stderr();
    let fixture: serde_json::Value = serde_json::from_str(include_str!(
        "../../../../tests/fixtures/display-schedule.json"
    ))
    .unwrap();
    for backend in [Backend::Software, Backend::Hardware] {
        let (mut scene, material) = scene();
        {
            let m = scene.material_mut(material).unwrap();
            m.values.unlit = true;
            m.values.emission_strength = 1.;
            m.values.emission = [0.1; 3];
            m.graph = Some(emission_graph(0.2, false));
        }
        let engine = Engine::new(EngineOptions { backend }).unwrap();
        let settings = RenderSettings {
            max_samples: 64,
            size: RenderSize::Fixed {
                width: 32,
                height: 32,
            },
            ..Default::default()
        };
        let render = Render::new(&engine, settings.clone()).unwrap();
        engine.set_scene_object(&scene).unwrap();
        engine.update().unwrap();
        finish(&engine, &render);
        render.converge(ConvergeOptions::new(4)).unwrap();
        let mut sampled = Vec::new();
        for event in fixture["materialGraphCompilationFailure"]["events"]
            .as_array()
            .unwrap()
        {
            match event.as_str().unwrap() {
                "sample" => {
                    render.refine().unwrap();
                    sampled.push(center(&render));
                }
                "request" => {
                    scene.material_mut(material).unwrap().graph = Some(emission_graph(0.9, true));
                    crate::FAIL_GRAPH_PIPELINES.store(
                        if backend == Backend::Hardware { 2 } else { 1 },
                        std::sync::atomic::Ordering::SeqCst,
                    );
                    engine.set_scene_object(&scene).unwrap();
                    engine.update().unwrap();
                }
                "fail" => {
                    finish(&engine, &render);
                    crate::FAIL_GRAPH_PIPELINES.store(0, std::sync::atomic::Ordering::SeqCst);
                    assert!(
                        engine
                            .diagnostics()
                            .material_graphs
                            .iter()
                            .any(|d| d.code == "shader-compilation")
                    );
                }
                _ => unreachable!(),
            }
        }
        for (a, b) in sampled.iter().zip(
            fixture["materialGraphCompilationFailure"]["sampledValues"]
                .as_array()
                .unwrap(),
        ) {
            assert!(
                (a - b.as_f64().unwrap() as f32).abs() < 1e-6,
                "{backend:?}: {sampled:?}"
            );
        }
        let fresh = Engine::new(EngineOptions { backend }).unwrap();
        let first = Render::new(&fresh, settings).unwrap();
        crate::FAIL_GRAPH_PIPELINES.store(
            if backend == Backend::Hardware { 2 } else { 1 },
            std::sync::atomic::Ordering::SeqCst,
        );
        fresh.set_scene_object(&scene).unwrap();
        fresh.update().unwrap();
        finish(&fresh, &first);
        crate::FAIL_GRAPH_PIPELINES.store(0, std::sync::atomic::Ordering::SeqCst);
        first.converge(ConvergeOptions::new(4)).unwrap();
        assert!(
            (center(&first) - 0.1).abs() < 1e-6,
            "{backend:?}: {}",
            center(&first)
        );
        assert!(
            fresh
                .diagnostics()
                .material_graphs
                .iter()
                .any(|d| d.code == "shader-compilation")
        );
    }
}
include!("material_graph_surfaces.rs");
#[path = "material_graph_texture_tests.rs"]
mod textures;

#[test]
#[ignore = "requires real GPU, ray queries and OIDN 3"]
fn queued_aov_graph_hits_resume_through_cutouts_and_fog() {
    use crate::aov::queue::{QUERY_PASSES, QUERY_SCENE_BINDS};
    use crate::api::{
        AovResolution, Backend, Camera, ConvergeOptions, Engine, EngineOptions,
        Oidn3TemporalOptions, PixelKind, Render, RenderSettings, RenderSize,
    };
    use crate::scene_api::{SceneVolume, VolumeBounds};
    let _lock = crate::abi_test_lock();
    let binds = || QUERY_SCENE_BINDS.load(std::sync::atomic::Ordering::Relaxed);
    let count = || QUERY_PASSES.load(std::sync::atomic::Ordering::Relaxed);
    for backend in [Backend::Software, Backend::Hardware] {
        let engine = Engine::new(EngineOptions { backend }).unwrap();
        let mut camera = Camera::default();
        camera.world_matrix[14] = 3.;
        engine.set_camera(Some(camera)).unwrap();
        engine.display().set_size(71, 39).unwrap();
        let mut scene = Scene::new();
        let geometry = scene.add_geometry(graph_plane(1, true)).unwrap();
        for front in [true, false] {
            let mut material = OpenPbrMaterial::default();
            let mut graph = large_graph();
            if front {
                material.values.alpha_mode = 2;
                material.values.alpha_cutoff = 0.5;
            } else {
                graph.terminals[1].port = terminal::SPECULAR_ROUGHNESS;
                material.values.emission_strength = 1.;
                material.values.emission = [0.25; 3];
            }
            material.graph = Some(graph);
            let material = scene.add_material(material).unwrap();
            let mut mesh = Mesh::new(geometry, material);
            mesh.transform = glam::Mat4::from_scale_rotation_translation(
                glam::Vec3::splat(8.),
                glam::Quat::IDENTITY,
                glam::Vec3::new(0., 0., if front { 1. } else { 0. }),
            );
            scene.add_mesh(mesh).unwrap();
        }
        engine.set_scene_object(&scene).unwrap();
        engine.update().unwrap();
        // Odd dimensions and a smaller beauty target exercise partial queue tiles.
        for (resolution, scale, samples) in [
            (AovResolution::Render, 1., 1),
            (AovResolution::Display, 0.25, 4),
        ] {
            let render = Render::new(
                &engine,
                RenderSettings {
                    max_samples: samples,
                    batch_samples: true,
                    size: RenderSize::Scale(scale),
                    aov_resolution: resolution,
                    aovs: PixelKind::CenterDepth.aov_mask()
                        | PixelKind::Depth.aov_mask()
                        | PixelKind::Roughness.aov_mask(),
                    ..Default::default()
                },
            )
            .unwrap();
            let before = count();
            render.converge(ConvergeOptions::new(samples)).unwrap();
            for (kind, expected) in [
                (PixelKind::CenterDepth, 3.),
                (PixelKind::Depth, 3.),
                (PixelKind::Roughness, 0.37),
            ] {
                let image = render.read_pixels(kind).unwrap();
                assert_eq!([image.width, image.height], [71, 39]);
                for (i, p) in image.data.chunks_exact(4).enumerate() {
                    assert!(
                        (p[0] - expected).abs() < 1e-3,
                        "{backend:?} {resolution:?} {kind:?} {i} {p:?}"
                    );
                }
            }
            let waves = count() - before;
            assert!(
                waves >= 2 * crate::layout::continuation::QUERY_LAYERS,
                "{backend:?} {resolution:?} skipped layered graph evaluation"
            );
        }
        scene
            .set_volumes(&[SceneVolume::new(
                VolumeBounds {
                    min: [-1., -1., 0.2],
                    max: [1., 1., 0.8],
                },
                0.12,
            )])
            .unwrap();
        engine.set_scene_object(&scene).unwrap();
        engine.update().unwrap();
        let render = Render::new(
            &engine,
            RenderSettings {
                max_samples: 4,
                ..RenderSettings::fixed(320, 184)
            },
        )
        .unwrap();
        let mut sequence = Oidn3TemporalOptions::default()
            .begin_with_warmup(&render, 0)
            .unwrap();
        for (index, samples) in [1, 4, 1].into_iter().enumerate() {
            let before = count();
            let scene_binds = binds();
            let mut options = ConvergeOptions::new(samples);
            camera.world_matrix[12] += 0.01;
            options.camera = Some(camera);
            sequence.render_frame(options).unwrap();
            assert_eq!(render.backend().unwrap().0, backend);
            assert!(
                count() >= before + 2,
                "{backend:?} temporal guides skipped the queue"
            );
            let bound = binds() - scene_binds;
            if backend == Backend::Software && index == 0 {
                // Two primary sweeps, each with all 32 alpha layers. The cold
                // 20K guide budget would encode three chains per sweep.
                assert_eq!(bound, 2);
                assert_eq!(
                    count() - before,
                    2 * crate::layout::continuation::QUERY_LAYERS
                );
            }
            let pixels = render.read_pixels(PixelKind::Denoised).unwrap();
            assert!(pixels.data.iter().all(|v| v.is_finite()));
            assert!(pixels.data.chunks_exact(4).any(|p| p[0] > 0.));
        }
    }
}
