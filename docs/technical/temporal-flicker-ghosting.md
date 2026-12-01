# Flicker and ghosting findings

This note records what reduced flicker and ghosting in the offline temporal
pipeline, what did not, and why. The mechanisms are described in
[Temporal denoising](./temporal-denoising.md),
[Reflection motion](./temporal-reflection-motion.md) and
[Metal denoising guides](./metal-denoising-guides.md).

## Quality target

- At low sample counts, temporal stability comes first. A stable blur is
  acceptable; frame-to-frame jitter is not.
- Any bias must shrink as the sample count rises. A fixed-strength bias that
  never converges is rejected.
- Reflections may lag slightly behind a moving reflected object. Ghosting
  outside reflections is not acceptable.

## Where the remaining flicker comes from

Split the frame-to-frame error into a part shared by independent seeds and a
seed-specific part, and measure it at each stage: window output (OIDN input),
OIDN output and final image.

- Seed-specific error is sampling noise. History reuse, extra samples and
  window weights act on this part.
- Shared error is a deterministic response to the image content and camera
  pose. On curved mirrors and in contact zones, most of the remaining error
  was shared, and most of it was added by OIDN rather than present in its
  input. History weights cannot remove it.

Diagnose this split before tuning weights. Several rounds of curved-reflector
weight changes removed only the seed-specific part. They broke convergence,
while the visible flicker stayed.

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

- Measure shared and seed-specific error with at least two seeds, at each
  pipeline stage. A change that only lowers the seed-specific part will not
  remove visible flicker.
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
