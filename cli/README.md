# MuTracer for Node

Render Three.js scenes to PNG or MP4 locally or [on Colab or RunPod](#remote-rendering).
For local rendering, use Node 22+ on
macOS 14+ (Apple silicon), Linux x64 (glibc and Vulkan) or Windows x64.
Linux MP4 export needs ffmpeg on PATH. Allow space for all temporary PNG frames.

## Agent skill

For a request like “Render a brushed metal lamp with MuTracer”, start with
[mutracer-render](skills/mutracer-render/SKILL.md). Read it on demand with
`npx @meimu/mutracer-node guide skill`. The [topic guides](#offline-guides)
cover materials, lighting, motion and simulation.

To let [Codex](https://developers.openai.com/codex/skills/) discover the skill
in this project, install `@meimu/mutracer-node` and copy the entire
`node_modules/@meimu/mutracer-node/skills/mutracer-render` folder into
`.agents/skills/`. Keep `assets/` and `references/` with `SKILL.md`.
Refresh the copy after upgrading the package.

## First render

Render [Crema](examples/crema.mjs), a lever espresso machine, in a writable
directory. The PNG shows the espresso mid-pour. The MP4 follows the lever
down as the pressure changes. Both run without external assets.

```sh
npx @meimu/mutracer-node demo -o demo.png
npx @meimu/mutracer-node demo --preset draft -o demo.mp4
```

Both outputs are 960 × 540. PNG uses 32 samples per pixel. MP4 defaults
to `draft` and runs for two seconds at 24 fps. Try `--preset balanced` for
a cleaner video. Use a fresh output path after changing settings.

Before a long render, run `validate` on the shot or model with the same preset.
Scripts can read JSON lines from stdout and diagnostics from stderr.
Check `summary.ok` for the final result.

## Remote rendering

Use Node 22+, `tar` and a fresh output path. Run only trusted scenes.

- Only the input file is selected by default. Repeat `--include PATH` for
  local imports and assets relative to its directory. Directories include
  all descendants except dotfiles, hidden directories and `node_modules`.
  Links and parent paths are rejected. Review directories before upload.
  The CLI prints the losslessly compressed job size. Notebook embedding adds
  about one third to that size. Large jobs can exceed memory or transfer limits.
- Remote jobs support `still` and `render`, including `--set` and `--t` where
  applicable. They install Three.js 0.185.1. Extra npm dependencies, frame
  directories and contact sheets are unsupported.

### RunPod

Set `RUNPOD_API_KEY` locally. New Pods require `pods:read` and `pods:write`.
Existing Pods require `pods:read`. Install OpenSSH with `ssh`,
`ssh-keygen` and `scp`.

```sh
npx --no-install mutracer-node still scene.mjs --include exported --remote runpod --gpu 4090 -o image.png
npx --no-install mutracer-node render scene.mjs --include exported --remote runpod --pod ID --preset draft -o clip.mp4
```

- By default each job creates a paid single-GPU Pod. Choose `--gpu 4090`
  (default), `5090`, `A6000` or `L4`. Setup and transfers use billed time.
  The CLI requests termination after download or failure. Check the printed
  Pod name or ID in the RunPod console after interruptions or cleanup errors.
- New Pods also have an automatic stop time of 120 minutes from the request.
  Use `--max-minutes 1` through `1440` to change it. Include setup, rendering
  and download time. A stop can interrupt a job and leave storage charges.
- `--pod ID` uses an existing running Pod and leaves it running and billable.
  It uses the assigned GPU unless you specify a required model. Use a trusted
  Ubuntu 24.04 Pod with Python 3, Vulkan-capable NVIDIA drivers, writable
  `/workspace` and direct root SSH via your local key or agent. The first
  connection accepts the host key. The job installs system packages with apt.
- Existing Pods retain copies of selected scene files in
  `/workspace/.mutracer-assets-v1` to skip unchanged files on subsequent uploads.
  They consume disk space until removed. Clear this directory between jobs if
  you no longer need the files. New temporary Pods do not share this cache.

### Colab

For direct runs on macOS or Linux, install the
[Google Colab CLI](https://github.com/googlecolab/google-colab-cli) and sign in
with `colab sessions`.

```sh
npx --no-install mutracer-node still sketch.mjs --remote colab --gpu L4 --size 1920x1080 --spp 256 -o image.png
npx --no-install mutracer-node render scene.mjs --include exported --remote colab --preset draft -o clip.mp4
npx --no-install mutracer-node still scene.mjs --include exported --remote notebook -o shot.ipynb
```

- `--remote colab` requests a fresh GPU, uploads the job, downloads one PNG
  or MP4 and requests shutdown. Setup and transfer time consume Colab quota.
  After an interruption, check `colab sessions` and stop the printed session
  with `colab stop -s NAME` if still active.
- `--remote notebook` creates a local notebook with the scene and selected
  assets embedded. Open it in a fresh Colab runtime. Adjust the size and
  still sample count or video preset before running the cell. Blank fields
  keep the original settings.
  The cell starts a browser download and requests deletion of the entire
  runtime on exit, including after errors. Save unrelated files first.
- `--gpu` accepts `L4` (default), `T4`, `A100` or `H100`. Availability depends
  on your account and capacity. A different GPU or missing Vulkan support
  stops the job. Check the reported traversal for hardware ray tracing.

## Check the environment

```sh
npx @meimu/mutracer-node doctor --json
```

Omit `--json` for a readable report. Doctor renders a small PNG and encodes
one MP4 frame in temporary storage. It reports free space in the current
directory. Check the destination separately if you write to another disk.
An unknown GPU memory budget can occur on unified memory systems.
Check the actual render's `traversal` event for hardware ray tracing.

Read `checks` and `exitCode` in the JSON object. Warnings and unknowns alone
return 0. Exit 2 means invalid input or unsupported Node, 3 means a dependency,
asset or output failure, 4 means a budget limit and 5 means GPU or worker
failure. Keep npm optional dependencies enabled. For local builds, install
the matching wrapper and platform tarballs together or set `MUTRACER_BIN`
to a compatible executable.

Use Three.js 0.185.x for scripts. For TypeScript add `@types/three@0.185`.

## Create an editable project

```sh
npx @meimu/mutracer-node init my-scene
cd my-scene
npm install
npm run still
npm run draft
```

Choose a new directory. After installation the project works offline.
In [scene.mjs](skills/mutracer-render/assets/studio/scene.mjs), replace the
sphere and its height adjustment with your geometry or
`const subject = (await load.gltf('./model.glb')).scene;`.
Adjust the camera in `frame` to fit the subject.

Keep `materials.mjs` and `materials/` together. The library includes 32 finishes,
24 procedural textures and 45 MaterialX surfaces. Preview a selection with
`npx --no-install mutracer-node still materials/swatches.mjs --spp 16 -o samples.png`.

### Offline guides

Run `npx --no-install mutracer-node guide` to read this page offline without
a GPU. Add a topic to read just that guide, e.g. `npx --no-install mutracer-node guide lighting`.

| Topic | What to try |
| --- | --- |
| [materials](skills/mutracer-render/references/materials.md) | Apply finishes or prepare the ten local maps for the woodland study. |
| [lighting](skills/mutracer-render/references/lighting.md) | Shape reflections, light a room or generate a golden-hour sky. |
| [motion](skills/mutracer-render/references/motion.md) | Move the camera, pull focus or separate parts along an axis. |
| [simulation](skills/mutracer-render/references/simulation.md) | Add collisions, cloth, water or smoke. |
| [skill](skills/mutracer-render/SKILL.md) | Choose a render workflow for a subject, model or existing scene. |

## Node SDK

Run `npm install @meimu/mutracer-node three@0.185` to render an existing
Three.js scene. The SDK supports ESM and CommonJS. This example assumes
a scene, a camera and an animation mixer with a playing clip.

```js
import {renderImage, validateVideo, renderVideo} from '@meimu/mutracer-node'

await renderImage({scene, camera, output: 'still.png'})
const shot = {scene, camera, duration: 2, preset: 'draft',
  frame({t}) { mixer.setTime(t) }
}
const estimate = await validateVideo(shot)
console.log(estimate.pixelSamples)
await renderVideo({...shot, output: 'draft.mp4'})
```

The SDK defaults to 32 samples per pixel for stills and `balanced` for video.
See the [animation guide](../docs/animation.md) for a standalone example,
quality presets and cancellation.

## Render a GLB in Node

```sh
npx @meimu/mutracer-node still model.glb -o image.png
npx @meimu/mutracer-node render model.glb --motion turntable --duration 5 --preset balanced -o video.mp4
```

Use a local GLB or glTF for a single product. The CLI fits the whole model
above a floor with studio lights and automatic exposure. It preserves the
hierarchy and materials and orbits the camera once in five seconds by
default. Model video defaults to Draft at 1280 × 720 and 24 fps.
Use `--size 720x1280` for portrait or `--spp 8` for a quick still.
Keep external buffers and textures beside the model at their relative paths.
Draco and Basis/KTX2 are unsupported. Use a shot module to play embedded
animations, frame interiors or choose your own lighting.

## Model with Sculta and render in Node

Copy [camera.sculta](skills/mutracer-render/assets/camera.sculta) beside
`scene.mjs`. With the [Sculta native CLI](https://github.com/wrong-nebula/sculta/releases)
on PATH, run `sculta eval --strict --scene --out model.glb camera.sculta`
after each modeling change. After a successful export, use the
[GLB command](#render-a-glb-in-node) for automatic framing or load the model
in [your scene](#create-an-editable-project) for custom lighting and motion.

## Simulate motion

Copy the [assets folder](skills/mutracer-render/assets) into a writable project
with the Node packages installed. For Rapier shots only, run the following
from the copy. The domino example needs no model.

```sh
npm install --save-exact @dimforge/rapier3d-compat@0.21.0
node render.mjs --simulation rigid domino.png 8 0.5
node render.mjs --simulation rigid domino.mp4 draft
```

Rapier advances as frames are requested. Add `--bake` to keep all poses
in memory for frequent backward seeks within one run.

With the Sculta camera exported as `model.glb`, use
`node render.mjs --simulation drop drop.mp4 draft`. The
[simulation guide](skills/mutracer-render/references/simulation.md) covers
Three.js parts, cloth and soft contact, water and smoke. The simple cloth
preview runs without Rapier. NeDO and the gas preview require Chrome with WebGPU.

## Shot modules

After `npm install @meimu/mutracer-node`, try the bundled example.

```sh
npx --no-install mutracer-node validate node_modules/@meimu/mutracer-node/examples/assembly.mjs --preset draft
npx --no-install mutracer-node still node_modules/@meimu/mutracer-node/examples/assembly.mjs --t 0 -o still.png
npx --no-install mutracer-node render node_modules/@meimu/mutracer-node/examples/assembly.mjs --preset draft -o draft.mp4
```

Run only trusted modules. They execute with your Node permissions.
To edit the assembly example, copy the entire `examples` directory so
relative imports still work. Use `--preset balanced` and a fresh output
path for a higher-quality export.

### Scene and controls

A shot module needs three exports.

- `output` sets the render options. Set `duration` in seconds for video or omit it for a still at `t = 0`.
- `setup({THREE, load, mutracer, rng, size})` returns `{scene, camera}`. Use `size` for the requested `[width, height]` in pixels.
- `frame({t, frame, scene, camera, state})` sets the pose at `t` seconds. The CLI checks that revisiting a time produces the same scene. For a glTF clip, call `mixer.setTime(t)`.

The CLI passes the defaults for [`controls`](../docs/sketches.md#options) in
`state` on every frame. Override them with `--set NAME=VALUE`, repeated as
needed. Use `true` or `false` for a toggle, a number for a slider, `#rrggbb`
for a color, or an option name for a choice such as `--set view=Panorama`.
The CLI skips `behavior`.

For a directly authored MuTracer scene, return `scene: {meshes, lights}`
with a MuTracer or Three.js camera. Follow the [scene update rules](../docs/updates.md)
when mutating geometry, texture pixels or instance arrays in place.

### Fog and smoke

For [Three.js fog](../docs/threejs.md#volumes), assign volume descriptors to
`scene.userData.mutracerVolumes` or set `material.userData.mutracerVolume`
on a box or complete sphere. A Three.js `scene.fog` requires
`scene.userData.mutracerFogBounds`. The CLI treats conversion warnings as
errors, including a `VolumeNodeMaterial` without `mutracerVolume` or a
`scene.fogNode`.

For a MuTracer scene, supply up to eight [SceneVolume](../docs/api.md#scenevolume)
entries in `scene.volumes`. Boxes and ellipsoids support affine transforms,
height falloff, procedural noise and edge fading. If you override `MUTRACER_BIN`, use a
worker with `descriptor-v9` support.

### Rendering and animation

Set `output.render`, `output.display`, `output.denoise` and
`output.sampleSequence` using the
[shot output fields](../native/cli/schema/shot.md#output-and-animation).

For [vector motion blur](../docs/temporal-denoising.md#vector-motion-blur),
set `output.denoise` to `"temporal"` and add `motionBlur: {shutterAngle: 120}`
to `output.temporal`. The angle ranges from 0° (off) to 360° (one frame).
Use `--preset balanced`, `high` or `final`. The `draft` and `fast` presets skip blur.

For [OIDN 3 Temporal](../native/cli/guide.md#oidn-3-temporal) at four samples
per pixel, use `--denoise oidn3-temporal --spp 4` on the command line.
In a shot module, set `output.denoise` to `"oidn3Temporal"` and `output.spp` to `4`.
Use `--warmup-frames N` to override `output.temporal.warmupFrames` (default 8, 0 disables it).

For [automatic exposure](../docs/api.md#automatic-exposure), set
`output.display.autoExposure` to `{}`. For manual exposure, set
`output.display.toneMappingExposure` to a linear multiplier (default 1).

For a Three.js camera, assign `camera.userData.mutracerLens` in `setup()`
or update it in `frame()`. Use `{fStop: 3.5, focusDistance: 2.1, sensorHeight: 24}`
or set `focusDistance` to the name of a visible object in the Three.js scene.

### Assets and materials

`load.gltf`, `load.texture` and `load.hdr` accept paths relative to the module
or local file URLs. glTF buffers and encoded textures can be embedded or
external. Draco and Basis/KTX2 textures are unsupported. Use Three.js standard,
physical or basic materials. Untextured Lambert and Phong materials use an
approximate OpenPBR conversion. Toon and custom shaders are rejected with the
scene location.

Use `await load.bytes(path)` to read a binary asset as a Node Buffer.
Use `load.pixels(width, height, rgba, options)` to make a texture from RGBA
`Uint8Array`, `Uint8ClampedArray` or `Float32Array` pixels in row-major order.
Bytes default to sRGB and floats to linear. Set `colorSpace: "linear"` for
data maps or `environment: true` for an equirectangular texture with linear
float pixels. For the background, use a solid color or a data texture.

Attach a MaterialX surface with
`material.userData.mutracerMaterialX = await load.materialX("./surface.mtlx")`.
For inline XML use `load.materialX({source: xml})`; referenced images resolve
relative to the shot module. The MaterialX surface can be applied to
standard, physical, basic or supported Lambert/Phong materials. For
animated graph inputs, edit the returned `graph` in `frame()`. Use a
`displacementMap` on the Three.js material for displacement.

### Output and resume

- For [OpenEXR](../native/cli/video-output.md), run `mutracer-node still scene.mjs --format exr -o frame.exr`. Use `--denoise none` for raw HDR. Bidirectional denoising produces display-linear output.
- `preview` defaults to 384 × 216, 8 samples per pixel and every other frame. For video, set `output.pngCompression` or `--png-compression` to control frame size on disk.
- Video frames stay beside the video by default. Use `--keep-frames DIR` to choose their location. You can resume an unchanged video with independent frames. Choose a fresh directory after edits.
- For revisions, use `--cache-dir .renders` with `still`, `preview` or `render` instead of `--keep-frames`. Keep the same directory between runs. Add `--refresh-cache` to recompute and replace the current results. Delete the cache directory to free space.
- A cache hit skips rendering. The CLI still loads the shot and re-encodes video. Independent frames can be reused individually. Temporal video requires a complete match including surrounding frames. Check `summary.frames` for rendered and reused counts.
- Hardware traversal is the default. On macOS, use `--tracer software` when sharing the GPU with a browser to avoid hardware ray queries that can trigger a GPU reset. Large scenes can take longer and use more memory.
- On macOS, CLI jobs under the same user take turns rendering on Metal. OIDN 3 Temporal can keep other jobs waiting for the whole sequence. Set `MUTRACER_METAL_LOCK=0` to opt out for a job at the risk of GPU stalls or resets.
- For automated runs, see [cost, progress and resume](../native/cli/guide.md#cost-progress-and-resume). Frame timings can overlap.

### Capture a region

Use an animation with `output.duration > 0` and choose a new or empty output
directory. This command saves a 140 × 110 [region](../native/cli/guide.md#capture-a-region-of-a-procedural-shot)
of the first frame.

```sh
mutracer-node capture scene.mjs --size 1280x720 --frames 0 --region 570,510,140,110 -o detail
```

Without `--frames`, the CLI saves a PNG, HDR data and pixel IDs for every frame.

### Example assets

The glTF animation example includes a procedural CC0 1.0 asset. The turntable
uses the repository's procedurally generated CC0 1.0 chess model.
