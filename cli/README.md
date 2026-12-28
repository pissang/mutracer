# MuTracer for Node

Render Three.js scenes to PNG or MP4 on a local GPU. Use Node 22+ on
macOS 14+ (Apple silicon), Linux x64 (glibc and Vulkan) or Windows x64.
Linux MP4 export needs ffmpeg on PATH. Allow space for all temporary PNG frames.

## First render

With the package available from your npm registry, run either demo in an
empty writable directory. The radio scene needs no script, model or Skill.

```sh
npx @meimu/mutracer-node demo -o demo.png
npx @meimu/mutracer-node demo --preset draft -o demo.mp4
```

The demo uses 960 × 540, 32 samples per pixel for PNG or two seconds at
24 fps for MP4. Start with Draft for motion review. Try Balanced for a
cleaner video at higher cost. Use a fresh output path after changing settings.
For scripts, run `validate` with the same preset before a long render.
Read JSON lines from stdout and diagnostics from stderr. Check the final
`summary.ok` and decode the MP4 to verify the frame count.

## Check the environment

```sh
npx @meimu/mutracer-node doctor --json
npx @meimu/mutracer-node guide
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

Once installed, run `npx --no-install mutracer-node guide` offline without a GPU.
Append `skill`, `materials`, `lighting`, `motion` or `simulation` for a specific guide.
Use Three.js 0.185.x for scripts. For TypeScript add `@types/three@0.185`.

## Create an editable project

```sh
npx @meimu/mutracer-node init my-scene
cd my-scene
npm install
npm run still
npm run draft
```

Use a new directory. Choose a shot with `init my-scene --template NAME`.
These three shots work offline after installation. Edit `scene.mjs` to
change [lighting](skills/mutracer-render/references/lighting.md) or motion.

| Template | Starting shot | Replace the subject |
| --- | --- | --- |
| [studio](skills/mutracer-render/assets/studio/scene.mjs) (default) | A pocket camera in a [three-second orbit shot](skills/mutracer-render/references/motion.md) | Replace `model.glb` with a standalone product. The floor sits at its lowest point. |
| [interior](skills/mutracer-render/assets/studio/interior.mjs) | Moving window shadows and glass caustics | Set objects on the tabletop at Y = 0.8 m. |
| [outdoor](skills/mutracer-render/assets/studio/outdoor.mjs) | A leaf drifting through dappled sunlight | Replace the contents of `Subject` at the waterline, Y = 0. |

In `interior`, Draft can lose small caustic highlights. Check them in a
still or render with `--preset balanced`. Compare [materials](skills/mutracer-render/references/materials.md)
with `npx --no-install mutracer-node still materials/swatches.mjs --spp 16 -o samples.png`.
The optional [woodland macro study](skills/mutracer-render/references/materials.md#reproduce-the-woodland-shot)
requires ten local maps.

Use `--template sculta` to model the subject in CAD and keep the studio shot.
For the radio demo source choose `product`, or choose `animation` for an
exploded assembly. For simulations, edit `render.mjs`. Only `rapier` installs
a physics engine for the domino chain. Use `cloth` for a pinned sheet without
collision and `liquid` for surface ripples without pouring or splashes.

For live Three.js objects, use `validateVideo`, `renderVideo` or `renderImage`
from ESM or CommonJS. See the [animation guide](../docs/animation.md) for
a complete example, presets, progress and cancellation.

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

Install the [Sculta native CLI](https://github.com/wrong-nebula/sculta/releases)
on PATH. The still and draft scripts export `camera.sculta` to `model.glb`
before rendering the same three-second shot as `studio`.

```sh
npx @meimu/mutracer-node init camera --template sculta
cd camera
npm install
npm run still
npm run draft
```

After geometry changes run `npm run model`. To reuse the current GLB while
adjusting finishes, lights or framing, run
`npx --no-install mutracer-node still scene.mjs -o preview.png`.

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

Events and run reports are JSON lines on stdout, as for the
[native CLI](../native/cli/guide.md).

A shot module exports `output`, `setup({THREE, load, mutracer, rng, size})`
returning a Three.js `{scene, camera}`, and `frame({t, frame, scene, camera, state})`.
Use `size` for the requested `[width, height]` in pixels.
Set `output.duration` in seconds to render video. Omit it for a still at `t = 0`. The CLI validates optional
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

For [vector motion blur](../docs/temporal-denoising.md#vector-motion-blur), set
`output.denoise` to `"temporal"` and
`output.temporal` to `{motionBlur: {shutterAngle: 120}}`.
The default is off. Use 0–360 degrees. The `balanced`, `high` and `final`
presets support this option.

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
