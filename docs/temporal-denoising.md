# Temporal denoising

Use `TemporalDenoiser` to reduce flicker across rendered animation frames.
It requires WebGPU. Offline mode uses earlier and later frames for higher
quality. Interactive mode uses earlier frames with zero frame latency.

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
- The first push of a shot allocates history for its size; read
  `temporal.plan` to see the allocation. Set `memoryBudget` to cap it. A
  smaller budget can reduce the radii and `latency`.
- `dispose()` discards frames that are still waiting. Call `flush()` first to
  keep them, for example when the user stops a render early.

## Interactive preview

Interactive mode outputs each frame without latency. Call `prepare()` once
after attaching to allocate history and compile shaders, so that the first
frame does not wait for them. It needs a full-frame render on an initialized
WebGPU engine. Then converge and call `denoise()` on every frame. It runs the
whole temporal pipeline, not only the spatial `denoiser`, and returns the new
frame. The frame stays valid until the next `denoise()`, `push()`, `flush()` or
`dispose()` call; copy it with `frame.readPixels()` or
`engine.display.toBlob(frame)` to keep it longer. When motion stops, replacing
the temporal image with a final render is up to the caller.

```ts
const render = new Render(engine, { resolutionScale: 0.5, maxSamples: 1 });
const temporal = new TemporalDenoiser(engine, { mode: 'interactive', denoiser: { type: 'atrous' }, taa: true });
temporal.attach(render);
await temporal.prepare(render);

async function frame(index: number) {
  await render.converge({ samples: 1, sampleSequenceOffset: index });
  engine.display.present(await temporal.denoise(render));
}
```

## Options

`TemporalDenoiserOptions` is a union of `OfflineTemporalDenoiserOptions` and
`InteractiveTemporalDenoiserOptions`, chosen by `mode`. TypeScript rejects
options that belong to the other mode, and the constructor throws when one of
them is enabled.

