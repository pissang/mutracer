# Temporal denoising design

[Usage and limits](../temporal-denoising.md)

[Reflection motion in the offline window](./temporal-reflection-motion.md)

## Pipeline

1. Accumulate resolved linear HDR frames. Offline, each tap in the finite
   window uses the original radiance with tent weight
   `(R + 1 − |s − t|) / (R + 1)`. This bounds the lifetime of transient errors.
   The offline default increases radius from 8 to 16 as the circle of confusion
   grows above 2 pixels. Interactive diffuse and rough-metal surfaces reproject
   the immediately preceding accumulation with a history weight capped by
   `historyRadius`. Still and reliably tracked pixels reach the cap; fast motion
   without reliable correspondence is capped at a base radius of
   `min(5, historyRadius)`, which also normalizes the tent weights. Smooth
   metals use up to two validated direct taps.
2. Run one spatial filter on the accumulation with the current frame's albedo
   and normal guides. The built-in OIDN models filter scene-linear HDR before
   display composition. A 3×3 input guard scales RGB only when its peak channel
   exceeds both 8 and 16 times the largest neighboring peak. This limits how
   much an isolated outlier can spread during inference while preserving hue.
   Raw accumulation is available for HDR readback. Custom denoisers receive
   the accumulated HDR directly. Custom browser LDR weights receive composed
   display-linear color.
3. Stabilize the denoised display image with radius-3 image matching. A motion
   prior initializes the search. The three-level match and low-frequency
   difference test determine the blend.
4. Remove isolated bright impulses using the temporal spread and a glint
   veto. Post and sparkle operate in display codes stored as floats.

At silhouettes, the mixed window weights bilinear coverage, searches for a
checked same-surface tap within 3×3 on nearby frames, and corrects mixed sky
contribution where the local background is consistent.

Offline, when current-frame metalness exceeds 0.10, the surface window scales
the tent span `R + 1` by `smoothstep(0.05, 0.24, roughness)` using current-frame
roughness, then subtracts one to recover the radius. At roughness 0.05 and
below only the center sample contributes. At roughness 0.24 and above the full
window applies. The material history stores roughness and metalness in a
separate four-byte texel per pixel per slot. Virtual-image taps use the
original radius when reflection motion is enabled.

The interactive window reprojects normalized HDR and effective weight from
the previous frame. An epoch change starts from the current sample. When
coverage is mixed, the viewer can carry a separate center-surface estimate
from a nearby sample with matching identity, revision, normal and depth.
Nearer foreground and lighting changes prevent this carry. A direct mixed
sample can affect the current output while the center-surface estimate decays
separately. Fully covered frames can resume that estimate.

The viewer caps recursive history at a weight of 16 for motion up to 0.15
render pixels per frame. The stationary allowance tapers to the base cap of
5 by 0.75 pixels. During faster motion, a rough nonmetal surface can still
retain weight up to 16 when the nearest history texel has a complete
footprint and passes identity, revision, depth, normal and foreground checks.

A covered 3 × 3 neighborhood can corroborate motion even when the landing is
near a texel boundary. The RGB comparison allows for the current sampling
variance. High-frequency albedo jitter can change individual samples on the
same surface, so geometric and material correspondence govern the comparison.
A sparsely lit dark patch can look for additional same-surface samples in a
5 × 5 region. Strong corroboration lets the weight fall gradually when the
cap decreases. Geometry failures and coherent lighting changes lose the
extended history immediately. Abrupt changes in mesh emission start a new
preview history. Beauty history uses the nearest texel to avoid filtering the
same texture detail repeatedly across frames.

The viewer accumulates the OIDN albedo guide separately from beauty. Its
weight tapers from 16 at up to 0.15 pixels per frame to 4 at 0.75 pixels,
which limits texture blur during drag. Coverage and the OIDN normal come
from the current frame. Albedo starts from the current guide after a cut,
material revision, invalid reprojection, mixed coverage or on a smooth metal.
The albedo history adds 16 bytes per render pixel.

At a rough nonmetal edge, valid center motion can recover a small radiance
vote from a nearby, covered sample with matching geometry, material and albedo.
The recovery skips nearer foreground and bright samples. When an edge still
has little usable history, three matching current-frame neighbors can
supplement the denoiser input. This spatial fill is limited to the current
output so that it cannot accumulate across frames.

## Bright foreground silhouettes

A jittered beauty sample can hit a nearby foreground object when the pixel's
center ray hits the background. The background correspondence can be valid
while some of its radiance belongs to the foreground. This can leave a bright
trail after the foreground moves.

