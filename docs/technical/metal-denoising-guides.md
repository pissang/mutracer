# Metal denoising guides

OIDN and JNLM read an albedo and a normal guide for each pixel. This note covers
reflections on smooth metals and opaque dielectrics.

## Why reflected guides

A smooth metal's own guide is flat: one base color and a smoothly varying normal.
The reflection it shows has edges and texture that the guide does not explain,
so the denoiser treats them as noise. It blurs reflected edges and, because the
same guide gives the same answer for every sample stream, adds an error that
does not average out between frames. In animation this appears as flicker on
chrome and mirrors that more samples reduce only slowly.

Taking the guide from the reflected surface gives the denoiser the edges it needs
to keep. The previous rule did this only up to roughness 0.02, so a chrome ball
at roughness 0.04 still had a flat guide.

## Rule

The rule below applies when OIDN filters the render: the render's own OIDN
denoiser, or the spatial OIDN of an attached temporal denoiser. JNLM, custom
denoisers, no denoiser and WebGL keep the original rule: a metal up to
roughness 0.02 passes the next guide through untinted, rougher metals keep their
own (see [JNLM](#jnlm)). `RayTraceUniform.reflectedMetalGuides` (a WebGL uniform
of the same name) selects the rule at run time, so switching does not compile a
shader. Zero selects the original rule. The native SDK sets the same field
from its built-in or offline temporal spatial denoiser. A render restarts
accumulation when its rule changes, since the guides use the beauty's sample
count and normals share storage with the variance moments.

For a surface with `baseMetalness > 0.98` and transmission at most 0.5:

```
w = 1 - smoothstep(0.08, 0.20, specularRoughness)
guide = mix(own guide, guide of the next guide-setting hit, w)
```

- The reflected guide's albedo is multiplied by the metal's F0,
  `specularWeight * baseWeight * baseColor`. OpenPBR's `specularColor` is the
  F82 tint and is not included. Mirrors (`w = 1`) use it as well.
- Several metals in a row nest the blend: each one's own share is tinted by the
  metals before it.
- The blended normal is normalized; if it nearly cancels, the first blending
  metal's own normal is used.
- A path that ends by Russian roulette or a miss inside an open blend keeps
  the share blended so far and treats the untraced share as white seen
  through the accumulated tint. A dark near-mirror metal leaves so little
  throughput that roulette ends most paths right after it; falling back to the
  first hit there would replace the metal with the guide in front of it.
- Glass whose dielectric transmission fraction is at least 0.98 and whose
  medium has no scattering passes the next guide through in full and untinted
  (`w = 1`) at any roughness. The beauty path's sampled reflection or
  refraction already spreads the guide when the lobe is broad. Other glass,
  and glass in scenes with volumes, keeps its own surface guide.
  See the [denoising guide](../denoising.md).

The blend state lives in `RayTraceAuxiliary` next to the guides, so alpha
coverage branches, spectral prefixes and the volume guide replay restore it
together with them. The browser WebGPU kernel can also pair this guide with
the one from the other glass lobe at the first camera hit.

### Opaque reflections on WebGPU

For OIDN in scenes without volumes, opaque dielectrics and mixed metals
use the two transitions from the
[Cycles 5.2 denoising pass](https://github.com/blender/blender/blob/v5.2.0/intern/cycles/kernel/film/denoising_passes.h).
The first assigns an increasing share of glossy energy to the local surface
as GGX alpha rises from 0 to 0.15. Alpha is the geometric mean of the two
microfacet widths, or squared perceptual roughness for isotropic materials.
The second increases the local guide share from zero to one as the local
fraction of estimated reflected energy rises from zero to one half.
Both transitions use smoothstep. The estimate uses the base shading normal
for all lobes, including coat, and omits thin-film interference. Fuzz and
subsurface scattering contribute to the local share.

The local guide keeps the base texture. The remaining share follows the
sampled path, including diffuse draws, with the sharp reflection estimate
as its RGB tint. This avoids sampling a second direction and works inside
either glass branch. MuTracer keeps its world-space normal convention and
normalizes the blended direction. Cycles writes weighted camera-space
normals. The guides are therefore not interchangeable.

### Glass over a metal

For a fully covered RGB camera hit with just specular reflection and
transmission, G6 takes the actual BSDF draw and samples the missing lobe
with the same microfacet draw. It traces only that guide. For lobe
probabilities `r` and `t`, the reflection share is
`sqrt(r) / (sqrt(r) + sqrt(t))`. The square root gives weak reflections
more influence. Linear albedo and normal vectors use the same shares before
sample averaging, normal normalization and prefiltering.

The BSDF reserves the start of the transmission interval for dielectric
multiple scattering. Draws in that part keep the original guide. The other
draws remain eligible as roughness and view angle change. When transmission
is missing, G6 samples the midpoint of the single-scattering part of the
interval. The weight still uses the full transmission probability `t`.

A receiver on the fifth bounce counts. An unfinished blend at that limit
does not. A miss uses the ordinary metal finish above. If either lobe is
unavailable, the extra walk fails or the normals cancel, the original
sampled guide survives.

## Transition range

A roughness sweep of chrome balls in a striped room (16 and 3 spp, two seeds,
with 2×1024 spp references) compared the own guide with the reflected guide:

- 0.04–0.10: the reflected guide lowered both the denoised frame-to-frame
  difference and the HDR error against the reference. The gain was largest at
  0.04.
- 0.12–0.15: frame difference still improved, but HDR error was flat or slightly
  higher, and the guide became noisier as the reflection spread.
- 0.20: no difference.

A hard switch inside this range makes a visible step when roughness is animated or
textured across it. The smoothstep keeps the full reflected guide where it
clearly helps and fades out where it stops paying. At 0.12–0.15 it kept most of
the frame-difference gain without raising HDR error, with less guide noise than
a hard switch at 0.20. The F0 tint keeps a colored metal's guide close to its
color instead of the reflected surfaces' color; its effect on image error was
small.

## JNLM

JNLM keeps the original rule. On the chrome ball of the promotional shot, the
reflected guides made JNLM clearly worse at 16 and 3 spp on both backends: the
frame-to-frame difference inside the ball rose by several code values (most at
3 spp, where the display error against the reference also rose by about a
sixth), and only the silhouette improved. JNLM weighs neighbors by relative albedo
and normal differences and remodulates its result by the albedo guide. Reflected
guides vary with the sampled reflection direction, so at low sample counts they
both stop JNLM from averaging and carry their noise back into the color. OIDN
was trained with noisy guides and does not show this.

## Limits

- An unresolved walk at the guide depth limit retains the first-hit guide.
  A miss or roulette inside a partial blend uses the finish described above.
- Reflected guides change with the sampled reflection direction, so a rough
  metal at partial weight has a noisier guide than its own.
- Where a metal reflects a surface facing back at it (a head-on view of a ball
  reflecting the wall behind the camera), the two normals oppose. At partial
  weights the blended normal is short and its direction is poorly defined.
- The temporal window's `skyCorrection` reads the square-root guide albedo packed
  with hit coverage, for silhouette pixels whose coverage is between 9 and 246 of
  255. Changing a metal's guide can change the sky estimate there. The test shot
  had no affected pixels, but other scenes can.

`tests/gpu/metalGuides.html` checks the guide albedo through the transition, the
F0 tint and mirror normals on both backends.
