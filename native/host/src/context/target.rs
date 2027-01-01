//! Render target preparation and publication.
use super::*;
#[derive(Default)]
pub(crate) struct TargetOptions<'a> {
    /// Per-tile sample targets and the tile edge in pixels (4, or 1 for per-pixel targets).
    pub(crate) sample_tiles: Option<(&'a [u32], u32)>,
    pub(crate) pixel_list: bool,
    pub(crate) window: Option<crate::api::RenderWindow>,
    pub(crate) center_material: bool,
    pub(crate) reflected_metal_guides: bool,
    pub(crate) viewport_guides: bool,
    pub(crate) direct: bool,
    pub(crate) pending_pipeline: Option<&'a mut Option<crate::pipeline_cache::PendingPipeline>>,
}
/// Links context `handle` to the scene of context `owner` as a render target
/// with its own size, settings, quality flags and camera, restarting its
/// accumulation. Buffers of the previous target are reused when sizes match.
/// The owner must hold a retained scene; a pending commit of it reports Busy.
pub(crate) fn set_target(
    handle: u64,
    owner: u64,
    settings: &settings::RenderSettings,
    size: [u32; 2],
    quality: u32,
    alpha_blend_strategy: u32,
    camera: &[u8; 128],
    capture_reflections: bool,
    options: TargetOptions<'_>,
) -> Result<()> {
    let snapshot = with_registry(|registry| {
        let (current, source) = target_contexts(registry, handle, owner)?;
        let publication = source.publication.clone();
        let loss = source.gpu.loss.clone();
        loss.check()?;
        let scene = ready(source)?;
        let volume = continuation::request(
            scene,
            &options,
            capture_reflections,
            current.target.as_ref(),
            size,
            camera,
        );
        Ok((
            scene.retained.as_ref().ok_or("No retained scene")?.clone(),
            scene.hwrt_shader,
            loss,
            publication,
            current.publication.clone(),
            volume,
            // Direct frame producers own their trace unless reflected
            // radiance requires additional target bindings.
            (!options.direct || capture_reflections).then(|| scene.target_compiler()),
        ))
    })?;
    let (retained, hardware, loss, scene_publication, target_publication, volume, compiler) =
        snapshot;
    // Both the target packet and its packed sample sequence wait for the shared
    // AOT thread. Keep the registry free for other contexts' render/poll/cancel.
    let prepared = std::panic::catch_unwind(AssertUnwindSafe(|| {
        let mut packet = volume
            .packet(|mode| {
                let mut packet = retained.target_with_reflections(
                    settings,
                    size,
                    quality,
                    alpha_blend_strategy,
                    hardware,
                    camera,
                    &loss,
                    if options.viewport_guides {
                        scene::TargetInputs::Viewport
                    } else if options.reflected_metal_guides {
                        scene::TargetInputs::Spatial
                    } else {
                        scene::TargetInputs::Beauty
                    },
                    capture_reflections,
                    options.center_material,
                    options.window,
                    mode,
                )?;
                // The Rust render owns denoiser selection. Patch the shared AOT trace
                // template before the target caches it for all sampling paths.
                if !packet.captures_viewport() {
                    let offset = layout::ray_uniform::REFLECTED_METAL_GUIDES;
                    packet.trace[offset..offset + 4]
                        .copy_from_slice(&u32::from(options.reflected_metal_guides).to_le_bytes());
                }
                Ok(packet)
            })
            .map_err(rejected)?;
        // Blocking callers must also release REGISTRY while the driver
        // builds beauty or inline guide modules.
        let compiled = match compiler {
            Some(compiler) => {
                compiler.compile(&mut packet, options.pixel_list, options.pending_pipeline)?
            }
            None => None,
        };
        Ok((packet, compiled))
    }));
    with_registry(|registry| {
        let (current, source) = target_contexts(registry, handle, owner)?;
        loss.check()?;
        if !Arc::ptr_eq(&source.publication, &scene_publication)
            || !Arc::ptr_eq(&current.publication, &target_publication)
        {
            return Err(fail(
                Status::Busy,
                "Scene or render target changed during target preparation",
            ));
        }
        let scene = ready(source)?;
        let (packet, compiled) = prepared
            .unwrap_or_else(|_| {
                current.failed = true;
                Err(fail(
                    Status::ContextFailed,
                    "Native target preparation panicked; context marked failed",
                ))
            })
            .map_err(|error| {
                if classify(error.as_ref(), Status::Error) == Status::ContextFailed {
                    current.failed = true;
                }
                error
            })?;
        current.publication = Arc::new(());
        let previous = current.target.take();
        current.job = None;
        current.failed = true;
        let mut target =
            scene.target_with_list(packet, size, previous, options.pixel_list, compiled)?;
        if let Some((tiles, tile)) = options.sample_tiles {
            scene.set_sample_tiles(&mut target, tiles, tile)?;
        }
        volume.publish(scene, &target);
        current.target = Some(target);
        current.link = Some(Link {
            scene: owner,
            current: true,
        });
        current.failed = false;
        Ok(())
    })
}
// Checked both before AOT preparation and before publication. Handles may have
// been destroyed, jobs started, or scene commits begun while the registry was free.
fn target_contexts(
    registry: &mut Registry,
    handle: u64,
    owner: u64,
) -> Result<(&mut Context, &mut Context)> {
    if handle == owner {
        return Err(fail(
            Status::InvalidArgument,
            "A context cannot target itself",
        ));
    }
    let current = context(registry, handle)?;
    if current.scene.is_some() || current.commit.is_some() {
        return Err(fail(
            Status::InvalidState,
            "Context holds its own scene and cannot become a render target",
        ));
    }
    idle(current)?;
    let [Some(current), Some(source)] = registry.contexts.get_disjoint_mut([&handle, &owner])
    else {
        return Err(fail(Status::InvalidHandle, "Invalid scene context"));
    };
    if source.commit.is_some() {
        return Err(fail(Status::Busy, "The scene is being committed"));
    }
    Ok((current, source))
}

