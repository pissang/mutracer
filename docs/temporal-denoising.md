# Temporal denoising

`TemporalDenoiser` requires WebGPU and supports three implementations.

| Type | Effect |
| --- | --- |
| `'builtin'` (default) | MuTracer's bidirectional temporal window for high-quality animation, optionally followed by a spatial denoiser. |
| `'oidn'` | OIDN 3 Temporal, with zero future-frame latency and 1–3× reconstruction. |
| `'custom'` | A caller-owned GPU temporal filter with zero future-frame latency and optional reconstruction. |

## Render an animation

Start with `const sequence = temporal.begin(render)`. After each `converge()`, call
`await sequence.push()` once. OIDN and custom return a frame immediately.
Builtin can return `undefined` while waiting for future inputs. Iterate
`sequence.flush()` to save the remaining frames.

```ts
import { Render } from '@meimu/mutracer';
import { TemporalDenoiser } from '@meimu/mutracer/temporal';

const SAMPLES = 32;
const temporal = new TemporalDenoiser(engine, { type: 'builtin' });
let outputIndex = 0;

async function renderShot(shot: Shot) {
  const render = new Render(engine, { width: shot.width, height: shot.height, maxSamples: SAMPLES });
  const sequence = temporal.begin(render);
  try {
    for (let i = 0; i < shot.frameCount; i++) {
      shot.pose(i);
      engine.update();
      await render.converge({ samples: SAMPLES });
      const frame = await sequence.push();
      if (frame) await writeFrame(outputIndex++, await engine.display.toBlob(frame));
    }
    for await (const frame of sequence.flush()) {
      await writeFrame(outputIndex++, await engine.display.toBlob(frame));
    }
  } finally {
    sequence.dispose();
    render.dispose();
  }
}

try {
  for (const shot of shots) await renderShot(shot);
} finally { temporal.dispose(); }
```

- Each sequence starts at frame zero and advances the sample offset automatically.
  Set `sampleSequenceOffset` on `converge()` to choose a different range.
- Finish displaying, reading or exporting each borrowed frame before the next
  update, convergence or iterator step.
- Call `sequence.reset()` before a cut. Indices continue and pending builtin
  frames still arrive in order.
- A render and denoiser can each have one active sequence. Flushing closes it.
  `sequence.dispose()` discards pending frames. To cancel both rendering and
  filtering, pass the same `signal` to `begin()` and `converge()`.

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
  const sequence = temporal.begin(render, { upscale: { width: 640, height: 384 } });
  for (let i = 0; i < frameCount; i++) {
    pose(i);
    engine.update();
    await render.converge({ samples: 1 });
    const frame = await sequence.push();
    engine.display.present(frame);
    await writeFrame(frame.index, await engine.display.toBlob(frame));
  }
} finally {
  temporal.dispose();
  render.dispose();
}
```

Use a full-frame render without a spatial denoiser. The first `push()` runs
eight extra independently sampled inputs at the initial pose by default and
returns one output at index zero. Set `begin(render, {warmupFrames: 0})` to
disable this or choose an integer through 64. This increases first-frame
render and inference time and advances automatic sample offsets. For interactive
preview, disable frame warmup and optionally call `await sequence.prepare()`
before the first frame to prepare GPU resources. Set `upscale` on
`begin()` to a factor from 1 to 3 (default 1) or an exact output size in
that range on each axis.

OIDN 3 keeps history across lighting, visibility, camera and scene changes.
Sudden changes can leave trails or delay brightness changes. Use
`sequence.reset()` for hard cuts. Resizing or skipping a converged input
starts a new history.
Perspective cameras support depth of field. Center depth and motion still
follow the center ray, so heavily defocused edges can leave trails.

`frame.readPixels()` returns reconstructed scene-linear RGBA float32.
`frame.readPixels('accumulated')` reads the unfiltered input at tracing resolution.

MuTracer owns models returned by a loader. If you supply a loaded model,
you keep ownership. Larger outputs increase GPU memory use and filtering time.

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
| `historyInvalidation` | `'auto'` | Splits history on detected cuts, background, visibility and scene membership changes. Material edits invalidate history on affected surfaces. Light edits and abrupt mesh emission changes can reduce history locally. Call `sequence.reset()` before known jumps. `'manual'` uses explicit cuts and frame gaps. |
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
allocations are additional. After the first push, inspect
`sequence.latency` and `sequence.plan` for the effective strength, radii, reflection motion and GPU byte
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
  trails. For a known abrupt lighting change, call `sequence.reset()` at the boundary
  to prevent any reuse across it.