Capture marks source pixels next to substantially nearer geometry. The offline
window reduces a matched tap's weight when nearby pixels on that foreground
can account for its brightness and the current surface cannot. Two nearby
samples with the current surface identity can support a bright value, so one
noisy neighbor is insufficient. The check fades out as the circle of confusion
approaches one pixel, where a 3×3 neighborhood is less reliable. The current
frame and independently matched virtual reflections keep their weights.
Capture stores the marker in the existing motion flags.

## Experimental geometry-guided sampling

The WebGPU stress capture and the native Node capture command share
[the TypeScript planner](../../src/temporal/offlineSamplePlan.ts). The pilot
traces one center ray per 4×4 output tile. Surface motion and optional
virtual reflection matches predict how much history each 4×4 tile can use.
The planner keeps the base beauty samples everywhere and assigns extra
samples to tiles with weak support. For each signal, the window estimates radiance as
`Σ(aⱼ nⱼ X̄ⱼ) / Σ(aⱼ nⱼ)`. Here `aⱼ` is the existing temporal and confidence
weight, `X̄ⱼ` is the mean radiance of a tap, and `nⱼ` is its effective count
for weighting. Fully covered surface and virtual taps use the actual
sample count. A recovered or partially covered tap uses its frame's base
count because its coverage and correspondence make extra samples an
unreliable measure of confidence. Both sums use the same count. Scaling
all counts by the current base count leaves the ratio unchanged. When
all taps have the same base count and no extra samples, the usual window
weights are recovered. A constant signal is also preserved when coverage
changes the effective count.

This normalization preserves a common mean for fixed, signal-independent
weights and counts. Reprojection, confidence tests, and allocation based
on observations can change the estimate when tap means differ.

[The Node capture driver](../../cli/src/offline-sampling.mjs) runs the native
pilot over the shot context, then replays it for beauty. `setup()` and
`frame({t, frame})` must produce the same descriptors for the same ordered
sequence. Declare hard cuts in the shot so the pilot breaks correspondence
at those boundaries. The native render target uses the existing adaptive
sample-count texture. [The native window](../../native/host/src/api/offline/gpu.rs)
keeps the tile counts with their history slots.

The experiment defaults to uniform sampling. The native capture uses hardware
traversal, current-frame OIDN guides and caustic estimators disabled. The
supplemental ceiling is 8 spp per tile. A base at or above that ceiling
uses its requested count everywhere. Tune supplemental sampling and
offline temporal quality on native before synchronizing stable results to
WebGPU.

### Center-only supplemental samples

The native capture can instead select pixels after each frame's base pass.
[The selection kernels](../../native/src/offline-supplement.ts) and
[the native window](../../native/host/src/api/offline/mod.rs) implement it.

1. **Select from the past half.** After frame `t` is pushed, and while the
   scene is still at `t`, the window runs its center and past taps
   `t−R … t−1` with the usual rejection tests. Let `S` be a pixel's surface
   or reflected weight sum and `c` the center's weight, one with uniform base
   sampling. Assuming the future half matches the past, the whole window
   reaches `E = c + m (S − c)`. With all `R` past frames available, `m = 2`. With
   `k < R` past frames, `m = 1 + M(R) / M(k)`, where `M(k)` is the tent mass
   of `k` past taps at the in-focus radius. A frame without past history in
   its epoch, such as the first frame after a cut, requests nothing and
   relies on its future half. The surface and reflected estimates are
   combined harmonically, weighted by the share of windowed luminance that
   the reflected signal carries. On smooth metals the reflected estimate
   therefore dominates.
2. **Count the deficit over a neighborhood.** Let `E_min` be the smallest
   `E` among hit pixels within radius `r` (default 2). With base count `n_b`
   and a goal of `G` base-count frames, the pixel receives
   `n_s = min(cap, round(n_b (G − E_min)))` extra samples when
   `n_b (G − E_min)` exceeds one half. Pixels without a center hit receive
   none. The GPU appends the selected pixels to a compact list.

   Some rejection decisions depend on the pixel's own base samples. On a
   glossy dielectric, a sampled reflection endpoint decides whether virtual
   taps match. The pixels that lose history are then those with outlying
   base samples, and the neighbors that keep history are biased the other
   way. Without supplements the two biases cancel under the spatial filter.
   Resampling only the selected pixels removes one side and shifts the
   filtered result. Taking the weakest support in the neighborhood also
   resamples the neighbors and keeps the local mean. Thin structures whose
   rejection is geometric, such as a mirror's virtual image, keep their
   selection. Averaging the support over the neighborhood instead also
   removes the bias, but it dilutes narrow regions below the goal.
