# Temporal denoising

`TemporalDenoiser` requires WebGPU and supports three implementations.

| Type | Effect |
| --- | --- |
| `'builtin'` (default) | MuTracer's bidirectional temporal window for high-quality animation, optionally followed by a spatial denoiser. |
| `'oidn'` | OIDN 3 Temporal, with zero future-frame latency and 1–3× reconstruction. |
| `'custom'` | A caller-owned GPU temporal filter with zero future-frame latency and optional reconstruction. |

## Render an animation

All implementations use `denoiseFrames()`. Supply a frame count and a callback
that poses the scene, commits the inputs, and awaits `Render.converge()` for
each index. The iterator attaches the render, yields frames in order and
finishes the builtin tail automatically. Builtin output may trail input by
`temporal.latency` frames; OIDN and custom emit one output per input.

```ts
import { Render } from '@meimu/mutracer';
import { TemporalDenoiser } from '@meimu/mutracer/temporal';

const SAMPLES = 32;
const temporal = new TemporalDenoiser(engine, { type: 'builtin' });
let outputIndex = 0;

async function renderShot(shot: Shot) {
  const render = new Render(engine, { width: shot.width, height: shot.height, maxSamples: SAMPLES });
  try {
    for await (const frame of temporal.denoiseFrames(render, {
      frameCount: shot.frameCount,
      async renderFrame(i, signal) {
        shot.pose(i);
        engine.update();
        await render.converge({ samples: SAMPLES, sampleSequenceOffset: i * SAMPLES, signal });
      }
    })) {
      await writeFrame(outputIndex++, await engine.display.toBlob(frame));
    }
  } finally { render.dispose(); }
}

try {
  for (const shot of shots) await renderShot(shot);
} finally { temporal.dispose(); }
```

Each iterator starts at frame index zero. The result is borrowed until the
iterator advances or closes. Await export or readback within the loop. Use
`engine.display.present(frame)` to preview the output.

- Use a distinct `sampleSequenceOffset` per input frame to average independent
  noise. Set `Render.maxSamples` to the per-frame sample target.
- To cut between shots within one iterator, call `temporal.reset()` in the
  frame callback before converging the first frame of the new shot. Builtin
  retains pending frames and excludes history across the cut.
- An optional `signal` on `denoiseFrames()` cancels capture and tail work at safe
  checkpoints. The callback receives a signal which also responds to disposal.
  Pass it into convergence. An early break, failure or cancellation releases
  unconsumed frames and detaches the render. Await the iterator's closure before
  starting another sequence on the same denoiser.

## OIDN 3 Temporal and manual preview

