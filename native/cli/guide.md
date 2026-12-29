# Render a shot with MuTracer

Create a v1 shot JSON with output duration, objects, lights and a camera.
Use metres, degrees, seconds and linear RGB in a right-handed, Y-up world.
Run `mutracer schema` for fields, defaults and ranges.

```sh
mutracer validate shot.json
mutracer still shot.json --t 0.5 --size 640x360 -o still.png
mutracer preview shot.json -o preview.mp4 --contact-sheet review.png
mutracer render shot.json --preset draft -o draft.mp4
mutracer render shot.json --preset balanced -o final.mp4
```

Check the still for framing and material response. Use a contact sheet to
review motion before rendering the final clip. Use separate output paths for
preview and final renders. Run `mutracer <command> --help` for accepted options
and CLI defaults.

Use `--preset` with `validate` and `render` to change sampling and denoising
while keeping the shot size and frame rate. See [animation quality](../../docs/animation.md#quality-and-timing)
for preset names and costs.

## Authoring

- Turntable. Reference a glTF/GLB asset, give the object a name, set
  `fit: {"height":1}` and animate the camera's orbit azimuth. Set camera target
  to the object name, then adjust orbit distance. A value of 1 fits the bounds.
- Material sweep. Add a sphere and floor and keyframe a material control such
  as `"specularRoughness":{"keys":[[0,0.12],[1,0.6]],"ease":"inOutSine"}`.
- Studio lights. Use a large rect above and to the side for the key, a larger
  disk with lower intensity for fill, and a narrow cylinder behind the object
  for a rim. Aim lights with object-name targets.
- Focus pull. Keyframe `camera.focusDistance` or use an object name to follow
  its bounds. Choose a positive `camera.fStop` to see depth of field.
- glTF clip. Set a glTF object's `animation.clip` to its name and keyframe
  `animation.time` in seconds.
- MaterialX growth. Use a MaterialX asset and keyframe a connected numeric
  interface through `material.inputs`.
- Display. Set `output.display` to a value such as
  `{"toneMapping":"agx","toneMappingExposure":1.2}`.

Use glTF/GLB or binary sidecars for meshes that exceed the inline geometry
limits.

For a procedural scene, use the [Node frontend](../../cli/README.md) or the
[Python API](../python/README.md). They accept the same render and display
settings as [shot JSON](schema/shot.md#output-and-animation).

### Capture a region of a procedural shot

```sh
mutracer-node capture shot.mjs --size 1280x720 --frames 110-131 \
  --region 570,510,140,110 -o sphere-frames
```

`--size` gives the full frame. The region is `x,y,width,height` in integer
pixels from its top-left. The default is the whole frame. PNGs and pixel
sidecars contain the requested rectangle, with the full-frame camera and
sample sequence. The renderer also traces surrounding pixels for filtering.

Image buffers, denoising and temporal history cover the region plus its
context, so smaller regions can save memory and time. OIDN and temporal
stabilization use the regional input and available motion history. Their
output can differ from a full-frame crop. Regional capture requires disabled
caustic estimators and fixed samples per pixel.

## Cost, progress and resume

Work scales with pixels × samples × frames and varies with material and light
complexity.

| Settings | Pixel samples per rendered frame |
| --- | ---: |
| 384 × 216, 8 spp | 0.66 million |
| 1280 × 720, 32 spp | 29.5 million |
| 1920 × 1080, 64 spp | 132.7 million |

Use a smaller frame, fewer samples or a short range such as `--frames 10-12`
to estimate runtime. Use `--frames 10` to render just frame 10.
`validate` reports the workload without a GPU. Render progress reports frame
times and an estimate after the second rendered frame. For temporal renders,
each frame time includes work since the last new frame was saved. The first
includes the initial history, so use the summary average to estimate cost.

On macOS, CLI jobs under the same user take turns rendering on Metal.
OIDN 3 Temporal holds the lock for the whole sequence. Other CLI jobs
may wait until you flush the sequence or close the worker. CPU PNG compression
can overlap the next frame. Set `MUTRACER_METAL_LOCK=0` for a job to bypass
the lock. Concurrent GPU work can stall the desktop or reset the GPU,
including WebGPU sessions in a browser.

Rerun with the same shot, assets, effective settings and frame directory to
resume after an interruption, including a `--max-minutes` timeout.
Temporal presets rebuild history from frame zero. OIDN 3 renders the entire
selected range again. The CLI automatically retries GPU failures.
After edits, choose a new output path or specify a fresh directory with
`--keep-frames`.

On Metal hardware with ray tracing, path compaction is automatic for
eligible full-frame RGB Sobol renders, with or without denoising. Surface
scenes need at least six bounces. Fog requires exactly six bounces and
either one uniform axis-aligned box or an active volume with `noise` or
positive `edgeFade`. OIDN 3 temporal compaction supports surface scenes only.

Automatic mode measures a view before compacting later frames. It can
speed up long sequences, but initial compilation can slow short jobs.
A single still cannot benefit from its own measurement. To try immediate
compaction on a long still, set `MUTRACER_NATIVE_VOLUME_CONTINUATION=on`
(default 64 MiB). Set it to `off` to disable compaction.

Automatic mode can use up to 512 MiB of extra queue memory per target.
Set `MUTRACER_NATIVE_CONTINUATION_MIB=64` to limit it to 64 MiB.

Hardware traversal is the default. On macOS, hardware ray queries can
miss samples or trigger a GPU reset even with one render job. Use
`--tracer software` when sharing the GPU with a browser or when repeatable
frames matter. Software traversal still uses the GPU and can take much
longer and use more memory on large scenes. Change the frame directory
when switching tracers.

Video frames are encoded as lossless PNGs asynchronously.
Use `--png-compression fast|balanced|high|none` (default `fast`).
Higher compression can reduce download size at the cost of CPU time.

The CLI renders with the native GPU driver. macOS and Windows use their system encoders.
On Linux the CLI uses ffmpeg when available and leaves the PNG sequence
when it is absent. To encode separately, run
`mutracer encode path/to/frames --fps 24 -o output.mp4`.

For HDR, render with `--format exr`. Add `--aovs` to capture surface guides
for `mutracer temporal`. Use `mutracer assemble` to join PNG sequences with
optional captions.

Progress and warning events are JSON lines on stdout. Warnings include a code,
JSON pointer when available, message and hint; they do not change the exit code.
Some warnings also appear as readable text on stderr.
Errors go to stderr.

`still`, `preview` and `render` report each run. `start` gives the command,
version, host and `MUTRACER_*`/`NVIDIA_*` environment. `device` gives the GPU,
graphics API, driver, hardware ray-query support, the other adapters and the
resolved settings. `traversal` follows the first frame with the traversal in
use, `hardware` or `software`, and the reason for a software fallback.
`progress` reports percent, frames done and the estimated time left at most
every 5 seconds, so short runs report none. `summary` ends every started run
with `ok`, timing, frame counts, GPU, traversal, retries, warnings and the
error of a failed run. Each also prints a readable `mutracer:` line on stderr.
`mutracer-node` reports the same events. Its `start` names the module as
`shot` and adds the Node version, and its `progress` counts finished frames.
Its `frame` events add `timing` in milliseconds: `sceneMs` for the module's
`frame()`, `prepareMs`, `convergeMs` (tracing and denoising) and `encodeMs` in
the native worker, `requestMs` for the whole render request and `totalMs`.
Exit codes are 0 for success, 2 for invalid input, 3 for asset or output
failure, 4 for a budget limit and 5 for a resumable GPU or worker failure.

### Render a temporally denoised clip

```sh
mutracer render native/cli/examples/temporal-orbit.json -o orbit.mp4
```

The first frames arrive after the look-ahead window fills. Each temporal
filter or readback operation has a ten-minute timeout, measured separately
from sampling. The native and Node render commands retry GPU failures and
rebuild the history needed for the next output. The Node command replays
from the start of the selected input window, so a late retry can take longer.
Rerun the native command after interruption to reuse finished images.
The [shot options](schema/shot.md#output-and-animation) describe GPU memory
budgets, cut points and the choice of OIDN weights.

Import `Worker` from `@meimu/mutracer-node` in Node or `Session` from
`mutracer.stream` in Python. On an open session, iterate over
`worker.temporalFrames(inputs, settings)` or
`session.temporal_frames(inputs, settings=settings)`. Node
yields objects with `frame` and `bytes`. Python yields `(index, bytes)` pairs.
Both iterators flush the final frames when the input ends.

## OIDN 3 Temporal

Use `--denoise oidn3-temporal --spp 4` to filter four samples per frame.
Select 1–16384 samples. Each input produces one output.
Add `--upscale 2` to trace at half resolution on each axis and keep the
requested output size. The equivalent shot settings are
`denoise: "oidn3Temporal"`, `spp: 4` and `upscale: 2`.
The initial pose is rendered eight extra times at the requested sample count
before the first exported frame.
Set `output.temporal.warmupFrames` to an integer from 0 through 64 to change
this cost. Zero disables warmup. With frame sampling, the extra samples
advance the subsequent sample indices.

Scene edits keep history. Mark hard cuts with `output.temporal.cuts`.
Use a full-frame render. Perspective depth of field is supported. Upscaled
surface AOV export is unavailable.
