//! Read-only context queries and merged AOV attachment helpers.
use super::*;

pub(crate) fn reflected_radiance(handle: u64) -> Result<wgpu::Buffer> {
    with_registry(|registry| {
        let (state, linked) = with_scene(registry, handle)?;
        idle(state)?;
        let (_, target) = render_parts(state, linked)?;
        target.reflected_radiance.clone().ok_or_else(|| {
            fail(
                Status::InvalidState,
                "Enable RenderSettings::capture_reflections before rendering",
            )
        })
    })
}

/// Snapshot only; AOT packaging and GPU work happen after releasing REGISTRY.
pub(crate) fn aov_query(handle: u64) -> Result<crate::aov::Query> {
    blocking(|| {
        with_registry(|registry| {
            let (state, linked) = with_scene(registry, handle)?;
            idle(state)?;
            let (scene, target) = render_parts(state, linked)?;
            crate::aov::Query::snapshot(scene, target)
        })
    })
}

pub(crate) fn temporal_query(
    handle: u64,
    viewport: bool,
) -> Result<(denoiser_inputs::ProducerScene, scene::PreparedState)> {
    blocking(|| {
        with_registry(|registry| {
            let (state, linked) = with_scene(registry, handle)?;
            idle(state)?;
            // Only the main target runs the caustic estimators. Check the
            // realized target so scenes that fell back to PT keep their jitter.
            let beauty = match state.target.as_ref() {
                Some(target) if viewport && target.caustics.is_some() => {
                    Some(crate::api::DenoiseBuffers {
                        color: target.output(0)?.clone(),
                        normal: target.output(1)?.clone(),
                        albedo: target.output(2)?.clone(),
                    })
                }
                _ => None,
            };
            let scene = match linked {
                Some(scene) => scene,
                None => ready(state)?,
            };
            let mut snapshot = denoiser_inputs::ProducerScene::snapshot(scene);
            snapshot.beauty = beauty;
            Ok((
                snapshot,
                scene
                    .retained
                    .clone()
                    .ok_or("Temporal inputs require a retained scene")?,
            ))
        })
    })
}

pub(crate) fn attach_job_aov(id: u64, aov: crate::aov_scheduled::ScheduledAov) -> Result<()> {
    blocking(|| {
        with_registry(|registry| {
            let context = job_context(registry, id)?;
            let job = context.job.as_mut().unwrap();
            job.aov = Some(aov.clone());
            job.aov_merged = false;
            Ok(())
        })
    })
}

pub(crate) fn job_aov_merged(id: u64) -> bool {
    blocking(|| {
        with_registry(|registry| {
            let context = job_context(registry, id)?;
            Ok(context.job.as_ref().is_some_and(|job| job.aov_merged))
        })
    })
    .unwrap_or(false)
}
