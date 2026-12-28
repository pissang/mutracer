---
name: mutracer-render
description: Render PNG stills and MP4 animations with @meimu/mutracer-node from Three.js scenes, GLB models or editable shot modules. Use for natural materials, interiors, product finishes, studio lighting, camera moves, depth of field, turntables, assembly animations, revisions, Rapier rigid collisions, gravity, friction, bounce, water ripples, cloth, soft-body and smoke previews.
---

# MuTracer Render

Start with the user's scene, assets and preferred modeling tools. Keep the shot
editable and reuse unchanged geometry when revising a render.

## Check the tools

Use Node 22+ and a local GPU. Start with `npx @meimu/mutracer-node doctor --json`.
Check the exit code, warnings and unknowns. Use `npx @meimu/mutracer-node guide`
for the packaged instructions. For a first render in an empty directory, run
`npx @meimu/mutracer-node demo -o demo.png` or
`npx @meimu/mutracer-node demo --preset draft -o demo.mp4`.

For editable sources, run `npx @meimu/mutracer-node init my-scene --template product`.
Choose product, studio, animation, sculta, rapier, cloth or liquid. Enter the new
directory and run `npm install`, then `npm run still` or `npm run draft`.

In a writable project directory, check
`npm ls @meimu/mutracer-node three`. Install the published package with
`npm install @meimu/mutracer-node` and keep optional dependencies enabled.
Use Three.js 0.185.x. For an unpublished build, install the matching wrapper
and platform tarballs together. A matching standalone executable can be
selected with `MUTRACER_BIN`. Linux MP4 export needs ffmpeg on PATH.

## Materials and product shots

Use `init my-shot --template studio` or copy the [studio folder](assets/studio).
Start with [scene.mjs](assets/studio/scene.mjs) for a leather and metal camera.
For a GLB set `model` to its relative path. The example skips the floor,
focuses on the whole model and adds lights only if no active light is
visible. Check emissive surfaces and choose a part for close focus.

- [Materials](references/materials.md) — For realistic close-ups, follow the [Poly Haven workflow](references/materials.md#poly-haven-pbr-materials) to select and download local PBR maps. For offline work, use existing maps, procedural textures, finishes or MaterialX.
- [Lighting](references/lighting.md) — Shape reflections with softboxes, strips, backlight or a window.
- [Motion](references/motion.md) — Frame a move, track a part or pull focus.

## Choose the input

- **Physics shots** — Copy the [assets](assets) folder and follow the [simulation guide](references/simulation.md).
  Use Rapier for dominoes, GLB drops, cloth contact or soft impacts.
  Simulate on demand by default. For frequent backward seeks, consider
  `--bake` if all poses fit in memory. Water, smoke and simple cloth
  previews work without Rapier.
- **Three.js scene** — Pass the existing `scene` and `camera` to `renderImage`
  or `validateVideo` and `renderVideo`. For a new procedural scene, build the
  geometry directly in Three.js.
- **Shot module** — Run only trusted code. Check the shot with
  `npx --no-install mutracer-node validate shot.mjs --preset draft`, then use
  `still shot.mjs --t 0 -o still.png` or `render shot.mjs --preset draft -o draft.mp4`
  with the same command prefix.
- **GLB model** — Keep local textures and buffers at their relative paths.
  Use a shot module for embedded animation or custom lighting. For automatic
  framing, exposure and a studio floor, use these commands.

```sh
npx @meimu/mutracer-node still model.glb -o image.png
npx @meimu/mutracer-node render model.glb --motion turntable --duration 5 --preset balanced -o video.mp4
```

## Optional Sculta camera example

Use the sculta template or copy [camera.sculta](assets/camera.sculta) and
[render.mjs](assets/render.mjs) into a project with the packages installed. Use the [Sculta native CLI](https://github.com/wrong-nebula/sculta/releases)
and check `sculta --version` and `sculta spec`. Export with
`sculta eval --strict --scene --out model.glb camera.sculta`. If export fails,
fix the reported part before rendering so a stale GLB is never used.
The camera is modeled in millimetres with Z up. The exported GLB is already
Y-up in metres. Render with `node render.mjs still.png 32` or
`node render.mjs draft.mp4 draft`.

- Use the installed CLI's `spec` for current syntax. Declare units, block out
  proportions, then refine silhouettes, joints and edge bevels at the visible scale.
  Keep cutters and helpers local with an underscore prefix.
- Give each moving or separately shaded piece a stable, unique name. Group
  related pieces in one script and export with `--scene` to include all named
  parts. For very large assemblies, split at independent subassemblies.
- On a failed boolean, inspect the reported part. Extend cutters through the
  solid and avoid coincident faces. Fix the geometry and rerun strict export.
- Keep the GLB while iterating. Regenerate after edits to geometry, baked
  materials, imported assets or export settings. For rigid animation, build
  once and animate transforms in Three.js.

## Compose and review

- Preserve the node hierarchy and transforms, including scaled instances. Look up names
  after loading. Reparent with world transforms preserved if a hinge needs
  its own pivot. Clone shared materials or geometry before changing one instance.
- The example maps part name prefixes to finishes. Adapt or remove that map for
  other models. Preserve authored material groups. Use standard or physical
  materials, broad area lights for readable reflections and a grounded subject.
  Check a low-sample preview before starting a long render.
- Set `size`, `duration`, `fps` and the shot's motion in `render.mjs`. Match the
  user's framing and resolution. Recheck cropping at the extremes of motion,
  especially in portrait layouts. Keep MP4 dimensions even.

### Stills

Use `renderImage` with an explicit sample count. It applies spatial denoising. The
example accepts a time in seconds, e.g. `node render.mjs pose.png 8 1.5`.
Check the PNG for clipping, floating parts, lost highlights and noisy shadows.
Adjust the scene before increasing samples. A still cannot show temporal ghosting.

### Animation

Use absolute poses from `t` in seconds. Validation and retries can revisit the
same frame. Seek by time or play back cached poses. Use `temporal.cuts` at hard cuts. Run
`validateVideo` with the same settings passed to `renderVideo`. Check its
estimated work and warnings. Allow disk space for temporary frames.

Use the requested quality. For motion review start with `draft` at full size
and frame rate. For a finished shot try `balanced`, then increase samples if
reflections or shadows need it. Stop after a draft when that is the request.

| Video preset | Samples per pixel | Denoising |
| --- | ---: | --- |
| draft / fast | 1 / 2 | OIDN 3 Temporal |
| balanced / high / final | 4 / 8 / 16 | Bidirectional temporal |

Review the first and last frames, motion, cuts and reflections. Verify the
decoded frame count against `ceil(duration * fps)`, dimensions and playback
rate. Check the report's `traversal` and warnings before claiming hardware
ray tracing. Keep the deliverables, editable sources and reusable model.
Remove only this run's throwaway frames and temporary files after verification.
