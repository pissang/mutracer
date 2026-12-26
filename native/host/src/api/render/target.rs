use super::*;

/// Links the render's L0 context to the published shared scene with `key`.
pub(super) fn target_step(
    state: &mut State,
    id: u64,
    key: &TargetKey,
    mode: Commit,
    events: &mut Vec<EngineEvent>,
) -> Result<Step> {
    let scene_context = state.shared.context.expect("published shared scene");
    let generation = state.shared.generation;
    let camera = match key.camera_override.or(state.camera) {
        Some(camera) => camera,
        None => {
            let scene = state.scene.as_ref().expect("committed scene");
            let at = crate::api::engine::camera_offset(scene)?;
            scene[at..at + 128].try_into().unwrap()
        }
    };
    let render = state.renders.get_mut(&id).unwrap();
    if render.published.as_ref() == Some(key) {
        if mode != Commit::Restart {
            return Ok(Step::Published);
        }
        let handle = render.context;
        if context_blocking(|| context::restart(handle))? {
            render.publish(key.clone(), false);
            return Ok(Step::Published);
        }
        // Rebuild bindings for a completed survey only between accumulations.
    }
    if render
        .failed
        .as_ref()
        .is_some_and(|(failed, _)| failed == key)
    {
        render.error = true;
        return Ok(Step::Failed);
    }
    render.error = false;
    // Retain completed samples until publication succeeds. A rejected target
    // leaves the old accumulation (including a finished cancelled batch) valid.
    let retained_events = cancel_batch(render)?;
    let result = context_result(context::set_target(
        render.context,
        scene_context,
        &key.settings,
        key.size,
        key.quality,
        key.alpha_blend_strategy as u32,
        &camera,
        key.capture_reflections,
        context::TargetOptions {
            sample_tiles: key
                .sample_tiles
                .as_ref()
                .map(|plan| (plan.counts.as_ref(), plan.tile)),
            pixel_list: key.sample_tiles.as_ref().is_some_and(|plan| plan.compact),
            window: key.window,
            center_material: key.center_material,
            reflected_metal_guides: key.reflected_metal_guides,
            viewport_guides: key.viewport_guides,
            direct: render
                .sequence
                .as_ref()
                .is_some_and(sequence::Inputs::direct),
        },
    ));
    if result.is_err() {
        state
            .sample_events
            .extend(retained_events.into_iter().map(|event| (id, event)));
    }
    match result {
        Ok(()) => {
            let full = render.generation != generation
                || render.published.as_ref().is_none_or(|k| k.size != key.size);
            render.generation = generation;
            render.publish(key.clone(), full);
            render.aov_camera = camera;
            Ok(Step::Published)
        }
        Err(e) if e.status == Status::Busy => Ok(Step::Waiting),
        Err(e) => {
            render.failed = Some((key.clone(), e.message.clone()));
            render.error = true;
            events.push(EngineEvent::Error { message: e.message });
            Ok(Step::Failed)
        }
    }
}

#[test]
#[ignore = "requires a Metal ray query device with default continuation settings"]
fn repeated_convergence_consumes_the_survey_without_changing_the_image() {
    use crate::api::{
        Backend, PixelKind,
        tests::{lit_scene, software_engine},
    };
    use crate::layout::continuation::PROBE;
    let _test = crate::abi_test_lock();
    let engine = software_engine(Backend::Hardware).unwrap();
    if engine.inner.gpu.info.backend != wgpu::Backend::Metal {
        return;
    }
    engine.display().set_size(320, 180).unwrap();
    engine.set_scene(&lit_scene()).unwrap();
    engine.update().unwrap();
    let render = Render::new(
        &engine,
        RenderSettings {
            bounces: 8,
            ..Default::default()
        },
    )
    .unwrap();
    let sample = || {
        render.converge(ConvergeOptions::new(2)).unwrap();
        let image = render.read_pixels(PixelKind::Hdr).unwrap();
        let mode = render
            .with(|state, id| {
                context_result(context::continuation_mode(state.renders[&id].context))
            })
            .unwrap();
        (mode, image.data)
    };
    let (first, reference) = sample();
    assert_eq!(first, PROBE);
    let (next, pixels) = sample();
    assert_ne!(next, PROBE);
    assert!(pixels == reference);
}
