# MuTracer for Node

Use Node 22+ with the matching native CLI. Pass Three.js objects to
`validateVideo`, `renderVideo` or `renderImage` from `@meimu/mutracer-node`.
See the [animation guide](../docs/animation.md) for installation, presets,
progress and cancellation. CommonJS exposes these three async functions.
For TypeScript install `@types/three` matching your Three.js version.

## Shot modules

Run only trusted modules. They execute with your Node permissions.
From a checkout, set `MUTRACER_BIN` to the native executable and run

```sh
npm --prefix cli run build
node cli/dist/main.mjs validate cli/examples/assembly.mjs --preset draft
node cli/dist/main.mjs render cli/examples/assembly.mjs --preset draft -o draft.mp4
node cli/dist/main.mjs render cli/examples/assembly.mjs --preset balanced -o assembly.mp4
```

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
