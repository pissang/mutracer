# Preview à-trous filter

The `atrous` temporal spatial denoiser is a variance-guided, edge-stopping
à-trous filter in the style of SVGF, with a diffuse/specular split, a fast
history clamp and a history fix in the style of NVIDIA's NRD denoisers. It runs
after the interactive temporal window and replaces OIDN for interactive
previews at a fraction of its cost. Usage and options are in the
[temporal denoising guide](../temporal-denoising.md#interactive-à-trous-filter).

## Sources

This is a clean-room implementation from public descriptions only. No NRD
shader source was read or adapted.

- C. Schied et al., "Spatiotemporal Variance-Guided Filtering: Real-Time
  Reconstruction for Path-Traced Global Illumination", HPG 2017: demodulation
  by albedo, temporal luminance moments, spatial variance fallback for short
  history, variance-guided luminance weights, depth and normal edge stops.
- C. Schied, C. Peters, C. Dachsbacher, "Gradient Estimation for Real-Time
  Adaptive Temporal Filtering", HPG 2018 (A-SVGF): responsive history under
  lighting change.
- H. Dammertz et al., "Edge-Avoiding À-Trous Wavelet Transform for Fast Global
  Illumination Filtering", HPG 2010: the B3-spline à-trous kernel.
- NVIDIA RayTracingDenoiser (NRD) README and integration guide: separate
  diffuse and specular signals, specular demodulation by pre-integrated BRDF,
  hit-distance driven specular radius, fast-history clamping, history fix for
  disoccluded pixels, and never feeding the spatial result back into history.
- D. Zhdan, "Fast Denoising with Self-Stabilizing Recurrent Blurs", GDC 2020,
  and the ReBLUR chapter of Ray Tracing Gems II (2021): radius scaled by
  history length and by roughness and hit distance.

## Pipeline

The interactive window keeps, beside its recursive radiance and packed albedo
history:

- two banks of demodulated luminance moments (mean, mean square), history
  length, and a three-frame fast luminance history;
- with the split, the same for the specular signal plus two banks of
  accumulated specular radiance and the current frame's captured input.

Both use the radiance history's reprojection and weights, so they inherit its
validity checks. Banks share one storage binding each (256-byte aligned so the
filter can bind one bank by offset), which keeps the window at 9 or 10 storage
buffers.

Per frame the filter runs:

1. **Capture** (split only, during capture): normalizes the primary-hit
   specular radiance from the tracer's reflection outputs, clamps it to the
   beauty, and stores the accumulated specular reflectance and the center
   reflection's hit distance.
2. **Prepare**: divides the accumulated radiance by the accumulated albedo. With
   the split, the specular share is divided by the specular reflectance; smooth
   metals (roughness < 0.2) divide by the reflected-surface albedo guide, which
   already carries the reflected texture. Writes camera-relative position, the
   pixel footprint, normal, roughness and history length.
3. **Clamp**: once history exceeds the fast length, clamps the long history's
   demodulated luminance to the fast history's same-surface 5×5 mean ± 3
   standard deviations, and applies the correction to the recursive radiance
   and specular history. This shortens lag behind moving objects.
4. **Variance and history fix**: per-frame variance from the temporal moments.
   Below four frames, a same-surface 7×7 estimate of the moments replaces it,
   and the value itself is replaced by a same-surface blur of the same
   footprint, with spacing up to two pixels. Sharp specular lobes are not
   blurred. Two edge rules follow for the same short-history pixels: when the
   same-surface weight is below four center weights (thin or sub-pixel
   geometry whose single sample flips between surfaces), the value is blended
   toward the 3×3 radiance mean of all neighbors, which antialiases it; then
   its radiance luminance is clamped to the range of its eight neighbors, so a
   lone outlier sample cannot survive the passes. The fixed value reaches only
   the output.
5. **À-trous**: up to five 5×5 B3 passes with steps 1, 2, 4, 8, 16. Weights are
   a tangent-plane distance relative to the pixel footprint, a diffuse normal
   power of 32, and exp(−|Δl| / (4 · strength · σ)) on a 3×3-blurred standard
   deviation. A pixel stops filtering once the step exceeds
   `maxStep · min(1, 2 / sqrt(history))`. The specular signal also scales that
   reach by roughness and by hitT / (hitT + view distance), and adds a
   lobe-width normal weight, a roughness weight and a hit-distance weight. The
   last pass remodulates.

The filtered output is never written into any history buffer, so a still
camera converges toward the window's accumulation instead of blurring
recursively.

## Findings

- Variance divided by history length (the accumulated estimator's variance)
  stops filtering too early at 1 sample per frame. SVGF's per-frame spread with
  the history-dependent radius gives a stable, much cleaner image.
- Without the split, mirrors and smooth metals stay noisy because their
  reflected image cannot be filtered on the surface. The split with the
  reflected guide and hit-distance weights removes most of that noise.
- A tight specular radius on glossy dielectrics (a hit-distance tolerance of
  10 % and roughness reach up to 0.5) leaves visible noise on floors; widening
  the reach to full at roughness 0.35 and loosening the hit tolerance with
  roughness recovers it.
- The history clamp trades a small bias and slightly more flicker on scenes
  with static lighting for clearly shorter shadow trails behind moving
  objects. A tighter clamp (2 σ) costs more on static scenes for little extra
  benefit.
- The history fix lowers noise on disocclusion and costs a little bias; a
  spacing of up to two pixels balances both.
- Most of the remaining gap to OIDN sat on edges: rims and thin geometry have
  one or two frames of history and almost no same-surface neighbors, so their
  single samples survived as dotted lines and dark or bright specks. The
  sub-pixel blend and neighbor clamp remove most of them and lower edge
  flicker; applying the clamp at every history length adds visible bias.
- SVGF's normal power of 128 rejects neighbors across curved rims at preview
  resolution, where one pixel spans a large normal change; 32 filters them
  without visible leaks. A looser plane tolerance leaks across depth edges.

Compared with OIDN `small` on the viewer's interactive preview, the filter
costs roughly a fifth per frame and reaches lower error than per-frame JNLM,
but stays behind OIDN in error and flicker, most visibly on sharp reflections.

## Limits

- Interactive history is capped at `historyRadius` (16 by default), so the radius never
  reaches zero with a still camera; convergence comes from the window's
  per-frame variance falling as samples per frame rise.
- Only the first surface is split. Reflections seen through glass and
  secondary specular paths stay in the diffuse signal.
- The clamp works on luminance; chromatic lag is not corrected.
- WebGPU only. The tracer's reflection capture for the split needs 10 storage
  buffers per stage, or 11 with bindless textures.