pub(crate) fn reset(handle: u64) -> Result<()> {
    reset_target(handle, false).map(|_| ())
}

/// False requests a fresh target so the previous survey can select its queue.
pub(crate) fn restart(handle: u64) -> Result<bool> {
    reset_target(handle, true)
}

fn reset_target(handle: u64, restart: bool) -> Result<bool> {
    with_registry(|registry| {
        let (context, linked) = with_scene(registry, handle)?;
        idle(context)?;
        if restart
            && context
                .target
                .as_ref()
                .and_then(|t| t.continuation.as_ref())
                .is_some_and(continuation::Queue::needs_replan)
        {
            return Ok(false);
        }
        context.failed = true;
        let (scene, target) = render_parts(context, linked)?;
        scene.reset_target(target)?;
        context.job = None;
        context.failed = false;
        Ok(true)
    })
}

#[cfg(test)]
pub(crate) fn continuation_mode(handle: u64) -> Result<usize> {
    with_registry(|registry| {
        let target = context(registry, handle)?.target.as_ref().unwrap();
        Ok(target
            .continuation
            .as_ref()
            .map_or(0, continuation::Queue::mode))
    })
}

/// Before the scene of `owner` changes: drain the jobs of the targets linked to
/// it and mark them stale until they are set again.
pub(super) fn retire_linked(registry: &mut Registry, owner: u64) -> Result<()> {
    registry.contexts.get_mut(&owner).unwrap().publication = Arc::new(());
    // A completing material queue still belongs to the old publication.
    // Keep that scene available for receipt verification until the job drains.
    let linked: Vec<_> = registry
        .contexts
        .values()
        .filter(|c| c.link.as_ref().is_some_and(|l| l.scene == owner))
        .map(|c| c.id)
        .collect();
    for id in linked {
        let [Some(context), Some(source)] = registry.contexts.get_disjoint_mut([&id, &owner])
        else {
            return Err(fail(Status::InvalidState, "Invalid linked render target"));
        };
        if let Some(job) = context.job.as_mut().filter(|j| j.active()) {
            job.stop(Stop::Superseded);
            while job_active(context) {
                advance_job(context, source.scene.as_ref(), 0)?;
                std::thread::yield_now();
            }
        }
        context.link.as_mut().unwrap().current = false;
        if let Some(history) = context
            .target
            .as_mut()
            .and_then(|t| t.frame_inputs.as_mut())
        {
            // Until stable scene correspondence is produced, a scene publication
            // must not reuse temporal history from the retired publication.
            history.invalidate(denoiser_inputs::ResetReason::TargetRebuilt);
        }
    }
    Ok(())
}
