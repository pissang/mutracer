# Flicker and ghosting findings

This note records what reduced flicker and ghosting in the offline temporal
pipeline, what did not, and why. The mechanisms are described in
[Temporal denoising](./temporal-denoising.md),
[Reflection motion](./temporal-reflection-motion.md) and
[Metal denoising guides](./metal-denoising-guides.md).

## Quality target

- At low sample counts, prefer a stable blur to flickering detail.
- Any bias must shrink as the sample count rises. A fixed-strength bias that
  never converges is rejected.
- Reflections may lag slightly behind a moving reflected object. Ghosting
  outside reflections is not acceptable.

## Low-sample path tracing

Keep ordinary path tracing (PT) as the baseline for offline animation. These
changes were compared at 2 spp in two 320×180 indoor sequences rendered with
native Metal hardware ray tracing.

- **Stationary-surface stabilization.** S8 means
  a [stabilization radius of 8](./temporal-stability.md), which strength 0.75 selects. It gathers up to eight
  frames on each side after OIDN and short post stabilization, and gave the
  largest gain. On ordinary PT it reduced the seed-specific RMS of
  reprojected frame differences by 69–72% across four seeds.
  Reference-corrected total RMS fell by 16–22%.
- **Dip correction.** An experimental, biased pass lifted an isolated dark
  dip in the center frame when earlier and later frames agreed. It reduced
  some dips with either sampler but can brighten a real brief shadow. It was
  not merged.
- **Smooth metals excluded from S8.** This removed the trails S8 added to
  moving reflections but also lost its noise reduction there.
- **[Conditional ReSTIR PT](./restir-pt-findings.md).** Reusing path suffixes
  reduced low-frequency blotches with S8. Ordinary PT produced steadier
  frames at similar export times. Reservoir history alone could not replace
  the temporal denoising window.

