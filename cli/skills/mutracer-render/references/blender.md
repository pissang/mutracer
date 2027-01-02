# Render an existing Blender project

Use a trusted project with an active camera and its linked assets. Keep the
original file unchanged. Find Blender on PATH first, then try
`/Applications/Blender.app/Contents/MacOS/Blender` on macOS or
`C:\Program Files\Blender Foundation\Blender <version>\blender.exe` on Windows.
Run `blender --version` and record the version. Use Blender with Cycles and
its bundled Python.
Tested with 5.2. For 4.x, check a still before a full export.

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
asset changes or a new frame range, export again to the same `--out` directory.
Keep external images at their original paths. A failed export can leave the
shot unavailable until you export successfully.

- Export reuses unchanged geometry for stills. In `report.json`,
  `stats.cache.geometry` counts reused (`hits`), rebuilt (`misses`) and uncached
  (`skipped`) meshes. Use `--refresh-cache` to rebuild entries for this export
  or `--no-cache` to export without reading or updating them.
- Pass `--cache-dir .renders` to `still`, `preview` or `render` from the first
  render. The summary counts rendered and reused frames. Temporal video
  requires the whole range and its surrounding frames to match. MP4 encoding
  runs again even on a full hit. Add `--refresh-cache` to force a new render.
- Old revisions use disk space. Delete `.renders` to clear rendered frames.
  To reclaim unused export assets, export to a clean directory and verify
  the new shot before removing the old export.

## Materials and lighting

Check `report.json` for material counts and warnings. Unsupported inputs can
use constant values while other channels keep their textures or graphs.
Check `UNSUPPORTED_SURFACE` and `MTLX_UNSUPPORTED_INPUT` before relying on
fine detail, transparency or emission.

- **Tier 1** uses values, maps and vertex colors. Unmodified packed PNG
  and JPEG textures in sRGB or Non-Color keep their original bytes.
  A white Transparent BSDF mixed with Principled can change opacity while
  preserving transmission. Other constant mixes use weighted parameters.
  Random Per Island colors can differ from Cycles.
- **Tier 2** adds editable MaterialX graphs. Supported inputs include rotated
  UVs, split ORM channels, color mixes, RGB ramps, emission and coat normals.
  For procedural detail, connect Geometry Position to 3D fBM Noise. Generated
  coordinates are unsupported. Bump slopes, distorted noise and BOX seams
  can differ from Cycles. For BOX, use Repeat and an explicit Vector input.
  Use linearly filtered PNG or JPEG images without UDIM tiles in graphs.
- A constant Background or a linear-filtered equirectangular Environment
  Texture can supply lighting. Is Camera Ray can switch between backgrounds.
  Supported procedural worlds use directional graphs. Unsupported worlds
  are omitted with a warning. Sun Angle controls shadow softness.

Use `--mtlx-mode off` to disable surface and world graphs. Check the report
for lost inputs before rendering.

## Costs and limits

- Scene descriptors can be up to 1,536 MiB, including geometry and decoded
  textures. UDIMs can require memory for 100 tiles at the largest tile resolution.
- Fixed-topology deformation costs 12 bytes per exported vertex per changed
  pose. Above `--max-deform-mb 512`, excess poses use initial positions.
  Shorten the range or raise the limit and check the report. Changing topology
  uses full meshes outside this budget. The shot loads assets into memory.

World lighting, bounded volumes and display settings use the first frame.
Up to eight uniform volumes are supported. Procedural density and volume
emission are omitted.

At least one renderable surface mesh is required. Fractional fps is rounded.
Perspective shift, compositing, shutter integration, hair curves, VDB smoke
and light linking do not carry over.
Depth of field uses a circular perspective aperture and can produce
narrower defocused edges than Cycles. Narrow area lights, mixed shaders,
view-dependent materials, displacement, volume boundaries and AgX are
approximations.
