# MuTracer for Node

Render Three.js scenes to PNG or MP4 on a local GPU. Use Node 22+ on
macOS 14+ (Apple silicon), Linux x64 (glibc and Vulkan) or Windows x64.
Linux MP4 export needs ffmpeg on PATH. Allow space for all temporary PNG frames.

Install the published package with optional dependencies enabled. npm selects
the native executable for the OS and architecture of your Node process.
Use Three.js 0.185.x. For TypeScript add `@types/three@0.185`.

```sh
npm install @meimu/mutracer-node
npx --no-install mutracer-node validate node_modules/@meimu/mutracer-node/examples/assembly.mjs --preset draft
npx --no-install mutracer-node still node_modules/@meimu/mutracer-node/examples/assembly.mjs --t 0 -o still.png
npx --no-install mutracer-node render node_modules/@meimu/mutracer-node/examples/assembly.mjs --preset draft -o draft.mp4
```

For live Three.js objects, use `validateVideo`, `renderVideo` or `renderImage`
from ESM or CommonJS. See the [animation guide](../docs/animation.md) for
a complete example, presets, progress and cancellation.

## Render a GLB in Node

Use the [MuTracer Render skill](skills/mutracer-render/SKILL.md) with an
existing Three.js scene or a GLB from your modeling tool. To try the
[example renderer](skills/mutracer-render/assets/render.mjs), copy it beside
an untextured `model.glb` and run `node render.mjs still.png 32` or
`node render.mjs draft.mp4 draft`. For textured models, use a shot module
with `load.gltf`.

## Model with Sculta and render in Node

Install the [Sculta native CLI](https://github.com/wrong-nebula/sculta/releases)
on PATH. From a project with the Node packages installed, run the commands
below to make an editable camera model, a still and a four-second camera move.
You can run the example without installing an agent skill.

```sh
node -e "require('node:fs').cpSync('node_modules/@meimu/mutracer-node/skills/mutracer-render/assets', 'studio', {recursive:true,force:false,errorOnExist:true})"
cd studio
sculta eval --strict --scene --out model.glb camera.sculta
node render.mjs still.png 32
node render.mjs draft.mp4 draft
```

Rebuild the GLB after geometry edits. Reuse it for lighting, material and
camera changes. For a different subject or a higher-quality export, follow the
[modeling and rendering guide](skills/mutracer-render/SKILL.md).

## Simulate motion

Copy the [assets folder](skills/mutracer-render/assets) as above. No Skill
installation is required. For Rapier shots only, run the following from the
copy. The domino example needs no model.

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

Run only trusted modules. They execute with your Node permissions.
To edit the assembly example, copy the entire `examples` directory so
relative imports still work. Use `--preset balanced` and a fresh output
path for a higher-quality export.

Events and run reports are JSON lines on stdout, as for the
[native CLI](../native/cli/guide.md).

A shot module exports `output`, `setup({THREE, load, mutracer, rng})`
returning a Three.js `{scene, camera}`, and `frame({t, frame, scene, camera, state})`.
Set `output.duration` in seconds to render video; without it the shot is a
still at `t = 0`. The CLI validates optional
[`controls`](../docs/sketches.md#options) and passes their defaults in
`state` on every frame. Override them with `--set NAME=VALUE`, repeated as
needed. Use `true` or `false` for a toggle, a number for a slider, `#rrggbb`
for a color, or an option name for a choice such as `--set view=Panorama`.
The CLI skips `behavior`. Assign properties from time, frame index or
control values. The CLI checks that revisiting a time produces the
same scene. For a glTF clip, use an `AnimationMixer` with `setTime(t)`.
For a directly authored MuTracer scene, return `scene: {meshes, lights}`
with a MuTracer or Three.js camera. Follow the [scene update rules](../docs/updates.md)
when mutating geometry, texture pixels or instance arrays in place.

For [Three.js fog](../docs/threejs.md#volumes), assign volume descriptors to
`scene.userData.mutracerVolumes` or set `material.userData.mutracerVolume`
on a box or complete sphere. A Three.js `scene.fog` requires
`scene.userData.mutracerFogBounds`. The CLI treats conversion warnings as
errors, including a `VolumeNodeMaterial` without `mutracerVolume` or a
`scene.fogNode`.

For a MuTracer scene, supply up to eight [SceneVolume](../docs/api.md#scenevolume)
entries in `scene.volumes`. Boxes and ellipsoids support affine transforms,
height falloff, procedural noise and edge fading. Use a matching native worker
with `descriptor-v9` support.

Set `output.render`, `output.display`, `output.denoise` and
`output.sampleSequence` using the
[shot output fields](../native/cli/schema/shot.md#output-and-animation).
For [OIDN 3 Temporal](../native/cli/guide.md#oidn-3-temporal) at four samples per frame, use
`--denoise oidn3-temporal --spp 4`.
Use `--warmup-frames N` to override `output.temporal.warmupFrames` (default 8, 0 disables it).
Use `display: {toneMapping: "agx", toneMappingExposure: 1.2}`
for AgX with a linear exposure multiplier of 1.2.
For a Three.js camera, assign `camera.userData.mutracerLens` in `setup()`
or update it in `frame()`. Use `{fStop: 3.5, focusDistance: 2.1, sensorHeight: 24}`
or set `focusDistance` to the name of a visible object in the Three.js scene.

`load.gltf`, `load.texture` and `load.hdr` accept paths relative to the module
or local file URLs. glTF buffers and encoded textures can be embedded or
external. Draco and Basis/KTX2 textures are unsupported. Use Three.js standard,
physical or basic materials. Untextured Lambert and Phong materials use an
approximate OpenPBR conversion. Toon and custom shaders are rejected with the
scene location.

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

For an OpenEXR still, use `still --format exr -o frame.exr`. Temporal
denoising produces display-linear output. For scene-linear HDR, see
[EXR output options](../native/cli/video-output.md).
Preview uses 384 × 216, 8 spp and every second frame. Set `output.pngCompression`
or use `--png-compression` to choose the [native CLI compression options](../native/cli/guide.md).
Frames stay beside the video or under `--keep-frames`, and rerunning with the
same inputs reuses them.
Sequence frame events report time between published frames and per-frame
stage timings. Asynchronous stage times can overlap.
See the [native CLI guide](../native/cli/guide.md) for the output and cost rules.

The glTF animation example includes a procedural CC0 1.0 asset. The turntable
uses the repository's procedurally generated CC0 1.0 chess model.
