//! AOV layout, scheduling, and merged beauty+AOV submission coordination.
use super::render::{AovResolution, RenderState};
use super::{Result, Status, context_result, error};
use crate::context;

/// Prepared single-batch AOV query metadata ready to sync and attach after `submit_chunk`.
pub(super) struct PreparedMergedAov {
    mask: u32,
    layout: crate::aov::Layout,
    samples: u32,
    query: crate::aov::Query,
}

/// Starts compiling display AOV pipelines when a target is published, so they
/// are usually ready by the first AOV sample. Compilation never blocks this thread.
pub(super) fn request_display_aovs(render: &mut RenderState) {
    let mask = render.settings.aovs | render.denoise.custom_aovs;
    if render.settings.aov_resolution != AovResolution::Display
        || mask == 0
        || render.aov_requested == Some(render.input_generation)
    {
        return;
    }
    render.aov_requested = Some(render.input_generation);
    let layout = aov_layout(render, mask);
    if let Ok(query) = context::aov_query(render.context) {
        // Errors surface again when sampling needs the pipelines.
        let _ = query.pipelines(layout);
    }
}

/// Queries whether AOV tracing for sample 0 can piggyback onto the upcoming
/// beauty command encoder instead of issuing a second TLAS `queue.submit`.
pub(super) fn prepare_query(render: &RenderState, count: u32) -> Option<PreparedMergedAov> {
    if render.samples != 0 || render.settings.aov_resolution != AovResolution::Render {
        return None;
    }
    let mask = render.aov_mask();
    if mask == 0 {
        return None;
    }
    let target_samples = count.min(render.settings.aov_cap());
    let center_only = mask & 31 == 0 || mask & (1 << 31) != 0;
    if target_samples == 0 || (!center_only && target_samples != 1) {
        return None;
    }
    let query = context::aov_query(render.context).ok()?;
    let mut layout = aov_layout(render, mask);
    layout.size = query.size();
    let ready = render.aov.as_ref().is_some_and(|a| {
        a.generation == render.input_generation && a.mask == mask && a.layout == layout
    });
    if !ready && query.pipelines(layout).ok().flatten().is_none() {
        return None;
    }
    Some(PreparedMergedAov {
        mask,
        layout,
        samples: if center_only { 1 } else { target_samples },
        query,
    })
}

/// Syncs AOV metadata and attaches its compute pass(es) to `job` so beauty and
/// AOV trace share one `CommandEncoder` / `queue.submit`.
pub(super) fn attach_job_aov(
    render: &mut RenderState,
    job: u64,
    prepared: Option<PreparedMergedAov>,
) -> Option<(u64, u32, u32)> {
    let prepared = prepared?;
    let sync = sync_aov_output(render, prepared.mask, prepared.layout, &prepared.query);
    if sync.is_err() {
        let size = render.published_size();
        if let Some(preview) = &mut render.denoise.interactive {
            preview.failed(size);
            render.aov = None;
            render.aov_pending = false;
        }
        return None;
    }
    let scheduled =
        render
            .aov
            .as_mut()?
            .schedule_single(&prepared.query, prepared.mask, prepared.samples)?;
    let samples = scheduled.samples;
    if context::attach_job_aov(job, scheduled).is_err() {
        return None;
    }
    Some((render.input_generation, prepared.mask, samples))
}

pub(super) fn update_aovs(render: &mut RenderState, merged: Option<(u64, u32, u32)>) -> Result<()> {
    let mask = render.aov_mask();
    if mask == 0 {
        render.aov = None;
        render.aov_pending = false;
        return Ok(());
    }
    if render.samples == 0 {
        return Ok(());
    }
    let mut target = render.samples;
    if render.settings.aov_resolution == AovResolution::Display
        && render.samples < render.settings.max_samples
    {
        // Display AOVs only add detail: keep the first beauty image's latency and
        // spread their full-display samples over batches. The batch that reaches
        // max_samples completes the rest.
        let current = render
            .aov
            .as_ref()
            .filter(|a| {
                a.generation == render.input_generation
                    && a.mask == mask
                    && a.layout == aov_layout(render, mask)
            })
            .map_or(0, |a| a.samples);
        target = (render.samples - 1).min(current + 1);
    }
    if target == 0 {
        return Ok(());
    }
    let samples = target.min(render.settings.aov_cap());
    if let Some((generation, merged_mask, merged_samples)) = merged {
        if generation == render.input_generation && mask == merged_mask {
            let mut layout = aov_layout(render, mask);
            if !layout.display {
                if let Some(aov) = render.aov.as_mut() {
                    layout.size = aov.layout.size;
                    if aov.generation == generation && aov.layout == layout && aov.samples == 0 {
                        aov.complete_scheduled(mask, merged_samples);
                        let center_only = mask & 31 == 0 || mask & (1 << 31) != 0;
                        if center_only || samples <= aov.samples {
                            render.aov_pending = false;
                            return Ok(());
                        }
                    }
                }
            }
        }
    }
    if let Err(error) = render_aovs(render, mask, samples) {
        if matches!(error.status, Status::ContextFailed | Status::Unavailable) {
            return Err(error);
        }
        let size = render.published_size();
        if let Some(preview) = &mut render.denoise.interactive {
            preview.failed(size);
            render.aov = None;
            render.aov_pending = false;
            let ordinary = render.aov_mask();
            if ordinary == 0 {
                return Ok(());
            }
            return render_aovs(render, ordinary, samples);
        }
        return Err(error);
    }
    Ok(())
}

