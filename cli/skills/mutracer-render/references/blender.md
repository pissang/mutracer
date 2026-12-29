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
when exporting again. These shell commands use the saved frame.

```sh
cp -R node_modules/@meimu/mutracer-node/skills/mutracer-render/assets/blender ./blender
cd blender
blender -b ../project.blend --python-exit-code 1 -P export.py -- --out exported
cat exported/report.json
npx --no-install mutracer-node still scene.mjs --t 0 --spp 16 -o check_mutracer.png
blender -b ../project.blend --python-exit-code 1 -P render_cycles_ref.py -- --frame auto --spp 16 -o check_cycles.png
```

Stop on export failure. Check counts and warnings for missing assets, skipped
objects and approximations. Compare framing, focus, exposure, AgX contrast,
shadow direction and softness, material detail, environment orientation and
background alpha. For a faster check, pass the same `--size 640x360` to both
render commands if the camera uses 16:9. Use `--denoise none` on the MuTracer
still for an unfiltered comparison.

## Animation and revisions

Use `--still-frame 42` and reference `--frame 42` for a specific pose.
For video, export an inclusive range and compare the reference at its first
frame with the shot at zero seconds. Check the last frame and any camera cuts.

```sh
blender -b ../project.blend --python-exit-code 1 -P export.py -- --out exported --frames 42-89
cat exported/report.json
npx --no-install mutracer-node validate scene.mjs --preset draft
npx --no-install mutracer-node render scene.mjs --preset draft -o draft.mp4
```

Use even dimensions for video. After reviewing motion, validate and render
again with the same `balanced`, `high` or `final` preset. Reuse the export
for shot edits. Keep external image paths intact and re-export after changes
to Blender, baked inputs or the frame range.

## Quality and cost

- Simple Principled and Emission inputs use native materials. Complex inputs
  use Cycles baking by default. Use `--force-bake-materials "Paint,Trim"`
  to retry selected materials or `--bake-mode always` for all node materials.
  `--bake-mode never` uses available direct inputs and can lose detail.
  Both `--mtlx-mode auto` and `off` leave MaterialX export disabled.
- Raise `--bake-res` above its default of 1024 for close-ups. Doubling the
  edge quadruples the pixels per map. Baking runs per mesh and sampled frame.
  Use `--keep-uv` only for non-overlapping UVs. Otherwise the exporter unwraps
  a copy.
  Baked normal, emission and displacement maps cost 16 bytes per pixel.
  UDIMs can require memory for 100 tiles at the largest tile resolution.
- `--world-size` sets panorama width (default 2048). Use a larger width for small bright
  sources. Separate camera and lighting backgrounds can double memory.
- Fixed-topology deformation costs 12 bytes per exported vertex per changed
  pose. Above `--max-deform-mb 512`, excess poses use initial positions.
  Shorten the range or raise the limit and check the report. Changing topology
  uses full meshes outside this budget. The shot loads assets into memory.

## Limits

World lighting, bounded volumes and display settings use the first frame.
Fractional fps is rounded. Perspective shift, compositing, shutter integration,
hair curves, VDB smoke and light linking do not carry over. Sun shadows are
sharp. Depth of field uses a circular perspective aperture and can produce
narrower defocused edges than Cycles. Narrow area lights, mixed shaders, view-dependent materials, displacement,
volume boundaries and AgX are approximations. Check the report before accepting
a preview. At least one renderable surface mesh is required.
