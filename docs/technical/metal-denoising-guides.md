# Metal denoising guides

Spatial OIDN and JNLM read an albedo and a normal guide for each pixel.
This note covers reflected and transmitted guides, including the OIDN 3
viewport variant.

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

Spatial OIDN and custom spatial filters with `oidnGuides` use the reflected guide
rule below. The builtin temporal denoiser selects the rule through
its spatial filter. Other custom spatial filters, JNLM and unfiltered renders pass
the next guide through untinted for metals up to roughness 0.02 and keep
rougher metals' own guides (see [JNLM](#jnlm)).
`RayTraceUniform.reflectedMetalGuides` selects the rule at run time. A change
restarts accumulation because the guides share the beauty sample count and
normals share storage with variance moments.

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

### Paired glass guides

The [OIDN 3 auxiliary image guide](https://github.com/RenderKit/oidn/blob/b5a6e467afdffc92e51150243b482e4d6ae2704e/doc/api.md#albedos)
suggests splitting at the first delta dielectric when a sampled guide is
noisy. For a fully covered RGB camera hit with just specular reflection and
transmission, spatial OIDN takes the actual BSDF draw and samples the missing
lobe with the same microfacet draw. MuTracer weights reflection by
`sqrt(r) / (sqrt(r) + sqrt(t))` for lobe probabilities `r` and `t`. This gives
weak reflections more influence than a linear Fresnel blend. Linear albedo
and normal vectors use the same shares before sample averaging.

The BSDF reserves the start of the transmission interval for dielectric
multiple scattering. Draws in that part keep the original guide. The other
draws remain eligible as roughness and view angle change. When transmission
is missing, the guide samples the midpoint of the single-scattering part of the
interval. The weight still uses the full transmission probability `t`.

Ordinarily the sampled branch follows beauty and only the missing branch
costs another walk. For sharp, unlayered thin sheets, both branches run
independently of lighting, roulette and cache termination.

A second pane can reflect the transmitted branch back outside, leaving two
white environment guides even after a successful camera pair. A white
fallback at every later dielectric would also erase the view through
overlapping sheets.

These two walks keep the BSDF direction draws. At each later sharp, clear
dielectric with two supported lobes they select the dominant lobe, including
refraction at a solid interface. This trades weaker secondary features for
lower guide variance without recursively splitting. Each branch accepts a
receiver through bounce five. An interrupted partial blend retains the
accumulated color and treats its remaining share as white through the tint.
If the complementary branch fails or the normals cancel, the sampled branch
keeps its own guide. If the sampled replay fails, the first surface supplies
the guide. The fused and deferred kernels use the same walk and preserve
the beauty random stream.

### WebGPU trace and guide dispatch

The renderer makes two separate decisions. Material queue selection controls
where a surface program runs. Viewport capture controls whether the spatial
walk also records material contributions and a receiver for reprojection.
Both decisions apply to [lean and editing kernels](./material-graph-codegen.md#webgpu-trace-variants).

| Target in a scene without volumes | What the trace kernel includes |
| --- | --- |
| Ordinary or spatially denoised lean render | Omit viewport capture. Spatial OIDN can still follow reflected surfaces and pair glass branches. |
| Lean render with viewport guides | Capture reflectance and the reprojection receiver along the sampled path. |
| Shared editing pipeline | Compile support for both targets and select capture at dispatch time. This keeps target switches compatible with the warmed editing kernel. |

`WGPURayTracePass` includes `viewportCapture` in the trace structure,
pipeline signature and shader module key. Deferred graphs also need
`QUEUED_VIEWPORT_GUIDES` so the queue has room for the records. A first
switch can compile a second lean pipeline. Later switches reuse cached
variants. Volume scenes keep their existing guide path.

Native software and hardware tracing also key the shader by viewport
capture. The viewport frame producer can reuse the capture variant across
frames. Switching back to an ordinary render reuses its cached pipeline.
Independent frame inputs retain their own output bindings.

On compatible glass paths, `pairedGuide` handles the extra walk for the
complementary lobe. For opaque reflections the sampled walk already
provides any receiver hit. Keeping that capture in `main` lets it reuse the resolved
material, blend weights and hit position. A separate pass would have to
store these values or reconstruct them from the hit.

On an Apple M4 Max in Chrome, removing viewport capture from an ordinary
1080p plane without a material graph reduced median GPU trace time from
20.35 to 16.25 ms at 4 spp.
A separate experiment kept temporal preview enabled for a moving mirror
at 720p and 1 spp. Median GPU time was 5.44 ms with capture in `main`,
9.31 ms after saving full hit records and 5.73 ms after saving compact
records and recomputing material contributions. The mirror timings include
all trace and guide dispatches, AOV generation and input packing. Both
experiments used Sobol sampling and four bounces. The timings exclude
model inference and presentation.

### OIDN 3 viewport

OIDN 3 and custom temporal filters consume the spatial guide walk directly.
In scenes without volumes, the walk records diffuse and specular reflectance and
roughness with the spatial blend shares and tint. The viewport reads those
sums and the resolved world-space spatial normal. An environment miss
contributes zero reflectance and unit roughness. At mixed-coverage pixels,
the material record averages fully covered samples that entered a clear
dielectric or followed an opaque reflection. Coverage is read before the
source-over split. A partial reflection includes the local share of the
first surface. In spectral rendering, opaque reflections use the shared
path and the first wavelength after a split. Other wavelengths do not add
another copy of the receiver. Pixels without a captured sample retain the
first-hit material estimate. Public AOVs keep their first-hit semantics.

When the shader supports neither coat nor fuzz, viewport reflectance
returns the substrate albedos and specular roughness directly. A pipeline
that supports either layer keeps the full calculation even at zero weight.
This preserves rounding when a retained shader serves several materials.

The first sample supplies the reprojection receiver from the same spatial
walk. A metal mirror can project its receiver up to the start of the
spatial roughness blend. The metalness cutoff for projection is lower
than the cutoff for treating the material as pure metal, so a mixed
surface can keep its local guide contribution and track a dominant
reflection. Shading and face normals must align, and the triangle must
have a constant vertex normal. Fuzz and a separate
coat normal disable that projection. A sharp thin sheet keeps the dominant
branch. For a smooth solid interface, each available branch scores its
spatial share times
`d / (eyeDistance + d)`, where `d` is the distance from the interface to
the hit. This approximates how much parallax the surface motion misses.
A distant reflection can outweigh a nearby transmitted hit. The center
ray must hit the same interface instance.

Reflection uses a virtual image across the tangent plane. Thin transmission
uses the receiver directly. Solid transmission scales its normal depth by
`tan(transmittedAngle) / tan(incidentAngle)` from Snell’s law. For a
perspective camera the two angles depend on the eye position, so each
frame solves for the incident slope. If the walk crosses a parallel exit
on the same solid, only the slab thickness gets this correction.

Projecting the same receiver in both frames cancels the microfacet offset
in a static view. Motion accounts for the previous interface transform
and receiver position. A deforming interface invalidates history when a
previous tangent plane is required. Rough surfaces and missing receivers
keep entry depth and motion. The tangent plane only approximates curved
surfaces, and one vector cannot follow two independently moving images.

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
reflected guides made JNLM clearly worse at 16 and 3 spp in the original browser backend comparisons: the
frame-to-frame difference inside the ball rose by several code values (most at
3 spp, where the display error against the reference also rose by about a
sixth), and only the silhouette improved. JNLM weighs neighbors by relative albedo
and normal differences and remodulates its result by the albedo guide. Reflected
guides vary with the sampled reflection direction, so at low sample counts they
both stop JNLM from averaging and carry their noise back into the color. OIDN
was trained with noisy guides and does not show this.

## Limits

- An unresolved walk without a partial blend retains the first-hit guide.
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
F0 tint and mirror normals.
