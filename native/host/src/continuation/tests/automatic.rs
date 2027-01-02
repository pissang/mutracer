use super::*;

#[test]
fn generic_requests_use_the_right_integrator_and_preserve_the_frame() {
    let _test = crate::abi_test_lock();
    let _entry = crate::entry_lock();
    runtime::init();
    for ((input, offset), queued) in [
        (room(), wire::SURFACE),
        (fog(&[0.3]), wire::COMPACT),
        (tracked_fog(), wire::COMPACT),
    ] {
        let (_, _, retained) = scene::prepare_retained(&input, true).unwrap();
        let get = |mode, pattern| {
            target(
                &retained,
                &input[offset..offset + 128],
                [129, 65],
                mode,
                pattern,
            )
        };
        let original = get(0, 0);
        assert_eq!(get(wire::ON, 0).shader, get(queued, 0).shader);
        let probe = get(wire::PROBE, 0);
        assert_eq!(probe.volume, wire::PROBE);
        assert_eq!(probe.camera, original.camera);
        assert_eq!(probe.trace, original.trace);
        assert_eq!(probe.frame, original.frame);
        let module = wgpu::naga::front::wgsl::parse_str(probe.shader.as_ref().unwrap()).unwrap();
        let (_, survey) = module
            .global_variables
            .iter()
            .find(|(_, v)| {
                v.binding.as_ref().is_some_and(|b| {
                    b.group == layout::group::OUTPUT as u32 && b.binding == wire::BINDING as u32
                })
            })
            .unwrap();
        assert!(matches!(
            module.types[survey.ty].inner,
            wgpu::naga::TypeInner::Array { stride: 4, .. }
        ));
        for request in [wire::PROBE, wire::ON] {
            assert_eq!(get(request, 1).volume, 0);
            assert_eq!(get(request, 2).volume, 0);
        }
        assert_eq!(get(0, 0).shader, original.shader);
    }
}

