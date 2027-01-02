//! L1 object model matching the browser library: [`Engine`] owns the device and
//! the committed scene/camera, each [`Render`] is an independently configured
//! accumulation and [`Display`] composes, presents and exports images.
//! [`RenderLoop`] implements the browser preview/final policy on top of them;
//! the host calls [`RenderLoop::tick`] each frame while [`RenderLoop::needs_tick`].
//!
//! An engine and its renders/display may be used from any thread, one thread at
//! a time. Full scene preparation and CPU denoising run on library threads.
//! Event/progress callbacks run synchronously on the calling
//! thread inside `update`, `read_depth_samples`, `refine`, `converge` and loop
//! `tick`, and may call back into the API.
//!
//! The L0 context/job API stays available. An engine prepares and holds its scene
//! once, whatever the number of renders; a render holds only its camera, settings
//! uniforms and accumulation, so changing its size or settings, a converge
//! camera or sequence offset never prepares the scene again.
pub(crate) mod abi;
#[cfg(any(test, feature = "viewer-support"))]
pub(crate) fn profile_device(engine: &Engine) -> &crate::GpuDevice {
    &engine.inner.gpu
}
mod aov_render;
mod custom_denoise;
mod interactive_preview;
mod oidn3_temporal;
pub use oidn3_temporal::{Oidn3TemporalDenoiser, Oidn3TemporalOptions, Oidn3Upscale};
mod offline;
#[doc(hidden)]
pub use offline::TemporalWindows;
pub use offline::{
    DEFAULT_TEMPORAL_STRENGTH, HistoryInvalidation, HistoryRadius, MotionBlur, OfflineFrame,
    OfflineSpatialFilter, REFLECTION_MOTION_ROUGHNESS, ReflectionMotionRequest, SupplementNeed,
    TemporalDenoiser, TemporalOptions, TemporalPlan, TemporalRequest, TemporalSpatial,
};
#[doc(hidden)]
pub struct OfflineGeometry {
    pub records: Vec<u8>,
    pub material: Vec<f32>,
    pub scene_key: u64,
    pub size: [u32; 2],
    pub eye: [f32; 3],
    pub direction: Option<[f32; 3]>,
    pub focal_length: f32,
    pub aperture_radius: f32,
}
pub(crate) mod custom_gpu;
#[cfg(test)]
mod custom_gpu_failure_tests;
mod custom_gpu_submission;
#[cfg(test)]
mod custom_gpu_tests;
pub use custom_denoise::{
    CustomDenoiser, DenoiseAov, DenoiseBuffers, DenoiseGpu, DenoiseInput, DenoiseOutput, GpuAov,
};
pub use custom_gpu::{
    DenoiseAcceptance, DenoiseFrameId, DenoiseFrameStatus, DenoiseInputMode, GpuDenoiseInput,
    GpuDenoiseOutput,
};
#[cfg(target_os = "windows")]
pub mod d3d12_export;
mod depth;
pub(crate) mod display;
mod exposure;
mod selection;
pub use exposure::{AutoExposure, Metering};
mod easu;
mod engine;
#[cfg(target_os = "macos")]
pub mod metal;
mod post_process;
mod render;
#[cfg(any(target_os = "windows", target_os = "linux", feature = "vulkan-interop"))]
pub mod vulkan_export;
pub(crate) use render::RenderWindow;
mod loop_sync;
mod render_loop;
mod surface;
mod temporal_handoff;