3. **Trace separately.** A second render on the same engine traces the list
   with per-pixel targets. Its sample indices continue the frame's sequence
   after the base samples, so they never repeat a base sample. The sequence
   stride must cover `n_b + cap`. Its threads walk the list in order of
   descending target. Each pass's remaining pixels are then a prefix of the
   list and fill whole SIMD groups. The image-sized dispatch traces the same
   samples. It leaves most lanes idle when the selected pixels are
   scattered. The neighborhood selection keeps regions compact enough that
   both dispatches perform about equally.
4. **Blend into the center only.** When frame `t`'s window runs, `R` frames
   later, the rejection tests and history weights are computed exactly as
   without the supplement. Before normalization the supplement adds
   `(n_s / n_b) X̄_s` with weight `n_s / n_b` to the surface sum and, with
   reflection motion, to the reflected sum. `X̄_s` is the supplement's mean,
   split into surface and reflected parts like the center. The center then
   carries the mean of all `n_b + n_s` samples at weight `(n_b + n_s) / n_b`,
   the same count rule as `Σ(aⱼ nⱼ X̄ⱼ) / Σ(aⱼ nⱼ)`. History taps keep their
   base counts.

**Geometry-planned base tiles.** The supplement can follow the geometry
predictor. Its 4×4 tile counts are the frame's base samples: the window weighs
each tap by its tile count relative to the base count, and neighbors reuse
them as history. The estimate takes the center's tile weight as `c`, so the
deficit is still measured in base-count frames and counts the tile samples.
The geometry floor is in samples times frames, so a floor of `F` covers
`F / n_b` of the goal where its prediction holds. With `F / n_b` below `G`,
the plan gives predictable shortfalls their samples first, and the
supplement requests only what remains, including pixels whose history the
pilot does not foresee. The supplement's sequence starts after the largest
tile count, so the stride must cover `8 + cap`. On smooth curved metals the
combination lowers error clearly below window selection alone at the same
total samples, since the plan's samples also serve as history. Where the
pilot predicts adequate history, as on glossy dielectrics, the plan adds
little and quality follows window selection alone at that total. The pilot
adds its own per-frame cost, and the tile samples carry the count-weighting
risk below; trails stayed at the level of window selection alone.

When frame `t` is history for its neighbors, they read its base samples at
its base count. Its supplement never raises `nⱼ` on a tap that a neighbor
may mismatch. The selection is fixed before the supplement exists, so extra
samples cannot change the rejection decisions that requested them. The
display-space stabilization after the spatial filter still sees each frame's
own supplemented output.

The cost per frame is the past half-window, a short readback of the list,
the supplemental trace and a sparse blend. The trace dominates. Per extra
sample it costs about as much as the base pass, plus a fixed cost that grows
with the number of one-sample passes, that is, with the largest per-pixel
count. The past half-window costs less than half of a
complete window. The list and the blend are small. With supplements disabled,
captures run the unchanged kernels.

The past half can also run on every second pixel in each direction. The
deficit then takes the weakest visited pixel within the radius, which is at
least one pixel. This roughly halves the estimate's cost and selects fewer
pixels: the weakest visited pixel is never weaker than the weakest pixel, so
it never adds a pixel the full estimate skips, and a narrow region can fall
between the visited pixels. At the same total samples it matches the full
estimate on smooth metals and loses on glossy dielectrics. It is an
experimental option.

The past half cannot see history that only the future half provides, such
as surfaces that the camera reveals. It therefore requests more samples
than the complete window would. Selecting from the complete window instead
needs the scene at `t` again after `t + R` is pushed. That means preparing
the scene twice more per frame and rebuilding animated acceleration
structures. The native capture can replay complete-window selections in a
second pass for comparison. Quality is close at a lower sample count, but
the two-pass or rollback cost has not been justified.

Uniform sampling with the same per-pixel count in the selected regions
matches the supplement's quality there. The gain comes from the extra
samples themselves. The selection only decides where they are spent. The
mode remains an experimental capture option.

### Status and rejected allocators

Development is paused with the geometry predictor, a 4×4 pilot and 4×4
allocation. On smooth reflective metals it clearly lowers error at the same
total budget. Elsewhere it moves samples away from surfaces with adequate
predicted history. Their error then follows their reduced local sample count.
Its ghosting scores stay close to those of uniform sampling at the same local
sample count. Compare allocators at equal total budget, and judge each
region against uniform sampling at that region's actual sample count.

