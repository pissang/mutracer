use super::*;
use layout::{header as h, volume as v, volume_table as table};

fn fog(densities: &[f32]) -> (Vec<u8>, usize) {
    let mut words: Vec<u32> =
        bytemuck::pod_collect_to_vec(&scene::tests::translated_camera_input());
    let camera = words[h::CAMERA_OFFSET] as usize * layout::WORD_BYTES;
    let start = words.len();
    words[h::VOLUMES] = start as u32;
    words.resize(start + table::WORDS, 0);
    words[h::LENGTH] = words.len() as u32;
    words[start + table::COUNT] = densities.len() as u32;
    for (i, density) in densities.iter().enumerate() {
        let base = start + table::DATA + i * v::WORDS;
        for c in 0..3 {
            words[base + v::MIN + c] = (-10f32).to_bits();
            words[base + v::MAX + c] = 10f32.to_bits();
            words[base + v::COLOR + c] = 0.85f32.to_bits();
        }
        words[base + v::DENSITY] = density.to_bits();
    }
    (bytemuck::cast_slice(&words).to_vec(), camera)
}

fn target(
    retained: &scene::PreparedState,
    camera: &[u8],
    size: [u32; 2],
    request: usize,
    sampling_pattern: u32,
) -> scene::TargetPacket {
    let settings = settings::RenderSettings {
        sampling_pattern,
        seed: 12345,
        bounces: 6,
        max_samples: 8,
        sample_sequence_offset: 384,
        ..Default::default()
    };
    retained
        .target_with_reflections(
            &settings,
            size,
            0,
            0,
            true,
            camera,
            &Default::default(),
            false,
            false,
            false,
            false,
            None,
            request,
        )
        .unwrap()
}

#[test]
fn opt_in_and_device_limits() {
    assert_eq!(mode(None), 0);
    assert_eq!(mode(Some("unknown")), 0);
    assert_eq!(mode(Some("compact")), wire::COMPACT);
    let mut limits = wgpu::Limits::default();
    assert!(fits(
        &limits,
        limits.max_storage_buffers_per_shader_stage as usize - 1
    ));
    assert!(!fits(
        &limits,
        limits.max_storage_buffers_per_shader_stage as usize
    ));
    limits.max_buffer_size = wire::BYTES as u64 - 1;
    assert!(!fits(&limits, 0));
    limits.max_buffer_size += 1;
    limits.max_compute_workgroups_per_dimension =
        (wire::CAPACITY / (wire::EDGE * wire::EDGE)) as u32;
    assert!(!fits(&limits, 0));
}

#[test]
fn aot_selects_only_eligible_targets_without_mutating_the_retained_shader() {
    let _test = crate::abi_test_lock();
    let _entry = crate::entry_lock();
    runtime::init();
    for (densities, eligible) in [
        (vec![0.0], false),
        (vec![f32::from_bits(1)], false),
        (vec![0.1, 0.1], false),
        (vec![0., 0.1], true),
    ] {
        let (input, offset) = fog(&densities);
        let (_, _, retained) = scene::prepare_retained(&input, true).unwrap();
        let packet = |request, sampling| {
            target(
                &retained,
                &input[offset..offset + 128],
                [17, 11],
                request,
                sampling,
            )
        };
        let original = packet(0, 0);
        for request in [wire::BOX, wire::COMPACT, wire::COUNT] {
            let specialized = packet(request, 0);
            assert_eq!(specialized.volume, if eligible { request } else { 0 });
            assert_eq!(specialized.trace, original.trace);
            assert_eq!(specialized.camera, original.camera);
            assert_eq!(specialized.frames, original.frames);
            if eligible {
                let module =
                    wgpu::naga::front::wgsl::parse_str(specialized.shader.as_ref().unwrap())
                        .unwrap();
                let queue = module.global_variables.iter().any(|(_, v)| {
                    v.binding.as_ref().is_some_and(|b| {
                        b.group == layout::group::OUTPUT as u32 && b.binding == wire::BINDING as u32
                    })
                });
                assert_eq!(queue, request != wire::BOX);
            }
        }
        assert_eq!(packet(wire::COUNT, 1).volume, 0);
        assert_eq!(packet(wire::COMPACT, 2).volume, 0);
        assert_eq!(packet(0, 0).shader, original.shader);
    }
}

