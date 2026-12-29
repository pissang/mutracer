# Examples

```bash
npm install
npm run dev
```

Then open <http://localhost:3001/examples/>.

| Example | Shows |
| --- | --- |
| [`basic`](./basic.ts) | Minimal setup: `Engine`, `Render`, `Mesh`, `OpenPBRMaterial`, `RectLight`, `EnvironmentLight`, `THREESync`, `OrbitControls` and `RenderLoop`. |
| [`three`](./three.ts) | Building the scene in Three.js (`GLTFLoader`, `OrbitControls`, `MeshPhysicalMaterial`) and rendering it with `THREESync` / `RenderLoop`; rotation and a roughness slider for incremental material edits. |
| [`animation`](./animation.ts) | A procedural skinned cylinder, bone animation and a morph slider; pause animation to accumulate a clean image. |
| [`instancing`](./instancing.ts) | Native InstancedMesh with per-instance colors, shared geometry/materials and array notifications. |
| [`volumes`](./volumes.ts) | Shape fog with box and ellipsoid bounds, noise, height falloff and edge fading. |
| [`temporal-denoising`](./temporal-denoising.ts) | Render a moving sphere and collect delayed frames with `TemporalDenoiser`. |
| [`video`](./video.js) | Export an animated Three.js scene to MP4, cancel the export or play the result. |
| [`temporal-stress`](./temporal-stress.ts) | A deterministic noisy room for `TemporalDenoiser` at 1–3 spp: mirror, curved metals, glass, animated emitters and materials, moving props, a camera cut and a focus pull. `node tests/scripts/temporal-stress-capture.mjs OUT_DIR` renders frames in headless Chrome; [`temporal-stress.shot.mjs`](./temporal-stress.shot.mjs) renders the same shot with the [Node CLI](../cli/README.md). |
| [`advanced`](./advanced.ts) | Coat, transmission with dispersion, subsurface, fuzz and thin-film materials; a shadow catcher with a transparent background; `render.setDenoiser()`; a `samplingPattern` selector (Sobol, ZSobol, random); `render.converge()` and PNG export. |

For an interactive app with drag-and-drop glTF/HDR loading, a scene tree,
material, lighting and render controls, and [image and video export](../viewer/README.md#export), run the
[viewer](../viewer/README.md) with `npm run viewer`.

The examples import `@meimu/mutracer`, which the dev server aliases to `src/`. All
assets are procedural or generated: [`assets/chess.glb`](./assets/chess.glb)
comes from [`scripts/create-example-model.mjs`](../scripts/create-example-model.mjs)
(CC0) and the sky is built in [`shared/sky.ts`](./shared/sky.ts).

## Node example

[Stellar Tide](./stellar-tide/) simulates a branching domino chain with Rapier.
Render a movie with MuTracer or build an offline 3D replay with sound.