pub use crate::device_loss::DeviceLossNotifier;
pub use crate::display::jnlm::Options as JnlmOptions;
pub use crate::status::{Status, StatusError as Error};
pub use depth::{DEPTH_SAMPLE_COUNT, DEPTH_SAMPLE_GRID, DepthSampleArea, SurfaceHit, SurfacePick};
pub use display::{
    AovDisplayOptions, AovIdComponent, Channel, Display, DisplaySettings, PngCompression, PngEncoding, PngResult, Presented, ToneMapping,
};
pub use easu::{EasuOptions, EasuPass};
pub use engine::{
    Backend, Camera, Diagnostics, Engine, EngineEvent, EngineInfo, EngineOptions,
    MaterialGraphDiagnostic, ProgressStage, RenderDiagnostics, Subscription,
};
pub use loop_sync::{LoopSync, SharedSync, SyncActivity};
pub use post_process::{
    OutputKind, PostProcessContext, PostProcessOptions, PostProcessSubscription,
};
pub use render::{
    AdaptiveResolution, AlphaBlendStrategy, AovResolution, CancelToken, CausticSettings,
    CommitKind, ConvergeOptions, ConvergeProgress, ConvergeResult, ConvergeStage,
    DEFAULT_OIDN3_WARMUP_FRAMES, DENOISE_OIDN3_TEMPORAL, DENOISE_OIDN_WEBGPU, DISPLAY_AOV_SAMPLE_CAP, DenoiseReport,
    DenoiseSchedule, DenoiserOptions, Image, OIDN_WEBGPU_AVAILABLE, PixelKind, RefineOptions,
    Oidn3Sequence, Render, RenderRegion, RenderSettings, RenderSize, RenderStatus, SampleEvent,
    SamplingPattern, TemporalSequence,
};
pub use render_loop::{
    LoopRender, LoopSubscription, RenderLoop, RenderLoopOptions, RenderLoopStatus, SelectInfo,
    Selection, select_default,
};
pub use surface::{SurfaceInfo, SurfaceOptions, SurfaceStatus};

/// Result of a native API call; an error carries a [`Status`] and a message.
pub type Result<T> = std::result::Result<T, Error>;

pub(crate) fn error(status: Status, message: impl Into<String>) -> Error {
    Error {
        status,
        message: message.into(),
    }
}

fn context_result<T>(result: crate::Result<T>) -> Result<T> {
    result.map_err(|e| {
        error(
            crate::status::classify(e.as_ref(), Status::Error),
            e.to_string(),
        )
    })
}
/// Verify only submissions on this thread, excluding nested sampling recordings.
fn checked_gpu<T, E: From<Error>>(
    gpu: &crate::GpuDevice,
    stage: &'static str,
    operation: impl FnOnce() -> std::result::Result<T, E>,
) -> std::result::Result<T, E> {
    if !gpu.queue.observed.available() {
        return operation();
    }
    let recording = crate::native_completion::Recording::new();
    let value = operation()?;
    context_result(recording.finish().verify_stage(gpu, stage))?;
    Ok(value)
}

/// Blocking callers retry the same registry Busy result as the C boundary.
fn context_blocking<T>(operation: impl FnMut() -> crate::Result<T>) -> Result<T> {
    context_result(crate::context::blocking(operation))
}

#[cfg(test)]
mod test_support;

#[cfg(test)]
mod alpha_tests;
#[cfg(test)]
mod depth_tests;
#[cfg(test)]
mod device_loss_tests;
#[cfg(test)]
mod display_effects_tests;
#[cfg(test)]
mod gpu_output_tests;
#[cfg(test)]
mod hdr_tests;
#[cfg(test)]
mod loop_tests;
#[cfg(test)]
mod tests;

#[cfg(test)]
mod backlog_tests;

#[cfg(test)]
mod lifecycle_tests;

#[cfg(test)]
mod aov_tests;

mod temporal;
pub use temporal::{
    TemporalCamera, TemporalCapabilities, TemporalFrame, TemporalGlassCapabilities,
    TemporalGlassCapability, TemporalGlassKind, TemporalGlassMotion, TemporalGuide,
    TemporalMetadata, TemporalPixelRecord, TemporalProjection, TemporalResetReason,
    TemporalSupport, temporal_validity,
};

#[cfg(test)]
mod aov_display_tests;
#[cfg(test)]
mod aov_perf_tests;

#[cfg(test)]
mod caustics_tests;
#[cfg(all(test, target_os = "macos"))]
mod probe_tests;

#[cfg(test)]
mod upscale_tests;