These variants were tested on native and not adopted. Their branches were
removed, so each entry records enough to rebuild it.

- **Two-stage sampling.** The variants below share this setup. Each frame first
  renders its base count while a reduction keeps per-tile luminance mean and
  variance. After the CPU allocation, rendering resumes on the same
  accumulation up to each tile's target. No base sample is discarded.
- **Measured variance.** Let `s` be the geometric support of a tile, `μ` and
  `σ²` its base-pass luminance moments, and `n` its current count. The
  display-scaled variance is `v = min(4, σ² / (0.04 + μ)^1.25)`. Each
  increment from `n` to `n+1` gets the benefit
  `p / (n(n+1))`, with `p = (prior + v) / s^1.3`. The prior is 0.25 where
  the geometry plan found weak history (`s < 1.5` and at least three extra
  samples), and 0.04 elsewhere. Once `s·n` meets the floor, a tile stops if
  `v < 0.12`. Otherwise its benefit is scaled by 0.3. Tiles that meet the
  floor at the base count may receive their first extra sample on at most
  1.5% of such pixels. Gains on lighting noise were small, and the second
  sampling stage added a noticeable per-frame cost. Reprojecting the previous
  frame's variance instead of pooling within the frame did not help.
- **Lighting rejection forecast.** The window's paired-patch lighting test
  compares the current base pass with up to four earlier frames and yields a
  per-tile rejected fraction `r`. Support becomes `1 + (s − 1)(1 − r)`,
  assuming the same loss on both sides, before the variance ranking. Its
  gain held only on the forecast's own mask. On masks built from the window's
  actual rejections, it raised error and diverted samples from reflections.
- **2×2 allocation.** Pilot and allocation ran on 2×2 tiles with the same
  ranking. Splitting the two grids showed the loss came from the finer
  allocation grid, not from the pilot resolution. Allocation also became
  several times slower. The sample texture accepts one-pixel tiles.
- **Ghost-risk ranking.** For each tile, compare the base-pass mean `μ` with
  the previous frame's tile `μ′` reached through the pilot links. Let
  `d = |μ − μ′|`, `e` the standard error of the difference and `j = μ + μ′`.
  Changes larger than the noise, `√(d² − e²)` beyond `0.015 j`, add risk.
  Changes whose normalized evidence `(d − 0.75e) / j` lies near the lighting
  test's 0.015–0.055 transition add a further boundary term. The risk is
  scaled by the history fraction `(s − 1) / s`. The ranking spends the geometry
  plan's extra budget. The variance benefit counts only up to the geometry
  plan's target, and tiles with risk may continue to the cap. The window also
  required stronger brightness support for same-surface taps next to nearer
  geometry. The fourth-brightest matching pixel in the 3×3 neighborhood had to
  corroborate them. Ghosting rose above both uniform and geometry allocation. In
  the segment examined, forcing every `nⱼ` to one removed more than half of the
  gap. A sampled frame is also history for its neighbors, so its extra samples
  raise `nⱼ` on taps that may be mismatched there. Revisit the count weighting
  before an allocator targets pixels that neighboring frames reuse as history.
- **Own-pixel selection.** The center-only supplement with `r = 0`: each
  pixel compares its own extrapolated support `E` with the goal. Frame-to-frame
  error fell, but on glossy dielectrics the filtered result darkened. The
  supplemented pixels became unbiased while their neighbors kept the
  opposite selection bias.
- **Neighborhood mean.** The deficit uses the mean `E` of hit pixels within
  `r = 2` or `4`. The bias disappears, but narrow virtual images fall below
  the goal and lose most of their samples.
- **Held selection.** Each surface keeps `floor(h · n)` of the `n` extra
  samples the previous frame gave it, found through the frame's motion, so
  counts decay over a few frames instead of switching off. With `h = 0.5` or
  `0.75` the artifact scan found as many flicker groups as without the hold,
  and the trace grew with the held samples. The option remains.
- **Feathered selection.** Beyond the radius, a pixel takes a neighbor's
  deficit scaled by `1 − d / (F + 1)` at `d` more pixels, so counts fall off
  over `F` pixels. With `F = 2` the flicker groups did not decrease and the
  trace grew. The option remains.