#[test]
#[ignore = "requires a Metal ray query device"]
fn automatic_survey_selects_reuses_and_falls_back() {
    let _test = crate::abi_test_lock();
    let _entry = crate::entry_lock();
    let gpu = GpuDevice::with_fragment_request(1, false).unwrap();
    if gpu.info.backend != wgpu::Backend::Metal {
        return;
    }
    let (mut renderer, retained, camera) = make_renderer(&gpu, room());
    let size = [641, 363];
    let build = |mode| Ok(target(&retained, &camera, size, mode, 0));
    let view = &camera[..].try_into().unwrap();
    let auto = Config::parse(Some("auto"), None);
    let select = |r: &GpuScene, previous: Option<&Target>, config| {
        plan(config, r, &Default::default(), false, previous, size, view)
    };
    let low = Config::parse(Some("auto"), Some("32"));
    assert_eq!(select(&renderer, None, low).mode, 0);
    let request = select(&renderer, None, auto);
    assert_eq!(request.mode, wire::PROBE);
    let fallback = request
        .try_packet(build, |_, _| Err("allocation refused".into()))
        .unwrap();
    assert_eq!(fallback.volume, 0);
    assert!(fallback.scratch.is_none());
    let mut ordinary = renderer.target(fallback, size, None).unwrap();
    renderer.add_samples(&mut ordinary, 1).unwrap();
    // Drop an unused target. A different context can no longer wait on it.
    let request = select(&renderer, None, auto);
    let unused = renderer
        .target(request.packet(build).unwrap(), size, None)
        .unwrap();
    request.publish(&mut renderer, &unused);
    assert_eq!(select(&renderer, None, auto).mode, wire::BOX);
    drop(unused);
    // Keep the next producer alive without ever submitting it. The other
    // context first renders ordinary targets, then takes over the survey.
    let request = select(&renderer, None, auto);
    assert_eq!(request.mode, wire::PROBE);
    let idle = renderer
        .target(request.packet(build).unwrap(), size, None)
        .unwrap();
    request.publish(&mut renderer, &idle);
    let mut previous = None;
    for _ in 1..adaptive::REFRESH {
        let request = select(&renderer, previous.as_ref(), auto);
        assert_eq!(request.mode, wire::BOX);
        let frame = renderer
            .target(request.packet(build).unwrap(), size, previous.take())
            .unwrap();
        request.publish(&mut renderer, &frame);
        assert!(frame.continuation.is_none());
        previous = Some(frame);
    }
    let mut reused = None;
    for expected in [wire::PROBE, wire::ON, wire::ON] {
        let request = select(&renderer, previous.as_ref(), auto);
        assert_eq!(request.mode, expected);
        let packet = request.packet(build).unwrap();
        let mut frame = renderer.target(packet, size, previous.take()).unwrap();
        request.publish(&mut renderer, &frame);
        if expected == wire::PROBE {
            // Changing render settings before sampling must not strand the survey.
            let request = select(&renderer, Some(&frame), auto);
            assert_eq!(request.mode, wire::PROBE);
            let paths = frame.continuation.as_ref().unwrap().paths.clone();
            frame = renderer
                .target(request.packet(build).unwrap(), size, Some(frame))
                .unwrap();
            request.publish(&mut renderer, &frame);
            assert_eq!(frame.continuation.as_ref().unwrap().paths, paths);
        }
        renderer.add_samples(&mut frame, 1).unwrap();
        let q = frame.continuation.as_ref().unwrap();
        if expected == wire::ON {
            if let Some(buffer) = reused.take() {
                assert_eq!(buffer, q.paths);
            }
            reused = Some(q.paths.clone());
        }
        for kind in 0..4 {
            let read = |t: &Target| {
                gpu.queue
                    .read_buffer(&gpu.device, t.output(kind).unwrap().slice(..))
                    .unwrap()
            };
            compare_surface(kind as usize, &read(&frame), &read(&ordinary), 1);
        }
        previous = Some(frame);
    }
    drop(idle);
    let other = [577, 337];
    let thumbnail = |r: &GpuScene| plan(auto, r, &Default::default(), false, None, other, view);
    let request = thumbnail(&renderer);
    assert_eq!(request.mode, wire::PROBE);
    let packet = request
        .packet(|mode| Ok(target(&retained, &camera, other, mode, 0)))
        .unwrap();
    let mut thumb = renderer.target(packet, other, None).unwrap();
    request.publish(&mut renderer, &thumb);
    assert_eq!(select(&renderer, previous.as_ref(), auto).mode, wire::ON);
    renderer.add_samples(&mut thumb, 1).unwrap();
    assert_eq!(thumbnail(&renderer).mode, wire::ON);
    renderer
        .continuation
        .invalidate(&[commit_plan::Step::Transform(vec![])]);
    assert_eq!(select(&renderer, previous.as_ref(), auto).mode, wire::ON);
    let request = select(&renderer, previous.as_ref(), auto);
    let fallback = request
        .try_packet(build, |_, _| Err("allocation refused".into()))
        .unwrap();
    assert_eq!(fallback.volume, 0);
    assert!(
        renderer
            .target(fallback, size, previous)
            .unwrap()
            .continuation
            .is_none()
    );
    renderer
        .continuation
        .invalidate(&[commit_plan::Step::Geometry(vec![])]);
    assert_eq!(thumbnail(&renderer).mode, wire::PROBE);
    assert_eq!(select(&renderer, None, auto).mode, wire::PROBE);
    let request = select(&renderer, None, auto);
    let mut probe = renderer
        .target(request.packet(build).unwrap(), size, None)
        .unwrap();
    request.publish(&mut renderer, &probe);
    assert!(!probe.continuation.as_ref().unwrap().needs_replan());
    renderer.add_samples(&mut probe, 1).unwrap();
    assert!(probe.continuation.as_ref().unwrap().needs_replan());
    assert_eq!(select(&renderer, Some(&probe), auto).mode, wire::ON);
    for kind in 0..4 {
        let read = |t: &Target| {
            gpu.queue
                .read_buffer(&gpu.device, t.output(kind).unwrap().slice(..))
                .unwrap()
        };
        compare_surface(kind as usize, &read(&probe), &read(&ordinary), 1);
    }
}

