use super::*;

// Restart and retained-scene refinement must never reuse a viewport-only
// target for ordinary sampling, even at the same camera and sample offset.
#[derive(Clone, Copy, PartialEq)]
pub(super) enum TargetPurpose {
    Beauty,
    DirectViewport,
    CenterMaterial,
}

pub(super) fn submit(
    render: &mut RenderState,
    count: u32,
    following: u32,
    mode: JobMode,
) -> Result<()> {
    let context = render.context;
    let prepared = super::super::aov_render::prepare_query(render, count);
    let job = match context_result(context::submit_chunk(context, count, following, mode)) {
        Ok(job) => job,
        Err(e) if e.status == Status::Busy => return Ok(()),
        Err(e) => return Err(e),
    };
    let merged_aov = super::super::aov_render::attach_job_aov(render, job, prepared);
    let scale = render.adaptive.scale.min(render.adaptive.configured);
    render.job = Some(Flight {
        job,
        count,
        started: Instant::now(),
        cancelled: false,
        scale,
        merged_aov,
    });
    // Dispatch now; a busy registry dispatches at the next poll instead.
    match context_result(context::poll_job(job, count.min(MAX_BATCH))) {
        Err(e) if e.status != Status::Busy => {
            render.job = None;
            Err(e)
        }
        _ => Ok(()),
    }
}

#[cfg(feature = "viewer-support")]
impl Render {
    pub(crate) fn service_flight(&self) -> Result<bool> {
        if self.engine().inputs_pending() {
            return Ok(false);
        }
        let id = self
            .get(|_, r| {
                r.job
                    .as_ref()
                    .filter(|flight| !flight.cancelled)
                    .map(|flight| flight.job)
            })
            .flatten();
        let Some(id) = id else { return Ok(false) };
        match context_result(context::service_flight(id)) {
            Err(e) if matches!(e.status, Status::Busy | Status::InvalidHandle) => Ok(false),
            result => result,
        }
    }
}

/// Sets the target of every render that is not converging on the published scene.
pub(super) fn refresh_targets(state: &mut State, events: &mut Vec<EngineEvent>) {
    // A previous scene's worker can still fill the device cache. It must
    // neither hold up a new target nor publish an obsolete error.
    for render in state.renders.values_mut() {
        render.pending_pipeline = None;
    }
    let ids: Vec<u64> = state.renders.keys().copied().collect();
    for id in ids {
        if state.renders[&id].busy
            || state.renders[&id]
                .sequence
                .as_ref()
                .is_some_and(sequence::Inputs::direct)
        {
            continue;
        }
        if let Some(key) = desired(state, &state.renders[&id]) {
            if let Err(e) = target_step(state, id, &key, Commit::Poll, events) {
                state.renders.get_mut(&id).unwrap().error = true;
                events.push(EngineEvent::Error { message: e.message });
            }
        }
    }
}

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
        render.pending_pipeline = None;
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
    // First publication, a scene switch and settings edits can all require a
    // specialized pipeline. Never compile one inline in update or refine.
    let poll = mode == Commit::Poll;
    if poll
        && render
            .pending_pipeline
            .as_ref()
            .is_some_and(|p| p.running())
    {
        return Ok(Step::Waiting);
    }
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
            pending_pipeline: poll.then_some(&mut render.pending_pipeline),
            sample_tiles: key
                .sample_tiles
                .as_ref()
                .map(|plan| (plan.counts.as_ref(), plan.tile)),
            pixel_list: key.sample_tiles.as_ref().is_some_and(|plan| plan.compact),
            window: key.window,
            center_material: key.purpose == TargetPurpose::CenterMaterial,
            reflected_metal_guides: key.reflected_metal_guides,
            viewport_guides: key.viewport_guides,
            direct: key.purpose == TargetPurpose::DirectViewport,
        },
    ));
    if result.is_err() {
        state
            .sample_events
            .extend(retained_events.into_iter().map(|event| (id, event)));
    }
    match result {
        Ok(()) => {
            render.pending_pipeline = None;
            let full = render.generation != generation
                || render.published.as_ref().is_none_or(|k| k.size != key.size);
            render.generation = generation;
            render.publish(key.clone(), full);
            render.aov_camera = camera;
            Ok(Step::Published)
        }
        Err(e) if e.status == Status::Busy => Ok(Step::Waiting),
        Err(e) => {
            render.pending_pipeline = None;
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
    let (next, pixels) = sample();
    assert_eq!(first, PROBE);
    assert_ne!(next, PROBE);
    assert!(pixels == reference);
}