- **Supplements as history.** The same selection is rendered into the frame's
  own accumulation. Neighbors reuse the frame at its actual per-pixel count,
  with one-pixel sample tiles, and its center also counts at the actual
  count. Mask error was close to the center-only supplement. The artifact
  scan found more trail groups with higher severity, and frame-to-frame
  error rose on pixels with strong history. This confirms the count-weighting
  risk above. The supplemented pixels also reach higher per-pixel counts, which
  raise the [curved-reflection alignment cost](temporal-reflection-motion.md);
  pinning that cost to the base count left the extra trails unchanged.

The center-only supplement adds small flicker groups in the artifact scan,
while the flickering area falls. Frame-to-frame error against a converged
reference falls on every pixel class, whether its selection changed, stayed
or never applied. Holding counts along the motion field or feathering them
around the selection leaves the added groups unchanged. They come from
regions that the supplement only partly cleans, which the scan then splits
into several smaller groups.

More samples lower the ghosting scores mostly through the sampled radiance
itself, not through stricter rejection decisions.

The planner needs only `R` frames of lookahead, where `R` is the window
radius. Replaying the pilot with a rolling link buffer of `2R+1` frames gives
the same support and plans as the whole-shot pilot. A streaming `push()` path
would need pilot state separate from the beauty scene. It does not exist yet.

## Why this design

The target is offline animation at a low fixed sample count (32 spp in the
reference work), with quality first and cost informational. On the 720p
dining-table close-up, per-frame OIDN drifts visibly from frame to frame. The
direct window followed by one OIDN pass and the post stage cut low-frequency
drift on the sideboard from 0.854 to 0.127. Against 1024 spp, it reached
39.5–40.0 dB full PSNR.

- **Direct window, not recursive history.**
  - A finite window reads each frame's own radiance, so a bad sample expires
    after `R + P` frames. With an exponential history, its lifetime is
    unbounded.
  - It also avoids feeding filtered output back into the history.
  - A symmetric window centers the temporal support on the output frame. The
    only lag left is the causal mode's one-sided support.
- **Accumulate before denoising.**
  - OIDN on the windowed mean sees much less noise than OIDN on one frame. It
    then keeps detail it would otherwise smooth, and stops inventing different
    structure in every frame, which is the source of per-frame drift.
  - Filtering each frame first and averaging the results afterwards keeps that
    drift.
- **One combined signal, not split lighting.** An NRD-style split was tested in
  two rounds: diffuse and specular radiance with separate radii, specular
  virtual-surface reprojection, and silhouette limits.
  - It improved brass, the sideboard and defocus drift.
  - It lost edge PSNR, and lost 0.6–1.8 dB on smooth steel cutlery. There,
    virtual landings pass every geometric test but carry a different
    reflection.
  - The split AOVs therefore stayed unmerged.
- **Smooth metals use a shorter window.** Reflected features move independently
  of the surface. Applying the full surface window to mirror-like hits left
  displaced copies of the checkerboard and emissive rods in the constructed
  scene and trails around the blinds and shelves in Bathroom. At 16 spp with
  a pinhole camera, removing the limit raised mirror-panel RGB RMSE from
  3.01 to 27.79 on the constructed scene. The shorter window limits the
  lifetime of mismatched samples and lets rougher metals average more history.
- **Post stabilisation.** The window removes most of the noise, but OIDN still
  adds small, frame-specific structure. Matching neighbouring denoised frames
  removes that structure, which halves the remaining drift. Image matching
  decides the blend; the motion prior only seeds the search.
- **Sparkle veto.** Fireflies that survive the window would flash for one
  frame. The filter clamps a bright residual only beyond the temporal spread,
  and a veto keeps glints that neighbouring frames confirm.

## Chained correspondence

The renderer's [`motion` AOV](./motion-aov.md) returns the displacement to the
preceding frame
and the preceding camera-forward depth. It supports rigid transforms, camera
projection changes and same-topology deformation. The window accumulates on
the capture grid, including any padding used by the renderer.

Past motion is bilinearly sampled among matching object, instance and material
IDs. Future positions use up to four fixed-point iterations to invert the
same backward field. The symmetric window can retry from a prior-frame motion
estimate and a local same-ID seed. Each inverse must converge below 0.05 px.

Every edge requires valid motion and adjacent normal agreement of at least 0.95.
The chain ends at a failed edge. At the landing, the window checks relative
depth within 1.5% and circle-of-confusion difference within 0.5 px. The symmetric
window samples the landing normal from the same-ID footprint as the motion.
The post and sparkle passes also trace consecutive motion.