fn fog_renderer(gpu: &GpuDevice) -> (GpuScene, scene::PreparedState, Vec<u8>) {
    let (input, offset) = fog(&[1.0]);
    let (mut scene, mut assets, retained) = scene::prepare_retained(&input, true).unwrap();
    scene.hwrt = Some(
        hardware::capture_from_resources(&mut assets, scene.native_layout.as_ref().unwrap())
            .unwrap(),
    );
    let (renderer, _) = GpuScene::new(
        scene,
        &RenderOptions {
            flags: 4,
            ..Default::default()
        },
        &assets,
        gpu.clone(),
    )
    .unwrap();
    assert!(renderer.query_guard.is_some());
    (renderer, retained, input[offset..offset + 128].to_vec())
}

#[test]
#[ignore = "requires a Metal ray query device"]
fn guarded_queue_replays_a_nonzero_prefix_and_reuses_scratch() {
    let _test = crate::abi_test_lock();
    let _entry = crate::entry_lock();
    let gpu = GpuDevice::with_backend(1).unwrap();
    if gpu.info.backend != wgpu::Backend::Metal {
        return;
    }
    let (renderer, retained, camera) = fog_renderer(&gpu);
    let make = |size, mode, previous| {
        let packet = target(&retained, &camera, size, mode, 0);
        renderer.target(packet, size, previous).unwrap()
    };
    let read = |target: &Target| {
        (0..4)
            .map(|kind| {
                gpu.queue
                    .read_buffer(&gpu.device, target.output(kind).unwrap().slice(..))
                    .unwrap()
            })
            .collect::<Vec<_>>()
    };
    let size = [65, 37];
    let mut options = context::TargetOptions::default();
    assert!(eligible(&renderer, &options, false));
    assert!(!eligible(&renderer, &options, true));
    options.pixel_list = true;
    assert!(!eligible(&renderer, &options, false));
    options.pixel_list = false;
    options.radiance_cache.samples = 1;
    assert!(!eligible(&renderer, &options, false));
    assert!(prepare(&gpu.device, true, wire::COMPACT, None, &mut None).is_err());
    let mut normal = make(size, wire::BOX, None);
    assert!(normal.continuation.is_none());
    renderer.add_samples(&mut normal, 8).unwrap();
    let expected = read(&normal);
    let mut queued = make(size, wire::COUNT, Some(normal));
    assert!(queued.query_guard.is_some());
    renderer.add_samples(&mut queued, 4).unwrap();
    let scratch = queued.continuation.as_ref().unwrap().paths.clone();
    let header: Vec<u32> = bytemuck::pod_collect_to_vec(
        &gpu.queue
            .read_buffer(&gpu.device, scratch.slice(..24))
            .unwrap(),
    );
    assert!(header[0] > 0);
    assert_eq!(header[0], header[5]);
    // Force a verified rotation before the silent-miss injection.
    queued
        .sampling_batch
        .as_ref()
        .unwrap()
        .lock()
        .unwrap()
        .reset_accumulation();
    gpu.recovery_test.lock().unwrap().silent_sample = Some(6);
    renderer.add_samples(&mut queued, 4).unwrap();
    let hook = gpu.recovery_test.lock().unwrap();
    assert_eq!(hook.repairs, 1);
    assert_eq!(
        hook.replayed_ranges
            .iter()
            .cloned()
            .flatten()
            .collect::<Vec<_>>(),
        (4..8).collect::<Vec<_>>()
    );
    drop(hook);
    assert_eq!(
        queued
            .sampling_batch
            .as_ref()
            .unwrap()
            .lock()
            .unwrap()
            .checkpoint
            .as_ref()
            .unwrap()
            .start,
        4
    );
    for (actual, reference) in read(&queued).iter().zip(expected) {
        assert!(actual == &reference, "replay changed a sampling plane");
    }
    let resized = make([63, 31], wire::COUNT, Some(queued));
    assert_eq!(resized.continuation.unwrap().paths, scratch);
}

