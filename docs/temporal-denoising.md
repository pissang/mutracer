# Temporal denoising

Use `TemporalDenoiser` to reduce flicker across rendered animation frames.
It requires WebGPU and uses earlier and later frames for offline animation.

## Render an animation

Offline mode filters each frame with earlier and later frames, so output trails
input by `temporal.latency` pushes. Render each shot on its own: push every
frame, drain after each push and flush when the shot ends.

- `drain()` yields the frames that are already finished. It never waits for
  future frames and keeps history for the next push.
- `flush()` finishes the frames still waiting for future frames, using the
  frames that exist, yields them, then resets history.

```ts
import { Render } from '@meimu/mutracer';
import { TemporalDenoiser, type TemporalFrame } from '@meimu/mutracer/temporal';

interface Shot {
  width: number;
  height: number;
  frameCount: number;
  /** Poses the scene and camera for one frame of the shot. */
  pose(frame: number): void;
}

const SAMPLES = 32;
const temporal = new TemporalDenoiser(engine);

async function save(frame: TemporalFrame) {
  await writeFrame(frame.index, await engine.display.toBlob(frame));
}

async function renderShot(shot: Shot) {
  const render = new Render(engine, { width: shot.width, height: shot.height, maxSamples: SAMPLES });
  const detach = temporal.attach(render);
  try {
    for (let i = 0; i < shot.frameCount; i++) {
      shot.pose(i);
      engine.update();
      await render.converge({ samples: SAMPLES, sampleSequenceOffset: i * SAMPLES });
      await temporal.push(render);
      for await (const frame of temporal.drain()) await save(frame);
    }
    for await (const frame of temporal.flush()) await save(frame);
  } finally {
    detach();
    render.dispose();
  }
}

try {
  for (const shot of shots) await renderShot(shot);
} finally {
  temporal.dispose();
}
```

- Frames come out in push order. `frame.index` counts pushes since the denoiser
  was created and keeps counting after `flush()`, so it numbers output files
  across shots.
- A frame is valid until its iterator advances. Await the export, or copy its
  pixels with `frame.readPixels()`, inside the loop. Use
  `engine.display.present(frame)` there to preview it.
- Use a different `sampleSequenceOffset` on each frame of a shot so that
  history averages independent noise.
- Every `converge()` of the attached render advances its frame sequence.
  Converging it without pushing, for example for a preview, leaves a gap that
  cuts history. Preview with a separate `Render`.
- Set `memoryBudget` to cap temporal GPU memory. After the first push,
  check `temporal.plan` for the actual window radii and reflection motion.
  `plan.reduced` is true if the budget or device limits shortened a window
  or disabled reflection motion.
- `dispose()` discards frames that are still waiting. Call `flush()` first to
  keep them, for example when the user stops a render early.

## Options

| Option | Default | Effect |
| --- | --- | --- |
| `mode` | `'offline'` | Offline animation with a symmetric window. |
| `strength` | `0.5` | How much history to trust, from 0 to 1. See [strength](#strength). |
| `reflectionMotion` | `'auto'` | Follows apparent reflection motion, with curvature correction in perspective views. `'auto'` enables it at `attach()` when the scene has a visible smooth reflector and the device supports it. `true` fails on devices that cannot. |
| `denoiser` | OIDN `cleanAuxLarge`. | Spatial filter applied to the accumulated frame. Accepts the same OIDN options as `Render`, a custom denoiser, or `null`. |
| `historyInvalidation` | `'auto'` | Splits history on detected cuts, background, visibility and scene membership changes. Material edits invalidate history on affected surfaces. Light edits and abrupt mesh emission changes can reduce history locally. Call `cut()` before known jumps. `'manual'` uses explicit cuts and frame gaps. |
| `memoryBudget` | Full plan | GPU bytes for temporal history and scratch. A smaller budget first turns off automatic reflection motion, then lowers the effective strength reported in `plan`. |

### Strength

`strength` trades flicker against lag. Higher values reuse more frames, so
still surfaces, fine lines and steady lighting flicker less. They also add
latency and GPU memory, and moving shadows, reflections and thin moving edges
can trail or blur slightly. Lower values follow motion more closely and keep
more flicker. Strength does not change image precision: the spatial denoiser
and its model are set by `denoiser`.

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
allocations are additional. Inspect `latency` and, after the first `push`,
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
  `cut()` between them instead of flushing, which keeps the allocated history.
  Frames of the earlier shot that are still waiting finish during the next
  pushes and use only frames from their own shot.
- `push()` requires a converged attached render with surface
  outputs at render resolution. After device loss, create a new temporal
  denoiser.
- Await each `push()` and finish each `flush()` before starting another.
  Overlapping calls reject while the first continues.
- `dispose()` can be called while `push()` or `flush()` is
  running. That call may reject, and the render is free for another denoiser
  once it settles.
- Reflection motion requires 10 storage buffers per shader stage, or 11 with
  bindless textures. Glass reflections can fall back to surface motion.
- Automatic reflection motion is decided once per shot at `attach()`, from the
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
- Temporal OIDN automatically redistributes noise on matching
  surfaces to break up small clusters of bright pixels. This can soften fine
  detail and adds GPU work without adding frames of latency. It leaves
  `frame.readPixels('accumulated')` unchanged.
- History needs valid correspondence across the frames it traverses. Surfaces
  that become hidden can have fewer usable samples and retain more noise.
- Moving shadows, reflections and refraction can leave trails. Use per-frame
  OIDN on `Render` for the sharpest edges, or lower `strength` to limit
  trails. For a known abrupt lighting change, call `cut()` at the boundary
  to prevent any reuse across it.