/// AOV size and storage for the current settings and display.
pub(super) fn aov_layout(render: &RenderState, mask: u32) -> crate::aov::Layout {
    let display =
        render.settings.aov_resolution == AovResolution::Display && render.aov_display != [0; 2];
    crate::aov::Layout {
        size: if display {
            render.aov_display
        } else {
            render.published_size()
        },
        display,
        compact: display && mask & !crate::aov::COMPACT_MASK == 0,
        primary: mask & (512 | 1024 | 2048) != 0,
        reflections: render
            .published
            .as_ref()
            .is_some_and(|key| key.capture_reflections),
    }
}

pub(super) fn render_aovs(render: &mut RenderState, mask: u32, samples: u32) -> Result<()> {
    let query = context_result(context::aov_query(render.context))?;
    let gpu = &query.gpu;
    if !render.busy || !gpu.queue.observed.available() {
        return render_query_aovs(render, mask, samples, &query);
    }
    let recording = crate::native_completion::Recording::new();
    render_query_aovs(render, mask, samples, &query)?;
    let mut batch = recording.finish();
    let Err(error) = context_result(batch.verify_stage(gpu, "surface AOV")) else {
        return Ok(());
    };
    if error.status != Status::ContextFailed || !batch.claim_hang_replay(query.retried.as_deref()) {
        return Err(error);
    }
    // Sample zero overwrites partial sums. Keep the generation and motion
    // source so replay never rotates the failed center into history.
    native_log!("{error}; restarting surface AOVs from zero");
    render.aov.as_mut().unwrap().samples = 0;
    super::checked_gpu(gpu, "surface AOV", || {
        render_query_aovs(render, mask, samples, &query)
    })
}

fn sync_aov_output(
    render: &mut RenderState,
    mask: u32,
    layout: crate::aov::Layout,
    query: &crate::aov::Query,
) -> Result<bool> {
    if render.aov.as_ref().is_none_or(|a| {
        a.generation != render.input_generation || a.mask != mask || a.layout != layout
    }) {
        // Until display pipelines compile, the upscale uses EASU alone.
        render.aov_pending = query
            .pipelines(layout)
            .map_err(|e| error(Status::Error, e.to_string()))?
            .is_none();
        if render.aov_pending {
            return Ok(false);
        }
        if let Some(preview) = &mut render.denoise.interactive {
            // A fallback can trace AOVs without running the temporal filter.
            // Its motion records cannot link to an older accepted history slot.
            preview.check_motion_source(render.aov.as_ref().and_then(|aov| aov.motion_source()));
        }
        // Only the center pass reads identities and history; compact display
        // AOVs skip it and the metadata, whose primitive IDs walk every BVH leaf.
        let window = render.published_window();
        crate::aov::Output::sync(
            &mut render.aov,
            query,
            render.input_generation,
            layout,
            &render.aov_camera,
            mask & 64 != 0,
            window,
            render.published.as_ref().map_or(0, |key| key.scene as u32),
        )
        .map_err(|e| error(Status::Error, e.to_string()))?;
    } else {
        render.aov_pending = false;
    }
    Ok(true)
}

fn render_query_aovs(
    render: &mut RenderState,
    mask: u32,
    samples: u32,
    query: &crate::aov::Query,
) -> Result<()> {
    let mut layout = aov_layout(render, mask);
    if !layout.display {
        layout.size = query.size();
    }
    if !sync_aov_output(render, mask, layout, query)? {
        return Ok(());
    }
    render
        .aov
        .as_mut()
        .unwrap()
        .render(query, samples, mask)
        .map_err(|e| error(Status::Error, e.to_string()))
}
