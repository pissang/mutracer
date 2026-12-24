# Temporal preview performance findings

This note records an attempt to halve the GPU time of the WebGPU temporal
preview: where the frame time goes, how to measure it, what was tried and why
the defaults stayed unchanged. None of the experiments was merged.

The measurements used the retired WebGPU temporal preview (half resolution, one
sample, two bounces, the now-removed radiance cache enabled, small OIDN) on an Apple M4 Max in
Chrome with WebGPU on Metal. The scenes were window-lit interiors, a mirror
and glass living room, a dark staircase wall and a Cornell box, each with a
fixed camera and a drag path.

## Measuring frame cost

- **Attribute cost by removing a stage.** Timestamp intervals of passes in
  different command encoders overlap on the GPU, and a raster pass on Metal is
  timed from its vertex stage to its last fragment, which includes waiting for
  its inputs. Summing intervals therefore overstates cost. In one case, two AOV
  intervals totalled 2.7 ms while skipping both passes saved 1.65 ms. Measure a
  stage by skipping it and timing the whole frame, or use the union of
  intervals.
- **Disable timestamp quantization.** Chrome rounds timestamps to about 65 µs
  unless WebGPU developer features are enabled
  (`--enable-webgpu-developer-features`). Without that, most sub-millisecond
  differences are rounding.
- **Measure noise first.** Repeat each condition at least seven times in
  alternating order, take the median of 64 frames per repeat, and run the
  baseline against itself to get the noise floor. Single repeats showed
  outliers of several milliseconds.

## Where the time goes

Median cost per frame from stage removal, across six scenes:

| Stage | Cost |
| --- | ---: |
| Path tracing and cache update | about 5.1 ms |
| OIDN network | about 2.2 ms, independent of the scene |
| AOV center and accumulation passes | about 1.45 ms, up to 3 ms |
| Temporal accumulation | about 0.3 ms |
| Composition and presentation | within noise |

Path tracing is roughly half of the frame without OIDN. The AOV passes each
generate camera rays, traverse the scene and evaluate materials again, so a
preview frame traces primary visibility three times.

## Path tracing is bounded by traversal

A preview path traces about four rays: the primary ray, NEE shadow rays at the
first and second hits, and the bounce between them. Training paths (one in 16)
add a short tail. The radiance cache already ends diffuse-dominant paths at the
second hit. Removing the cache lookup made tracing 32–44% slower.

- **Traversal has no headroom inside the megakernel.** Rays captured from
  preview frames were replayed in a kernel that only traverses, with identical
  hits. It ran at 0.56–1.18 times the speed of the same traversal inside the
  megakernel. The megakernel's 64-thread threadgroup limit was the same for the
  minimal kernel, so register pressure was not the bottleneck.
- **Incoherent secondary rays are the cost.** Per ray class, the bounce to the
  second hit cost 1.1–2.2 ms and the second shadow ray 0.4–1.0 ms.
- **Rejected without a reproducible gain:**
  - Traversal stacks in workgroup memory were 2–39% slower; a BVH2 restart
    trail was 3–8% slower.
  - Selecting cache training per SIMD group instead of per sample reduced
    groups containing a training lane from 87% to 6% and saved no time. The
    training cost is the extra rays themselves; idle lanes are hidden by other
    groups while traversal waits on memory.
  - Subgroup aggregation of cache writes: removing all writes saved at most
    0.13 ms.
  - Workgroup shapes and a preview-specialized shader variant.
  - Earlier measurements also found CWBVH slower than BVH2
    ([acceleration structures](./acceleration.md)).

Equal output therefore cannot halve path tracing. Only fewer rays can, and
every way of removing rays changed the image.

## Fewer rays at a quality cost

All of these were preview-only options. Fixed-seed final renders were
unchanged.

- **Single bounce.** Ending paths at the second hit saved 3–12%, because the
  cache already ends most of them there. Replacing the second NEE with a cache
  channel that includes direct light saved 10–17% but blurred sunlit patches
  seen through one bounce.
- **Shorter training tails.** Shortening the training extension saved up to
  15% and darkened scenes lit by multiple bounces. A dark staircase wall lost
  about 19% of its brightness.
- **Shadow visibility cache at the second hit.** Recording per-cell visibility
  of delta lights skipped up to 62% of those shadow rays, with negligible error.
  It covered only directional, point and spot lights and saved at most 5%.
- **Cache lookup at the primary hit.** Diffuse-dominant primary hits used the
  cached indirect radiance instead of tracing the bounce. The radiance was
  demodulated by diffuse albedo during training and remodulated at the lookup,
  so textures stay sharp. Tracing time fell to 60–89% of the baseline.
  - Without OIDN, this improved quality by up to 3.5 dB, because the cache
    replaces sampling noise with a smooth estimate.
  - With OIDN, quality dropped by about 1.35 dB at the median and up to
    3.1 dB. The cache changes slowly from frame to frame in cell-sized
    blocks. OIDN removes independent noise but keeps this correlated error as
    detail. The snapshot error rose about 40-fold in a window-lit classroom.
  - The handoff to final rendering became visibly brighter, because the cached
    estimate is biased dark.
- **Reducing that loss.**
  - A slower mean for primary lookups (retention 0.95–0.98) cut the snapshot
    error by up to eight times but delayed lighting changes.
  - Tracing the bounce for a quarter of the pixels and learning each cell's
    signed residual between traced and cached values corrected the bias. With
    the slower mean, the OIDN loss fell to 0.15–0.37 dB in three interiors.
    This configuration was not timed; with a quarter of the pixels traced,
    tracing is expected at 80–90% of the baseline.
  - Trilinear interpolation, cells sized by screen footprint, and
    reweighting near-field misses did not reduce the loss.
- **More directions per primary hit.** Extra directions ending in the cache
  gained at most 0.4 dB at equal time in a single frame. Direction sampling at
  the primary hit is only about half of the single-frame noise, and temporal
  accumulation already averages the same noise.

## AOV reuse

- **Equal-output reuse is impossible.** The AOV center pass traces through
  pixel centers, while path tracing jitters rays within the pixel. The rays
  also differ in floating-point setup and in which transparent surfaces they
  accept. In one drag frame, 508 pixels differed in whether they hit anything.
  Merging, rescheduling or reusing AOV resources without changing rays saved
  nothing.
- **Writing first hits from the path tracer.** The tracer stored depth,
  roughness and position for the accumulation guides, and the preview skipped
  that pass. Image quality changed by less than 0.001 dB. The frame time
  without OIDN fell by 3–10%, at 4.3 MiB of extra memory and one more
  megakernel variant. It was not adopted, because the gain did not justify the
  added variant.
- **Replacing the center pass.** Deriving IDs and motion from jittered hits
  blurred thin geometry. A frame-wide jitter shared with the center rays changed
  sampling and cost 1.6–2.0 dB with OIDN.

## Outcome

The defaults are unchanged. The fastest combination (primary cache lookup on
every eligible pixel with center-pass replacement) reached 64–70% of the
baseline frame time without OIDN, with losses of up to 3.4 dB. Small losses are reachable only near
80–90% of the baseline. The remaining fixed costs are incoherent traversal
and the OIDN network.

Before resuming this work:

- Time the residual-corrected primary lookup and compare it with the slower
  mean alone.
- Weigh any gain against the frame budget that interactive resolution scaling
  already manages.
