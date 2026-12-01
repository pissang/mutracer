# Metal denoising guides

OIDN and JNLM read an albedo and a normal guide for each pixel. The path tracer
takes them from the first rough surface on the camera path; glass keeps its first
hit. This note covers smooth metals, which show a sharp image of other surfaces.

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
- Dielectrics, partly metallic surfaces and glass are unchanged.

The blend state lives in `RayTraceAuxiliary` next to the guides, so alpha
coverage branches, spectral prefixes and the volume guide replay restore it
together with them. Both backends implement the same rule.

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

## Limits

- A path that ends before the next guide-setting hit (it reaches the
  environment, Russian roulette ends it, or the depth limit marks the guide as
  sampled) drops the shares blended so far and keeps the first-hit guide: the
  primary surface's own, untinted base color and normal.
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
