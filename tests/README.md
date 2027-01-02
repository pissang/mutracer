# Tests

```bash
npm test                                          # full library suite
npm test -- tests/unit/geometry.test.ts             # one file
npm run test:related -- src/scene/Geometry.ts        # static import dependents
npm run test:watch -- tests/unit/geometry.test.ts    # keep the test runner open
npm run test:viewer:related -- viewer/src/engine/fetchWithProgress.ts
```

- `unit/`: scene primitives, geometry helpers, BVH construction, light and
  material packing, sampling, shader-cache keys, WGSL validity of generated
  shaders, renderer lifecycle and denoiser setup.
- `integration/`: bundled-library behavior and standalone assets.

Use focused checks during iteration and the full suites before committing
(see [required checks](../AGENTS.md#checks)). Related-test selection follows
static imports. It cannot discover dependencies read from disk or evaluated by
custom loaders, including the shader formatting fixtures; run
`npm test -- shaderSourceFormatting shaderFormattingBuild shaderIdentifiers`
when changing shader generation or its build transforms. Changes to test
configuration or shared build tooling require the full suite. A related run
with no matching tests fails so it cannot be mistaken for validation.

`npm run check:consumer-bundle` checks the existing `lib/` with Vite and esbuild, rejects undeclared runtime dependencies, and reports chunk and asset sizes; it also runs before publishing.

Tests run in Node without a GPU. They check behavior and contracts, not image
quality. Check GPU output separately by rendering the examples, or a fixed
scene with a fixed sample count, before and after a change (see
[`AGENTS.md`](../AGENTS.md#checks)).

`npm run dev` also serves [`gpu/jnlm.html`](./gpu/jnlm.html). Open
`http://localhost:3001/tests/gpu/jnlm.html` in a browser with a real WebGPU
adapter. It runs the actual WebGPU denoising passes on deterministic
fixtures, checking noise reduction, bright and dark texture contrast, normal
detail, and coverage edges. These tests are separate from the Node test suite.

[`gpu/progressiveRendering.html`](./gpu/progressiveRendering.html) measures ten
preview/final round trips after warming both targets. It counts WebGPU
`createTexture` / `createBuffer`, and records `presentedTarget` / `presentedComplete` per frame.
Preview resolution is held fixed during this probe; adaptive preview rebuilding
is checked separately. The reusable `measureProgressiveSwitches` helper can also
be run against each example's scene and camera. HDR equivalence requires a
separate fixed-resolution, fixed-spp `render.converge` / `render.readPixels('hdr')`
comparison against pixels captured before a refactor.

[`gpu/lightTree.html`](./gpu/lightTree.html) checks WebGPU selection frequencies
against hit MIS probabilities for near and far receivers, dark sources and
spotlight cones. It compares automatic selection with forced strategies on
both sides of the threshold while switching lights on and off.

Use small generated fixtures; do not commit models or images for tests.

Run `node tests/scripts/test-viewer-materialx.mjs` on a Metal or D3D12
WebGPU device with Sobol sampling and material queue support. The test
checks that a fixed graph edit compiles only `graphPass` and that depth,
ID and roughness follow the visible layer. It then warms the Web viewer
in headless Chrome, switches through every bundled MaterialX sample and
restores the first. It reports import, first-sample and completion times.
Each switch must dispatch the same graph pipeline for beauty and AOVs,
reuse the warmed pipelines and produce a fresh image. Restoring the
first material must reproduce its HDR pixels exactly.

With the Vite test server running, call
`await (await import('/tests/gpu/materialQueue.ts')).run()` in a fresh headless
Chrome page. The suite compares HDR pixels across crops, target switches,
metalness edits in fog, graph overrides of coat weight and normal, and removal
and restoration of a normal map. It checks 32 transparent layers in fog and
zero-length tangent fallback on anisotropic materials with and without a graph.
A ray resumed after a transparent hit must see the next surface at the same
distance. Returning from a smaller target must take one trace pass for one sample
and reuse both the trace and material pipelines. The glass test enables
denoising guides after a reference render. It checks pipeline reuse, unchanged
HDR and the reflected and transmitted contributions to albedo with and
without material sorting. Switching between stills and a temporal sequence
twice checks that the second switch reuses the prepared pipelines.

[`gpu/renderLoopEdits.html`](./gpu/renderLoopEdits.html) exposes
`renderLoopEditTests.run(backend, textureBinding)`. On a real GPU, every edit must
reach a finished image alone, in random sequences and during convergence. Unit tests
cover the same orderings with a fake GPU in `unit/editLiveness.test.ts`, which cannot
catch driver behavior or check pixels.

[`gpu/meshEdits.html`](./gpu/meshEdits.html) exposes
`meshEditTests.measure(backend, count, materials)` and
`meshEditTests.parity(backend)`. `measure` records `engine.update()`, preparation
stages and first-sample latency for visibility, add/remove and texture-reference
edits on a generated scene. `parity` renders each edit incrementally and in a fresh
engine and compares HDR pixels, ID AOVs and picks.

[`gpu/subsurfaceFurnace.html`](./gpu/subsurfaceFurnace.html) exposes
`captureSubsurfaceFurnace('webgpu')`.
It checks conservative and gray SSS spheres and a closed cube against independent
random-walk references.

[`gpu/backfaceCulling.html`](./gpu/backfaceCulling.html) puts
culled single-sided backfaces in front of a lit, shadowed quad in several
traversal orders and expects the HDR, guides and depth of the quad alone; it
sets `window.backfaceResult` with any failures.

[`gpu/analyticTransmission.html`](./gpu/analyticTransmission.html) exposes
`captureWindowLighting()` to check WebGPU HDR variance and transmitted color
under a small sphere light. Call `captureWindowLighting('environment')` for
a concentrated HDR sky.
An opaque wall behind the pane must block the light completely.

[`gpu/alphaContinuation.html`](./gpu/alphaContinuation.html)
reflects rays through zero-opacity and half-covered sheets. Walls behind a sheet
must block the environment and lights, a sheet must not use up the last bounce,
and a reflected half-covered emitter must match the same sheet seen directly.
Moving a sheet between a diffuse receiver and a light, up to the light itself,
must not change its light; it sets `window.alphaContinuationResult` with any
failures.

[`gpu/metalGuides.html`](./gpu/metalGuides.html) renders metal
spheres of several roughness values inside a one-color box and checks the
denoising guide albedo and normal against both
[metal guide rules](../docs/technical/metal-denoising-guides.md); it sets
`window.metalGuideResult` with any failures.

`node tests/scripts/test-transmission-guides.mjs` runs
[`gpu/transmissionGuides.html`](./gpu/transmissionGuides.html) on WebGPU. It checks fixed-sequence HDR equality with and without OIDN, reflected and transmitted guide weights at one sample per pixel,
dark metals behind glass, rough and scattering glass. It also checks direct lighting through two thin
panes with and without environment lighting. Tests cover lamps in front
of the panes, emissive meshes, tint, Fresnel attenuation, blockers and
bounce limits. Directional light tests cover partial transmission, UV
masks, smooth coatings, thin films and fallback to ordinary scattering
on rough and solid glass. The depth cases distinguish
a receiver or miss on the fifth bounce from an unfinished walk. The page
reports failures in `window.transmissionGuideResult`.

[`gpu/shaderSource.html`](./gpu/shaderSource.html) exposes
`shaderSourceTests.capture(layout, postProcess)` for before/after comparisons.
It uses four OpenPBR layer materials, four background configurations, Sobol
sampling with sequence offset 17 and 8 samples. Pass `true` for `postProcess`
to include bloom/JNLM output and 48×32 → 30×20 → 48×32 scratch reuse. Capture results include HDR pixels, denoised pixels,
depth queries and renderer compilation diagnostics. Compare each backend and
layout against its own baseline.

MNEE/SMS live in `src/research/mnee/` and never enter release artifacts.
Tests and research scripts import `registerMnee` and `mneeDiagnostics` from its `index.ts`, then call `registerMnee()` before creating renders.

`npm run test:editing-queries` compares direct and universal editing HDR output
for surface, alpha, medium, catcher, displacement, bevel, light and sampling
cases. It also compares their atlas filtering across wrap modes, image sizes,
RGBA8/half-float storage and UDIM boundaries. Set
`MUTRACER_EDITING_QUERY_BUILT=1` after `npm run build:lib` to check the packaged
shader generation; `MUTRACER_EDITING_QUERY_CASES` selects comma-separated path
cases while retaining the filtering comparison.

## Offline temporal detail

Use a hardware WebGPU adapter and headless Chrome. For offline strength 1,
call `temporal._setWindows({highFrequencyRetention: 'adaptive'})` before
`attach()` to retain high frequencies based on three frames. Use `'fixed'`
for the Gaussian comparison or omit the override for the regular result.
Both modes require a stabilization window. Adaptive retention delays output
by one additional frame.

Run the captures in order with a fresh output directory. The comparisons check
the protected short window, original and accumulated HDR, cuts, delayed output,
short shots, budget fallback and display codes against CPU references.

```bash
export F2_OUTPUT="$(mktemp -d)"
for variant in edges long fixed adaptive shortLong adaptiveShort oneLong adaptiveOne halfShort adaptiveHalf adaptiveBudget
do
  node tests/scripts/test-temporal-f2.mjs "$variant" || exit 1
done
node tests/scripts/compare-temporal-f2.mjs
node tests/scripts/compare-temporal-adaptive-f2.mjs
```

## Megakernel performance

`node tests/scripts/benchmark-megakernel.mjs --repeats 5 --output /tmp/megakernel.json`
runs fixed simple/spheres scenes in headless Chrome with a temporary profile.
Use `--scene simple` or `--scene spheres` for one scene. It warms three 64-sample
passes, then reports repeated time to 64 spp, per-sample GPU timestamp estimates,
scene settings, browser/adapter identity and an HDR checksum. GPU timestamps are
`null` when unavailable. Results are informational and never a timing gate.

Use the same browser/hardware and avoid competing GPU workloads for comparisons.
The CPU value-layout contract runs in `npm test`; changing it requires the
[layout review and GPU comparison](../docs/technical/megakernel-value-layouts.md).
