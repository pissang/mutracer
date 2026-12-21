# Reflection motion in the offline window

[Temporal denoising usage](../temporal-denoising.md)

The combined-color window tracks the visible surface. A highlight or reflected
object can move independently of that surface. The default surface window
shrinks with roughness on smooth metals to limit trails. Virtual-image motion
can accumulate reflections on flat and curved reflectors even when their
surface window is short.

## Signal boundary

When reflection motion is enabled, the window captures first-surface reflected
radiance from the same invocations as beauty. The reflection component includes dielectric, conductor, coat and fuzz
lobes. For next-event estimation it shares beauty's light selection, shadow
test and MIS. For continuation it uses the reflected fraction of the full BSDF
response at the sampled direction. Keeping this fraction preserves the split
when several lobes contribute at the same direction.

Subtracting reflected radiance from HDR yields the surface residual. It
includes diffuse and subsurface scattering, primary emission, camera-visible
photon gathers and light tracing. A path that first transmits through glass
stays in the residual. A path first reflected by glass can follow the virtual
image. The accumulation resolves both signals with separate weights before
running OIDN and post stabilization once.

## Capture and motion

A pinhole center ray identifies the primary surface. A second ray reflects
about the shading normal, including coat influence. Its endpoint is the
nearest visible hit on a mesh or analytic light. A ray that misses both
uses a direction at infinity.

The virtual image mirrors the endpoint about the reflector's tangent plane.
The reflector and a reflected mesh use their own previous rigid transforms,
so a moving reflected object can have motion with a static camera. A cut or
deformation invalidates the corresponding rigid motion. Analytic lights use
their scene slot for identity and the current world-space hit for projection.
This accounts for camera and reflector motion, but cannot track a light's
own motion or separate overlapping emitters in one reflection.

The capture also projects the corresponding surface point. The difference
between that motion and the tangent-plane image motion is optical
parallax. The curvature pass adjusts this parallax, then adds it back to
surface motion. Each capture stores one virtual displacement and its
confidence in the existing history textures.

## Visibility and weights

The surface tap follows the A2 motion chain and uses the existing depth,
normal, coverage, material revision and circle-of-confusion checks. The
reflection tap walks its backward field for past frames and inverts that field
for future frames. Inversion can try the surface-motion seed when the prior
optical motion does not find a solution. Both seeds have to pass the same
2×2 support and residual checks in the destination frame.

Each step checks reflector and endpoint identity and endpoint distance.
The landing also checks reflector depth and normal, circle of confusion,
hit coverage and 2×2 footprint. Coincident surface and virtual landings can
pass these checks, including stationary regions in a shot with a moving
reflected object. Disocclusions and mirror boundaries can interrupt the chain.

A center ray can miss an analytic light while other samples in the pixel
see its edge. For mesh and environment endpoints, the window compares the
four immediate neighbors on the same reflector. It rejects the virtual tap
if a neighbor sees a different analytic light or sees one in only one frame.