#[test]
fn incompatible_target_requests_keep_the_ordinary_variant() {
    let _test = crate::abi_test_lock();
    let _entry = crate::entry_lock();
    runtime::init();
    let (input, offset) = fog(&[0.1]);
    for hardware in [false, true] {
        let (_, _, retained) = scene::prepare_retained(&input, hardware).unwrap();
        for (frame, reflected, center, caustic_flags) in [
            (false, false, false, 0),
            (true, false, false, 0),
            (false, true, false, 0),
            (false, false, true, 0),
            (false, false, false, 6),
        ] {
            if hardware && !(frame || reflected || center || caustic_flags != 0) {
                continue;
            }
            let packet = |mode| {
                retained
                    .target_with_reflections(
                        &settings::RenderSettings {
                            caustic_flags,
                            ..Default::default()
                        },
                        [17, 11],
                        0,
                        0,
                        hardware,
                        &input[offset..offset + 128],
                        &Default::default(),
                        frame,
                        reflected,
                        center,
                        false,
                        None,
                        mode,
                    )
                    .unwrap()
            };
            let actual = packet(wire::COMPACT);
            assert_eq!(actual.volume, 0);
            assert_eq!(actual.shader, packet(0).shader);
        }
    }
}

// Inspect the actual AOT module so the test never assumes a record stride or
// pixel field offset. Queue order is unspecified across threadgroups.
fn queue_layout(shader: &str) -> (usize, usize, usize) {
    use wgpu::naga::{TypeInner, front::wgsl};
    let module = wgsl::parse_str(shader).unwrap();
    let main = module
        .entry_points
        .iter()
        .find(|e| e.name == "main")
        .unwrap();
    assert_eq!(
        main.workgroup_size,
        [wire::EDGE as u32, wire::EDGE as u32, 1]
    );
    let (_, q) = module
        .global_variables
        .iter()
        .find(|(_, v)| {
            v.binding.as_ref().is_some_and(|b| {
                b.group == layout::group::OUTPUT as u32 && b.binding == wire::BINDING as u32
            })
        })
        .unwrap();
    let TypeInner::Struct { members, .. } = &module.types[q.ty].inner else {
        panic!("queue header")
    };
    let paths = members.last().unwrap();
    let TypeInner::Array { base, stride, .. } = &module.types[paths.ty].inner else {
        panic!("paths")
    };
    let TypeInner::Struct { members, .. } = &module.types[*base].inner else {
        panic!("path")
    };
    let pixel = members
        .iter()
        .find(|field| field.name.as_deref() == Some("pixel"))
        .unwrap();
    let (header, stride) = (paths.offset as usize, *stride as usize);
    assert_eq!(wire::BYTES, header + wire::CAPACITY * stride);
    (header, stride, pixel.offset as usize)
}

fn check_queue(gpu: &GpuDevice, target: &Target, layout: (usize, usize, usize)) -> (usize, usize) {
    let q = target.continuation.as_ref().unwrap();
    let (start, stride, pixel) = layout;
    let read = |b: &wgpu::Buffer, len: usize| {
        gpu.queue
            .read_buffer(&gpu.device, b.slice(..len as u64))
            .unwrap()
    };
    let head: Vec<u32> = bytemuck::pod_collect_to_vec(&read(&q.paths, start));
    let (valid, attempted) = (head[0] as usize, head[2] as usize);
    assert_eq!(valid, attempted.min(wire::CAPACITY));
    assert_eq!(head[5] as usize, valid);
    let args: Vec<u32> = bytemuck::pod_collect_to_vec(&read(&q.args, wire::ARGS));
    assert_eq!(
        args,
        [
            valid.div_ceil(wire::EDGE * wire::EDGE) as u32,
            (wire::EDGE / wire::GUARDED_HEIGHT) as u32,
            1
        ]
    );
    let mut seen = vec![false; (target.width * target.height) as usize];
    let data = read(&q.paths, start + valid * stride);
    for slot in data[start..].chunks_exact(stride) {
        let id = u32::from_le_bytes(slot[pixel..pixel + 4].try_into().unwrap()) as usize;
        assert!(
            id < seen.len() && !seen[id],
            "invalid or repeated pixel {id}"
        );
        seen[id] = true;
    }
    (valid, attempted)
}

