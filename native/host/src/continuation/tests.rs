mod automatic;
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
            crate::scene::TargetInputs::Beauty,
            false,
            false,
            None,
            request,
        )
        .unwrap()
}

#[test]
fn automatic_default_overrides_and_device_limits() {
    let mode = |name| Config::parse(name, None).mode;
    assert_eq!(mode(None), wire::PROBE);
    assert_eq!(mode(Some("off")), 0);
    assert_eq!(mode(Some("auto")), wire::PROBE);
    assert_eq!(mode(Some("on")), wire::ON);
    assert_eq!(mode(Some("fixed")), 0);
    assert_eq!(Config::parse(Some("fixed"), Some("256")).budget, 256);
    assert_eq!(Config::parse(Some("fixed"), Some("384")), Config::default());
    assert_eq!(mode(Some("unknown")), 0);
    assert_eq!(mode(Some("surface")), wire::SURFACE);
    assert_eq!(mode(Some("compact")), wire::COMPACT);
    assert_eq!(mode(Some("count")), wire::COUNT);
    let automatic = Config::parse(None, None);
    assert_eq!(automatic.for_target(false), automatic);
    let material = automatic.for_target(true);
    assert_eq!(material.mode, wire::MATERIAL);
    assert_eq!(material.budget, automatic.budget);
    for mib in TIERS {
        let capped = Config::parse(None, Some(&mib.to_string())).for_target(true);
        assert_eq!(capped.mode, wire::MATERIAL);
        assert_eq!(capped.budget, mib);
    }
    assert_eq!(
        Config::parse(None, Some(&(TIERS[0] - 1).to_string()))
            .for_target(true)
            .mode,
        wire::PROBE
    );
    assert_eq!(Config::parse(Some("off"), None).for_target(true).mode, 0);
    assert_eq!(
        argument_bytes(true, wire::MATERIAL),
        wire::DRAW_ARGS + wire::ARGS
    );
    assert_eq!(argument_bytes(false, wire::MATERIAL), wire::ARGS);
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
fn rejected_requests_explain_why_they_are_disabled() {
    for (mode, budget, reason) in [
        ("unknown", None, "unknown mode"),
        ("fixed", None, "explicit"),
        ("fixed", Some("65"), "tier"),
        ("on", Some("100"), "tier"),
        ("auto", Some("large"), "integer"),
    ] {
        let error = Config::checked(Some(mode), budget).unwrap_err();
        assert!(error.contains(reason));
        assert_eq!(Config::parse(Some(mode), budget), Config::default());
    }
    assert!(Config::checked(Some("off"), Some("invalid")).is_ok());
    assert_eq!(
        Config::checked(Some("auto"), Some("100")).unwrap().budget,
        100
    );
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
        // An all-zero volume table is normalized to the ordinary surface scene.
        let surface = if densities.iter().all(|&d| d == 0.) {
            wire::SURFACE
        } else {
            0
        };
        assert_eq!(packet(wire::SURFACE, 0).volume, surface);
        for request in [wire::BOX, wire::COMPACT, wire::COUNT] {
            let specialized = packet(request, 0);
            assert_eq!(specialized.volume, if eligible { request } else { 0 });
            assert_eq!(specialized.trace, original.trace);
            assert_eq!(specialized.camera, original.camera);
            assert_eq!(specialized.frame, original.frame);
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

// Closed diffuse box with the camera at the origin. All faces point inwards.
fn room() -> (Vec<u8>, usize) {
    use layout::{geometry as g, material as m};
    let mut w: Vec<u32> = bytemuck::pod_collect_to_vec(&scene::tests::input());
    let camera = w[h::CAMERA_OFFSET] as usize * layout::WORD_BYTES;
    let geo = w[h::GEOMETRY_OFFSET] as usize;
    let material = w[h::MATERIAL_OFFSET] as usize;
    let color = material + m::BASE_COLOR;
    w[color..color + 3].fill(0.96f32.to_bits());
    let emission = material + m::EMISSION_COLOR;
    w[emission..emission + 3].fill(0.6f32.to_bits());
    w[material + m::EMISSION_LUMINANCE] = 0.1f32.to_bits();
    w.truncate(w[geo + g::POSITION] as usize);
    for i in 0..8 {
        for bit in [1, 2, 4] {
            w.push(if i & bit == 0 { -1f32 } else { 1f32 }.to_bits());
        }
    }
    w[geo + g::VERTEX_COUNT] = 8;
    w[geo + g::INDICES] = w.len() as u32;
    for [a, b, c, d] in [
        [0, 1, 3, 2],
        [4, 6, 7, 5],
        [0, 2, 6, 4],
        [1, 5, 7, 3],
        [0, 4, 5, 1],
        [2, 3, 7, 6],
    ] {
        w.extend([a, b, c, a, c, d]);
    }
    w[geo + g::INDEX_COUNT] = w.len() as u32 - w[geo + g::INDICES];
    w[h::LENGTH] = w.len() as u32;
    (bytemuck::cast_slice(&w).to_vec(), camera)
}

#[test]
fn surface_is_explicit_and_requires_ordinary_sobol_paths() {
    let _test = crate::abi_test_lock();
    let _entry = crate::entry_lock();
    runtime::init();
    let (input, offset) = room();
    let (_, _, retained) = scene::prepare_retained(&input, true).unwrap();
    let get = |request, sampling| {
        target(
            &retained,
            &input[offset..offset + 128],
            [65, 37],
            request,
            sampling,
        )
    };
    let original = get(0, 0);
    let x = get(wire::SURFACE, 0);
    assert_eq!(x.volume, wire::SURFACE);
    queue_layout(x.shader.as_ref().unwrap());
    assert_eq!(x.camera, original.camera);
    assert_eq!(x.trace, original.trace);
    assert_eq!(x.frame, original.frame);
    assert_eq!(get(wire::COMPACT, 0).volume, 0);
    assert_eq!(get(wire::SURFACE, 1).volume, 0);
    assert_eq!(get(wire::SURFACE, 2).volume, 0);
    assert_eq!(get(0, 0).shader, original.shader);
}

fn budget_mib() -> usize {
    Config::parse(
        Some("on"),
        std::env::var("MUTRACER_NATIVE_CONTINUATION_MIB")
            .ok()
            .as_deref(),
    )
    .budget
}

fn make_target(
    renderer: &GpuScene,
    packet: scene::TargetPacket,
    size: [u32; 2],
    previous: Option<Target>,
) -> Result<Target> {
    let config = Config {
        mode: packet.volume,
        budget: budget_mib(),
    };
    let request = plan(
        config,
        renderer,
        &Default::default(),
        false,
        previous.as_ref(),
        size,
        &[0; 128],
    );
    let packet = std::cell::RefCell::new(Some(packet));
    let prepared = request.packet(|mode| {
        assert_eq!(mode, config.mode);
        Ok(packet.borrow_mut().take().unwrap())
    })?;
    renderer.target(prepared, size, previous)
}

fn make_renderer(
    gpu: &GpuDevice,
    (input, offset): (Vec<u8>, usize),
) -> (GpuScene, scene::PreparedState, Vec<u8>) {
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
    (renderer, retained, input[offset..offset + 128].to_vec())
}

#[test]
#[ignore = "requires a Metal ray query device"]
fn fog_queue_accumulates_a_nonzero_prefix_and_reuses_scratch() {
    let _test = crate::abi_test_lock();
    let _entry = crate::entry_lock();
    let gpu = GpuDevice::with_fragment_request(1, false).unwrap();
    if gpu.info.backend != wgpu::Backend::Metal {
        return;
    }
    compare_batches(&gpu, fog(&[1.0]), wire::BOX, wire::COUNT);
}

#[test]
#[ignore = "requires a Metal ray query device"]
fn tracked_queue_preserves_camera_guides_and_scattering() {
    let _test = crate::abi_test_lock();
    let _entry = crate::entry_lock();
    let gpu = GpuDevice::with_fragment_request(1, false).unwrap();
    if gpu.info.backend != wgpu::Backend::Metal {
        return;
    }
    compare_batches(&gpu, tracked_fog(), 0, wire::COUNT);
}

fn tracked_fog() -> (Vec<u8>, usize) {
    let (input, camera) = fog(&[1.0, 0.1]);
    let mut words: Vec<u32> = bytemuck::pod_collect_to_vec(&input);
    let base = words[h::VOLUMES] as usize + table::DATA;
    words[base + v::HAS_NOISE] = 1;
    words[base + v::SIZE..base + v::SIZE + 3].fill(2f32.to_bits());
    words[base + v::OCTAVES] = 3;
    words[base + v::COVERAGE] = 0.75f32.to_bits();
    words[base + v::SOFTNESS] = 0.4f32.to_bits();
    words[base + v::WARP] = 0.5f32.to_bits();
    words[base + v::EDGE_FADE] = 0.2f32.to_bits();
    (bytemuck::cast_slice(&words).to_vec(), camera)
}

#[test]
#[ignore = "requires a Metal ray query device"]
fn surface_accumulates_a_nonzero_prefix_and_reuses_scratch() {
    let _test = crate::abi_test_lock();
    let _entry = crate::entry_lock();
    let gpu = GpuDevice::with_fragment_request(1, false).unwrap();
    if gpu.info.backend != wgpu::Backend::Metal {
        return;
    }
    compare_batches(&gpu, room(), 0, wire::SURFACE);
}

fn compare_batches(gpu: &GpuDevice, input: (Vec<u8>, usize), plain: usize, mode: usize) {
    let (renderer, retained, camera) = make_renderer(gpu, input);
    let make = |size, mode, previous| {
        let packet = target(&retained, &camera, size, mode, 0);
        make_target(&renderer, packet, size, previous).unwrap()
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
    options.direct = true;
    assert!(!eligible(&renderer, &options, false));
    options.direct = false;
    options.pixel_list = true;
    assert!(!eligible(&renderer, &options, false));
    assert!(prepare(wire::COMPACT, None).is_err());
    let mut normal = make(size, plain, None);
    assert!(normal.continuation.is_none());
    renderer.add_samples(&mut normal, 8).unwrap();
    let mut expected = read(&normal);
    if mode == wire::SURFACE {
        assert!(
            expected[0]
                .chunks_exact(16)
                .any(|p| f32::from_le_bytes(p[..4].try_into().unwrap()) > 0.)
        );
        // Compare surface continuation against ordinary tracing with tolerance,
        // then require identical outputs when splitting the same eight samples.
        let mut clean = make(size, mode, None);
        renderer.add_samples(&mut clean, 8).unwrap();
        let reference = read(&clean);
        for (kind, (a, b)) in reference.iter().zip(&expected).enumerate() {
            compare_surface(kind, a, b, 8);
        }
        expected = reference;
    }
    let mut queued = make(size, mode, Some(normal));
    renderer.add_samples(&mut queued, 4).unwrap();
    let scratch = queued.continuation.as_ref().unwrap().paths.clone();
    let header: Vec<u32> = bytemuck::pod_collect_to_vec(
        &gpu.queue
            .read_buffer(&gpu.device, scratch.slice(..24))
            .unwrap(),
    );
    assert!(header[0] > 0);
    if mode == wire::COUNT {
        assert_eq!(header[0], header[5]);
    }
    renderer.add_samples(&mut queued, 4).unwrap();
    for (actual, reference) in read(&queued).iter().zip(expected) {
        assert!(
            actual == &reference,
            "continuation changed a sampling plane"
        );
    }
    let resized = make([63, 31], mode, Some(queued));
    assert_eq!(resized.continuation.unwrap().paths, scratch);
}

#[test]
fn incompatible_target_requests_keep_the_ordinary_variant() {
    let _test = crate::abi_test_lock();
    let _entry = crate::entry_lock();
    runtime::init();
    for ((input, offset), request) in [(fog(&[0.1]), wire::COMPACT), (room(), wire::SURFACE)] {
        for hardware in [false, true] {
            let (_, _, retained) = scene::prepare_retained(&input, hardware).unwrap();
            for (frame, reflected, center, caustic_flags) in [
                (false, false, false, 0),
                (true, false, false, 0),
                (false, true, false, 0),
                (false, false, true, 0),
                (false, false, false, 6),
            ] {
                let packet = |mode, bounces| {
                    retained
                        .target_with_reflections(
                            &settings::RenderSettings {
                                caustic_flags,
                                bounces,
                                ..Default::default()
                            },
                            [17, 11],
                            0,
                            0,
                            hardware,
                            &input[offset..offset + 128],
                            &Default::default(),
                            if frame {
                                scene::TargetInputs::Independent
                            } else {
                                scene::TargetInputs::Beauty
                            },
                            reflected,
                            center,
                            None,
                            mode,
                        )
                        .unwrap()
                };
                if hardware && !(frame || reflected || center || caustic_flags != 0) {
                    if request == wire::SURFACE {
                        for bounces in [7, 8, 9, 15] {
                            assert_eq!(packet(request, bounces).volume, request);
                        }
                        for bounces in [4, 5] {
                            let fallback = packet(request, bounces);
                            assert_eq!(fallback.volume, 0);
                            assert_eq!(fallback.shader, packet(0, bounces).shader);
                        }
                    }
                    continue;
                }
                let actual = packet(request, 6);
                assert_eq!(actual.volume, 0);
                assert_eq!(actual.shader, packet(0, 6).shader);
            }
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
    let size = q.paths.size() as usize;
    let capacity = (size - start) / stride;
    assert_eq!(size, start + capacity * stride);
    assert_eq!(capacity, TEST_SLOTS);
    assert_eq!(valid, attempted.min(capacity));
    eprintln!("queue bytes={size} capacity={capacity} attempts={attempted} valid={valid}");
    if q.mode == wire::COUNT {
        assert_eq!(head[5] as usize, valid);
    }
    let args: Vec<u32> = bytemuck::pod_collect_to_vec(&read(
        &q.dispatch().unwrap().args,
        argument_bytes(target.raster.fragment, q.mode),
    ));
    if target.raster.fragment {
        assert_eq!(head[1], wire::RESUME_WIDTH as u32);
        let rows = valid.div_ceil(wire::RESUME_WIDTH) as u32;
        let height = capacity.div_ceil(wire::RESUME_WIDTH) as u32;
        assert_eq!(
            args,
            [6, u32::from(valid > 0), ((height << 16) | rows) * 6, 0]
        );
    } else {
        assert_eq!(args, [valid.div_ceil(wire::EDGE * wire::EDGE) as u32, 1, 1]);
    }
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

// Each strip resets the counter. Inject a small queue so a single strip
// really overflows, even on the conservative compute budget.
const TEST_SLOTS: usize = 2049;

fn bounded_target(
    renderer: &GpuScene,
    packet: scene::TargetPacket,
    size: [u32; 2],
    previous: Option<Target>,
) -> Target {
    let config = Config {
        mode: packet.volume,
        budget: budget_mib(),
    };
    let request = plan(
        config,
        renderer,
        &Default::default(),
        false,
        previous.as_ref(),
        size,
        &[0; 128],
    );
    let packet = std::cell::RefCell::new(Some(packet));
    let prepared = request
        .try_packet(
            |_| Ok(packet.borrow_mut().take().unwrap()),
            |plan, mode| {
                Queue::new(
                    &plan.device,
                    mode,
                    wire::HEADER + TEST_SLOTS * wire::STRIDE,
                    plan.controls.as_ref(),
                    plan.fragment,
                )
            },
        )
        .unwrap();
    renderer.target(prepared, size, previous).unwrap()
}

#[test]
#[ignore = "requires a Metal ray query device"]
fn overflow_and_sparse_tail_finish_each_pixel_once() {
    let _test = crate::abi_test_lock();
    let _entry = crate::entry_lock();
    for fragment in [false, true] {
        check_fog_overflow(fragment);
    }
}
fn check_fog_overflow(fragment: bool) {
    let gpu = GpuDevice::with_fragment_request(1, fragment).unwrap();
    if gpu.info.backend != wgpu::Backend::Metal {
        return;
    }
    let (renderer, retained, camera) = make_renderer(&gpu, fog(&[1.0]));
    let packet = |size, mode| target(&retained, &camera, size, mode, 0);
    let size = [257, 153];
    let dense = packet(size, wire::COUNT);
    let layout = queue_layout(dense.shader.as_ref().unwrap());
    let mut queued = bounded_target(&renderer, dense, size, None);
    renderer.add_samples(&mut queued, 1).unwrap();
    let (count, attempted) = check_queue(&gpu, &queued, layout);
    assert!(attempted > count, "dense fog must saturate the queue");
    let mut control = make_target(&renderer, packet(size, wire::BOX), size, None).unwrap();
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
    let mut sparse = bounded_target(&renderer, packet(size, wire::COUNT), size, Some(queued));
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
    let mut production =
        make_target(&renderer, packet(size, wire::COMPACT), size, Some(sparse)).unwrap();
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
    let mut plain = make_target(&renderer, packet(size, wire::BOX), size, Some(control)).unwrap();
    renderer.set_sample_tiles(&mut plain, &tiles, 4).unwrap();
    renderer.add_samples(&mut plain, 4).unwrap();
    for kind in 0..4 {
        assert!(
            read(&plain, kind) == read(&production, kind),
            "partial tail changed plane {kind}"
        );
    }
    let default = make_target(&renderer, packet(size, 0), size, Some(production)).unwrap();
    assert!(default.continuation.is_none());
}

fn compare_surface(kind: usize, actual: &[u8], reference: &[u8], samples: u32) {
    assert_eq!(actual.len(), reference.len());
    if kind != 3 || samples == 1 {
        assert!(actual == reference, "different plane {kind}");
        return;
    }
    // ShadowCatcherAccumulation has mask, background and moments. Metal
    // variants may round the repeated multiply-add in moments.y differently.
    // Keep the first moment, alpha, catcher counts and every other word exact.
    for (i, (a, b)) in actual
        .chunks_exact(4)
        .zip(reference.chunks_exact(4))
        .enumerate()
    {
        if i % 12 == 9 {
            let x = f32::from_le_bytes(a.try_into().unwrap());
            let y = f32::from_le_bytes(b.try_into().unwrap());
            assert!(
                x.is_finite() && y.is_finite() && x.to_bits().abs_diff(y.to_bits()) <= 3,
                "second moment at {i}: {x} vs {y}"
            );
        } else {
            assert_eq!(a, b, "different auxiliary word {i}");
        }
    }
}

#[test]
#[ignore = "requires a Metal ray query device"]
fn surface_overflow_resizes_and_disables_cleanly() {
    let _test = crate::abi_test_lock();
    let _entry = crate::entry_lock();
    for fragment in [false, true] {
        check_surface_overflow(fragment);
    }
}
fn check_surface_overflow(fragment: bool) {
    let gpu = GpuDevice::with_fragment_request(1, fragment).unwrap();
    if gpu.info.backend != wgpu::Backend::Metal {
        return;
    }
    let (renderer, retained, camera) = make_renderer(&gpu, room());
    let mut previous = None;
    let dense = [257, 153];
    for (size, spp) in [(dense, 1), ([33, 29], 8)] {
        let packet = |mode| target(&retained, &camera, size, mode, 0);
        let x = packet(wire::SURFACE);
        let layout = queue_layout(x.shader.as_ref().unwrap());
        let mut queued = bounded_target(&renderer, x, size, previous.take());
        let mut control = make_target(&renderer, packet(0), size, None).unwrap();
        assert!(control.continuation.is_none());
        renderer.add_samples(&mut queued, spp).unwrap();
        renderer.add_samples(&mut control, spp).unwrap();
        let (n, attempts) = check_queue(&gpu, &queued, layout);
        assert!(n > 0);
        assert_eq!(attempts > n, spp == 1);
        for kind in 0..4 {
            let read = |t: &Target| {
                gpu.queue
                    .read_buffer(&gpu.device, t.output(kind).unwrap().slice(..))
                    .unwrap()
            };
            let plane = read(&queued);
            compare_surface(kind as usize, &plane, &read(&control), spp);
            if kind == 1 {
                assert!(
                    plane
                        .chunks_exact(16)
                        .all(|p| p[12..] == (spp as f32).to_le_bytes())
                );
            }
        }
        previous = Some(queued);
    }
    let size = [73, 39];
    let plain = make_target(
        &renderer,
        target(&retained, &camera, size, 0, 0),
        size,
        previous,
    )
    .unwrap();
    assert!(plain.continuation.is_none());
}

#[test]
fn budget_uses_the_tightest_binding_buffer_or_dispatch_limit() {
    let mut limits = wgpu::Limits::default();
    limits.max_buffer_size = u32::MAX as u64;
    limits.max_storage_buffer_binding_size = u32::MAX as u64;
    for m in TIERS {
        let size = allocation(&limits, m).unwrap();
        let slots = (size - wire::HEADER) / wire::STRIDE;
        let per_group = wire::EDGE * wire::EDGE;
        let max = limits.max_compute_workgroups_per_dimension as usize;
        let budget = m * 1024 * 1024;
        assert!(size + argument_bytes(true, wire::MATERIAL) <= budget);
        assert!(slots.div_ceil(per_group) <= max);
        assert!(slots == max * per_group || size + wire::ARGS + wire::STRIDE > budget);
    }
    let tighter = wire::BYTES + wire::STRIDE;
    limits.max_buffer_size = (tighter + 1) as u64;
    assert_eq!(allocation(&limits, 512), Some(tighter));
    limits.max_storage_buffer_binding_size = wire::BYTES as u64;
    assert_eq!(allocation(&limits, 512), Some(wire::BYTES));
    limits.max_storage_buffer_binding_size -= 1;
    assert_eq!(allocation(&limits, 512), None);
}

#[cfg(target_os = "macos")]
#[test]
#[ignore = "requires a Metal ray query device"]
fn metal_indirect_resume_matches_compute_on_odd_and_even_rasters() {
    let _test = crate::abi_test_lock();
    let _entry = crate::entry_lock();
    let compute = GpuDevice::with_fragment_request(1, false).unwrap();
    let raster = GpuDevice::with_fragment_request(1, true).unwrap();
    for (input, mode) in [
        (room(), wire::SURFACE),
        (fog(&[0.3]), wire::COUNT),
        (tracked_fog(), wire::COUNT),
    ] {
        let run = |gpu: &GpuDevice, fragment: bool| {
            let (renderer, retained, camera) = make_renderer(gpu, input.clone());
            let mut previous = None;
            let mut images = vec![];
            for size in [[256, 128], [257, 131], [65, 37], [769, 701]] {
                let packet = target(&retained, &camera, size, mode, 0);
                let mut t = make_target(&renderer, packet, size, previous.take()).unwrap();
                assert_eq!(t.raster.fragment, fragment);
                renderer.add_samples(&mut t, 1).unwrap();
                renderer.add_samples(&mut t, 3).unwrap();
                let queue = t.continuation.as_ref().unwrap();
                let head: Vec<u32> = bytemuck::pod_collect_to_vec(
                    &gpu.queue
                        .read_buffer(&gpu.device, queue.paths.slice(..24))
                        .unwrap(),
                );
                assert!(head[0] > 0);
                if mode == wire::COUNT {
                    assert_eq!(head[0], head[5]);
                }
                for kind in 0..4 {
                    images.push(
                        gpu.queue
                            .read_buffer(&gpu.device, t.output(kind).unwrap().slice(..))
                            .unwrap(),
                    );
                }
                previous = Some(t);
            }
            images
        };
        let expected = run(&compute, false);
        for (i, (a, b)) in run(&raster, true).iter().zip(expected).enumerate() {
            assert_eq!(a.len(), b.len());
            let mismatch = a.iter().zip(&b).position(|(x, y)| x != y);
            assert_eq!(mismatch, None, "mode {mode}, plane {i}");
        }
    }
}
