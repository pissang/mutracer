# Export a Three.js animation

For a browser editor, use the [WebGPU package](#web-editor). For a local
script, use the experimental Node SDK with a GPU.

## Node

Use Node 22+ on macOS 14+ arm64, Linux x64 with glibc and Vulkan, or
Windows x64. Install the published package with optional dependencies
enabled so npm can select the matching native executable.

```sh
npm install @meimu/mutracer-node
```

Use Three.js 0.185.x. For a version unavailable on npm, install the
[local build](../native/CONTRIBUTING.md#video-cli-packages) and its matching
platform archive together. To use a separate executable of the same version,
set `MUTRACER_BIN` to its path.

For an existing GLB, see [Render a GLB in Node](../cli/README.md#render-a-glb-in-node).
The [MuTracer Render skill](../cli/skills/mutracer-render/SKILL.md) also
includes an optional Sculta camera example.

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

`validateVideo` checks inputs and estimates work. It can evaluate the frame
callback several times. Inspect `report.traversal` after rendering to confirm
hardware ray tracing. After reviewing playback, repeat the video call with
`balanced` and a new path. The SDK refuses existing files unless you pass `overwrite: true`.
It writes the destination only after success. Use `onFrame({frame,t,bytes})`
for a copy of each PNG before encoding. The renderer awaits the callback.
Temporary PNGs need disk space for the entire clip. On Linux, install
`ffmpeg` for MP4 or use the CLI to keep the PNG sequence.

## Command line

Use [shot modules](../cli/README.md) for editable animation and
[shot JSON](../native/cli/schema/shot.md) for data-only input. Modules run
with your Node permissions. Run only trusted code.

```sh
npx --no-install mutracer-node validate node_modules/@meimu/mutracer-node/examples/assembly.mjs --preset draft
npx --no-install mutracer-node render node_modules/@meimu/mutracer-node/examples/assembly.mjs --preset draft -o assembly.mp4
```

For JSON use `mutracer validate shot.json --preset draft` and
`mutracer render shot.json --preset draft -o draft.mp4`. Both CLIs keep
their existing defaults when no preset is given. `preview` samples every
other frame at reduced size by default. Use `render` for a full draft.

Set `output.preset` for shot defaults. Explicit shot settings take priority.
A command-line preset resets sample count and filter settings while retaining
cuts, size and frame rate. Command-line overrides such as `--spp 32` win.
Use a new frame directory after edits. Temporal ranges can replay earlier
frames from the start and read beyond the last requested frame.

## Web editor

Install the local Web package with `three` and `mp4box@^2.6.0`. Call this
from an export action with the editor's scene, camera and time function.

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

Web export needs WebGPU in a secure context. If you pass a `device`, request
the [recommended limits](getting-started.md#using-your-own-gpudevice).
MP4 also needs WebCodecs H.264
and keeps the encoded movie in memory. To stream PNGs to your own encoder
without installing `mp4box`, import `renderFrames` from
`@meimu/mutracer/video/frames` and consume each Blob with `for await`.
Use a bundler that serves module workers and WASM assets, such as Vite.

For offline use, serve the [model files](../oidn/weights/README.md) locally.
Set `temporalWeightsUrl` to the OIDN 3 file and `weightsBaseUrl` to the
directory containing all three Large files. Otherwise the browser fetches
the selected weights remotely. Cache the files under versioned URLs.

## Quality and timing

| Preset | Samples per pixel | Filter | Suggested use |
| --- | ---: | --- | --- |
| `draft` | 1 | OIDN 3 Temporal | Timing and framing |
| `fast` | 2 | OIDN 3 Temporal | Cleaner motion review |
| `balanced` | 4 | Bidirectional | Everyday export, SDK default |
| `high` | 8 | Bidirectional | Fine highlights or dark interiors |
| `final` | 16 | Bidirectional | Demanding shots |

All five trace at the requested size and preserve frame rate. MP4 requires
even dimensions. Set `spp` explicitly for other budgets, including 32.
Only `draft` and `fast` accept `upscale` above 1 or `temporal.warmupFrames`.
They trace eight extra frames at the initial pose by default. Check moving
caustics and sudden material changes against a bidirectional clip.

Bidirectional filtering buffers future frames and uses more GPU memory.
For Web exports, check how [strength and reflection tracking](temporal-denoising.md#strength)
affect the first output and memory budget.
Node reports the selected window during rendering.
If Large weights are unavailable, Node warns and uses Standard. Pass
`strict: true` to reject this fallback. Check automatic reflection tracking
when comparing devices. Match exposure, bounce count and seed explicitly
for comparisons. Web video and Node default to six bounces. Use
`seedValue: 0` in Node to match the initial Web seed.

Frame `i` samples `t = i / fps` for `ceil(duration * fps)` frames. Set an
absolute pose every time, including on repeat visits during validation or
retry. For stateful simulations, seek to the requested time or replay baked
poses. The caller owns the scene and camera and must restore any edits
made by the callback. Mark cuts with
`temporal: {cuts: [24, {time: 2}]}` for a shot longer than two seconds.
A reset can reduce ghosting and temporarily increase noise.

Use `onProgress` to distinguish submitted inputs, readable frames and
completed encoding. Cancel with an `AbortController`. Each Node SDK call
starts a fresh job.

## Native hosts

| Host | OIDN 3 Temporal | Bidirectional | Output |
| --- | --- | --- | --- |
| [Rust](../native/host/examples/animation.rs) | Yes | Yes | Read frames and flush delayed output |
| [C](../native/examples/animation-host.c) | Yes | Unavailable in the C API | Read each frame immediately |

Both examples move the camera and reset at a cut. Supply your own encoder.
See [native denoising](../native/docs/denoising.md) for memory and model choices.