#[test]
#[ignore = "requires a Metal ray query device"]
fn overflow_and_sparse_tail_finish_each_pixel_once() {
    let _test = crate::abi_test_lock();
    let _entry = crate::entry_lock();
    let gpu = GpuDevice::with_backend(1).unwrap();
    if gpu.info.backend != wgpu::Backend::Metal {
        return;
    }
    let (renderer, retained, camera) = fog_renderer(&gpu);
    let packet = |size, mode| target(&retained, &camera, size, mode, 0);
    let size = [1025, 769];
    let dense = packet(size, wire::COUNT);
    let layout = queue_layout(dense.shader.as_ref().unwrap());
    let mut queued = renderer.target(dense, size, None).unwrap();
    renderer.add_samples(&mut queued, 1).unwrap();
    let (count, attempted) = check_queue(&gpu, &queued, layout);
    assert!(attempted > count, "dense fog must saturate the queue");
    let mut control = renderer
        .target(packet(size, wire::BOX), size, None)
        .unwrap();
    renderer.add_samples(&mut control, 1).unwrap();
    let read = |t: &Target, kind| {
        gpu.queue
            .read_buffer(&gpu.device, t.output(kind).unwrap().slice(..))
            .unwrap()
    };
    for kind in 0..4 {
        let plane = read(&queued, kind);
        assert!(
            plane == read(&control, kind),
            "overflow changed plane {kind}"
        );
        if kind == 1 {
            assert!(
                plane
                    .chunks_exact(16)
                    .all(|p| p[12..] == 1f32.to_le_bytes())
            );
        }
    }
    let size = [9, 5];
    let mut sparse = renderer
        .target(packet(size, wire::COUNT), size, Some(queued))
        .unwrap();
    let tiles = [0, 3, 2, 1, 1, 0];
    renderer.set_sample_tiles(&mut sparse, &tiles, 4).unwrap();
    renderer.add_samples(&mut sparse, 3).unwrap();
    let (tail, _) = check_queue(&gpu, &sparse, layout);
    assert!(tail > 0 && tail <= wire::EDGE * wire::EDGE);
    renderer.add_samples(&mut sparse, 1).unwrap();
    assert_eq!(check_queue(&gpu, &sparse, layout), (0, 0));
    for (i, p) in read(&sparse, 1).chunks_exact(16).enumerate() {
        let (x, y) = (i % 9, 4 - i / 9);
        assert_eq!(p[12..], (tiles[y / 4 * 3 + x / 4] as f32).to_le_bytes());
    }
    let mut production = renderer
        .target(packet(size, wire::COMPACT), size, Some(sparse))
        .unwrap();
    assert!(
        !production
            .continuation
            .as_ref()
            .unwrap()
            .paths
            .usage()
            .contains(wgpu::BufferUsages::COPY_SRC)
    );
    renderer
        .set_sample_tiles(&mut production, &tiles, 4)
        .unwrap();
    renderer.add_samples(&mut production, 4).unwrap();
    let mut plain = renderer
        .target(packet(size, wire::BOX), size, Some(control))
        .unwrap();
    renderer.set_sample_tiles(&mut plain, &tiles, 4).unwrap();
    renderer.add_samples(&mut plain, 4).unwrap();
    for kind in 0..4 {
        assert!(
            read(&plain, kind) == read(&production, kind),
            "partial tail changed plane {kind}"
        );
    }
    let default = renderer
        .target(packet(size, 0), size, Some(production))
        .unwrap();
    assert!(default.continuation.is_none());
}
