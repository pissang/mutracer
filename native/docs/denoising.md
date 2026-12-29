# Denoising

Raw HDR and guide readback show the accumulated samples. Denoised output can
differ from the browser library's denoisers.

## Denoise a render

Set a built-in backend with `Render::set_denoiser` / `mt_render_set_denoiser`, or a
[custom filter](#custom-denoisers). The schedule (`DenoiseSchedule` /
`mt_denoise_schedule`) is Converged (default), Progressive or EverySample.
See [`Render::set_denoiser`](../host/src/api/render.rs) and
[`mt_render_set_denoiser`](../include/mutracer-engine.h) for when switching
denoisers restarts accumulation.

- `converge` denoises after its last sample and waits for the result.
- With Progressive and EverySample, sampling pauses while a filter runs and the
  last filtered image stays presented until the next one. Keeping it costs 48
  bytes per render pixel of GPU memory, plus 48 for shadow catcher scenes.
  oidn-webgpu also retains 16 bytes per pixel for HDR pixel readback.
- A host that stops refining (for example when paused) calls `denoise_current`
  to filter the current samples.
- Read the result with `PixelKind::Denoised` / `MT_IMAGE_DENOISED`.
  `mt_render_info` reports the denoised sample count, time, device and
  failures.

## oidn-webgpu

Select `DENOISE_OIDN_WEBGPU` in Rust or `MT_DENOISE_OIDN_WEBGPU` in C as the
backend of `set_denoiser`. It uses the rendering device and keeps inputs and
output on the GPU. Reading `Denoised` pixels still transfers that requested
image to the CPU.

```rust
render.set_denoiser(Some(DenoiserOptions {
    backend: DENOISE_OIDN_WEBGPU,
    ..Default::default()
}))?;
```

A standard model is bundled, so no weight download is needed. For custom weights,
use `DenoiserOptions::library` / `mt_render_denoiser.library` with an HDR/PU TZA
that takes color, albedo and normal. For the standard Large clean-aux model,
keep `rt_hdr_calb_cnrm_large.tza`, `rt_alb_large.tza` and `rt_nrm_large.tza`
together and select the first file. Its albedo and normal prefilters run before
beauty filtering; they use more GPU memory and time than Standard or Small.

Rust and C process the whole image when it fits the device limits.
Larger images can use row strips or rectangular tiles. The Rust field
`max_tile_size` no longer controls the layout. If you previously used small
tiles, temporary GPU memory use may increase. Preparing the first image or
a new size can block. Later frames reuse that preparation.

Color is normalized like `MT_IMAGE_HDR`, guides are per-sample averages, and
color alpha passes through unchanged. The filter uses HDR/PU with input scale 1;
OIDN uses its automatic exposure by default, so the results can differ.
Matrix kernels require cooperative-matrix support; Windows requires Vulkan for
these kernels. DX12 and devices without that support use implicit GEMM.
A caller-owned device uses only the features enabled by its host.

After device loss, create a new engine.

## OIDN 3 Temporal

For animation export, use a full-frame render with no other denoiser.
Perspective depth of field is supported. In Rust, `render_frame` converges
the requested samples and filters the frame without waiting for future
frames. Read the denoised output before the next frame.

```rust
let mut sequence = Oidn3TemporalOptions::default().begin(&render)?;
for i in 0..frame_count {
    pose(i);
    engine.update()?;
    let index = sequence.render_frame(ConvergeOptions::new(4))?;
    save(index, render.read_pixels(PixelKind::Denoised)?)?;
}
```

Use `render_frame_png` with a `PngCompression` choice to encode frames
asynchronously. On Metal the call waits for rendering and display readback.
CPU compression can overlap the next frame. Limit outstanding jobs to
control memory and CPU usage. Wait on each returned `PngEncoding` to retrieve
the image and check for errors. If GPU execution fails, start a fresh
sequence and replay from the initial pose before publishing more frames.

In C, call `mt_render_begin_oidn3_temporal`, then `mt_render_push_oidn3_temporal`
after each convergence. Finish with `mt_render_end_oidn3_temporal`.

