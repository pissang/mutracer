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
    pub(crate) radiance_cache: radiance_cache::Options,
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
    mut options: TargetOptions<'_>,
) -> Result<()> {
    let snapshot = with_registry(|registry| {
        let (current, source) = target_contexts(registry, handle, owner)?;
        let publication = source.publication.clone();
        let loss = source.gpu.loss.clone();
        loss.check()?;
        let scene = ready(source)?;
        // Only the base native trace layout has no active volumes. Resolve
        // both the cache and continuation against the committed scene, leaving
        // the requested cutoff intact for the next scene.
        if scene.display_trace.len() != layout::ray_uniform::BYTES {
            options.radiance_cache.samples = 0;
        }
        let cache = options.radiance_cache.samples != 0
            && scene.supports_radiance_cache(capture_reflections, options.pixel_list);
        let bevel_samples = scene.bevel_samples(quality, settings);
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
            cache.then_some(bevel_samples),
            volume,
        ))
    })?;
    let (retained, hardware, loss, scene_publication, target_publication, cache, volume) = snapshot;
    // Both the target packet and its packed sample sequence wait for the shared
    // AOT thread. Keep the registry free for other contexts' render/poll/cancel.
    let packet = std::panic::catch_unwind(AssertUnwindSafe(|| {
        volume
            .packet(|mode| {
                retained.target_with_reflections(
                    settings,
                    size,
                    quality,
                    alpha_blend_strategy,
                    hardware,
                    camera,
                    &loss,
                    false,
                    capture_reflections,
                    options.center_material,
                    cache.is_some(),
                    options.window,
                    mode,
                )
            })
            .and_then(|packet| {
                let cache = cache
                    .map(|bevel_samples| -> Result<_> {
                        Ok(radiance_cache::Request {
                            options: options.radiance_cache,
                            bevel_samples,
                            photon_radius: settings.photon_map_radius,
                            source: radiance_cache::source(&loss)?,
                        })
                    })
                    .transpose()?;
                Ok((packet, cache))
            })
            .map_err(rejected)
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
        let (mut packet, cache) = packet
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
        // The Rust render owns denoiser selection. Patch the shared AOT trace
        // template before the target caches it for all sampling paths.
        let offset = layout::ray_uniform::REFLECTED_METAL_GUIDES;
        packet.trace[offset..offset + 4]
            .copy_from_slice(&u32::from(options.reflected_metal_guides).to_le_bytes());
        current.publication = Arc::new(());
        let previous = current.target.take();
        current.job = None;
        current.failed = true;
        let mut target =
            scene.target_with_list(packet, size, previous, options.pixel_list, cache)?;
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