| Option | Default | Effect |
| --- | --- | --- |
| `mode` | `'offline'` | `'offline'` uses a symmetric window. `'interactive'` reuses validated history from earlier frames. |
| `strength` | `0.5` | Offline only. How much history to trust, from 0 to 1. See [strength](#strength). |
| `reflectionMotion` | `'auto'` | Offline only. Follows apparent reflection motion, with curvature correction in perspective views. `'auto'` enables it at `attach()` when the scene has a visible smooth reflector and the device supports it. `true` fails on devices that cannot. |
| `denoiser` | Offline OIDN `cleanAuxLarge`. Interactive OIDN `small`. | Spatial filter applied to the accumulated frame. Accepts the same OIDN options as `Render`, a custom denoiser, the interactive [à-trous filter](#interactive-à-trous-filter), or `null`. |
| `taa` | `false` | Interactive only. Adds [temporal antialiasing](#interactive-à-trous-filter) to the à-trous preview. |
| `historyInvalidation` | `'auto'` | Splits history on detected cuts, background, visibility and scene membership changes. Material edits invalidate history on affected surfaces. Light edits and abrupt mesh emission changes can reduce offline history locally. Interactive history splits on light edits. An interactive camera jump can use some old history on its first frame. Call `cut()` before known jumps. `'manual'` uses explicit cuts and frame gaps. |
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
| `0` | 7 frames | about 1.39 GB |
| `0.5` | 19 frames | about 2.86 GB |
| `0.75` | 27 frames | about 3.85 GB |
| `1` | 35 frames | about 4.79 GB |

Values are rounded to whole frames, so nearby values can give the same result,
and a release can refine what each value does. Start from the default; raise
it for flickering walls, joints or fine lines, and lower it for fast motion
that trails. `plan.strength` reports the value the selected memory plan
reaches.

### Advanced window options

These options set the current implementation's windows directly and override
`strength`. They can change between major versions.

| Option | Default | Effect |
| --- | --- | --- |
| `historyRadius` | Offline from `strength` (`{ min: 8, max: 16 }` at 0.5). Interactive `16`. | From 0 to 32. In offline mode, sets the number of neighboring frames per direction and accepts an adaptive `{ min, max }`. In interactive mode, sets the maximum weight of reprojected history relative to one current frame. Still and reliably tracked pixels reach it; fast motion without reliable correspondence uses a shorter history. Interactive smooth metals use up to two past frames, bounded by this value. |
| `postRadius` | Offline from `strength` (`3` at 0.5). Interactive `0`. | Radius of post stabilization, from 0 to 3. Set to 0 with `stabilizeSparkle: false` to disable post stabilization. |
| `stabilizationRadius` | From `strength` (`0` at 0.5, `16` at 1) | Extra frames per side to stabilize stationary surfaces under steady or gradually changing light. Accepts integers from 0 to 32. Requires offline OIDN, positive `postRadius` and automatic history invalidation. The extra window skips instanced and moving meshes. [Stabilization design](technical/temporal-stability.md) |
| `stabilizeSparkle` | Offline `true`. Interactive `false`. | Suppresses one-frame bright impulses while preserving persistent highlights. |
| `accumulateGuides` | `false` | Offline only. Averages OIDN albedo and normal guides across the window when the history radius is positive. |

Offline, smooth metals blend in more surface history as roughness increases. Near
mirrors use mostly the current frame where reflection history is unavailable.
With `reflectionMotion` enabled, highlight stabilization also follows reflected
motion. Smooth dielectric reflections can use more history near reflected
edges. This reduces flicker and can leave a brief trail in moving
reflections. Above 16 samples per frame, the offline window relies more on the
current frame for reflections of smooth, opaque objects. Moving reflections
can retain more noise where motion is uncertain.
[Reflection motion design](technical/temporal-reflection-motion.md)

### Interactive à-trous filter

`{ type: 'atrous' }` is a fast built-in spatial filter for interactive
previews. It needs interactive mode with a positive `historyRadius`, as in
the [interactive preview](#interactive-preview) example.

| Option | Default | Effect |
| --- | --- | --- |
| `iterations` | `5` | Filter passes, from 1 to 5. Pass `n` reaches 2^n pixels. |
| `strength` | `1` | Noise tolerance, from 0.1 to 10. Higher values remove more noise and more detail. |
| `specular` | `true` | Filters the first surface's specular reflection separately, with a radius set by roughness and reflection distance. |

Enable `taa: true` on a full-frame render to smooth geometric edges and reduce
speckle across frames. It adds 48 GPU bytes per render pixel plus uniforms,
about 42 MiB at 720p. It uses less history as samples per frame increase and
switches to à-trous alone starting at 16 samples per frame. Moving details can
soften, especially in reflections. With the interactive defaults, TAA runs
alone and retains antialiased transparency. With a positive `postRadius`, the
display-space post filter runs after TAA.
[TAA design](technical/preview-taa.md)

The à-trous filter costs about a fifth of OIDN `small` per frame. It keeps 256 bytes per
render pixel with `specular` and 128 without, about 236 MB and 118 MB at
720p. It needs 9 storage buffers per shader stage, or 10 with `specular`.
Sharp reflections and mirrors keep more noise than with OIDN, and a still
camera keeps a slight blur because interactive history is capped. History is
clamped behind moving objects to limit shadow trails, which can slightly
darken rare bright samples.
[Design and sources](technical/preview-atrous.md)

The default offline latency is 19 frames. Inspect `latency` and, after the
first `push`, `plan` for the effective strength, radii, reflection motion and GPU byte estimate.
The default offline plan budgets about 2.86 GB at 720p and 6.43 GB at
1080p. At 720p with a maximum history radius of 16, setting
`accumulateGuides: true` adds about 265 MB. At the same size and radius,
reflection motion adds about 789 MB, including its render inputs.
The first frame above 16 samples adds about 3.63 MiB to that plan for the
rest of the shot. Other renderer and OIDN allocations are additional.

## Limits and workflows

- Consecutive shots at the same resolution can keep one render and call
  `cut()` between them instead of flushing, which keeps the allocated history.
  Frames of the earlier shot that are still waiting finish during the next
  pushes and use only frames from their own shot.
- `push()` and `denoise()` require a converged attached render with surface
  outputs at render resolution. After device loss, create a new temporal
  denoiser.
- One `prepare()`, `push()`, `denoise()` or `flush()` call runs at a time.
  Await each one; a call made before the previous one settles rejects, and the
  earlier call continues. `flush()` releases the prepared history; call
  `prepare()` again so the next shot's first frame does not wait for it.
- `dispose()` can be called while `prepare()`, `push()` or `flush()` is
  running. That call may reject, and the render is free for another denoiser
  once it settles.
- Reflection motion requires 10 storage buffers per shader stage, or 11 with
  bindless textures. Glass reflections can fall back to surface motion.
- Automatic reflection motion is decided once per shot at `attach()`, from the
  scene's materials at that time. Material graphs count as smooth reflectors.
- In offline WebGPU, transmitted light follows surface motion even with
  `reflectionMotion` enabled. When the view through smooth, clear glass
  changes, the denoiser uses less history to limit trails. This can leave
  more noise.
- `frame.readPixels('denoised')` returns final RGBA float32 pixels in the
  captured display's linear color space with OIDN, or in scene-linear HDR with
  the à-trous filter, a custom filter or no spatial filter. TAA with post
  stabilization returns display-linear pixels. With TAA alone on an opaque
  flat backdrop, the HDR alpha represents surface coverage before composition.
  `frame.readPixels('accumulated')` returns windowed scene-linear HDR before
  spatial filtering.
- History needs valid correspondence across the frames it traverses. Surfaces
  that become hidden can have fewer usable samples and retain more noise.
- Moving shadows, reflections and refraction can leave trails. Use per-frame
  OIDN on `Render` for the sharpest edges, or lower `strength` to limit
  trails. For a known abrupt lighting change, call `cut()` at the boundary
  to prevent any reuse across it.
