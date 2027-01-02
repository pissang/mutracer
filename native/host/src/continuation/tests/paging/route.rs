use super::*;
// A geometry-only budget after all other reservations. One binary tree
// needs at most 2N nodes of 32 bytes and N primitive records of 16 bytes.
// Keep TLAS padding. Offline static geometry does not require edit headroom.
pub(super) fn ordinary_upper(input: &[u8]) -> Option<usize> {
    let word = |i: usize| u32::from_le_bytes(input[4 * i..4 * i + 4].try_into().unwrap()) as usize;
    let geo = word(h::GEOMETRY_OFFSET);
    let n = word(geo + layout::geometry::INDEX_COUNT) / 3;
    let attrs = word(geo + layout::geometry::VERTEX_COUNT).checked_mul(16)?;
    n.checked_mul(80)?.checked_add(attrs)?.checked_add(512)
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Route {
    Ordinary,
    Demand,
}
pub(super) fn route(geometry_budget: usize, required: Option<usize>) -> Route {
    if required.is_some_and(|bytes| bytes <= geometry_budget) {
        Route::Ordinary
    } else {
        Route::Demand
    }
}

#[test]
fn geometry_route_boundaries() {
    assert_eq!(route(511, Some(512)), Route::Demand);
    assert_eq!(route(512, Some(512)), Route::Ordinary);
    assert_eq!(route(513, Some(512)), Route::Ordinary);
    assert_eq!(route(usize::MAX, None), Route::Demand);
}

pub(super) fn resident_check(
    gpu: &GpuDevice,
    input: &[u8],
    offset: usize,
    budget: usize,
    size: [u32; 2],
    samples: u32,
    reps: u32,
    settings: &settings::RenderSettings,
) {
    // A single engine, one ordinary scene and identical target creation.
    // Compare direct and admitted calls in alternating order. Never create
    // a page source, page variant, feedback, page arena or path queue here.
    let started = Instant::now();
    let (mut scene, assets, state) = scene::prepare_retained(input, false).unwrap();
    let layout = scene.native_layout.as_mut().unwrap();
    let reserved = layout.bvh_capacity_bytes.unwrap() + layout.attribute_capacity_bytes.unwrap();
    if reserved > budget {
        // Static archive only. Drop spare capacity, never truncate scene data.
        let exact = |id| scene.buffers.iter().find(|b| b.id == id).unwrap().size as usize;
        layout.bvh_capacity_bytes = Some(exact(layout::resource::BVH));
        layout.attribute_capacity_bytes = Some(exact(layout::resource::ATTRIBUTES));
    }
    assert!(
        layout.bvh_capacity_bytes.unwrap() + layout.attribute_capacity_bytes.unwrap() <= budget
    );
    eprintln!("reserved={reserved} compact={}", reserved > budget);
    let renderer = GpuScene::new(scene, &Default::default(), &assets, gpu.clone())
        .unwrap()
        .0;
    let geometry = renderer.buffers[&layout::resource::ATTRIBUTES].size()
        + renderer.buffers[&layout::resource::BVH].size();
    assert!(geometry <= budget as u64);
    assert!(!renderer.hwrt_shader && renderer.hardware.is_none());
    eprintln!(
        "resident geometry={geometry} budget={budget} prepMs={:.3} samples={samples} size={size:?}",
        started.elapsed().as_secs_f64() * 1000.
    );
    let mut reference = None;
    let mut template = None;
    for round in 0..=reps {
        for j in 0..2 {
            let auto = (round + j) % 2 == 1;
            let selected = if auto {
                route(budget, Some(geometry as usize))
            } else {
                Route::Ordinary
            };
            let variant = match selected {
                Route::Ordinary => 0,
                Route::Demand => wire::SURFACE,
            };
            let packet = state
                .target_with_reflections(
                    settings,
                    size,
                    0,
                    0,
                    false,
                    &input[offset..offset + 128],
                    &Default::default(),
                    scene::TargetInputs::Beauty,
                    false,
                    false,
                    None,
                    variant,
                )
                .unwrap();
            assert_eq!(packet.volume, 0);
            assert!(packet.scratch.is_none());
            let data = (
                packet.shader.clone(),
                packet.trace.clone(),
                packet.camera.clone(),
            );
            assert_eq!(template.get_or_insert_with(|| data.clone()), &data);
            let mut t = make_target(&renderer, packet, size, None).unwrap();
            assert!(t.continuation.is_none() && !t.raster.fragment);
            GpuDevice::wait(&gpu.device).unwrap();
            let reads = gpu.queue.readback_count();
            let start = Instant::now();
            renderer.add_samples(&mut t, samples).unwrap();
            let ms = start.elapsed().as_secs_f64() * 1000.;
            assert_eq!(t.samples, samples);
            assert_eq!(gpu.queue.readback_count(), reads);
            let result = (0..4)
                .map(|k| {
                    let b = t.output(k).unwrap();
                    read(gpu, b, b.size() as usize)
                })
                .collect::<Vec<_>>();
            let sum = result[0]
                .chunks_exact(4)
                .map(|c| f32::from_bits(c[0]) as f64)
                .sum::<f64>();
            assert!(sum > 0.);
            assert!(
                result[1]
                    .chunks_exact(4)
                    .all(|c| f32::from_bits(c[3]) == samples as f32)
            );
            assert!(reference.get_or_insert_with(|| result.clone()) == &result);
            eprintln!(
                "residentPair round={round} auto={auto} ms={ms:.6} readbacks=0 queue=0 diff=0 sumRed={sum}"
            );
        }
    }
}
