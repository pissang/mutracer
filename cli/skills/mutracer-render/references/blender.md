# Render an existing Blender project

Use a trusted project with an active camera and its linked assets. Keep the
original file unchanged. Find Blender on PATH first, then try
`/Applications/Blender.app/Contents/MacOS/Blender` on macOS or
`C:\Program Files\Blender Foundation\Blender <version>\blender.exe` on Windows.
Run `blender --version` and record the version. Use Blender with Cycles and
its bundled Python. Tested with 5.2. For 4.x, check a still before committing
to a full export. Substitute the executable path below if needed.

## Export and check one frame

From a project with [MuTracer installed](../SKILL.md#check-the-tools), copy
[the Blender folder](../assets/blender) once. Keep your edited `scene.mjs`
when exporting again. These commands use the saved frame and disable
automatic script execution. Check any animation that depends on Python drivers.

```sh
cp -R node_modules/@meimu/mutracer-node/skills/mutracer-render/assets/blender ./blender
cd blender
blender -b --disable-autoexec ../project.blend --python-exit-code 1 -P export.py -- --out exported
cat exported/report.json
npx --no-install mutracer-node still scene.mjs --t 0 --spp 16 --cache-dir .renders -o check_mutracer.png
blender -b --disable-autoexec ../project.blend --python-exit-code 1 -P render_cycles_ref.py -- --frame auto --spp 16 -o check_cycles.png
```

Stop on export failure. Check counts and warnings for missing assets, skipped
objects and approximations. Compare framing, focus, exposure, AgX contrast,
shadow direction and softness, material detail, environment orientation and
background alpha. For a faster check, pass the same `--size 640x360` to both
render commands if the camera uses 16:9. Use `--denoise none` on the MuTracer
still for an unfiltered comparison.

## Animation

Use `--still-frame 42` and reference `--frame 42` for a specific pose.
For video, export an inclusive range and compare the reference at its first
frame with the shot at zero seconds. Check the last frame and any camera cuts.

```sh
blender -b --disable-autoexec ../project.blend --python-exit-code 1 -P export.py -- --out exported --frames 42-89
cat exported/report.json
npx --no-install mutracer-node validate scene.mjs --preset draft
npx --no-install mutracer-node render scene.mjs --preset draft --cache-dir .renders -o draft.mp4
```

Use even dimensions for video. After reviewing motion, validate and render
again with the same `balanced`, `high` or `final` preset.

## Reuse work between edits

For changes to `scene.mjs` or render quality, skip Blender. After Blender edits,
changes to baked inputs or a new frame range, export again to the same
`--out` directory. Keep external images at their original paths. A failed
export can leave the shot unavailable until you export successfully.

- Export checks the scene again and reuses eligible still geometry, world
  panoramas and baked maps by default. Camera or light edits can keep local
  bakes unless preview sizes or shared copies change. Editing one material
  can rebake an entire shared map. Animated shaders, image nodes and ambient
  occlusion can require fresh bakes on every run.
- In `report.json`, `stats.cache` shows how many items each stage reused
  (`hits`), rebuilt (`misses`) or processed without caching (`skipped`). Use
  `--refresh-cache` to rebuild entries for the current export or
  `--no-cache` to export without reading or updating them.
- Pass `--cache-dir .renders` to `still`, `preview` or `render` from the first
  render. The summary counts rendered and reused frames. Temporal video
  requires the whole range and its surrounding frames to match. MP4 encoding
  runs again even on a full hit. Add `--refresh-cache` to force a new render.
- Old revisions use disk space. Delete `.renders` to clear rendered frames.
  To reclaim unused export assets, export to a clean directory and verify
  the new shot before removing the old export.

## Material choices

Check the tier counts, `bakedChannels` and warnings in `exported/report.json`.
With the default `--mtlx-mode auto`, the exporter keeps supported inputs
editable even when another channel needs baking.

1. **Tier 1** uses values, maps and vertex colors. Unmodified packed PNG
   and JPEG textures in sRGB or Non-Color keep their original bytes.
   Mixing Principled BSDF with white Transparent BSDF changes opacity
   while preserving refraction and transmission. Other constant shader
   mixtures use weighted parameters. A two-color mix driven by Random Per
   Island keeps one color per connected component, but the random colors
   can differ from Cycles.
2. **Tier 2** adds an editable `.mtlx` graph without baking. Supported inputs
   include split ORM channels, rotated UVs, color adjustments, texture mixes,
   varying emission, coat normal maps and two to four linear or constant RGB
   ramp stops. Use flat PNG or JPEG images with linear filtering and no
   UDIM tiles.
3. **Tier 3** uses Cycles for unsupported inputs such as ambient occlusion
   or emission that needs a tangent frame. Independent maps and graphs can
   still use the original UVs. When baking changes the UV layout, Cycles
   rebakes normal maps to preserve shading directions.

For **Noise Texture**, connect Geometry → Position directly to Vector and
use the **Factor** output of 3D fBM. Leave the numeric inputs unlinked and
set Distortion to zero. Both Normalize settings and fractional Detail are
supported. A Mix Shader can keep a supported color shared by both BSDFs
even when Bump needs a normal map.

An unconnected Vector (Generated) still needs baking. Outside preview,
Noise Color and Noise mixed with Random Per Island also need baking.
The default limits are 64 graph nodes and less than 8192 noise units on
each axis at the highest frequency, including all instances.

Use `--mtlx-mode off` to skip graph export. Force Cycles for selected materials
with `--force-bake-materials "Paint,Trim"` or for all used node materials with
`--bake-mode always`. For a quick framing check on a large scene, use
`--bake-mode never`. This skips bump detail and estimates linked transparency
masks. Baked masks affect camera and shadow rays equally.

Use `--bake-mode colors` to preview procedural colors and glowing surfaces.
Cycles samples complex base colors at face corners and bakes varying emission
to HDR maps. Other unsupported channels use preview values. Fine patterns
on large faces and wet reflections need full texture bakes. Use the default
`--bake-mode auto` or add `--force-bake-materials "Paving,Water"` for
selected materials.

## Preview with fewer baked maps

Use `--bake-mode auto --bake-preview` with the default `--mtlx-mode auto`.
MuTracer can evaluate more inputs at render time, including inputs inside
node groups, layered Bump from procedural heights, Brick, 3D Voronoi F1
and edge distance at zero Detail, distorted 3D fBM and RGB ramps with up
to eight stops. Meshes without UVs can also use Random Per Island and
a scalar or vector attribute. Vector attributes need both UV sets free
of textures and bakes.

Base and coat normals can share a procedural Bump. Emission can vary with
interpolated normals. When mixing Principled BSDF and white Transparent BSDF,
supported masks can use **Is Shadow Ray** to change shadow coverage while
preserving the visible surface and its Alpha.

Supported procedural Background shaders use directional graphs for lighting
and camera rays. Check `WORLD_APPROXIMATION` for differences from Cycles.
Uniform sampling can miss small bright sources at low sample counts.
Other procedural worlds still use panoramas. Omit `--bake-preview` or use
`--mtlx-mode off` to disable directional graphs.

Check `PREVIEW_MATERIAL` warnings against Cycles. Noise, brick colors,
cell boundaries, island colors and bump slopes can differ. Fine detail
can shift or alias, especially on glossy surfaces. Omit `--bake-preview`
for stricter matching, or force baking on individual materials.
Preview cannot be combined with `--bake-mode never`.

Large graphs can add minutes to the first frame of each render and slow
later frames. On Metal, a long render can also fail with a GPU hang.
A smaller output size can speed up later frames, but the initial delay
and GPU errors can persist. If retries fail, re-export with
`--force-bake-materials` for complex surfaces or omit `--bake-preview`
and allow more space for baked maps.

For channels that still need baking, fewer maps can leave room for higher
resolutions. Check `bakeBytes` before assuming memory use has dropped.

- In `--bake-mode auto`, a constant emissive Principled BSDF mixed with
  a white Transparent BSDF using **Is Shadow Ray** can preview as a clear,
  thin emitter. This lets light through but removes reflections and can
  reveal the interior. Look for `PREVIEW_SHADOW_TRANSMISSION` in `report.json`.
  Force baking for that material to use a single mask instead.
- Preview chooses map sizes from 128, 256, 512 and 1024 using projected
  size and UV coverage. `--bake-res` sets the upper limit and is also a
  selectable size. With `--frames`, preview measures the whole shot first
  and keeps one size per object based on its largest projection. When
  only the camera moves, eligible scenes share one set of assets across
  the shot while keeping the camera samples for every frame.
- `--bake-budget-mb` limits raw bake data per frame (default 512 MiB).
  For stills, four or more small static copies of the same mesh can share
  a bake. If the smallest sizes exceed the budget, preview also tries
  sharing across larger or stretched copies, including in camera-only
  animations. If the per-slot reservation still exceeds the budget, export
  stops before baking those maps. Reduce `--bake-res` below 128 or raise
  the budget if there is room for geometry, environments and other textures.
- Shared patterns and bump detail can repeat or stretch, especially in
  close-ups. Check `PREVIEW_PROTOTYPE` for affected materials, `prototypeHits`
  for copies reusing a bake and `staticPreviewFrames` for frames sharing
  one static scene. Omit `--bake-preview` for independent, fixed-size bakes.

## Quality and cost

- Static meshes can share geometry even when their shading differs.
  Check `sharedMeshHits` for copies sharing geometry in one export.
  Only material slots assigned to faces need bakes. Changing `--bake-res`
  can change generated UVs and invalidate cached geometry.
  On newly unwrapped UVs, slots with enough space between them can
  share a map for the same channel. `bakedChannels` counts new maps and
  `bakePasses` counts the Cycles texture passes that produced them.
  A preview pass can write several maps. If one changes, the whole batch
  may need to be baked again.
  `cornerBakes` counts vertex color passes. These add geometry data outside
  the texture budget and run again on each export. `volumeBakes` counts
  temporary fog density passes separately from surface maps.
  `atlasSavings` counts maps saved by sharing across slots, including cached maps.
  Use `--keep-uv` only for non-overlapping UVs within the unit square.
  Keeping the original UVs avoids rebaking direct normal maps for a new
  layout and disables map sharing across slots.
- Raise `--bake-res` above its default of 1024 for close-ups or dark seams on
  small islands. Doubling the edge quadruples the pixels per map. Baked normal,
  emission and displacement maps cost 16 bytes per pixel. Other baked maps
  cost 4. `bakeBytes` counts raw map data before file deduplication,
  including cache hits. A shared static scene counts once for the shot.
- Baking uses the project's Cycles device by default. Try `--bake-device cpu`
  for small maps or long GPU startup times. Compare repeated bakes before
  switching for larger maps.
- Scene descriptors can be up to 1,536 MiB, including geometry and decoded
  textures. UDIMs can require memory for 100 tiles at the largest tile resolution.
- `--world-size` sets panorama width (default 2048) and has no effect on
  graphs. Use a larger width for small bright sources. Separate camera and
  lighting backgrounds can double memory.
- Fixed-topology deformation costs 12 bytes per exported vertex per changed
  pose. Above `--max-deform-mb 512`, excess poses use initial positions.
  Shorten the range or raise the limit and check the report. Changing topology
  uses full meshes outside this budget. The shot loads assets into memory.

## Limits

World lighting, bounded volumes and display settings use the first frame.
Procedural fog uses vertical density profiles. An upright box can preserve
one clearing as a rectangular opening if the scene has enough room within
the eight-volume limit. Other shapes and crowded scenes use one profile
per object. Fine variations and volume emission are lost.

At least one renderable surface mesh is required. Fractional fps is rounded.
Perspective shift, compositing, shutter integration, hair curves, VDB smoke
and light linking do not carry over. Sun shadows are sharp. Depth of field
uses a circular perspective aperture and can produce narrower defocused
edges than Cycles. Narrow area lights, mixed shaders, view-dependent
materials, displacement, volume boundaries and AgX are approximations.
