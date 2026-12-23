# API reference

Import the core API, including `MaterialGraph`, from `@meimu/mutracer`.
The Three.js adapter uses `@meimu/mutracer/three` and OIDN weight helpers use `@meimu/mutracer/oidn`.
The [temporal denoiser](./temporal-denoising.md) uses `@meimu/mutracer/temporal`.
To read a `.mtlx` document, import `parseMaterialX` from `@meimu/mutracer/materialx`. See [MaterialX parsing](materialx.md).
See [progressive rendering](./progressive-rendering.md) for complete examples.

## Engine

`new Engine({canvas?, backend?, device?, lightSampling?, textureBinding?, shaderPrefetch?})` manages the device and one GPU
scene. `scene` and `camera` default to undefined. Assign them and call
[`update()`](./updates.md) to commit edits before rendering.

| Setting | Default | Meaning |
| --- | --- | --- |
| `canvas` | new HTML canvas, or OffscreenCanvas without document | Accepts either canvas type; default `engine.display.canvas` |
| `device` | undefined | Caller-owned WebGPU device; see [requirements](#device-requirements) |
| `backend` | `'auto'` | Automatic WebGPU/WebGL selection; `'webgpu'` requires WebGPU; `'webgl'` forces WebGL 2. WebGL code loads during `init()` only when selected; loading failures reject initialization |
| `lightSampling` | `'auto'` | WebGPU uses spatial selection (`'tree'`) at 32 or more positive-power analytic lights and power sampling (`'alias'`) below that. Environment and emissive meshes do not count. WebGL 2 always uses `'alias'`. |
| `textureBinding` | `'atlas'` | Constructor-only; `'auto'` tries experimental WebGPU bindless textures, with atlas fallback; see [texture bindings](#texture-bindings) |
| `shaderPrefetch` | `'off'` | Constructor-only; `'editing'` prepares material/graph editing shaders in the background, starting at device initialization where supported; see [editing prefetch](./updates.md#editing-prefetch) for reuse, capacities and costs |
| `bvhBuilder` | `'builtin'` | JavaScript or `'tinybvh'` WebAssembly |
| `bvhWorkerCount` | `'auto'` | Hardware concurrency minus one, clamped 1–4; or positive integer |
| `bvhLayout` | `'bvh2'` | Static TinyBVH layout; see [BVH](./bvh.md) |
| `bvhSpatialSplits` | `false` | TinyBVH spatial splits |
| `textureAtlasBudgetBytes` | 384 MiB | Material texture budget |

Spatial selection can reduce noise when many local lights compete with a directional light.
For tightly grouped lights, `'alias'` can converge faster. To fix the strategy, set
`lightSampling` to `'alias'` or `'tree'` at construction. The tree requires at least two
analytic lights. In `'auto'` mode, switching lights on or off across the threshold can trigger
shader compilation. Check `engine.getDiagnostics()?.lightSampling?.strategy` on WebGPU.

| Method / property | Meaning |
| --- | --- |
| `update(): boolean` | Sole scene/camera edit detection point; returns whether inputs changed |
| `waitForMaterialGraphs({signal?})` | Await current committed graphs; signal defaults to undefined; see [graph waits](./material-graphs.md#waiting-for-graphs) |
| `prepare(scene, {onProgress?, signal?})` | Optional CPU preparation for a future scene; options default undefined |
| `init()` / `info` | Shared initialization promise and `EngineInfo`; info initially undefined |
| `setDevice(device)` | Replace a caller-owned device; see [device loss](#device-loss) |
| `backend` / `device` | Actual backend; device undefined before init and on WebGL |
| `lastError` | Most recent synchronous engine/render error; initially undefined |
| `getDiagnostics()` | Device, scene, compilation, timing, resident-target diagnostics; available after init or CPU preparation |
| `readDepthSamples(area)` | Depth query using the committed engine camera; see [depth sampling](#depth-sampling) |
| `on(name, listener)` | Subscribe; returns unsubscribe |
| `dispose()` | Release renders, GPU resources, Workers and owned denoisers |

`init()` is optional: `update()` and `refine()` initialize lazily. Concurrent
calls share a promise. `EngineInfo` includes backend, adapterName, optional
webgpuFallbackReason and limits for texture layers/dimensions.
Events are `progress` (`{stage: 'device' | 'bvh' | 'shaders', progress}`),
`error` (`Error`), and `devicelost` (`{reason, recovering}`). Each error object
is reported once; console errors are deduplicated by message. Invalid light
values are clamped and reported while rendering continues.

### Texture bindings

Use `new Engine({textureBinding: 'auto'})` to try bindless material textures
on WebGPU. The default `'atlas'` uses the existing texture atlas. This option
is fixed at construction. Check `engine.getDiagnostics()?.materialTextures`
for the active mode, fallback reason, scale and estimated texture bytes.

Bindless requires a resource-table feature enabled on the device and sufficient
device limits. Chrome currently exposes an experimental implementation behind
Unsafe WebGPU Support. Devices without it, including WebGL 2, use atlas textures.
Caller-owned devices must enable `sampling-resource-table` or
`chromium-experimental-sampling-resource-table` when available;
`getRecommendedDeviceDescriptor()` does not request these experimental features.

`textureAtlasBudgetBytes` applies to both modes. Bindless keeps independent
textures and scales them together to fit the estimated pixel budget, preserving
the current LOD 0 filtering and color rules. GPU allocation overhead, resource
tables and metadata add memory beyond that estimate. Replacing textures can
temporarily retain the previous GPU resources. Benefits depend on scene texture
sizes and editing patterns; bindless does not guarantee faster rendering.
See [texture updates](./updates.md#materials-textures-and-lights).

`UdimTexture(tiles)` is a `Texture` for tiled material maps. Each tile has an
integer `udim` from 1001 through 1100 and a loaded RGBA `TextureDataSource`.
Missing/out-of-range cells return transparent black; tile sizes may differ and
are normalized when the set is created. See [UDIM textures](./materials.md#udim-textures)
for UV transforms, filtering, storage cost and loader limitations.

### Device requirements

`EngineParams.device` defaults to undefined (the library's shared device). A
supplied device implies WebGPU, even with `backend: 'auto'`, and cannot be
combined with `backend: 'webgl'`. `init()` rejects unsupported limits through
`lastError` and the `error` event, listing each required and actual value. The
device is caller-owned; `dispose()` does not destroy it or share it with other
engines implicitly. Adapter name uses `device.adapterInfo` when available,
otherwise `WebGPU`.

`getRecommendedDeviceDescriptor(adapter)` requests supported optional features
and the adapter limits used by the default engine path. Core rendering needs
no optional features: timestamp-query falls back to wall-clock timing; core
shaders use f32 and manual float texture filtering. shader-f16 and subgroups
are OIDN optimizations; its automatic precision falls back to FP32 and its
non-subgroup kernels remain available. Texture-format tier features and
bgra8unorm-storage are not prerequisites for the core render-attachment path.
Explicit OIDN FP16 or WebNN options can require shader-f16.

The core floor is 8 storage buffers, 8 sampled textures, 1 storage texture,
4 bind groups, workgroup X 64 / Y 16 / 256 invocations, and 12288 bytes for
buffer size and storage-buffer binding size (one aligned 16×16 target block).
Core kernels need 0 bytes of workgroup shared memory. Actual scene, image and
texture sizes impose larger buffer and texture limits. OIDN shares this same
device and can require more buffer capacity and workgroup shared memory for
its convolution tiles; the recommended descriptor requests adapter maxima.
Network initialization reports incompatible configurations.

### Device loss

`engine.on('devicelost', ({reason, recovering}) => ...)` reports loss, including
an externally destroyed shared device. Shared devices recover on the next
`update()` or `refine()`; renders report `preparing`, discard their samples,
and upload the committed scene again. CPU BVHs, decoded textures and downloaded
OIDN weights remain cached. Device-bound networks reload. Multiple engines
share the new device. Active `converge()` rejects with a device-loss error.
RenderLoop keeps ticking during recovery.

For caller-owned devices, `recovering` is false, renders report `error`, and
`lastError` explains the loss. Call `await engine.setDevice(replacement)` and
then `engine.update()` to resume. It uses the same limit validation as init;
only engines originally constructed with `device` accept setDevice. The
replacement is also caller-owned. Custom denoisers detect changes in
`input.device` / `prepare({device})` and rebuild their own resources.

WebGL context loss also reports `devicelost` with reason `webglcontextlost` and
`recovering: true`. Rendering waits in `preparing` until the browser dispatches
`webglcontextrestored`, then rebuilds resources and restarts all renders.

## Render

`new Render(engine, options?)` creates one independent accumulation. All renders
use the engine's committed scene/camera. Fixed dimensions and the region are
set at construction. Image-quality changes restart only this render;
budget and display changes retain samples. Batch assignments use
`Object.assign(render, settings)` with `RenderSettings`, or constructor options.
`maxSamples` changes restart accumulation only with `samplingPattern: 'zsobol'`;
other sequences retain their completed samples.

| Option | Default | Meaning |
| --- | --- | --- |
| `maxSamples` | `2048` | Complete sample budget |
| `aovResolution` | `'render'` | `'display'` traces AOVs at canvas size on WebGPU, capped at 4 samples regardless of `aovSamples`; requires a scale-based render. WebGL falls back with one warning |
| `aovs` / `aovSamples` | `[]` / `16` | Optional [surface outputs](#surface-outputs) / independent positive integer sample cap |
| `bounces` / `clamping` | `3` / `0` | Scattering depth / per-sample radiance clamp; 0 disables clamping |
| `samplingPattern` | `'sobol'` | Sobol, ZSobol or random; see [sampling](./sampling.md) |
| `radianceCache` | `false` | Reuse indirect lighting for the first `maxCachedSamples` samples of each WebGPU accumulation, then trace full paths. Set `true` or pass an object with `maxCachedSamples` (integer 1–16384, default 8) and `shareAcrossRenders` (default `true`). Compatible renders on the same Engine can share even with different limits. WebGL 2 and devices with insufficient storage bindings ignore this setting. See [reuse indirect lighting](./progressive-rendering.md#reuse-indirect-lighting). |
| `caustics` | `undefined` | Optional caustics; all estimators default to off. See [caustics](#caustics) |
| `directLightCandidates` | `4` | WebGPU light candidates per vertex. Use a number (clamped to 1–16) or `'auto'`. WebGL ignores this option |
| `bevel` / `bevelSamples` | `true` / `8` | Bevel shading / probes, clamped 1–32 |
| `dispersionWavelengths` | `3` | One continuous wavelength per RGB channel, or one randomly chosen channel |
| `alphaBlendStrategy` | `'stochastic'` | WebGPU primary BLEND policy; ignored on WebGL |
| `transmissiveOutputAlphaMin` | `1` | Path-depth alpha rule over transparent backgrounds; changes restart this render |
| `resolutionScale` | `1` | Relative to display canvas; exclusive with fixed width/height |
| `width` / `height` | undefined | Paired fixed dimensions of the full frame |
| `region` | undefined | Integer `{x, y, width, height}` rectangle inside a fixed frame, measured from its top-left. See [render a region](./progressive-rendering.md#render-a-region) |
| `adaptiveResolution` | `false` | `{targetFrameMs, minScale}` for scale-based renders; both required, positive, minScale ≤ resolutionScale |
| `timeBudgetMs` / `maxTiles` | `21` / `Infinity` | Target tile time / maximum tile grid size per sample (rounded up to a rectangular grid); fewer tiles make larger tiles, without limiting work per frame or call |
| `batchSamples` | `false` | Let one refine submit several samples within an estimated timeBudgetMs; one sample or tile can exceed it; see [sample batching](./progressive-rendering.md#sample-batching). `allowMultipleSamplesPerFrame` is a deprecated alias |
| `fallback` | `null` | Single-level Render on the same engine |
| `denoiser` | `null` | Per-render configuration; read back through the frozen `denoiser` getter and change with `setDenoiser()`; see [denoising](./denoising.md) |

Read `render.directLightCandidates` to save the requested number or `'auto'`.
For a numeric display, read `render.effectiveDirectLightCandidates` after
`refine()` or `converge()`. It uses the last submitted settings and current
lighting. It returns `undefined` on WebGL, before submission or while the
render's scene or camera is out of date.

With `directLightCandidates: 'auto'`, WebGPU counts only sources that contribute
to light sampling. It uses one candidate for a lone directional light with or
without environment lighting, or for a lone zero-radius sphere or spot light
without environment lighting. Scenes lit exclusively by 16 or more analytic
lights use eight candidates, which can lower direct-light noise at a higher cost
per sample. All other lighting combinations use four.

`bounces` is rounded and clamped to [1, 50] on WebGPU or [1, 20] on WebGL;
NaN becomes 1. Paths allow at most `min(bounces * 3, 50)` events on WebGPU
or `min(bounces * 3, 20)` on WebGL, including transmission,
alpha skips and escape checks. Opaque paths scatter at the first surface and at
most `bounces` further surfaces; alpha skips do not count toward that depth. The event budget can
truncate deep transparent paths before the requested scattering depth. On Intel Mac WebGL, the event limit is `min(bounces, 3)`, doubled
for scenes with transmission or alpha, with earlier scattering termination.
See [caustic path-length limits](./caustics.md#limits) when comparing renderers.

| Method / property | Meaning |
| --- | --- |
| `refine(channel?, options?)` | Trace beauty or an enabled AOV within this render's budget; returns status |
| `refineUntil(deadline, {signal}?)` | For custom frame loops: refine once synchronously, then keep sampling until the `performance.now()` deadline or cancellation; returns `Promise<void>`; see [sample batching](progressive-rendering.md#sample-batching) |
| `converge(options)` | Deterministic offline image; see below |
| `readPixels(kind = 'hdr')` | Read this render; see [pixel outputs](#pixel-outputs) |
| `engine` | Owning engine |
| `denoising` | Queued/running inference, including intermediate updates; default false |
| `on('sample', listener)` | Complete samples: `{samples, isFirstFrame, frameTimeMs}`; returns unsubscribe |
| `samples` | Complete samples since restart; stale engine inputs report 0 |
| `gpuSampleTimeMs` | Deprecated; use `refineUntil` for custom frame loops. Latest WebGPU full beauty sample estimate in ms, extrapolated from tile GPU time when tiled; undefined without timestamps, for stale inputs or during converge |
| `whenReadyToRefine()` | Deprecated; use `refineUntil`. Wait for WebGPU sampling capacity and return `true` if sampling was queued; return `false` immediately with no sampling, on WebGL, or for only denoising, display or offline convergence work; submits no work; throws after disposal |
| `converged` | `samples >= maxSamples`, independently of filtering |
| `status` | Preparing, compiling, converging, denoising, finished or error |
| `setDenoiser(options)` | Replace the denoiser configuration; resolves when the filter is ready. Switching between OIDN and another choice restarts accumulation |
| `restart()` | Discard this accumulation |
| `dispose()` | Release this render and its denoiser lease |

`refine()` returns `'preparing'` during device/BVH setup and `'compiling'`
during shader compilation. Intermediate progressive denoising stays
`'converging'`; final denoising reports `'denoising'`. `'finished'` includes
completed filtering. Synchronous execution failures return `'error'` and set
engine.lastError. Invalid lifecycle operations (disposed render or refine during
converge) throw.

`refine(undefined, {batchSamples})` overrides batching for one call without
changing render settings or discarding samples; it defaults to the render's
`batchSamples`. The `targetBatchTimeMs` and `deferResolve` refine options are
deprecated; use `refineUntil`.

A fallback gets one sample when the requested render cannot finish its first
sample within budget and the fallback has no current complete image. A ready
fallback is not traced again. Fallback chains and cycles are rejected.

### converge(options)

| Option | Default | Meaning |
| --- | --- | --- |
| `samples` | required | Uniform spp, an error-based sampling cap, or average spp in fixed-budget mode |
| `camera` | committed camera | Copied override for this call; does not change engine.camera |
| `samplesPerBatch` | `8` | Samples per submission |
| `targetBatchTimeMs` | undefined | Adapt batch sizes on WebGPU |
| `roulette` | `'standard'` | On WebGPU, `'sqrt'` keeps more dim indirect paths alive. This can reduce noise at the cost of longer renders. WebGL uses standard survival. |
| `adaptiveSampling` | undefined | On WebGPU, pass `true` for a fixed budget or an object for detailed settings. Omit it or pass `false` for uniform spp. WebGL always uses uniform spp. |
| `sampleSequenceOffset` | `0` | Sequence base; disjoint ranges for independent frames |
| `previewIntervalMs` | undefined | Minimum delay between intermediate resolved images; never implicitly presents |
| `onProgress` | undefined | `{stage: 'pilot' | 'final' | 'denoising', samples, targetSamples}` |
| `signal` | undefined | Cancellation signal |
| `timeoutMs` | `600000` | Timeout per stage |

Resolves `{samples, averageSamplesPerPixel, pilotSamples, adaptiveSampling,
varianceHistory?}` after filtering. The same render cannot refine concurrently.
Other renders remain usable.

`adaptiveSampling: true` is shorthand for `adaptiveSampling: {fixedBudget: true}`.
At 64 spp each tile gets 48–80 samples, including the first 48 used to estimate
noise. Use `{fixedBudget: true, minSamples: 56}` to raise the minimum to 56.
Larger `pilotSamples` also raise the minimum up to the requested average.
This mode selects the tile size and ignores error thresholds, confidence and
previous variance history. It can take longer than uniform sampling and reduce
detail in quieter areas.

An object without `fixedBudget: true`, including `{}`, uses error thresholds.
The pilot costs extra samples and `samples` caps the final pass. Both adaptive
modes load a shader on first use. The result reports the largest tile count
in `samples` and the average in `averageSamplesPerPixel`.

On WebGPU, sampling starts once the committed material graphs are ready.
A cold first frame can therefore take longer. Graph runtime loading or shader
compilation failures reject convergence, as do changes to committed engine
inputs. For a temporal sequence, pass the completed accumulation to `push()` or
`denoise()` before restarting it or adding preview samples.

### Caustics

```ts
render.caustics = {lightTracing: {photonsPerSample: 32768}};
render.caustics = undefined; // Disable every estimator.
```

Changing any caustic option restarts accumulation;
see the [caustics guide](./caustics.md) for choosing estimators, supported paths,
rendering cost and image-quality limitations.

| Option | Default | Meaning |
| --- | --- | --- |
| `lightTracing` | `false` | `true` or an object enables directly visible caustic light paths on WebGPU; ignored on WebGL 2 |
| `lightTracing.photonsPerSample` | pixel count / 4 | Emitted photons per sample, rounded to a positive integer and capped by the device dispatch limit |
| `photonMapping` | `false` | `true` or an object enables progressive caustic photon mapping on WebGPU; ignored on WebGL 2. See [PM-only denoising limits](./caustics.md#limits) |
| `photonMapping.photonsPerSample` | pixel count / 4, at most 262144 | Emitted photons per batch; 28 bytes each plus up to 13 MiB of overhead. Positive finite values are rounded to at least 1 and reduced to fit device limits and a 128 MiB batch budget; other values use the default |
| `photonMapping.initialRadius` | 3% of the caster bounding sphere radius | Positive first-batch gather radius in scene units, independent of `photonsPerSample`; shrinks as batches accumulate. Smaller radii preserve detail but require more photons |

## TemporalDenoiser

Its options are `OfflineTemporalDenoiserOptions`, the default, or
`InteractiveTemporalDenoiserOptions` with `mode: 'interactive'`. In offline mode,
raise `strength` (0 to 1, default 0.5) for flicker on stationary surfaces or
lower it for trails; reflection motion turns on automatically for smooth
reflectors. In interactive mode,
`denoiser: { type: 'atrous', iterations?, strength?, specular? }` selects the
built-in à-trous filter. Set `taa: true` to add temporal antialiasing to it.
Offline renders use `push()`, `drain()` and `flush()`. In interactive mode,
`prepare(render)` allocates history and compiles shaders before the first frame,
and `denoise(render)` returns each frame. See the
[animation workflow](./temporal-denoising.md#render-an-animation), the
[interactive preview](./temporal-denoising.md#interactive-preview) and the
[temporal options](./temporal-denoising.md#options) for defaults, applicability
and memory cost.

## RenderLoop and Sync

`start()` uses requestAnimationFrame when available and a 16 ms setTimeout
otherwise. Worker visibility and control forwarding are described in
[worker integration](./getting-started.md#running-in-a-worker).

`new RenderLoop(engine, options?)` provides the interactive policy described in
[progressive rendering](./progressive-rendering.md#loop-policy).

| Option | Default | Meaning |
| --- | --- | --- |
| `display` | engine.display | Display used for presentation |
| `preview` | half-resolution adaptive Render | Render, RenderOptions or false; default quality in [ownership](./progressive-rendering.md#options-and-ownership) |
| `final` | new Render with preview fallback | Render or RenderOptions |
| `sync` | none | Sync or ordered Sync array on this engine |
| `idleMs` | 150 | Consecutive-edit idle deadline in milliseconds |
| `coalesceSceneUpdates` | false | Defer commits during preview inference, then commit latest camera/scene |

`engine`, `display`, `preview` (possibly undefined) and `final` are read-only.
`changing` defaults false; `samples` counts final beauty samples and reports 0 during preview; `status` starts preparing.
An exception during a tick, such as from a sync, sets `status` to error and `lastError`; the next successful tick clears them.
`select({changing})` defaults to changing ? preview : final. `addSync`/`removeSync`
manage integrations without disposing them. `tick` executes a manual frame;
`start`/`stop` manage animation frames. `converge` accepts the same options as
Render.converge and resumes a started loop. `dispose` releases owned renders.

Events: `status` carries `{status, previous}` only on transitions; `sample`
carries `{samples, preview: false, isFirstFrame, frameTimeMs}` for final only.
`on` returns unsubscribe and supports multiple listeners.

Extend `Sync` with `constructor(engine)` and `update(): void`. `engine` is readonly;
`active` defaults false. Integrations can use protected `setActive(boolean)` or
`activateFor(ms)`; `dispose()` clears base activity. Construction must not write
to the engine. Three.js integration uses [THREESync](./threejs.md#options).

## Display

`Display.canvas` is `HTMLCanvasElement | OffscreenCanvas`. `toBlob()` uses
OffscreenCanvas.convertToBlob in a worker or for an offscreen display. See
[worker integration](./getting-started.md#running-in-a-worker).

Use `engine.display`; creation of additional displays is outside this API.
`setSize(width, height)` changes canvas pixels. Scale-based renders resize on
their next refine; fixed renders retain their dimensions.
`present(render)` only presents: it returns the render or its ready fallback,
or undefined without changing the canvas when neither is ready.
`toBlob(render, {type?, quality?})` composes that render at its output dimensions,
without resizing or changing the current canvas. MIME defaults to image/png;
quality defaults to the browser encoder value.

| Setting | Default |
| --- | --- |
| `toneMapping` | `'agx'` for SDR. Other choices are `aces`, `cineon`, `reinhard` and `linear` |
| [`agxContrast`](#agx-contrast) | `1` (Blender Base) |
| `toneMappingExposure`, `contrast`, `saturation` | `1` |
| [`autoExposure`](#automatic-exposure) | `undefined` (off) |
| `temperature`, `tint`, `vignette` | `0` |
| `bloomIntensity`, `bloomThreshold`, `bloomRadius` | `0`, `1`, `0.6` |
| `hdrOutputEnabled` | `false`; WebGPU only |
| `channel: DisplayChannel` | `'final'`; also albedo, normal, shadow, shadowCatcher and the [AOV kinds](#aov-visualization) |
| `aovDepthRange` | `[0, 10]`; finite scene-unit black/white depths, `0 <= near < far` |
| `aovPositionScale` | `1`; finite positive scene-unit half-range around the origin |
| `aovMotionScale` | `16`; finite positive pixel displacement for full brightness |
| `aovIdComponent: AovIdComponent` | `'object'`; also instance, material, primitive |
| `shadowCatcherColor`, `shadowCatcherAlpha` | `[0, 0, 0]`, `1` |

All display settings apply at composition and retain accumulated samples.
AOV mapping numbers must remain finite in float32; depth endpoints must remain
distinct after conversion.
Use the exported `DisplaySettings` type for a partial batch:

```ts
const settings: DisplaySettings = {toneMappingExposure: 2, bloomIntensity: 0.2};
Object.assign(engine.display, settings);
engine.display.present(render);
```

Ordinary setting fields remain enumerable and read back the assigned value.
Numeric `bevelSamples` and `directLightCandidates` values are clamped at submission.
Resolution, fallback and worker count validate values on assignment.

`DenoiserOptions` is a union of `JNLMDenoiserOptions`, `OIDNDenoiserOptions`
and `CustomDenoiserOptions`,
with required `type`. The getter is frozen; reassign to edit. Invalid types,
foreign fields and invalid JNLM settings preserve the previous filter and
result. Schedule-only edits keep inference running. See [denoising](./denoising.md).

`Denoiser` is the caller-owned third-party WebGPU interface. Its optional
`prepare` receives device/dimensions, and `denoise` receives `DenoiseInput`
plus abort signal/schedule.
The packed buffer formats, ownership, cancellation, device changes and display
semantics are documented in [Custom denoisers](./denoising.md#custom-denoisers).

### Automatic exposure

```ts
const display = engine.display;
display.autoExposure = {metering: 'focus', focusPoint: [0.4, 0.5]};
display.present(render);
```

Set `autoExposure = {}` for center weighting or `undefined` to return to manual
exposure. `actualExposure` is the linear multiplier `toneMappingExposure * 2 ** EV`
before tone mapping. A +1 EV offset doubles the multiplier and −1 halves it.
Metering leaves scene-linear HDR samples and history intact.

| Option | Default | Effect |
| --- | --- | --- |
| `metering` | `'centerWeighted'` | `'average'` weights the whole image equally. `'focus'` favors a screen point while retaining surrounding light. |
| `focusPoint` | `[0.5, 0.5]` | Pass the focus UI position in [0, 1] from the top left. Available depth and focus distance add weight near the focal plane. Glass can put the first hit in front of the subject. |
| `compensation` | `0` | Bias in stops before limiting the automatic offset. |
| `minEV`, `maxEV` | `-6`, `6` | Lower and upper offset limits. |
| `speedUp`, `speedDown` | `3`, `1.5` | Maximum EV/s to darken as the scene brightens and to brighten as it darkens. Adaptation slows near the target. |
| `highlightProtection` | `0.5` | Higher values in [0, 1] reduce exposure for broad highlights. Small bright areas can still clip. |
| `locked` | `false` | Hold the first or current automatic offset independently of focus. |
| `time` | elapsed seconds, or frame index / 24 for offline temporal output | Supply timeline seconds before each temporal push for other frame rates. |

Repeated `present()` calls apply the latest completed reading. For same-frame
offline output, await `display.updateExposure(render, index / fps)` before
presenting or exporting each render. Call `display.resetExposure()` at a cut
or to resume real-time metering. Temporal frames carry their own `exposureEV`
through the output delay. Use the temporal denoiser’s `cut()` between shots.

Metering uses scene-linear HDR, preferring filtered color where available.
WebGL 2 reads a small grid back to the CPU. Focus with a depth AOV can require
full image readback. Temporal output uses screen weighting without depth.
Prefer HDR denoising because display-space filters can retain an earlier exposure.

### AgX contrast

The default `agx` tone mapper approximates Blender’s AgX sRGB view.
The result differs from Three.js.

```ts
engine.display.toneMapping = 'agx';
engine.display.agxContrast = 1.4;
engine.display.present(render);
```

Raise `agxContrast` for deeper shadows and brighter highlights around 18% gray.
It applies after the general `contrast` and `saturation` controls.

Blender’s seven contrast settings, from Very Low to Very High, correspond to
`0.7`, `0.8`, `0.9`, `1` (Base), `1.2`, `1.4` and `1.57`. Saturation compensation
varies linearly between those values and stays constant beyond either end.

The display clamps finite values to 0.5–2 and uses 1 for non-finite values.
Highly saturated colors can differ from Blender even at Base contrast.
`agxContrast` has no effect on other tone mappers, active HDR output or
`readPixels('hdr')`.

### Pixel outputs

`readPixels(kind = 'hdr')` returns `{ width, height, data }`. `data` is a
`Uint32Array` for `id` and a `Float32Array` for every other kind.
Pixels are RGBA with the top row first. Dimensions describe the internal render
texture, which WebGPU rounds up to multiples of 16. Before a pipeline exists,
beauty and OIDN-guide reads return an empty image; AOV reads reject.

| Kind | Values |
| --- | --- |
| `hdr` | Original linear HDR samples, unchanged by denoising |
| `denoised` | Completed output: custom WebGPU filters return native resolved HDR ray color before display background/catcher composition; built-in WebGPU filters normally return display-linear after composition/tone mapping; WebGL JNLM returns tone mapped, display encoded colors |
| `albedo` | Native linear albedo guide and coverage alpha |
| `normal` | Native normal guide: RGB encoded as `normal * 0.5 + 0.5`, alpha indicates valid surface data |

On WebGPU, the optional OIDN alpha postfilter operates on display colors;
its final native output is also display encoded. Readback preserves these
existing pipeline semantics. If no denoiser is attached or denoising has not
completed, `denoised` returns `hdr` and warns once per render. The method
makes a CPU copy and can be costly; avoid calling it every animation frame.

### Surface outputs

Request only the surface outputs you need on each render:

```ts
const render = new Render(engine, {
  aovs: ['centerNormal', 'centerDepth', 'centerPosition', 'id']
});
await render.converge({samples: 64});
const depth = await render.readPixels('centerDepth'); // Float32Array, RGBA
const ids = await render.readPixels('id');      // Uint32Array, RGBA
```

You can change `render.aovs`, `render.aovSamples` or `render.aovResolution` after sampling. Continue
calling `refine()` to regenerate AOVs for the current view; beauty samples and
completed denoising are preserved. AOV accumulation restarts when any of them changes.

To keep beauty at reduced resolution while reading or displaying full-resolution
surface outputs, set `aovResolution: 'display'` on a scale-based render. The
default is `'render'`. AOV readbacks and visualization use their own dimensions;
beauty and denoiser guides keep the render dimensions. Accumulated outputs stop at
`min(samples, aovSamples)`; center outputs need one sample. Display mode caps
accumulated outputs at 4, follows canvas resizes and rejects fixed-size renders.
During tracing, display mode starts after the first beauty sample and adds one AOV sample per frame; the frame that reaches
`maxSamples` completes the rest. WebGL falls back to render dimensions and warns
once per render. Each kind has the same meaning in both modes.
Custom denoiser AOV inputs require `'render'` resolution.

| Kind | RGBA contents |
| --- | --- |
| `centerNormal` | Signed unit world-space shading normal xyz including the base normal map, binary validity |
| `centerDepth` | Nonnegative camera-forward distance in scene units, 0, 0, binary validity |
| `centerPosition` | World position xyz, binary validity |
| `depth` | Camera-forward distance in scene units, 0, 0, coverage |
| `position` | World position xyz, coverage |
| `roughness` | Specular roughness, metalness, unsupported-reflectance fraction, coverage |
| `diffuseAlbedo` | Directional-hemispherical diffuse reflectance RGB, valid coverage |
| `specularAlbedo` | Directional-hemispherical specular reflectance RGB, valid coverage |
| `diffuseColor` | Diffuse texture color: base weight × base color × (1 − metalness), tinted by coat color; valid coverage |
| `specularColor` | Specular texture color: metal base color plus dielectric specular color × F0, tinted by coat color; valid coverage |
| `id` | Object, local instance (0 for ordinary meshes), material, source triangle index; background is `0xFFFFFFFF` in all channels |
| `motion` | Previous position minus current position in pixels, x right and y down; z = the same point's previous-frame camera-forward depth in scene units, or 0 when invalid; alpha = 3 for valid history or 0 otherwise |

Depth, position, roughness, reflectance and color average independent jittered primary
rays, including depth of field. RGB values use hit-count normalization; alpha is hit coverage over all AOV samples. Reflectance
and color use only supported hits for both normalization and valid coverage. A blank pixel
is zero. These passes preserve beauty samples but do not sample the same paths.
Alpha holes use the first surface with alpha ≥ 0.5, skipping shadow catchers,
with at most 32 layers.

`centerNormal`, `centerDepth`, `centerPosition`, ID and motion use the same
unjittered pixel-center ray without depth of field, once per AOV frame. The three
center surface outputs have alpha 1 on a selected surface and zero RGBA on a miss;
alpha does not represent material opacity. `centerNormal` preserves the shading
normal's orientation, including on double-sided backfaces, without flipping toward
the camera. Single-sided backfaces are culled. It is independent of the OIDN
`normal` guide, which may follow reflections and face the camera.

`Mesh.aovId` and `OpenPBRMaterial.aovId` default to process-unique integers. Explicit values
must be integers from 0 through `0xFFFFFFFE`, unique among the scene's objects
or materials respectively. Commit changes with `engine.update()`. Keep identities
stable and avoid reusing an ID for a different object while history is live.
Instance IDs are local indices; primitive IDs refer to the geometry's original
triangle order. A ray exactly on a shared edge can select either adjacent
triangle; host/GPU rounding can choose different IDs at that boundary.

Motion history belongs to each render and advances when it produces an AOV
frame. Camera pose, projection changes, rigid object transforms and geometry
vertex updates with unchanged topology can reproject across frames; report
vertex-only edits with `Geometry.markVerticesUpdated()`. The first frame,
changed dimensions, missing identities, topology changes, and failed visibility
correspondence invalidate motion. Device recovery also clears history. Motion
validity 0 must not be treated as a stationary surface. Requesting motion keeps
a previous CPU copy of each geometry's positions (about 12 bytes per vertex);
deformed geometry adds about 12 GPU bytes per vertex to that frame's scene data.

Reflectance outputs are separate from the existing OIDN `albedo` guide.
Coat, fuzz, anisotropy, subsurface/volume scattering, bevel, thin film,
dispersion, partial alpha and nonstandard materials are unsupported by this
reflectance estimate. Such hits contribute to `roughness.b` and have zero
reflectance validity. Reflectance tracing can be expensive; request it only when needed.

`diffuseColor` and `specularColor` read resolved material inputs without
integrating the BSDF, so they are cheap. They support coat, fuzz and anisotropic
surfaces; transmission, partial alpha, media and nonstandard materials have zero
color validity. A render can request `diffuseAlbedo` or `diffuseColor`, not both;
the same applies to `specularAlbedo` and `specularColor`.

Reading a kind absent from `render.aovs` rejects. A custom denoiser can request
its own [AOV inputs](./denoising.md#custom-denoisers). With neither request there
are no AOV allocations or passes. Enabling any kind normally costs about 128 GPU bytes
per AOV pixel on WebGPU or 192 on WebGL, plus scene identity/history data.
Requesting any of the three center surface outputs adds 32 bytes per AOV pixel;
they share one trace with ID and motion.
WebGPU display mode requesting only `depth`, `diffuseColor` and/or `specularColor` costs
24 bytes per pixel plus small scene metadata; borrowing all three GPU textures
adds another 24 bytes per pixel (about 288 MB total at 6 MP). Its color
accumulation has half precision. Other AOV selections use the full allocation;
each custom denoiser AOV snapshot adds 16 bytes per pixel. A render may retain one
reusable snapshot per kind between denoising calls. Readback adds a CPU copy.
WebGPU dimensions remain subject to device buffer limits. A full-frame AOV
sample runs independently of tile/adaptive sampling and may exceed the render's
time budget at large resolutions. WebGL requires `EXT_color_buffer_float`.

### AOV visualization

Select an enabled surface output on Display to present or export it:

```ts
engine.display.channel = 'depth'; // render.aovs must include 'depth'
engine.display.aovDepthRange = [0, 20];
engine.display.present(render);
const png = await engine.display.toBlob(render);
```

| Channel | Display mapping |
| --- | --- |
| `centerNormal` | Signed normal xyz mapped to RGB with `normal * 0.5 + 0.5` |
| `depth`, `centerDepth` | Black at the near depth, white at the far depth, clamped outside the range |
| `position`, `centerPosition` | World xyz mapped to RGB; origin is 0.5 and ±position scale maps to 0/1 |
| `roughness` | RGB = roughness, metalness, unsupported-reflectance fraction |
| `diffuseAlbedo`, `specularAlbedo`, `diffuseColor`, `specularColor` | Linear RGB clamped to [0, 1], then sRGB encoded |
| `id` | Stable pseudocolor for the selected uint32 ID component; colors can collide |
| `motion` | Direction as hue (+x is red, +y is yellow-green), displacement/scale as brightness |

AOV channels bypass tone mapping, grading, bloom, vignette and denoising;
registered display passes still run. Background and invalid reflectance or
motion are transparent; accumulated outputs use their coverage as alpha. Zero valid motion
is opaque black. The first frame's invalid motion is transparent.
Selecting a kind absent from `render.aovs` rejects, even if a custom denoiser
requests it. An enabled output awaiting sampling keeps the current canvas;
export rejects until that output is ready. Display selection alone does not enable tracing.
Changing the channel or mapping preserves beauty samples, raw AOV values and completed denoising.
With `RenderLoop`, selecting an enabled AOV traces surface outputs without
advancing beauty or running a denoiser, including after camera or scene edits.
When viewing motion, the loop refreshes once inputs settle so stationary surfaces
return to black. Switching between preview and final first displays zero motion;
subsequent camera or object changes show motion from that view.
Center surface outputs, ID and motion need one center sample; accumulated AOVs
stop at the smaller of `maxSamples` and `aovSamples`. Loop status can be `finished` while beauty
`samples` remains zero. Switching back to Final resumes beauty for the current
view. Direct `render.refine()` and `converge()` still trace beauty and requested
AOVs together. Use `render.refine(kind)` for a surface-only step and
`render.aovSamplesRendered` for its progress. The existing `normal` and `albedo` channels keep their OIDN-guide meaning.

These mappings also apply to PNG export. Raw `render.readPixels(kind)` retains
the [surface formats](#surface-outputs) above. WebGPU HDR presentation decodes
the mapped colors to linear light; the visualization stays within SDR white.
Visualization retains an extra 8 GPU bytes per render pixel on WebGPU or 4 on
WebGL until the AOV resources are resized or disposed.

### Depth sampling

After rendering the current scene and camera, call
`await engine.readDepthSamples({ x: 0.5, y: 0.5, size: 0.07 })`.
The result is a `Float32Array` of 49 depths, in row order from the top left,
including the area's edges. It can be used for area autofocus without CPU
mesh traversal or reading a full-frame image.

`x` and `y` specify the center in viewport coordinates (0..1 from the top
left). `size` is the square's half height as a fraction of viewport height;
`0` samples a single point. All three fields are required. Depth is measured
along the camera's forward axis in scene units, independent of pixel jitter
and depth of field. Invisible shadow catchers and zero-opacity surfaces are
skipped; glass and partially transparent surfaces use their front surface.

Missed and out-of-viewport samples are `0`. Before GPU scene preparation
completes, or while another depth query is in flight, the result is
`undefined`; retry after a later rendered frame. Queries are asynchronous on
WebGPU and WebGL 2 and do not change accumulated rendering samples. Callers
should discard results when their scene, camera or sampling area changes
while a query is pending. GPU failures reject the promise.


## Scene types

Public spatial values use `Vec2` (`[number, number] | Float32Array`), `Vec3` (`[number, number, number] | Float32Array`) and `Mat4` (`Float32Array | number[]`, column-major, 16 elements), exported from the main entry.

| Export | Description |
| --- | --- |
| `Scene` | `{ meshes: (Mesh \| InstancedMesh)[], lights, background?, volumes? }` |
| `Mesh` | `new Mesh(geometry, material \| material[])`, `transform`; `visible` (default `true`) hides the mesh as if removed while keeping it resident; see [visibility](./updates.md#visibility) |
| `InstancedMesh`, `InstancedMeshOptions` | `new InstancedMesh(geometry, material \| material[], {count, transforms?, colors?})`; local Float32 column-major matrices default to identity, multiplied by inherited transform; count selects the active prefix; `colors` defaults to undefined (white linear RGB); `markUpdated(): this` notifies both matrices and colors; `markTransformsUpdated(start = 0, count = this.count - start): this` and `markColorsUpdated(start = 0, count = this.count - start): this` notify each separately. Each advances version once, initially 0. See [updates and costs](./updates.md#instanced-meshes) |
| `Geometry`, `GeometryAttribute` | Triangle data: required `position`; optional `normal` and `indices` are generated at construction; `vertexCount` / `triangleCount` getters; optional `uv`, `uv1`, `tangent`, `color`, `materialIndex` (raw per-vertex indices, itemSize 1; all three corners of each triangle must match; invalid indices fall back to material 0 with one warning); `dynamic` (default `false`) for [deforming geometry](./updates.md#dynamic-geometry) |
| `OpenPBRMaterial` | `new OpenPBRMaterial(params?)`; see [materials](./materials.md) |
| `Texture` | HTMLImageElement, HTMLCanvasElement, ImageBitmap, OffscreenCanvas or `{ data, width, height }`; `colorSpace`: `'srgb'` or `'linear'`; default undefined uses sRGB for images/bytes and linear for `Float32Array`/`Int32Array`; independent `wrapS` / `wrapT`: `'repeat'` (default), `'clamp-to-edge'`, `'mirrored-repeat'`, applied after UV scale/offset for material textures |
| `ProceduralSky`, `ProceduralSkyOptions` | Clear-sky environment texture; [usage and options](#proceduralsky) |
| `Camera` | `new Camera({ projection: 'perspective', ... })` or orthographic; `position`, `lookAt()`, `copy(source)`, `clone()`; aspect defaults to automatic; depth of field with `fStop`, `focusDistance`, `sensorHeight`, `metersPerUnit` ([details](./getting-started.md#depth-of-field)) |
| `RectLight`, `DiskLight`, `CylinderLight`, `SphereLight`, `SpotLight`, `DirectionalLight`, `EnvironmentLight`, `AmbientLight` | Parameter-object constructors; analytic lights use rigid transforms. Disk/cylinder `normalize` defaults to false; `treatAsLine` defaults to false and is an ignored interchange hint. At most 1,024 analytic lights. See [lights](./getting-started.md#lights) |
| `EnvironmentLight` | `new EnvironmentLight({map, intensity?})`; `intensity` defaults to `1`, scales environment radiance, and accepts `0` to disable lighting. Ambient lights and explicit background textures retain their own brightness. `transform` rotates the environment from local to world space (identity by default); translation and positive axis scale are ignored. An explicit background texture keeps its own orientation |
| `IESProfile`, `parseIESProfile(text)` | Photometric profiles for `SpotLight` |
| `SceneBackground` | `[r, g, b, a]`, `Texture`, `EquirectBackground` (`{type: 'Equirect', map, transform?, intensity?}`) or `GroundedSkyboxBackground`. Equirect `transform`: column-major map-to-world rotation (default identity); translation and positive axis scale are ignored. Grounded `rotation`: radians around +Y (default `0`). `intensity` on either: nonnegative RGB multiplier, default `1`. These affect only the background; ground stays level and alpha is preserved |

`OpenPBRMaterial` accepts canonical `specularRoughnessAnisotropy` (default `0`),
`coatRoughnessAnisotropy` (`0`), `subsurfaceScatterAnisotropy` (`0`),
`geometryOpacity` (`1`) and `geometryThinWalled` (`false`). The old names are
deprecated aliases sharing storage; conflicting constructor values throw.
See [compatibility names](./materials.md#compatibility-names).

`OpenPBRMaterial` also accepts `thinFilmThicknessMinimum` (default `0` µm)
and `thinFilmMapChannel` (default `r`, one of `r/g/b/a`). `thinFilmThickness`
(default `0.5` µm) is the maximum endpoint with a map and the constant without
one. See [thin-film textures](./materials.md#textures) for range behavior.

`coatWeightMap`, `coatRoughnessMap`, `fuzzColorMap`, `fuzzRoughnessMap`,
`specularWeightMap` and `specularColorMap` accept `Texture` and each default to
`undefined`. Channels and color decoding are listed in [material textures](./materials.md#textures).
They follow the existing material/texture update mechanism.

`coatNormalMap` defaults to `undefined`; `coatNormalScale` defaults to `[1, 1]`.
See [coat normals](./materials.md#coat-normals) for independent base and coat normal mapping.

Raw texture sources contain exactly `width * height * 4` RGBA values, with
rows ordered from top to bottom. `Uint8Array` and `Uint8ClampedArray` store
8-bit values; color slots decode RGB from sRGB by default. `Float32Array`
(and `Int32Array` with integer HDR values) defaults to linear color, including
values above 1. Set `texture.colorSpace` to `'srgb'` or `'linear'` to override
color decoding. Data slots (roughness, normal, coat weight, etc.) always read
channels directly, normalizing bytes to [0, 1]. These sources can share a material
texture array with Canvas images and other image sources on both backends.

Material arrays containing float/integer HDR sources use half-float storage (finite
range up to 65504, rounded to half-float precision) and twice the bytes per
pixel of an 8-bit array. Raw sources retain straight alpha and their original
RGB even at zero alpha; Canvas composition can discard transparent RGB and
round partially transparent colors. When the atlas budget requires resizing,
raw sources use nearest-neighbor downsampling; image sources use Canvas
resampling. Equal dimensions and opaque pixels allow exact byte/image
comparisons. Linear color samples interpolate in linear space, while sRGB color
samples interpolate before decoding; gradients can therefore differ even
when their endpoint colors agree. Half-float and 8-bit filtering also have
different precision.

`Geometry` and `Texture` expose `version` (initially `0`)
and `markUpdated(): this`. `Geometry` also has the read-only `topologyVersion`
(initially `0`) and `markVerticesUpdated(): this`, which advances only
`version`. See [scene updates](./updates.md) for when to call each.

### SceneVolume

On WebGPU, `scene.volumes` holds bounded media such as fog and smoke, separate
from `scene.meshes`. The list is empty by default. Edit values in place and
call `engine.update()`.

```ts
scene.volumes = [{
  bounds: {min: [-16, -5, -11.5], max: [10, 15, 9]},
  density: 0.01, color: [0.91, 0.87, 0.79], anisotropy: 0.25,
  noise: {size: [8, 1.5, 8], coverage: 0.6, warp: 0.5},
  edgeFade: 0.2
}];
engine.update();
```

| Field | Meaning |
| --- | --- |
| `bounds`, `shape` | Required local `min` and `max` with positive extent on each axis. Default `'box'`, or use `'ellipsoid'` inscribed in the bounds. |
| `transform` | Invertible affine local-to-world matrix. Default identity. |
| `density` | Required nonnegative extinction per world unit at the base height before noise and edge fading. |
| `color` | Linear scattering albedo in [0, 1]. Black absorbs all extinguished light. Default white. |
| `anisotropy` | Scattering direction in [−0.999, 0.999]. Positive values favor forward scattering. Default 0. |
| `heightFalloff`, `baseHeight` | Nonnegative exponential decay along world +Y. Default 0 (uniform). The base height defaults to the lowest world Y of the shape. |
| `edgeFade` | Fade inward from the boundary over a fraction of the radius or half-extent, 0–1. Default 0. Works without noise. |
| `noise.size` | Largest feature size per world axis. Three positive values required when using `noise`. Omit `noise` for a smooth medium. |
| `noise.octaves` | Detail layers, integer 1–6. Default 4. |
| `noise.coverage` | Approximate filled fraction, 0–1. Default 0.5. |
| `noise.softness` | Transition width, 0–1. Default 0.3. Zero gives a hard cutoff. |
| `noise.offset` | World-space sampling offset. Default `[0, 0, 0]`. |
| `noise.warp` | Nonnegative distortion strength in multiples of the feature size. Default 0. |

Overlapping media add extinction and scattering. Volumes do not fill the
inside of solids that use transmission or subsurface scattering; for a medium
inside a surface, use the material's [interior media](./materials.md#inputs).

Noise stays in world space when you move the boundary. Animate `noise.offset`
for drift; each edit restarts accumulation. Noise and edge fading lower the
average density. The first volume with `noise` or a positive `edgeFade` can
pause WebGPU to compile a shader. It also switches shadows through volumes to
stochastic sampling, which costs render time and adds noise. More octaves and
positive warp cost more. Very dense media with small, sparse features can lose
detail.

A scene currently supports up to eight volumes (`MAX_VOLUMES`). WebGL 2 ignores
volumes. See the [WebGPU fog example](../examples/volumes.html) and
[Three.js volume conversion](./threejs.md#volumes).

### ProceduralSky

Use the sky as an environment map, an explicit background, or the map of a
`GroundedSkyboxBackground`:

```ts
import { ProceduralSky, EnvironmentLight } from '@meimu/mutracer';

const sky = new ProceduralSky({ resolution: [2048, 1024], time: 15 });
scene.lights.push(new EnvironmentLight({ map: sky }));
// With no explicit scene.background, the environment is also the background.
sky.time = 9;
engine.update();
```

| Option / property | Default | Behavior |
| --- | --- | --- |
| `resolution` | `[2048, 1024]` | Positive integer equirectangular width and height; assign a new pair to resize |
| `time` | `15` | Local solar time in hours, from `0` to `24`, for an equinox at latitude 40° |

Time and resolution assignments follow the normal [scene update rules](./updates.md).
Use `EnvironmentLight.intensity` and `transform` for brightness and rotation.
With Three.js, pass the sky as the `environment` option to `THREESync` or
`fromTHREEScene`; the Three.js scene still supplies intensity and rotation.

WebGPU downloads and prepares the sky renderer on first use before sampling; loading failures report an engine error.
Higher resolutions use more memory and can exceed device limits. Frequent
time edits can be slower with WebGL 2. Dispose the engine when finished;
`ProceduralSky` needs no separate disposal.

This is a clear atmosphere without clouds, stars, moonlight or artificial
light. Very low resolutions can blur or miss the small sun disk. Use the sky
for environments and backgrounds, not material texture slots.

## Helpers

| Export | Description |
| --- | --- |
| `createPlaneGeometry`, `createCubeGeometry`, `createSphereGeometry`, `createCurvePlaneGeometry` | The default plane is 2×2 in XZ. The cube spans −0.5 to 0.5 and the unit sphere spans −1 to 1. |
| `generateVertexNormals`, `generateVertexTangents` | Attribute generation |
| `computeMeshesBoundingBox(meshes)` | World-space bounds |
| `loadRGBE(url)`, `parseRGBE(buffer)` | Radiance `.hdr` → float `Texture` |
| `THREESync` | Keeps a `THREE.Scene` in sync: `new THREESync(engine, {scene?, camera?, controls?, updateControls?})`; RenderLoop calls update; dispose when done; conversion hooks `convertMaterial` / `convertLight`; see [Three.js](./threejs.md#custom-conversion) |
| `THREEVolumeOverride` | Type for [`material.userData.mutracerVolume`](./threejs.md#volumes) in `@meimu/mutracer/three`. |
| `fromTHREECamera(camera, options?)` | Converts a Three.js camera; one-shot conversion; THREESync retains and updates cameras. Reads `focus` and the film height; `FromTHREECameraOptions` sets `fStop` (default `0`), `focusDistance` and `metersPerUnit` (default `1`) |
| `fromTHREEScene` | One-shot Three.js scene conversion with FromTHREESceneOptions conversion hooks; every call reruns hooks and creates fresh default objects |
| `FromTHREESceneOptions` | Optional `environment` overrides the Three.js environment with a MuTracer `Texture` or `ProceduralSky` (default undefined); optional `onMeshConverted(mesh, source, group, groupIndex)` callback; default: none |
| `VERSION` | Library version |

`@meimu/mutracer/oidn` exports weight constants (`OIDN_MODEL_FILENAMES`,
`OIDN_AUXILIARY_MODEL_FILENAMES`, `OIDN_WEIGHTS_PACKAGE`,
`OIDN_WEIGHTS_PACKAGE_VERSION`, `DEFAULT_OIDN_WEIGHTS_BASE_URL`,
`DEFAULT_OIDN_WEIGHTS_PACKAGE_BASE_URL`) and `resolveOIDNModelUrl` /
`resolveOIDNAuxiliaryModelUrls`. Configure packaged/custom OIDN networks,
execution engines, precision and GPU-sharing priority through `render.setDenoiser()`.
See [denoising](./denoising.md#custom-oidn-networks). The subpath also exports
`createOIDNFilter(engine, options?) → Promise<OIDNFilter>`. Use
`filter.denoise(input, {signal, priority}?) → Promise<void>` and `filter.dispose()` with
[caller-owned GPU buffers](./denoising.md#oidn-on-gpu-buffers).
The main entry exports
`OIDNPriority`, `OIDNEngine`, `OIDNPrecision`, `OIDNHDRTransfer`, `OIDNDynamicTileOptions`,
`OIDNDynamicTileSetting` and `OIDNAuxiliaryModelUrls` as types.

## GPU output and display passes

`render.getOutputTexture(kind)` borrows native HDR or the latest display image;
`render.getAovTexture('diffuseColor' | 'specularColor' | 'depth')` borrows raw
linear AOV textures at their own resolution after sampling; WebGL returns undefined.
`display.addPostProcess(pass, options?)` returns unregister and runs on every present/export.
Both are WebGPU-only. `options.outputSize` defaults to preserving input dimensions;
the final display texture and export can differ from the render size. Fixed renders
are cropped to their requested rectangle before export passes. HDR textures can
include extra pixels around a fixed render's requested image. See
[formats, lifecycle, EASU upscale and overlay examples](./post-processing.md).

Anisotropy direction options: `anisotropyMap` (default `undefined`) reads linear RG as a tangent direction and B as a multiplier for base specular strength. `specularAnisotropyRotation` (default `0`) rotates that direction counter-clockwise in radians; `coatAnisotropyRotation` (default `0`) rotates the coat relative to the geometry tangent. See [materials](./materials.md#anisotropy-directions) for frame and fallback conventions.

`specularAnisotropyModel` defaults to `'openpbr'`. Selecting `'gltf'` keeps `specularRoughness` as source perceptual roughness and `specularRoughnessAnisotropy` (or its compatibility name) as source strength. The renderer converts both after their texture factors and before coat roughening. See [source conversion](./threejs.md#anisotropy-source-conversion) for the equations and metadata precedence.

## MaterialGraph

`new MaterialGraph({nodes: [], terminal: {}})` creates an empty graph. Attach it as
`material.graph` (default `undefined`). Nodes have `id`, `category` (typed as the exported
`MaterialGraphCategory` union; other strings are accepted and reported), required output `type`, and optional `inputs`
(default empty). Connections use `{node, output?}`, with `output: 'out'` by default.
Separate nodes expose component outputs; `gltf_colorimage` exposes
`outcolor`/`outa` and uses node type `color4`.

`materialGraphCategories` is a readonly array of supported categories.
`describeMaterialGraphNode(category: string)` returns a readonly
`MaterialGraphNodeDefinition`, or `undefined` for an unknown category. Each
`MaterialGraphNodeSignature` has a node `type`, named `outputs`, and named
`inputs`, each a list of accepted `{type, default?}` options with the default
first. Inputs pick their types independently, so each node type usually has one
signature; inputs whose types must match (`dotproduct`) get one signature per
type. An absent `default` means implicit geometry or an unbound texture.

`MaterialGraphInput.type` defaults to the connected output's type. For a value,
it is the default overload if the value fits it, otherwise the only accepted type
the value fits: on a `color3` `multiply`, `in2: {value: 0.5}` selects scalar
multiplication. A value that fits several accepted types but not the default
(`[1, 2, 3]` for `convert.in`: `color3` or `vector3`) produces `input-type`;
specify `type`. Values accept numbers,
booleans, strings, readonly numeric arrays and loaded `Texture` objects.
Connections override values; omitted inputs use node defaults.

`MaterialGraphTerminalName` includes connectable OpenPBR names and compatibility
aliases. `MaterialGraphTerminal` is a readonly partial mapping to connections.
`materialGraphTerminals` maps each accepted name to its required `type` and
canonical `name`. Unknown categories or terminal names in JavaScript or imported
data produce diagnostics.

Edit with `setNode(node)`, `removeNode(id)`, `setInput(id, port, input?)`,
`setTerminal(connections)` and
`setTerminalInput(name: MaterialGraphTerminalName, connection?)`. Each returns the
graph and advances its readonly `revision` from zero, including no-ops.
`setNode` replaces an existing ID in place; new IDs append. `setInput` defaults to
removing the authored input and restoring its node default; an unknown node ID
throws. `setTerminal` replaces all connections. `setTerminalInput` changes one
canonical terminal, replacing any aliases; its default `undefined` connection
removes that terminal. Call `engine.update()` after edits. Node and terminal
snapshots cannot be edited in place.

`graph.validate(): MaterialGraphDiagnostic[]` synchronously checks the structure,
types and terminals of every node, including nodes the terminal does not reach,
which the engine ignores. An empty result does not guarantee engine acceptance:
material, backend and shader compilation failures appear after `engine.update()`
in `engine.getDiagnostics()?.materialGraphs`.

`graph.toJSON(options?)` returns `MaterialGraphJSON`: `{version: 1, nodes, terminal}`,
including unused nodes and authored input types, without `revision` or texture
data. Options default to `{}`; `textureId?: (texture: Texture) => string` defaults
to undefined and is required if any input contains a texture. Such values become
`{texture: id}`. `JSON.stringify(graph)` works without textures; with textures,
serialize `graph.toJSON({textureId})` instead.

`MaterialGraph.fromJSON(json: unknown, options?)` loads that object with revision
zero. Options default to `{}`; `resolveTexture?: (id: string) => Texture | undefined`
defaults to undefined and is required for texture references. Malformed data,
unknown versions, missing mappers and unresolved textures throw. Semantic errors
remain available through `validate()`. Loading performs no resource fetching.
`MaterialGraphSerializationOptions`, `MaterialGraphDeserializationOptions` and
`MaterialGraphJSONInput` describe the options and serialized inputs.

See [material graphs](./material-graphs.md) for usage, supported nodes,
terminal inputs, compilation/fallback behavior and limits.

`engine.waitForMaterialGraphs({signal?})` returns `Promise<MaterialGraphWaitResult>`.
The default options are empty; `signal` defaults to undefined. `outcome` is
`settled`, `superseded`, `aborted` or `unavailable`, and `state` is a detached
`MaterialGraphCompilationState` snapshot. It waits for the whole engine, not
per material; see [outcomes and fallback](./material-graphs.md#waiting-for-graphs).

`MaterialGraphCompilationState` fields:

| Field | Initial / default | Meaning |
| --- | --- | --- |
| `revision` | `0` | Engine-wide graph request counter, independent of an authored graph's `revision` |
| `installedRevision` | `0` | Most recent fully valid installed request; valid materials can install in a failed request without advancing this counter |
| `status` | `'idle'` | `'compiling'` includes debounce; `'ready'` and `'failed'` describe the latest request |
| `diagnostics` | `[]` | Located failures; `code` uses the exported `MaterialGraphDiagnosticCode` union |
| `topologyCount` | `0` | Distinct structures requiring graph evaluation; compatible texture-slot graphs are excluded |
| `compilation` | `undefined` | Last installed program's `sourceBytes`, `sourceGenerationTimeMs`, `moduleCreationTimeMs` and optional `totalTimeMs`; timings are milliseconds |

A diagnostic always has `code` and `message`; `materialId`, `node` and `port`
default to undefined when the failure cannot be located. Compilation measurements
may describe an older installed program while a newer request is pending or failed.
