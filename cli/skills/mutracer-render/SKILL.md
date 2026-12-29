---
name: mutracer-render
description: Use when asked to render something with MuTracer or mutracer-node, even if the user names only a subject. Create or revise local stills, turntables and animations from a description, Blender project (.blend), GLB/glTF, Three.js scene or shot module.
---

# MuTracer Render

Start with the user's assets and preferred modeling tools. For a request like
“render this chair with MuTracer”, make a PNG unless the request or existing
project calls for motion. Reuse the source when revising a shot.

## Choose the input

For an **existing Blender project** (`.blend`), follow the
[Blender guide](references/blender.md) or run `npx @meimu/mutracer-node guide blender`.
Use `--bake-mode never` only to check framing. For dense meshes and varying
emission, try `--bake-mode colors`. Use the default `auto` for close-ups,
fine textures and wet surfaces. Add `--bake-preview` to bake fewer
maps when approximate patterns and bump detail are acceptable. Check
`report.json` and compare the first frame with Cycles. For [revisions](references/blender.md#reuse-work-between-edits),
keep the export directory and add `--cache-dir .renders` when rendering the
[editable shot](assets/blender/scene.mjs).

For a **GLB or glTF product**, choose a still or a camera orbit. Both include
automatic framing, studio lights and a floor. Keep external textures and
buffers at their relative paths.

```sh
npx @meimu/mutracer-node still model.glb -o image.png
npx @meimu/mutracer-node render model.glb --motion turntable --duration 5 --preset balanced -o video.mp4
```

- **Embedded clip, interior or custom lighting** — Load the model in an
  [editable shot](#edit-the-shot). The turntable command ignores embedded clips.
- **Collisions, cloth, water or smoke** — Start with the [simulation examples](references/simulation.md)
  or run `npx @meimu/mutracer-node guide simulation`.
- **Subject only** — [Create a shot](#edit-the-shot) and build the subject in
  Three.js or import a model.
- **Existing shot module** — Run only trusted modules. Use
  `npx @meimu/mutracer-node still scene.mjs --t 0 -o still.png` for a pose
  or [validate and render](#animation) for video.
- **Existing Three.js scene in Node** — Pass `scene` and `camera` directly to
  `renderImage({scene, camera, output: 'still.png'})` from `@meimu/mutracer-node`.
  For video, call `validateVideo` and `renderVideo` with the same shot settings.

## Check the tools

Use Node 22+ and a local GPU. Linux MP4 export needs ffmpeg.
Check an unfamiliar machine with `npx @meimu/mutracer-node doctor --json`.
Report hardware ray tracing only when the render's `traversal` is `"hardware"`.

For an existing Node project, check `npm ls @meimu/mutracer-node three`.
Install missing dependencies with `npm install @meimu/mutracer-node three@0.185`
and keep optional dependencies enabled. The package includes this skill and
its assets under `node_modules/@meimu/mutracer-node/skills/mutracer-render/`.

## Edit the shot

For a new project, run `npx @meimu/mutracer-node init my-scene`, then
`cd my-scene` and `npm install`. In [scene.mjs](assets/studio/scene.mjs),
replace the sphere and its height adjustment with your geometry or
`const subject = (await load.gltf('./model.glb')).scene;`. Fit the camera
in `frame`. For embedded animation, keep the loaded clips, play the selected
action and call `mixer.setTime(t)` in `frame`. See
`node_modules/@meimu/mutracer-node/examples/gltf-animation.js`.

Keep the model hierarchy and world transforms. Clone shared materials before
editing one instance. Preview with `npm run still` and check framing, contact
shadows and highlights before raising samples.

Read the relevant guide here or run `npx --no-install mutracer-node guide TOPIC`
in the project.

- [materials](references/materials.md) — Finishes, procedural textures, MaterialX and local PBR scans.
- [lighting](references/lighting.md) — Studio reflections, windows, outdoor light and practicals.
- [motion](references/motion.md) — Camera paths, focus pulls, exploded views and motion blur.

## Animation

Set `output.duration` in seconds, `output.fps` and even dimensions in `output.size`.
Set absolute poses from `t` in seconds because retries can revisit frames.
Mark hard cuts in `output.temporal.cuts`. Check the frame count, cost,
warnings and available disk space before rendering.

```sh
npx --no-install mutracer-node validate scene.mjs --preset draft
npx --no-install mutracer-node render scene.mjs --preset draft -o draft.mp4
```

Review framing at the extremes of motion, cuts and moving reflections.
Use `balanced` or higher to check [vector motion blur](references/motion.md#vector-motion-blur).
Choose a fresh output path after edits.

| Video preset | Samples per pixel | Denoising |
| --- | ---: | --- |
| draft / fast | 1 / 2 | OIDN 3 Temporal |
| balanced / high / final | 4 / 8 / 16 | Bidirectional temporal |

Verify the decoded dimensions, frame rate and `ceil(duration * fps)` frames.
Keep the deliverables, editable sources and reusable model. Remove only this
run's temporary files after verification.

## Optional Sculta camera example

For a parametric model, copy [camera.sculta](assets/camera.sculta) into the
project. Check `sculta spec` with the installed [Sculta CLI](https://github.com/wrong-nebula/sculta/releases).
Give moving parts unique names and keep cutters local with an underscore prefix.
Run `sculta eval --strict --scene --out model.glb camera.sculta` after modeling
changes. Only use the GLB after a successful export. Sculta converts Z-up
millimetres to Y-up metres. Reuse the GLB for lighting and camera changes.