When light tracing or photon mapping is active, Rust and C both filter the
completed HDR image, including caustics. Both reuse the main render for
temporal guides on full frames without volumes, extra AOVs, reflected
radiance capture or JNLM. Other configurations trace guides separately.

With default caustic settings, use Rust's `render_frame` without extra AOVs
or JNLM to avoid a second path trace on full frames.

The first output renders eight extra inputs at the initial pose, each with
the requested sample count.
Use `begin_with_warmup` in Rust or
`mt_render_begin_oidn3_temporal_with_warmup` in C to choose 0–64 extra inputs.
Zero disables warmup. Extra inputs increase first-frame time and advance
automatic sample offsets.

For interactive previews, set `max_samples` to 1 and enable OIDN 3 with
`Render::set_oidn3_temporal` or `mt_render_set_oidn3_temporal`. The render loop
automatically shares one jittered sample between HDR and reconstruction on
full frames without extra AOVs, caustics or JNLM. With caustics enabled,
each camera or scene change uses a new sample so bright paths are less
likely to persist across frames. The loop finishes the current preview
before committing further camera edits.

If you drive rendering yourself, call `Render::refine_preview` or
`mt_render_refine_preview` for each preview tick. Collect camera edits and
commit the latest pose once the current preview finishes. While the filter
prepares, a pose can finish with raw HDR only. Use ordinary refinement or
convergence when you need an independent HDR accumulation.

OIDN 3 Temporal tracks vertex motion on deforming meshes. Keep object and
instance IDs, vertex order and triangle indices stable across frames.
Position history costs about 12 CPU bytes per vertex per snapshot, shared
across instances. Reprojecting a deformed mesh also uses about 12 GPU bytes
per vertex for its previous positions.