The radiance lookup uses the nearest validated source texel. Fractional
footprint coverage modulates the vote at silhouettes. The same sampling
rule applies to the surface and virtual-image landings when
[reflection motion](./temporal-reflection-motion.md#visibility-and-weights)
is enabled. Bilinear radiance reconstruction shares source samples among
neighboring output pixels. The resulting spatial noise correlation can
reduce OIDN effectiveness even when the scene-linear reconstruction error
falls.

Intermediate visibility can reduce sample count even when both endpoints are
visible. The earlier prototype projected stored world positions straight to
the endpoint. The chain preserves correspondence with moving and deforming
surfaces. Smooth, transparent contents can still change behind the center
surface.

Why the window chains `motion` instead of computing its own correspondence:

- **Reuse.** Every movement the renderer supports reaches the temporal window
  with no extra state in it: rigid transforms, projection changes, and
  deformation through the renderer's previous-vertex snapshot. The alternative
  (per-frame transform tables, barycentric coordinates and vertex snapshots
  kept by the denoiser) duplicated the renderer's work. It would also have
  kept geometry for the whole window.
- **Accuracy.** The prototype stored f16 world positions. That rounding alone
  gives landing errors of 0.22–0.45 px p99 at ±16 frames on the dining pairs.
  The chain measures p50 ≈ 0.0004 px and p99 ≤ 0.071 px on the same pairs.
  The ID-restricted bilinear sampling keeps the per-step error small enough
  that it does not compound visibly over 16 steps.
- **Per-step tests.** A rotating or deforming surface keeps history after its
  normal has turned far from the current frame, as long as each step agrees.
- **Cost.** Chaining rejects a surface hidden in any intermediate frame. At
  ±16 frames the chain accepted 94–96% of the prototype's taps. Those taps
  carry the smallest tent weight, and the image gates showed no loss.

## History invalidation

Each output window and its post neighbors stay within the same shot epoch.
Explicit cuts and skipped AOV frame sequences separate shots. Auto mode also
recognizes light, environment, background, visibility and scene membership
changes. A geometric camera cut measures one-step acceptance and cuts below
10% of covered pixels. Material parameter and graph changes separate history
for pixels whose center material revision changed. Manual mode retains
history across lighting changes. Geometric checks can accept taps from a
surface whose lighting has changed while it stays visible. Averaging those
taps can soften moving shadows and leave trails, including on self-shadowed
deforming geometry.

For offline auto invalidation, each capture compares the authored emission RGB
of visible mesh materials with the preceding capture. A channel change of at
least one third of the larger peak RGB value starts a new lighting revision,
with a floor of 0.01 on the peak value. This uses the emission color and
luminance controls. Texture and graph animation can require explicit cuts.
The comparison retains the preceding capture's emissive values. The window
uses paired radiance patches for taps across the revision. Display
stabilization uses neighbors within the same revision unless
[stationary-surface stabilization](./temporal-stability.md#lighting-path)
validates a gradual change.

The current window uses geometric and revision checks. An experimental
per-tap radiance weight reduced ghosting on the deforming fixture but still
missed its ghosting and sharpness targets. A second experiment used
albedo-normalized radiance over two neighborhood scales to select a shorter
radius. It met the ghosting target (+0.194 display codes versus per-frame
OIDN) and nearly met the full-image PSNR target (−0.157 dB), with a larger
edge loss (−1.926 dB). Both experiments regressed paired drift on the
statically lit dining archive. The adaptive radius shortened history too
often and reduced full-image PSNR to 38.884 dB. Each pixel can incur up to
20 tests (five radii, two sides and two scales). At a roughly 5% false
rejection rate per test, independent tests would give about a 64% chance
of at least one false rejection. The tests share samples, and the spatial
standard error may be underestimated when pixels have correlated samples
or albedo guides. Future calibration can adjust for the number of tests
(for example, a 3.5 z-score limit or Holm correction) and estimate noise
from the renderer's per-pixel luminance moments. The first acceptance
condition is preserving paired drift on the static archive.

## Memory and latency

The planner accounts for the physical renderer extent, history and scratch
resources, presentation inputs pending post stabilization, and the bounded
four-frame finished queue. Renderer and OIDN allocations add to the temporal
estimate.

The window and post stages share HDR, motion, surface and ID slots. Offline,
the ring covers at least `max(2R, R + 2P) + 1` frames for window radius `R` and
post radius `P`. The `R + 2P` span keeps the earliest post tap available while
the window waits for future frames. The window and post stages use separate
half-float conversions of depth and normal within each slot to preserve their
correspondence behavior. Spatial guides expire after the window runs, when the
denoiser packs the presentation input. The post ring keeps the display image,
its blur and the matching pyramid.

Offline latency is the effective maximum history radius plus the post radius
and the [stabilization radius](./temporal-stability.md#memory-and-latency).
Interactive latency is zero. Its capture ring holds the current frame and
enough past slots for the larger of the direct and post windows. Positive
history also allocates two full-frame buffers for recursive accumulation. Raising the weight cap above two leaves the
capture ring and recursive allocation sizes unchanged.

When the budget or device limits require a reduction, a stabilization radius
first halves until it reaches zero. Then the default offline history drops
16→8→4→2, post drops 3→2→1, and the final tier uses history 1 and post 0.
A zero-history request remains zero. Allocation retries once with the next
eligible plan after an out-of-memory error.

## Regression gates

- Across each of the ten ±16-frame archive pairs, landing p99 must be at most
  the matched f16 world-projection prototype p99. Record the fraction above
  0.25 px, accepted taps and per-frame window weight. The GPU projection
  regression uses 0.1 px.
- On the dining archive, symmetric full PSNR is at least 39.47 dB. Region
  PSNR may fall by at most 0.1 dB from the pre-chain baseline. For drift, use
  the one-sided paired sign
  test on 35 sideboard pairs and 23 defocus pairs. A regression requires both
  a positive mean paired difference and p < 0.05. Deterministic repeats alone
  give no noise estimate. Compare f150 glints with a same-input post-only run.
  A confirmed highlight is lost if its contrast drops by at least one code
  and moves farther from the reference. The localized sideboard PSNR loss
  around a wine glass is an accepted exception to the regional limit.
- For the moving and deforming procedural fixtures, measure low-frequency
  drift in offline mode on a stable-surface mask derived from 1024 spp
  reference radiance. Use same-ID neighborhood luma and analytic correspondence
  across the tested lags. A surface ID's threshold is three times its
  reference noise RMS. Drift must be at most 0.5× per-frame OIDN. Record
  flicker as telemetry.
- The signed trail bootstrap interval must include or fall below zero, with
  a one-pixel delay as the positive control. In the offline impulse test, a ×20
  impulse in a 32×32 patch expires after the maximum history plus post radius.
  For the moving fixture in offline mode, ghosting MAE on moving silhouettes and
  disocclusions may rise by 0.5 display codes, full-image PSNR against
  1024 spp must match or improve on per-frame OIDN, and edge loss may be
  at most 0.3 dB. Record the interactive-mode quality measurements.
- In the deforming fixture, ghosting and sharpness loss from lighting
  changes on visible surfaces are known limitations. For future radiance
  detection, full-image and edge PSNR may fall by at most 0.15 and 0.3 dB
  respectively, and ghosting MAE may rise by at most 0.5 display codes,
  relative to per-frame OIDN.
- The lighting fixture checks accepted taps at light, visibility and material
  boundaries and compares auto to manual history.

## Lessons for evaluation

Later flicker and ghosting work, including the rejected approaches, is
summarized in [Flicker and ghosting findings](./temporal-flicker-ghosting.md).

- Derive a precision gate from the error that the accepted result already
  carried. A tighter threshold without that basis, such as 0.05 px for chain
  landings, blocked a correspondence four times more accurate than the
  prototype's.
- A deterministic renderer repeats bit-exactly, so zero run-to-run spread does
  not bound noise. Judge drift changes per frame pair with a paired sign test,
  and pair it with a regional PSNR limit.
- Native live renders with Metal hardware traversal are not bit-exact. The
  same build and seed can differ at isolated raw HDR pixels, reproducible at
  one sample per pixel with two bounces. Frozen replay is the byte-for-byte
  check. Same-seed repeats measure only this build noise, not sampling noise.
  A signed ghosting projection on one fixed seed can change sign between
  sample counts. Small differences need several seeds before they can gate
  a change.
- Build evaluation masks independently of the method under test. A mask
  produced by an allocator's own forecast rewards that forecast.
- Localize a regression by stage before tuning: OIDN input, post-only, and the
  full output, each against the baseline. Here a sideboard drift change looked
  like a post-stage problem, but it was already present in the window's OIDN
  input.
- Check detection power before building a test. At 32 spp the noise of a 5×5
  neighbourhood is about √(1024/32) ≈ 5.7 times the 1024 spp noise. A moving
  shadow on the deforming fixture's floor stays below 1σ per tap even 16 frames
  apart, yet it biases a ±16-frame mean. Tests need temporal and spatial
  averaging to have the power to see it.
- Test scenes with static lighting cannot reveal lighting-change failures.
  Keep a deforming and a lighting-change fixture beside the camera-move
  archive.

### Offline artifact scan

[How to run the scan](../../native/CONTRIBUTING.md#offline-temporal-artifact-scan)

The quick scan compares temporal output with a same-sequence, same-seed
per-frame cleanAuxLarge OIDN capture. It measures displayed sRGB codes in
luminance and two half-scale opponent channels, using the largest absolute
component and a local 3×3 RMS.

Backward motion lands in the previous frame. Require valid motion, matching
object, instance and material at the nearest pixel and at least 60% bilinear
support from those IDs. Carry the visibility count along this trajectory.
The fifth consecutive observation can contribute to the scan. A missing match
resets the count, so an entering or newly uncovered surface first needs
comparable history.

**Flicker.** Blend the aligned difference with half the change in that
difference. Use weights of 0.65 and 0.35 when three observations agree on
the trajectory. Keep a moving estimate of OIDN innovation energy with a
one-quarter update per frame. The threshold combines a two-code floor,
65% of the current OIDN change and the local OIDN noise estimate.
Use a higher noise threshold on stationary surfaces, where OIDN variation
more directly estimates sampling noise.

**Trails.** Compare temporal with per-frame OIDN. A candidate must have
three aligned residuals of the same sign, agree with an older image at
that screen position and exceed the change explained by aligned OIDN.
Check for a same-sign difference from the previous aligned OIDN image,
which provides a second observation of the current surface. Give this
corroborated score a quarter of the weight. Use a three-code floor and
require at least 0.35 px of surface motion or a nearby screen-space
identity change. Persistent spatial-filter bias and optical detail that
moves independently of the center surface can still produce false positives.

A bright silhouette can be corroborated by a different foreground ID at the
screen position in one of the last ten frames. Seek a positive local luminance
residual along the receiving surface for three frames and bound the score by
one tenth of the old foreground contrast. Eight display codes and three
pixels per tile are needed to name the prior foreground. With both history
and post radii zero, report flicker and omit trail detection.

**Window evidence.** Compare surface and reflected acceptance masks at the
same signed offsets across aligned frames. Only offsets considered in both
windows contribute. Diagnostics count switches, repeated reversals and tap
restrictions, including partial confidence reductions. When surface history
is effectively closed and reflected history remains, prioritize reflection
checks in the evidence. Tap counts and sparkle corrections localize checks
for a controlled comparison. Compare the paired crops to identify the
affected feature and the direction of the error.

**Grouping.** Eight-pixel tiles need six qualifying pixels of the same
center identity for general trails and flicker. Join adjacent tiles and link
regions by occupied tile overlap along consecutive projected observations.
Merge tracks when a later region overlaps both. Retain tracks with at least
three observations. Rank severity using the peak per-frame 90th percentile
relative to the threshold and the logarithm of affected pixel-frames. A limited review list gives some of its
capacity to different surfaces. Explicit cuts end trajectories. Authored
events intersect both the frame range and the spatial selector. Indirect
light and reflected motion can extend beyond both.

**Reference calibration.** Render per-frame reference images with the same
OIDN weights and display path, using zero history and post radii. Subtract
the reference from the temporal output along a valid center trajectory.
The five-frame trailing mean is the low-frequency error. Subtract it from
the current error to measure high-frequency error. A trail needs a majority
of sign-consistent errors, an older reference feature with the right sign
and a larger current error in the temporal arm than in per-frame OIDN.
Other persistent differences can be bias.

Compare quick and reference masks by frame-tile overlap, excluding authored
events. Precision is the fraction of quick-positive tiles also positive with
the reference. Recall is the fraction of reference-positive tiles found by
the quick scan. Train thresholds on designated intervals, then freeze them
for separate holdout intervals and several low-spp seeds. Include quiet
footage and use an independent reference seed. Candidate-selected intervals
can overstate coverage.

For issue review, count reference-positive frames within the object's
tracked boxes. Inspect the reference, temporal and OIDN crops to confirm the
same feature, especially when a box contains several overlapping signals.
A lower-spp reference can reduce review time. Its own residual noise limits
the errors it can resolve.

[ColorVideoVDP v0.5.7](https://github.com/gfxdisp/ColorVideoVDP/tree/v0.5.7) is
[MIT-licensed](https://github.com/gfxdisp/ColorVideoVDP/blob/v0.5.7/LICENSE).
It can supply display-dependent full-reference visibility estimates as an
external tool. The scan uses display codes so it can run without a calibrated
viewing model and keep distinct measurements for flicker, trails and history
decisions.