These comparisons used a fixed `historyRadius` of 8 and `postRadius: 3`,
with `accumulateGuides` and `reflectionMotion` disabled. The timings apply
only to the tested resolution. S8 increases
[latency and GPU memory use](./temporal-stability.md#memory-and-latency)
and can leave trails when a reflection moves across a stationary mirror.

## Where the remaining flicker comes from

Split the frame-to-frame error into a part shared by independent seeds and a
seed-specific part. Measure both at the window output, after the
[OIDN input guard](./temporal-denoising.md#pipeline), after OIDN and in the
final image, at more than one sample count.

- Seed-specific error is sampling noise and the pipeline's response to it.
  History reuse, extra samples and window weights act on this part.
- Shared error is a deterministic response to the image content and camera
  pose, plus any bias, which must shrink as the sample count rises. On curved
  mirrors and in contact zones, most of the remaining error was shared, and
  most of it was added by OIDN rather than present in its input. History
  weights cannot remove it.

Diagnose this split before tuning weights. Several rounds of curved-reflector
weight changes removed only the seed-specific part. They broke convergence,
while the visible flicker stayed.

For a flickering highlight, first identify the light path. Bright regions
can also contain emission, background or newly visible surfaces. Count
isolated dips as well as bright spikes. For a confirmed reflection, check
three possible causes.

1. **Check usable history.** A wide window can still leave the current frame
   as the only contributor at a reflected edge. With `reflectionMotion` enabled,
   compare the reflected and surface weight sums and inspect
   [rejected virtual samples](./temporal-reflection-motion.md#allocation-and-diagnosis).
   The surface can have ample history while the reflection has none. S8
   follows the stationary surface and cannot restore missing HDR history.
2. **Check highlight motion.** A real glint can move away from the surface
   projection and lose the neighboring support that protects it from the
   sparkle filter. Check the virtual landing before classifying it as a
   firefly. The sparkle filter only lowers bright peaks, so a real glint it
   suppresses shows up as a dip. Compare with `stabilizeSparkle: false`.
3. **Check denoiser response.** Flicker that is shared across seeds and
   first appears after OIDN does not respond to history weights. See
   [OIDN's own response](#open-problems).

## What helped

- **Accumulate before denoising.** One OIDN pass over the windowed mean
  replaces per-frame denoising. See
  [why this design](./temporal-denoising.md#why-this-design).
- **Shorter window on smooth metals, sparkle veto and post stabilization.**
  These are described in the same section.
- **Reflected glints in the sparkle veto, and endpoint shrink above 16
  samples.** The veto confirms a moving reflected highlight at its
  virtual-image landing instead of clamping it as a firefly. History taps of
  smooth, opaque reflected objects fall to `16/spp` at high sample counts,
  where full-weight history only blurred and darkened them. Highlights then
  converge again. See [visibility and
  weights](./temporal-reflection-motion.md#visibility-and-weights).
- **Dielectric edge history.** Smooth coated surfaces such as a varnished table
  lost all history at reflected edges because the endpoint left the interior.
  Relaxing that rejection, except for thin reflectors, and starting the
  parallax transition earlier noticeably reduced table-reflection flicker.
  Clamping only the restored taps to the current neighborhood limits stale
  color. The remaining short trail is accepted reflection lag.
- **Reflected OIDN guides for near-specular metals.** A metal with roughness
  above 0.02 used its own flat albedo and normal as guides. OIDN then had no
  edges for the reflected scene and responded differently to it in every
  frame. On a chrome ball, guides from the reflected surface removed about a
  third of the shared error that OIDN added. Their noise did not hurt at
  3 spp. JNLM keeps the original rule (see below).
- **Spp-dependent alignment cost on curved mirrors.** Dividing curvature
  confidence by `sqrt(spp/3)` keeps history from blurring sharp reflections at
  high sample counts. See
  [curved reflectors](./temporal-reflection-motion.md#curved-reflectors).

## What did not help

- **Split lighting and recursive history.** An NRD-style split lost edge
  quality and failed on smooth steel. Virtual landings there pass every
  geometric test but carry a different reflection. A recursive variant with
  slow and fast histories mixed in less than one equivalent frame on average
  and left most reflection pixels without history. Flicker rose by about half
  compared with the direct window.
- **Separate reflection-layer denoising.** Denoising reflected radiance as its
  own layer with reflected guides helped some interiors. Silhouettes regressed,
  and curved reflections flickered more.
- **Raising curved virtual weights.** Dropping trust or alignment factors
  lowered seed-specific noise only. Without a sample-count fade, convergence
  broke. Dropping the validation and optical-confidence factors also reused
  stale reflections at low sample counts, even with lighting confidence kept.
  Fading the weights back toward the defaults as the sample count rises
  restored convergence.
  The reflected-content risk remains at low sample counts.
- **Endpoint coverage history.** Storing per-pixel endpoint coverage for edge
  decisions needed another history channel and gave little over the
  restored-tap clamp.
- **Bilinear history reads.** Interpolating history taps correlates noise
  between neighboring pixels. OIDN then produces a grainy result.
- **Rejecting history and adding samples.** At equal cost, keeping
  history beat rejecting it and tracing extra samples at the center.
  Supplemental samples must not count as neighbor history: the window's
  count weighting would amplify any ghost they carry.
- **Reflected guides with JNLM.** Reflected guides vary with the sampled
  reflection direction. JNLM refuses to average across that variation and
  remodulates guide noise into the color, so curved metals flickered more.

## Open problems

- **Dark dips in highlights.** With S8 at 2 spp, isolated dark dips in
  bright regions outnumbered bright spikes in one sequence, but both were
  rare. The count used surface motion, which does not follow moving
  reflections, and `reflectionMotion` was disabled. Repeat it with
  `reflectionMotion` enabled and with `stabilizeSparkle: false`, then
  attribute each dip to a stage and to shared or seed-specific error before
  choosing a fix. Recovering a faded highlight along its virtual trajectory
  is a candidate only if dips remain after that. It must reject visibility
  and lighting changes, preserve real short shadows and fade with the sample
  count.
- **Trailing highlights on curved mirrors.** Reflected light sources on a chrome
  ball leave a short trail at 64 spp with the default weights. Raising virtual
  weights makes it worse. No metric currently isolates it. A highlight-trail
  measure against an independent reference is needed before further changes to
  curved-reflector weights.
- **OIDN's own response.** Even with reflected guides, OIDN adds roughly twice
  the shared error that its input carries on a curved mirror.
  In contact zones about half of the shared error is OIDN's response. Untested
  leads: an extra guide ray along the ideal mirror direction, and allocating
  samples by input-noise stability rather than by history weight.
- **Curved-only trust.** Removing the curved trust penalty alone kept all
  checks in the paired tests, except an unresolved contact-zone increase
  beside a vase. It is a candidate only after the highlight-trail measure
  exists.

## Evaluation lessons

These add to the [evaluation lessons](./temporal-denoising.md#lessons-for-evaluation)
of the window design.

- Use at least two independent seeds and independent reference sequences.
  Reusing one noisy reference across seeds inflates the shared error estimate.
  Report total error alongside the seed-specific reduction.
- Compare samplers at equal spp and at matched end-to-end export time with
  the same denoising stages. Record GPU memory and lookahead separately.
  Check moving reflections and newly visible regions for trails even when
  whole-frame flicker falls.
- Calibrate ghosting tolerances with a dose. Inject a known fraction of the
  previous feature into the baseline, and compare the candidate's increase
  with the 1% dose on the same event, stage and stratum. When the 1% dose is
  not detectable, report the stratum as unverifiable instead of passing it.
- When the change affects the denoiser's inputs, use a reference that has not
  passed through the same denoiser. A denoised reference carries the
  baseline's bias and favors it.
- Write gates for the claim being tested. A rule that improvements must be
  non-increasing across sample counts fails a method that improves at every
  count. A zero-tolerance "must not rise" fails on noise whose sign changes
  with the seed.
- Size the test matrix to the mechanism the change can break. A guide-only
  change does not alter the beauty pass or history reuse, so it does not
  need the multi-seed ghosting battery. Start with one sample count, two seeds
  and a video, then add convergence and ghosting runs for the mechanisms the
  change touches.
- Prove refactors and optimizations bit for bit against the previous output
  at every stage, from the window input to the encoded image.
- Videos are part of the result. Metric gates missed the curved-mirror
  highlight trail and the table steadiness that the maintainer saw.