Use `oidn-webgpu@0.8.0-alpha.1` or a compatible release with a
[Temporal weight file](https://github.com/RenderKit/oidn-weights/blob/8dbb37d77409ddc85afe581898600b2d6e175358/rtvtdu_col_dsalb_nrm_rgh_z_mvzb_i8.tza).
Supply a loader or a loaded model on the engine's device.

```ts
import { Render } from '@meimu/mutracer';
import { TemporalDenoiser } from '@meimu/mutracer/temporal';
import { loadTemporalDenoiser } from 'oidn-webgpu';

const render = new Render(engine, { width: 320, height: 192, maxSamples: 1 });
const temporal = new TemporalDenoiser(engine, {
  type: 'oidn',
  model: device => loadTemporalDenoiser(weightsURL, { device, priority: 'throughput' })
});

try {
  for await (const frame of temporal.denoiseFrames(render, {
    frameCount,
    upscale: { width: 640, height: 384 },
    async renderFrame(i, signal) {
      pose(i);
      engine.update();
      await render.converge({ samples: 1, sampleSequenceOffset: i, signal });
    }
  })) {
    engine.display.present(frame);
    await writeFrame(frame.index, await engine.display.toBlob(frame));
  }
} finally {
  temporal.dispose();
  render.dispose();
}
```

For an interactive loop with OIDN or custom, call `attach(render)` once, optionally
`await prepare(render, {upscale})` to warm up, then call `await render.converge(...)`
and `await temporal.denoise(render, {upscale})` for each frame. The attached render
must be full-frame, use the same engine and have no spatial denoiser of its own.
Use the returned detach function when the loop ends.

The manual frame is valid until a scene or camera commit, another convergence or
denoise, a size change, detach or disposal. `reset()` clears past history and
keeps compatible model allocations. Changing input or output dimensions also
starts a new history. `readPixels()` returns reconstructed scene-linear RGBA
float32 with coverage; `readPixels('accumulated')` reads the unfiltered input at
tracing resolution. Display export applies current exposure and display settings.

| Option | Default | Effect |
| --- | --- | --- |
| `model` | Required | OIDN Temporal model on the rendering device, or a device-to-model loader. |
| `upscale` on `denoiseFrames()`, `prepare()` and `denoise()` | `1` | A scale from 1 to 3, including fractional scales, or exact `{width, height}` within that range per axis. |

OIDN 3 keeps history across consecutive frames, even when you replace
`engine.scene`, add or hide meshes, change lighting or animate the camera.
Omit `historyInvalidation` for OIDN 3. Both `'auto'` and `'manual'` have the
same effect. In a manual loop, denoise each converged frame once. Skipping
or repeating a rendered frame starts a new history.

Abrupt changes can leave faint outlines or delay brightness changes. Call
`temporal.reset()` before a hard cut, including when switching to a different
scene within one sequence.

MuTracer owns and disposes the model returned by a loader. When supplied a loaded
model, it creates and owns an independent history instance; the original model
remains caller-owned. OIDN resources and the reconstructed texture must fit GPU
memory. Larger outputs increase processing cost.

At 1× with multiple samples per pixel, MuTracer restores fine patterns
after OIDN 3 denoising. This uses an extra 8 bytes of GPU memory per
input pixel (about 16 MiB at 1080p). At low sample counts, patterns can
look grainy.

OIDN 3 and custom temporal filters reuse the
[spatial OIDN guides](./denoising.md#reflection-and-transmission-guides)
for opaque reflections in scenes without volumes. Clear glass and water
also share these guides when spectral rendering is off.

On flat mirrors with metalness above 0.95 and roughness up to 0.08,
depth and motion can follow the reflected object without extra rays.
For clear glass and water, they can follow reflected or refracted objects
up to roughness 0.02. Rougher surfaces, metals with varying vertex normals,
partially transparent layers and pixels without a usable hit keep surface
depth and motion. Fine patterns can soften in motion, and overlapping
reflections can leave trails. Requesting public surface AOVs adds a pass
to preserve their first-hit values.
[Guide design](./technical/metal-denoising-guides.md#oidn-3-viewport)

## Custom temporal filter

Pass a caller-owned `CustomTemporalFilter` as
`new TemporalDenoiser(engine, {type: 'custom', denoiser: filter})`.
Implement `denoise(inputs, context)` and `reset()`, and optionally `prepare(context)`.
Custom filters use the same sequence, preview and upscaling methods as OIDN.
The default `historyInvalidation: 'auto'` resets custom filters on scene
replacement, changes to mesh membership, visibility, volumes, background or
lights, and abrupt mesh emission changes. Use `'manual'` to mark those cuts
yourself. Both modes reset on frame gaps and jitter mode changes.

- Inputs are a top-first GPU texture with scene-linear RGB and coverage alpha,
  plus packed float32 GPU buffers for diffuse and specular reflectance, normals,
  roughness, depth and backward 2.5D motion. Motion excludes raster jitter;
  `context.jitter` provides the current image shift in input pixels.
- `context.device`, `inputSize`, `outputSize` and `signal` are supplied to
  preparation and denoising. GPU sizes may include raster padding. Write every pixel of `context.output`, an RGBA32F
  GPU texture, preserving coverage, and submit the GPU work before resolving.
- The filter owns its history and scratch resources. MuTracer calls `reset()`
  at history boundaries, including attachment and cancellation. The inputs and
  output are borrowed for the operation only. Copy anything needed for future
  frames into caller-owned storage. Do not share a filter instance between
  concurrent histories. Dispose its own resources after the temporal denoiser
  has disposed and any active operation has settled.

## Builtin options

| Option | Default | Effect |
| --- | --- | --- |
| `type` | `'builtin'` | MuTracer's bidirectional temporal window. |
| `strength` | `0.5` | How much history to trust, from 0 to 1. See [strength](#strength). |
| `reflectionMotion` | `'auto'` | Follows apparent reflection motion, with curvature correction in perspective views. `'auto'` enables it at sequence start when the scene has a visible smooth reflector and the device supports it. `true` fails on devices that cannot. |
| `spatial` | OIDN `cleanAuxLarge`. | Spatial filter applied to the accumulated frame. Accepts the same OIDN options as `Render`, a custom denoiser, or `null`. |
| `historyInvalidation` | `'auto'` | Splits history on detected cuts, background, visibility and scene membership changes. Material edits invalidate history on affected surfaces. Light edits and abrupt mesh emission changes can reduce history locally. Call `reset()` before known jumps. `'manual'` uses explicit cuts and frame gaps. |
| `memoryBudget` | Full plan | GPU bytes for temporal history and scratch. A smaller budget first turns off automatic reflection motion, then lowers the effective strength reported in `plan`. |

### Strength

`strength` trades flicker against lag. Higher values reuse more frames, so
still surfaces, fine lines and steady lighting flicker less. They also add
latency and GPU memory, and moving shadows, reflections and thin moving edges
can trail or blur slightly. Lower values follow motion more closely and keep
more flicker. Strength does not change image precision: the spatial denoiser
and its model are set by `spatial`.

| `strength` | Latency | GPU memory at 720p |
| --- | --- | --- |
| `0` | 7 frames | about 0.94 GB |
| `0.5` | 19 frames | about 1.98 GB |
| `0.75` | 27 frames | about 2.67 GB |
| `1` | 35 frames | about 3.32 GB |

Values are rounded to whole frames, so nearby values can give the same result,
and a release can refine what each value does. Start from the default; raise
it for flickering walls, joints or fine lines, and lower it for fast motion
that trails. `plan.strength` reports the value the selected memory plan
reaches.

The default plan budgets about 4.44 GB at 1080p. At 720p, reflection motion
adds about 789 MB, including its render inputs. The first frame above 16
samples adds about 3.63 MiB for the rest of the shot. Other renderer and OIDN
allocations are additional. Inspect `latency` and, after the first captured frame,
`plan` for the effective strength, radii, reflection motion and GPU byte
estimate.

With `strength` above 0.5, the renderer can add a longer window for stationary
surfaces under steady or gradually changing light. This requires OIDN and
automatic history invalidation.
Changing the count, transforms or colors of an instanced mesh restarts this
longer history for the whole batch.

With a perspective camera and HDR input to OIDN, the longer window can reduce
flicker on fine edges but may soften them during motion. Its contribution to
color on those edges decreases automatically above 4 samples per pixel, stays
at 25% from 32 through 64 and reaches zero at 128. The shorter windows and
OIDN remain active.
[Stabilization design](technical/temporal-stability.md)

Smooth metals blend in more surface history as roughness increases. Near
mirrors use mostly the current frame where reflection history is unavailable.
With `reflectionMotion` enabled, highlight stabilization also follows reflected
motion. Smooth dielectric reflections can use more history near reflected
edges. This reduces flicker and can leave a brief trail in moving
reflections. Above 16 samples per frame, the history window relies more on the
current frame for reflections of smooth, opaque objects. Moving reflections
can retain more noise where motion is uncertain.
[Reflection motion design](technical/temporal-reflection-motion.md)

## Limits and workflows

- Consecutive shots at the same resolution can keep one render and call
  `reset()` inside the sequence’s frame callback at each shot boundary. Pending
  frames from the earlier shot still finish in order using only their own shot’s history.
- Use render-resolution surface outputs for builtin denoising. After device loss,
  create a new builtin temporal denoiser.
- Reflection motion requires 10 storage buffers per shader stage, or 11 with
  bindless textures. Glass reflections can fall back to surface motion.
- Automatic reflection motion is decided when the animation starts, from the
  scene's materials at that time. Material graphs count as smooth reflectors.
- Transmitted light follows surface motion even with
  `reflectionMotion` enabled. When the view through smooth, clear glass
  changes, the denoiser uses less history to limit trails. This can leave
  more noise.
- `frame.readPixels('denoised')` returns final RGBA float32 pixels in the
  captured display's linear color space with OIDN, or in scene-linear HDR with
  a custom filter or no spatial filter.
  `frame.readPixels('accumulated')` returns windowed scene-linear HDR before
  spatial filtering.
- The builtin OIDN spatial filter automatically redistributes noise on matching
  surfaces to break up small clusters of bright pixels. This can soften fine
  detail and adds GPU work without adding frames of latency. It leaves
  `frame.readPixels('accumulated')` unchanged.
- History needs valid correspondence across the frames it traverses. Surfaces
  that become hidden can have fewer usable samples and retain more noise.
- Moving shadows, reflections and refraction can leave trails. Use per-frame
  OIDN on `Render` for the sharpest edges, or lower `strength` to limit
  trails. For a known abrupt lighting change, call `reset()` at the boundary
  to prevent any reuse across it.