The surface residual and the reflected surface-motion tap use the same
[roughness-dependent surface window](./temporal-denoising.md#pipeline) as
the default filter. Virtual taps use the full temporal radius and get the
most weight at low roughness and high confidence. Displacement and endpoint
checks reduce the weight of a mismatched surface fallback. For metals, the
reflected fallback fades in between roughness 0.05 and 0.20 as the image
parallax grows from 0.25 to 2 pixels. For smooth, opaque dielectrics, the center
ray records the roughness and Fresnel strength of the narrower contributing
base or coat lobe. The window compares the reflected world-space directions
at corresponding surface points. Divergence reduces the reflected
surface-motion weight. At small parallax the virtual tap starts with the same
angular confidence. The diffuse and transmitted residual and auxiliary
guides keep their surface weights. With reflection motion disabled the window
uses surface weights for combined color.

On WebGPU a smooth nonmetallic dielectric with nonzero effective roughness
starts the parallax transition at half a pixel. The projected lobe footprint
still sets the end of the transition. The endpoint-interior hard rejection
applies when the current reflector or the source at the virtual landing is
thin on screen. Along at least one of four axes, both probes 12 pixels from
the landing must miss the primary object. The regular checks on the
virtual motion chain still apply.

The window evaluates the previous optical and silhouette weights to find
taps that now contribute from a previously zero weight. It clamps only that
tap's reflected RGB to the current 3×3 range for the same primary identity,
material revision and endpoint identity. Surface and virtual taps qualify
independently. Retaining history at reflected edges reduces flicker, while
the clamp limits stale colors and the thin-reflector gate protects geometry
such as table legs. The clamp uses existing data. Endpoint coverage would
need additional capture and history storage and gave little improvement.

A finite endpoint close to the reflector can stay aligned within the same
pixel footprint while the surface's reflected rays diverge. A validated
virtual tap with strong surface-footprint support can recover up to three
quarters of the weight lost to the angular penalty. The reduction
fades out as endpoint distance increases from 3% to 20% of reflector depth
or as the two landings separate from 0.15 to 0.5 pixels. The existing
virtual chain, endpoint, silhouette and lighting checks still govern reuse.

Reflections of smooth, opaque objects converge quickly, so at high sample
counts full-weight history mostly blurs them and darkens their highlights.
The capture marks an endpoint as eligible when it is an opaque, non-transmissive
standard material whose effective roughness is at most 0.12; a clear coat
contributes its roughness in proportion to its weight. Each history slot keeps
one bit per pixel for this, allocated on the first frame above 16 samples.
Above 16 samples in the source frame, a surface or virtual tap is scaled by
`16/spp` when the reflector has nonzero roughness and both the current pixel
and the tap's source pixel are eligible. The history then keeps a constant
effective sample count while the current frame grows. Adaptive tile weighting
is applied separately.

On reflectors with roughness up to 0.12 and a finite endpoint, the sparkle
veto also checks the virtual-image landing in neighboring frames. A reflected
highlight that moves with the virtual image is then confirmed as a glint
instead of being clamped as an isolated impulse.

The roughness-dependent weight follows the approach described in
[Fast Denoising with Self-Stabilizing Recurrent Blurs, slide 58](https://developer.download.nvidia.com/video/gputechconf/gtc/2020/presentations/s22699-fast-denoising-with-self-stabilizing-recurrent-blurs.pdf).

## Curved reflectors

The curvature pass estimates signed normal derivatives from the center
positions and shading normals of neighbors on the same reflector. It projects
the normal onto the screen to find the plane of incidence, then resolves
the two screen-axis derivatives along and across that plane.

For reflection cosine `c`, eye-to-surface range `D` and endpoint distance `d`,
the two powers and denominators are

```text
reach = d D / (D + d)
u_in  = 2 reach k_in / c
u_out = 2 reach k_out c
corrected_parallax = (parallax_in / (1 + u_in), parallax_out / (1 + u_out))
```

An environment endpoint uses `reach = D`. Convex curvature reduces parallax.
Concave curvature can bring `1 + u` close to zero and invalidate the local
estimate. Insufficient same-surface support and a denominator below 0.25
reject the correction. Flat and orthographic surfaces retain the
tangent-plane candidate and its curvature-based validation.

The residual estimate combines normal rotation over the corrected displacement,
differences between one-sided derivatives, and aperture parallax. Confidence
falls from full weight at 0.10 pixels of estimated residual to zero at
0.45 pixels, with additional attenuation at grazing angles. The window
propagates confidence through the chain and checks it at the radiance tap.
Endpoint identity and all visibility checks still apply.

Nearest-texel sampling adds up to half a pixel of rounding to each tap. On a
sharp, nearly noise-free reflection this blur can outweigh the noise that
history removes once the pixel has many samples. The filter compares the
half-pixel allowance plus the optical residual with the projected lobe
width, capped at one. Above three samples, it divides the curvature
candidate's confidence by `sqrt(spp/3)` times that ratio whenever the
product exceeds one. The candidate itself is kept: the tangent-plane
candidate fails on a curved mirror, so returning to it would remove the
reflected history entirely.

A virtual tap's weight is the product of the landing confidence and the
pixel's own confidence, so it falls with the square of this factor, that is
with `1/spp`. The history's contribution in effective samples therefore
stays constant as the sample count grows, and the total keeps increasing.
At three samples or fewer the confidence is unchanged. The rounding
allowance is the same for every history tap, including the surface window,
and the cost does not measure the noise of the reflected signal. A smooth
mirror that reflects a sharp emitter keeps more history at high sample
counts than its low noise warrants, and a noisy glossy reflection keeps
less. For comparisons between runs whose per-pixel counts differ, the
native capture reads `MUTRACER_ALIGNMENT_SAMPLES` to pin the count used in
the cost; the default uses the actual count.

## Allocation and diagnosis

Each extra history slot uses 24 bytes per pixel. Reflected RGB is stored in
`rgba16float`, with the motion model and confidence in alpha. The
`rgba32uint` record holds two full endpoint identity words,
two binary16 displacements, a 16-bit logarithmic distance code, and 8 bits
each for roughness and cosine. The distance code reserves distinct values for
invalid paths and environment endpoints.

At 720p and radius 16, the 33 slots add 729,907,200 bytes. The window sum,
center capture tail and beauty output add 64 bytes per pixel on WebGPU,
for 788,889,600 bytes total. Native accounts for a further 16 bytes per
pixel for the sampling checkpoint, for 803,635,200 bytes total.

The native window dump can record per-pixel virtual acceptance and the first
failed check. A planar mirror with camera motion should have high support in
the region visible across the window. Forward inversion and reflector
identity reject at the mirror boundary. Low acceptance on convex reflectors
can also arise from normal rotation and a changing endpoint. A reliable
curvature correction needs to improve reflected edges without widening
history across those disocclusions.
