# Export a Three.js animation

| Input | Entry point | Output |
| --- | --- | --- |
| Three.js scene in a browser | [Web editor](#web-editor) | MP4 Blob or PNG stream |
| Three.js scene in Node | [Node SDK](#node) | PNG or MP4 file |
| Local GLB or glTF | [Node CLI](../cli/README.md#render-a-glb-in-node) | Studio still or turntable |
| Shot module or JSON | [Command line](#command-line) | Still, video or frame sequence |
| Rust or C application | [Native hosts](#native-hosts) | Frames for your encoder |

## Node

The experimental SDK requires Node 22+ and a GPU on macOS 14+ arm64,
Linux x64 with glibc and Vulkan, or Windows x64. Keep npm's optional
dependencies enabled for the native executable.

```sh
npm install @meimu/mutracer-node three@0.185
```

Save this as `render.mjs` and run `node render.mjs` in a writable directory.

```js
import * as THREE from 'three'
import {validateVideo, renderVideo, renderImage} from '@meimu/mutracer-node'

const scene = new THREE.Scene()
const camera = new THREE.PerspectiveCamera(40)
camera.position.z = 4
const part = new THREE.Mesh(new THREE.BoxGeometry(),
  new THREE.MeshStandardMaterial({color: 0xef8335, roughness: 0.25}))
const key = new THREE.DirectionalLight(0xffffff, 3)
key.position.set(2, 3, 4)
scene.add(part, key, new THREE.AmbientLight(0xffffff, 0.3))

const shot = {
  scene, camera, duration: 2, size: [640, 360], fps: 24,
  frame({t}) { part.rotation.y = Math.PI * t }
}
console.log(await validateVideo({...shot, preset: 'draft'}))
await renderImage({...shot, time: 0.25, output: 'pose.png'})
const report = await renderVideo({...shot, preset: 'draft', output: 'draft.mp4'})
console.log(report.traversal, report.encoded, report.elapsedMs)
```

`validateVideo` estimates the work and can call `frame` several times.
Check `report.traversal` to see whether the render used hardware ray tracing.
For a cleaner export, switch to `balanced` and choose a new output path.
To render a range, pass `frames: [12, 35]` for frames 12 through 35 inclusive.

- The SDK writes the destination only on success. Pass `overwrite: true` to replace an existing file.
- Allow disk space for all temporary PNGs. To process them before encoding, pass `onFrame({frame, t, bytes})`. Rendering waits for the callback.
- Linux needs ffmpeg for MP4. Use the CLI to keep the PNG sequence.

## Command line

Use [`mutracer-node`](../cli/README.md#shot-modules) for trusted `.mjs` modules.
They run with your Node permissions. For data-only input, use the native
`mutracer` CLI with [shot JSON](../native/cli/schema/shot.md).

```sh
npx @meimu/mutracer-node validate scene.mjs --preset draft
npx @meimu/mutracer-node render scene.mjs --preset draft -o draft.mp4
```

For JSON, run `mutracer validate shot.json --preset draft` and
`mutracer render shot.json --preset draft -o draft.mp4`.

- `preview` skips every other frame and reduces resolution by default. Use `render --preset draft` to check timing at full size.
- `output.preset` supplies defaults for the shot. Explicit shot fields override them. With no preset or overrides, modules and JSON use 32 samples per pixel and spatial OIDN.
- `--preset` replaces the shot's sampling and filter settings but keeps size, frame rate, cuts and compatible motion blur. Explicit flags such as `--spp 32` take priority.
- Use a new frame directory after edits. Temporal filtering can replay earlier frames and read beyond the selected range. See [cost and resume](../native/cli/guide.md#cost-progress-and-resume).

## Web editor

Install `@meimu/mutracer` and `three`. For MP4, also install `mp4box@^2.6.0`.
Call `renderVideo` from your editor's export action with its scene, camera
and animation mixer.

```js
const {renderVideo} = await import('@meimu/mutracer/video')
const controller = new AbortController()
const mp4 = await renderVideo({scene, camera, duration: 2, fps: 24,
  size: [640, 360], preset: 'draft', signal: controller.signal,
  frame({t}) { mixer.setTime(t) }
})
player.src = URL.createObjectURL(mp4)
```

Pause editing and playback while exporting. Connect your cancel button to
`controller.abort()`. Restore the saved time and controls in `finally`.
Revoke each object URL after use. The
[editor](../examples/three.ts) and [shared shot](../examples/video.js)
show cancellation and playback.

Use WebGPU in a secure context and a bundler that serves module workers
and WASM assets. If you supply a `device`, request the
[recommended limits](../docs/getting-started.md#using-your-own-gpudevice).

MP4 requires WebCodecs H.264 support and keeps the encoded movie in memory.
To send each PNG Blob to your own `saveFrame` function,
import `renderFrames` directly from `@meimu/mutracer/video/frames`.
This entry point works without `mp4box` or a video encoder.

```js
import {renderFrames} from '@meimu/mutracer/video/frames'

const frames = renderFrames({scene, camera, duration: 2, preset: 'draft',
  frame({t}) { mixer.setTime(t) }
})
let index = 0
for await (const png of frames) await saveFrame(index++, png)
```

The browser downloads the selected [model files](../oidn/weights/README.md)
by default. To work offline, set `temporalWeightsUrl` to a local OIDN 3 URL
for `draft` and `fast`. For the other presets, set `weightsBaseUrl` to the
directory containing all three Large files.

## Quality and timing

| Preset | Samples per pixel | Filter | Suggested use |
| --- | ---: | --- | --- |
| `draft` | 1 | OIDN 3 Temporal | Timing and framing |
| `fast` | 2 | OIDN 3 Temporal | Cleaner motion review |
| `balanced` | 4 | Bidirectional | Everyday export, SDK default |
| `high` | 8 | Bidirectional | Fine highlights or dark interiors |
| `final` | 16 | Bidirectional | Demanding shots |

The Web and Node video SDKs default to `balanced`, 1280 × 720, 24 fps and six bounces.
MP4 dimensions must be even. Set `spp` to override the sample count.

- With `draft` or `fast`, `upscale: 2` traces at half width and height and reconstructs the requested size. The range is 1–3, with a default of 1. The first frame costs eight extra renders by default. Set `temporal.warmupFrames` to 0–64.
- `balanced`, `high` and `final` use future frames, delaying output and using more GPU memory. Check [strength and reflection tracking](../docs/temporal-denoising.md#strength) for memory estimates.
- In Node, pass `temporal: {motionBlur: {shutterAngle: 120}}` with a bidirectional preset for [vector motion blur](../docs/temporal-denoising.md#vector-motion-blur). In the browser, use `TemporalDenoiser` directly for this effect.
- Node falls back from Large to Standard weights with a warning. Pass `strict: true` to reject the fallback. Use `seedValue: 0` in Node to match the initial Web seed.

### Frame timing and cuts

Frame `i` samples `t = i / fps` for `ceil(duration * fps)` frames. Assign
absolute poses in `frame` because validation and retries can revisit a time.
For simulations, seek to `t` or replay saved poses. Restore any changes you
make to the caller's scene and camera.

Mark cuts by frame index or time, for example `temporal: {cuts: [24, {time: 2}]}`
for a clip longer than two seconds at 24 fps. Resetting history limits trails
but can briefly increase noise. Use `onProgress` to track submitted inputs,
completed frames and encoding. Pass an `AbortSignal` to cancel.

## Native hosts

| Host | OIDN 3 Temporal | Bidirectional | Output |
| --- | --- | --- | --- |
| [Rust](../native/host/examples/animation.rs) | Yes | Yes | Read frames and flush delayed output |
| [C](../native/examples/animation-host.c) | Yes | Unavailable in the C API | Read each frame immediately |

Both examples move the camera and reset at a cut. Supply your own encoder.
See [native denoising](../native/docs/denoising.md) for memory and model choices.