Lighting, visibility and scene changes preserve history. Abrupt changes can
leave trails. Call `sequence.reset()` or `mt_render_reset_temporal_history`
before a cut. Reconstruction supports 1–3× per axis. OIDN 3 uses the same
[reflection and transmission guides](../../docs/temporal-denoising.md#oidn-3-temporal-and-manual-preview)
as WebGPU. Curved reflectors and overlapping reflections can still leave trails.

## JNLM display filtering

Use `Render::set_jnlm_display_filter` / `mt_render_set_jnlm_display_filter`
with `JnlmOptions` / `mt_jnlm_options`. Disable an OIDN or custom denoiser
first to use JNLM alone. Presents and PNG exports filter the composed image,
including its color settings, effects and background. Changing these controls
recomputes the filter without tracing more samples.

HDR windows filter the extended-range composition without clamping radiance to
one. Completed display-linear OIDN results can also be presented on HDR windows;
this does not rerun OIDN on an HDR input or recover radiance from an SDR result.
Diagnostic channels show their original images without color denoising.
JNLM leaves raw HDR and `Denoised` readback unchanged. Its scratch images and
retained guide moments increase GPU memory use; HDR presentation retains another
8 bytes per pixel. Larger
search windows, patches and more passes cost more GPU work.

## Custom denoisers

Install a Rust `CustomDenoiser` with `Render::set_custom_denoiser`, or an
`mt_custom_denoiser` callback with `mt_render_set_custom_denoiser`. A custom
filter and a built-in backend replace each other. `DenoiseInput` /
`mt_denoise_input` and the callback types document inputs, outputs, ownership and
cancellation.

- Inputs are the raw per-sample color, bottom row first. They are not
  normalized by surface hits like `MT_IMAGE_HDR` readback.
- Each call copies its inputs on the GPU, 48 bytes per render pixel, so later
  rendering cannot overwrite them. Readback and the filter run on a library
  thread. Cancellation, clearing, replacement and destruction never wait for it,
  and late results are discarded, so calls can overlap.
- Rust filters that return `DenoiseInputMode::ResidentGpu` from `input_mode`
  receive the copies as GPU buffers and return a GPU result, with no CPU
  transfer; the result keeps 16 more bytes per pixel. See
  [custom-gpu-denoiser.rs](../host/examples/custom-gpu-denoiser.rs).
  `gpu_inputs` instead uploads the CPU arrays again. C callbacks receive CPU
  arrays.
- Request additional surface guides through `CustomDenoiser::aovs()` or
  `mt_custom_denoiser.aovs`. They are supplied even when not requested for direct
  render readback. `DenoiseInput::aovs`, `GpuDenoiseInput::aovs` and
  `mt_denoise_input.aov_data` specify their layouts. Each requested snapshot adds
  16 GPU bytes per render pixel, plus CPU memory for CPU callbacks.
- An error, invalid output or panic produces an engine error event and stops
  scheduled filtering until a filter is set again; `converge` returns an error.
  The unfiltered accumulation stays available.

## Surface outputs

Set `RenderSettings::aovs` / `mt_render_options.aovs` before sampling, then read
with `PixelKind` / `mt_image_kind`. `aov_samples` caps their independent sample
count; beauty stays unchanged. The declarations specify formats and validity.
Readback requires explicit enablement even if a custom filter requests the same
kind. Disabled AOVs allocate nothing. Enabling any kind adds about 128 GPU bytes
per pixel plus scene identity/history data; readback adds temporary GPU and CPU
copies. Reflectance quadrature costs considerably more than geometric guides.

`aov_resolution` / `mt_render_options.aov_resolution` traces AOVs at the display
size instead, at most 4 samples, as guides for the
[display upscale](display.md#display-upscale). It requires a scale-based render
and no custom denoiser AOV inputs, follows display resizes, and restarts AOV
accumulation when changed. Readback and visualization use the AOV size. A mask
of only depth and diffuse/specular reflectance costs 24 bytes per display pixel,
keeps no ID or motion history and reports the texture albedo of standard
opaque, nontransmissive surfaces in half precision.

Stable object/material IDs come from Scene handles, or the descriptor's optional
ID tables. Preserve these identities across publications when reprojecting;
reusing an ID for another object can associate the wrong history.

## Temporal GPU filters (Rust)

Return `DenoiseInputMode::TemporalGpu` from `CustomDenoiser::input_mode`. The
resident input then includes a separate `TemporalFrame`, independent of the
progressively averaged color and AOV snapshots. Use `guide`, `stable_ids`,
`pixel_records`, `metadata` and `reset_reasons` to feed your temporal filter,
then submit its output through `GpuDenoiseInput::submit`. This mode is available
only in the Rust GPU interface; C callbacks receive CPU images.

History advances only after a result is accepted for presentation. Failed,
cancelled or replaced results do not become previous frames. Check
`GpuDenoiseInput::status` if maintaining consumer history, and discard history
when the next frame reports a reset. Use `Render::reset_temporal_history` for an
application camera cut; it preserves beauty samples.

The producer currently requires a pinhole camera, one sample per input frame
and equal input/output dimensions. It supports camera and rigid-object motion;
vertex deformation invalidates correspondence. Capability fields identify
unverified optical and specular-distance inputs; this is not a complete DLSS-RR
or NRD integration. Guides use top-row-first textures; raw records and stable
IDs use bottom-row-first buffers.

Each retained frame uses about 432 GPU bytes per pixel plus scene metadata,
in addition to resident snapshots and output. The previous accepted frame and
in-flight consumers also retain resources. The 240-byte pixel-record binding
can limit resolution before the SDK's ordinary pixel limit; unsupported sizes
return an error according to device storage limits.

## Denoise your own images

[mutracer-denoise.h](../include/mutracer-denoise.h) runs OIDN on caller-owned
color, normal and albedo images, such as `mt_context_read_pixels` output,
independently of any render. Calls block; run them on a worker if needed.
[examples/denoise-host.c](../examples/denoise-host.c) is a complete program.

## OIDN runtime

The optional SDK backends require OIDN 2.5.1 and matching device modules,
separately from the native library. Pass a library path, set
`MUTRACER_OIDN_LIBRARY`, or ship the library beside the executable as described
in `mutracer-denoise.h`.

The Auto backend tries Metal, CUDA, HIP, then CPU; explicit backends never fall
back. GPU backends need supported hardware and drivers, and HIP also needs the
matching AMD HIP runtime; see
[OIDN's system requirements](https://github.com/RenderKit/oidn/blob/v2.5.1/README.md#system-requirements).

## Offline animation

After committing the first pose, call `TemporalRequest::resolve_for` and
create a Rust `TemporalDenoiser` on the same engine. Use render-resolution
AOVs and set `RenderSettings::capture_reflections` to the resolved
`reflection_motion`. Before rendering, call `denoiser.begin(&render)` or use
`denoiser.begin_bounded(&render, first, frame_count)` to save memory on short
shots. The latter starts at output index `first` and accepts at most
`frame_count` inputs across cuts. You can flush early.

- Call `sequence.push()?` after each `render.converge()`. Sample ranges advance
  automatically. Save each `Some(frame)` by `frame.index`.
- Call `sequence.reset()` before a cut. Earlier outputs stay queued.
- Call `sequence.flush()?` until it returns `None` to save the last frames.
  Dropping the sequence discards pending outputs.

`frame.read_pixels(false)` returns display-linear colors with offline OIDN.
Use `frame.read_pixels(true)` for scene-linear HDR before spatial filtering.

Set `request.motion_blur = MotionBlur { shutter_angle: 120.0 };` for
[vector motion blur](../../docs/temporal-denoising.md#vector-motion-blur)
on the finished frame. The centered angle ranges from 0° (default, off)
to 360° (one frame). At 1080p, allow about 63 MiB of scratch space and
potentially more history at high strength. The sample count stays the same.

The default `TemporalRequest` uses strength 0.5. With offline OIDN, automatic
history invalidation and active reflection tracking, this adds up to four
frames per side for stationary surfaces. Disabling tracking, using a custom
spatial filter, skipping spatial filtering or invalidating history manually
keeps the extra window off. Set `strength` to 0.15 or less to skip it while
retaining automatic reflection tracking.

Higher strength can reduce flicker and increase lag. See the shared
[strength curve](../../docs/temporal-denoising.md#strength) for the radii and
latencies. Save the request as JSON to reuse it across shots. Resolve it
again for each new scene.

Call `estimate_scene` with material and mesh counts for a conservative
estimate before rendering. Check `sequence.plan()` and `sequence.latency()`
after the first push. For long shots with compact IDs and tracking, allow
about 2.57 GB at 720p or 5.78 GB at 1080p for default temporal filtering,
plus space for the scene, renderer and OIDN. Large IDs or instance counts
can increase memory use. An edit can fail if the budget cannot cover the
transition to larger IDs. A tight budget shortens
or removes the extra window, then disables automatic tracking before
reducing the main windows. Explicit tracking stays on. A lower effective
`strength()` can reflect a missing extra window even with full main history.

The extra window follows camera motion on stationary surfaces, including
unchanged instances. Changing the instance count, transforms or colors
restarts this history for the whole batch. Moving meshes and pixels within
two pixels of moving silhouettes keep the short post result. In perspective
views, [fine edges use less history at higher sample counts](../../docs/temporal-denoising.md#strength).

A display settings change breaks history. Gradual
changes to directional lights, untextured rectangles and spots without
IES profiles can retain history. Other light types can interrupt reuse
on every lighting edit. Moving reflections and shadows on stationary
surfaces can still leave trails.

Smooth metals reuse more surface history as roughness increases. Mirrors
rely more on the current frame when reflected content moves or becomes
visible. Moving highlights can retain more noise where motion is uncertain.
Curvature correction is available in perspective views. Glass reflections
can fall back to surface motion.

Transmitted light follows surface motion even with reflection motion
enabled. When the view through smooth, clear glass changes, the offline
denoiser uses less history to limit trails. This can leave more noise.

Offline OIDN selects the whole image, row strips or rectangular tiles to fit
the GPU and a 448 MiB workspace limit per filter. Setting `memoryBudget`
lowers this limit to 224 MiB per filter and can increase processing time.
These workspaces are separate from the temporal frame budget. Large clean-aux
keeps three workspaces in memory, one each for color, albedo and normal.

A failed convergence leaves previously pushed frames available to flush. On
an observed Metal queue, a failed input capture also leaves the window usable.
If processing the window or its tail fails, recreate the denoiser and feed it
the input frames needed for the pending outputs.