#[test]
#[ignore = "requires a Metal ray query device"]
fn refresh_keeps_dispatch_and_counts_each_credited_target_once() {
    let _test = crate::abi_test_lock();
    let _entry = crate::entry_lock();
    let gpu = GpuDevice::with_fragment_request(1, false).unwrap();
    if gpu.info.backend != wgpu::Backend::Metal {
        return;
    }
    let (mut renderer, retained, camera) = make_renderer(&gpu, room());
    let size = [641, 363];
    let view = camera.as_slice().try_into().unwrap();
    let build = |mode| Ok(target(&retained, &camera, size, mode, 0));
    let auto = Config::parse(Some("auto"), None);
    let mut previous = None;
    let mut scratch = None;
    let mut reference: Option<Vec<Vec<u8>>> = None;
    for i in 0..=adaptive::REFRESH + 1 {
        for _ in 0..2 {
            let request = plan(
                auto,
                &renderer,
                &Default::default(),
                false,
                previous.as_ref(),
                size,
                view,
            );
            assert_eq!(request.mode, if i == 0 { wire::PROBE } else { wire::ON });
            let frame = renderer
                .target(request.packet(build).unwrap(), size, previous.take())
                .unwrap();
            request.publish(&mut renderer, &frame);
            let queue = frame.continuation.as_ref().unwrap();
            assert_eq!(queue.dispatch().is_some(), i != 0);
            assert_eq!(queue.probe.is_some(), i == 0 || i == adaptive::REFRESH);
            if i != 0 {
                assert_eq!(
                    scratch.get_or_insert_with(|| queue.paths.clone()),
                    &queue.paths
                );
            }
            previous = Some(frame);
        }
        let frame = previous.as_mut().unwrap();
        renderer.add_samples(frame, 4).unwrap();
        renderer.add_samples(frame, 4).unwrap();
        if i <= 1 || i >= adaptive::REFRESH {
            let data: Vec<_> = (0..4)
                .map(|kind| {
                    gpu.queue
                        .read_buffer(&gpu.device, frame.output(kind).unwrap().slice(..))
                        .unwrap()
                })
                .collect();
            assert!(
                data[1]
                    .chunks_exact(16)
                    .all(|p| p[12..] == 8f32.to_le_bytes())
            );
            // Survey and compact kernels can round the shadow second moment
            // differently. Check beauty and guides across that switch. For the
            // header readback itself require all planes to match ordinary
            // compaction byte for byte, including every shadow moment.
            if let Some(expected) = &reference {
                for (kind, (a, b)) in data.iter().zip(expected).enumerate() {
                    if i != 1 || kind != 3 {
                        assert!(a == b, "input {i} changed plane {kind}");
                    }
                }
            }
            if i <= 1 {
                reference = Some(data);
            }
        }
    }
}

#[test]
fn viewport_and_beauty_share_surface_and_volume_queues() {
    let _test = crate::abi_test_lock();
    let _entry = crate::entry_lock();
    runtime::init();
    for ((input, offset), hardware, volume) in [
        (room(), true, false),
        (room(), false, false),
        (fog(&[0.3]), true, true),
        (tracked_fog(), true, true),
    ] {
        let (_, _, retained) = scene::prepare_retained(&input, hardware).unwrap();
        for mode in [wire::ON, wire::PROBE] {
            for bounces in [5, 6, 7, 9, 10, 15] {
                let packet = |mode, inputs| {
                    retained
                        .target_with_reflections(
                            &settings::RenderSettings {
                                bounces,
                                ..Default::default()
                            },
                            [129, 65],
                            0,
                            0,
                            hardware,
                            &input[offset..offset + 128],
                            &Default::default(),
                            inputs,
                            false,
                            false,
                            None,
                            mode,
                        )
                        .unwrap()
                };
                let actual = packet(mode, scene::TargetInputs::ViewportFrame);
                let plain = packet(0, scene::TargetInputs::ViewportFrame);
                let beauty = packet(mode, scene::TargetInputs::Beauty);
                assert_eq!(actual.volume, beauty.volume);
                assert_eq!(actual.trace, plain.trace);
                assert_eq!(actual.camera, plain.camera);
                if hardware && if volume { bounces == 6 } else { bounces >= 6 } {
                    assert_eq!(actual.shader == beauty.shader, volume);
                    assert_eq!(actual.volume, mode);
                    let module =
                        wgpu::naga::front::wgsl::parse_str(actual.shader.as_ref().unwrap())
                            .unwrap();
                    assert!(module.global_variables.iter().any(|(_, v)| {
                        v.binding.as_ref().is_some_and(|b| {
                            b.group == layout::group::OUTPUT as u32
                                && b.binding == wire::BINDING as u32
                        })
                    }));
                } else {
                    assert_eq!(actual.volume, 0);
                    assert_eq!(actual.shader, plain.shader);
                }
            }
        }
    }
}
