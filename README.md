<div align="center">

<img src="site/src/assets/mutracer-logo.png" alt="" width="72" />

# MuTracer

**A physically based path tracer for browsers and native applications.**

WebGPU · Metal · Vulkan · DirectX 12<br />
OpenPBR 1.1 materials · MaterialX node graphs · OIDN denoising

[![npm version](https://img.shields.io/npm/v/@meimu/mutracer)](https://www.npmjs.com/package/@meimu/mutracer)
[![MIT license](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)

**[Open the viewer](https://mutracer.meimu-studio.com/viewer/)** ·
[Native viewer and CLI](https://github.com/pissang/mutracer/releases) ·
[Website](https://mutracer.meimu-studio.com/) ·
[Docs](./docs) ·
[Examples](https://mutracer.meimu-studio.com/examples/) ·
[Changelog](./CHANGELOG.md)

<a href="https://mutracer.meimu-studio.com/"><img src="site/src/assets/kroken-background.webp" alt="Kroken interior scene path traced in MuTracer" width="100%" /></a>

<sub><a href="https://github.com/mmp/pbrt-v4-scenes#kroken">Kroken</a> by Angelo Ferretti, <a href="https://creativecommons.org/licenses/by-nd/2.0/">CC BY-ND 2.0</a> · rendered in MuTracer</sub>

</div>

## Quick start

```bash
npm install @meimu/mutracer three
```

For a lit Three.js scene, pass its camera and optional controls to `THREESync`.
It tracks changes to the scene as you edit it.

```ts
import { Engine, RenderLoop } from '@meimu/mutracer';
import { THREESync } from '@meimu/mutracer/three';

const engine = new Engine({ canvas });
const sync = new THREESync(engine, { scene, camera, controls });
const loop = new RenderLoop(engine, { sync, final: { denoiser: { type: 'oidn' } } });
loop.start();
```

See [Getting started](./docs/getting-started.md) for cameras, lighting and stills,
[Three.js](./docs/threejs.md) for glTF import and [Animation](./docs/animation.md)
for MP4 and PNG sequences.

To [render a local model](./cli/README.md#render-a-glb-in-node) with Node 22+ and a GPU, run
`npx @meimu/mutracer-node still model.glb -o image.png`.
For an [editable Three.js project](./cli/README.md#create-an-editable-project),
run `npx @meimu/mutracer-node init my-scene`. For a coding agent, see
[the MuTracer render skill](./cli/README.md#agent-skill).

## Platforms

| Runtime | Platforms | Get it |
| --- | --- | --- |
| Browser library | WebGPU | `npm install @meimu/mutracer` |
| [Node SDK and CLI](./cli/README.md) | Node 22+ on macOS 14+ arm64, Linux x64 (glibc, Vulkan) or Windows x64 | `npm install @meimu/mutracer-node` |
| [Native viewer](./native/webview-viewer/README.md) | macOS arm64 (Metal), Linux x64 (Vulkan), Windows x64 (DirectX 12) | [Native releases](https://github.com/pissang/mutracer/releases) |
| [Video CLI](./native/cli/README.md) | macOS, Linux, Windows, [GPU container](./native/cli/README.md#run-in-a-linux-gpu-container) | Native releases, `ghcr.io/pissang/mutracer-cli` |
| [Native SDK](./native/README.md) (Rust, C) | Metal, Vulkan, DirectX 12 | Native releases |

The experimental native SDK exposes `Engine`, `Render` and `Display` in Rust and C. See [API differences](./native/docs/engine.md#differences-from-the-browser-library)
and [platform support](./native/README.md#platforms).

## Highlights

- **Light transport.** Progressive unidirectional path tracing with next-event estimation and MIS over rect, disk, cylinder, sphere, IES spot, directional and HDR environment lights. Continuous-wavelength dispersion. [Caustics](./docs/caustics.md) on WebGPU and native GPUs.
- **Materials.** The [OpenPBR 1.1](./docs/materials.md) surface: F82 metals, anisotropic specular and coat, fuzz, thin film, dispersive transmission with volume scattering, subsurface scattering and displacement. Drive any input from [material graphs](./docs/material-graphs.md) or [MaterialX documents](./docs/materialx.md).
- **Large scenes.** Two-level BVH with binned-SAH BLASes built in parallel Workers (JavaScript or TinyBVH WebAssembly). Moving instances only refits the TLAS; new meshes upload only their geometry. See [performance](#performance).
- **Clean images.** Owen-scrambled Sobol or blue-noise ZSobol samples, variance-driven adaptive sampling, and albedo- and normal-guided [denoising](./docs/denoising.md) with Intel OIDN or JNLM.
- **Output.** Deterministic `converge()`, AgX, ACES and other tone mappers, bloom, thin-lens depth of field, shadow catchers, transparent backgrounds, AOVs, HDR output and PNG export.
- **Integration.** Incremental [Three.js sync](./docs/threejs.md), your own `GPUDevice`, OffscreenCanvas workers and display [post-processing passes](./docs/post-processing.md). The [native SDK](./native/README.md) brings the renderer to Rust and C apps.

## New in 0.5

- **Animation.** [Export MP4 or PNG frames](./docs/animation.md) from Three.js. Use [temporal denoising](./docs/temporal-denoising.md) to reduce flicker and [vector motion blur](./docs/temporal-denoising.md#vector-motion-blur) for camera and object motion.
- **Viewer.** Explore scenes in [Fly or Walk mode](./docs/viewer.md#camera-navigation), try [interactive sketches](./docs/sketches.md) or [export an animation](./viewer/README.md#animation).
- **Rendering.** Add [fog and smoke](./docs/api.md#scenevolume), enable [automatic exposure](./docs/api.md#automatic-exposure) or [render a region](./docs/progressive-rendering.md#render-a-region) of a larger image.
- **Native tools.** Render on a local GPU with the [desktop viewer](./native/webview-viewer/README.md), [Node SDK](./docs/animation.md#node) or [video CLI](./native/cli/README.md).

The browser library now requires WebGPU. See the [changelog](./CHANGELOG.md)
for changes that affect upgrades from 0.4.

## Gallery

Click a preview to path trace the scene in the browser.

### MuTracer Collection

<table>
  <tr>
    <td width="25%" valign="top">
      <a href="https://mutracer.meimu-studio.com/viewer/#model=porsche-992-gt3-r"><img src="https://raw.githubusercontent.com/pissang/mutracer-assets/main/assets/porsche-992-gt3-r/thumbnail.webp" alt="Porsche 992 GT3 R" width="200" /></a><br />
      Porsche 992 GT3 R<br />
      <sub><a href="https://sketchfab.com/3d-models/2024-porsche-992-gt3-r-b76c9b2ae2d548c3869426eac4ab8a19">Dave</a> · <a href="https://creativecommons.org/licenses/by/4.0/">CC BY 4.0</a></sub>
    </td>
    <td width="25%" valign="top">
      <a href="https://mutracer.meimu-studio.com/viewer/#model=aperture"><img src="https://raw.githubusercontent.com/pissang/mutracer-assets/main/sources/aperture/thumbnail.webp" alt="Aperture" width="200" /></a><br />
      Aperture<br />
      <sub><a href="https://github.com/pissang/mutracer-assets/tree/main/sources/aperture">Yi Shen</a> · <a href="https://creativecommons.org/publicdomain/zero/1.0/">CC0</a></sub>
    </td>
    <td width="25%" valign="top">
      <a href="https://mutracer.meimu-studio.com/viewer/#model=fluted-crystal"><img src="https://raw.githubusercontent.com/pissang/mutracer-assets/main/assets/fluted-crystal/thumbnail.webp" alt="Fluted Crystal" width="200" /></a><br />
      Fluted Crystal<br />
      <sub><a href="https://github.com/pissang/mutracer-assets">Yi Shen</a> · <a href="https://creativecommons.org/publicdomain/zero/1.0/">CC0</a></sub>
    </td>
    <td width="25%" valign="top">
      <a href="https://mutracer.meimu-studio.com/viewer/#model=bugatti-chiron"><img src="https://raw.githubusercontent.com/pissang/mutracer-assets/main/assets/bugatti-chiron/thumbnail.webp" alt="LEGO Technic Bugatti Chiron" width="200" /></a><br />
      LEGO Technic Bugatti Chiron<br />
      <sub><a href="https://sketchfab.com/3d-models/lego-technic-bugatti-chiron-c2a54e2e979a4905b859c1533b498221">VTX</a> · <a href="https://creativecommons.org/licenses/by-nc-sa/4.0/">CC BY-NC-SA 4.0</a></sub>
    </td>
  </tr>
</table>

### glTF Research Scenes

Most scenes come from [Benedikt Bitterli’s Rendering Resources](https://benedikt-bitterli.me/resources/).
Reference previews and glTF conversions are by [ErfanMo77](https://github.com/ErfanMo77/gltf-research-scenes).

<table>
  <tr>
    <td width="25%" valign="top">
      <a href="https://mutracer.meimu-studio.com/viewer/#model=research-breakfast-room"><img src="https://media.githubusercontent.com/media/ErfanMo77/gltf-research-scenes/ad46a7ecb3c8b0874d58aae93df69be5d51e960a/scenes/breakfast-room/breakfast_room_thumbnail.png" alt="Breakfast Room" width="200" /></a><br />
      Breakfast Room<br />
      <sub><a href="https://blendswap.com/blend/13363">Wig42</a> · <a href="https://github.com/ErfanMo77/gltf-research-scenes/blob/main/scenes/breakfast-room/source/LICENSE.txt">CC BY 3.0</a></sub>
    </td>
    <td width="25%" valign="top">
      <a href="https://mutracer.meimu-studio.com/viewer/#model=research-bathroom2"><img src="https://media.githubusercontent.com/media/ErfanMo77/gltf-research-scenes/ad46a7ecb3c8b0874d58aae93df69be5d51e960a/scenes/bathroom2/bathroom2_thumbnail.png" alt="Bathroom 2" width="200" /></a><br />
      Bathroom 2<br />
      <sub><a href="https://blendswap.com/blend/12584">nacimus</a> · <a href="https://github.com/ErfanMo77/gltf-research-scenes/blob/main/scenes/bathroom2/source/LICENSE.txt">CC BY 3.0</a></sub>
    </td>
    <td width="25%" valign="top">
      <a href="https://mutracer.meimu-studio.com/viewer/#model=research-classroom2"><img src="https://media.githubusercontent.com/media/ErfanMo77/gltf-research-scenes/ad46a7ecb3c8b0874d58aae93df69be5d51e960a/scenes/classroom2/classroom2_thumbnail.png" alt="Classroom 2" width="200" /></a><br />
      Classroom 2<br />
      <sub><a href="https://www.blender.org/download/demo-files/">Christophe Seux</a> · <a href="https://github.com/ErfanMo77/gltf-research-scenes/blob/main/scenes/classroom2/source/LICENSE.txt">CC0</a></sub>
    </td>
    <td width="25%" valign="top">
      <a href="https://mutracer.meimu-studio.com/viewer/#model=research-living-room"><img src="https://media.githubusercontent.com/media/ErfanMo77/gltf-research-scenes/ad46a7ecb3c8b0874d58aae93df69be5d51e960a/scenes/living-room/living_room_thumbnail.png" alt="Living Room" width="200" /></a><br />
      Living Room<br />
      <sub><a href="https://blendswap.com/blend/13552">Wig42</a> · <a href="https://github.com/ErfanMo77/gltf-research-scenes/blob/main/scenes/living-room/source/LICENSE.txt">CC BY 3.0</a></sub>
    </td>
  </tr>
  <tr>
    <td width="25%" valign="top">
      <a href="https://mutracer.meimu-studio.com/viewer/#model=research-house"><img src="https://media.githubusercontent.com/media/ErfanMo77/gltf-research-scenes/ad46a7ecb3c8b0874d58aae93df69be5d51e960a/scenes/house/house_thumbnail.png" alt="House" width="200" /></a><br />
      House<br />
      <sub><a href="https://blendswap.com/blend/12687">MrChimp2313</a> · <a href="https://github.com/ErfanMo77/gltf-research-scenes/blob/main/scenes/house/source/LICENSE.txt">CC0</a></sub>
    </td>
    <td width="25%" valign="top">
      <a href="https://mutracer.meimu-studio.com/viewer/#model=research-glass-of-water"><img src="https://media.githubusercontent.com/media/ErfanMo77/gltf-research-scenes/ad46a7ecb3c8b0874d58aae93df69be5d51e960a/scenes/glass-of-water/glass_of_water_thumbnail.png" alt="Glass of Water" width="200" /></a><br />
      Glass of Water<br />
      <sub><a href="https://benedikt-bitterli.me/resources/">aXel</a> · <a href="https://github.com/ErfanMo77/gltf-research-scenes/blob/main/scenes/glass-of-water/source/LICENSE.txt">CC0</a></sub>
    </td>
    <td width="25%" valign="top">
      <a href="https://mutracer.meimu-studio.com/viewer/#model=research-spaceship"><img src="https://media.githubusercontent.com/media/ErfanMo77/gltf-research-scenes/ad46a7ecb3c8b0874d58aae93df69be5d51e960a/scenes/spaceship/spaceship_thumbnail.png" alt="Spaceship" width="200" /></a><br />
      Spaceship<br />
      <sub><a href="https://blendswap.com/blend/13489">thecali</a> · <a href="https://github.com/ErfanMo77/gltf-research-scenes/blob/main/scenes/spaceship/source/LICENSE.txt">CC0</a></sub>
    </td>
    <td width="25%" valign="top">
      <a href="https://mutracer.meimu-studio.com/viewer/#model=research-veach-mis"><img src="https://media.githubusercontent.com/media/ErfanMo77/gltf-research-scenes/ad46a7ecb3c8b0874d58aae93df69be5d51e960a/scenes/veach-mis/veach_mis_thumbnail.png" alt="Veach MIS" width="200" /></a><br />
      Veach MIS<br />
      <sub><a href="https://graphics.stanford.edu/papers/veach_thesis/">Eric Veach (original) · Benedikt Bitterli (recreation)</a> · <a href="https://github.com/ErfanMo77/gltf-research-scenes/blob/main/scenes/veach-mis/source/LICENSE.txt">CC0</a></sub>
    </td>
  </tr>
</table>

## Performance

<a href="https://mutracer.meimu-studio.com/viewer/#model=bugatti-chiron"><img src="https://raw.githubusercontent.com/pissang/mutracer-assets/main/assets/bugatti-chiron/thumbnail.webp" alt="LEGO Technic Bugatti Chiron rendered in MuTracer" width="480" /></a>

The [LEGO Technic Bugatti Chiron](https://mutracer.meimu-studio.com/viewer/#model=bugatti-chiron)
(<a href="https://sketchfab.com/3d-models/lego-technic-bugatti-chiron-c2a54e2e979a4905b859c1533b498221">VTX</a>, CC-BY-NC-SA 4.0)
is a heavy scene that path traces interactively in the viewer:

| | Bugatti Chiron |
| --- | --- |
| Rendered triangles | 4.6 M (2.5 M unique, 341 geometries in 560 meshes) |
| Materials | 35 |
| Download | 12.8 MB `.glb` |
| BVH build, 1 thread | 1.7 s (built-in builder) / 1.0 s (TinyBVH WebAssembly) |
| BVH build, 4 workers (default) | 0.50 s (built-in builder) / 0.28 s (TinyBVH WebAssembly) |
| 1920 × 1080, 64 spp | 12.1 s path tracing, 12.4 s with OIDN denoising |

Measured on an Apple M4 Max: rendering in Chrome with WebGPU at the viewer's
default settings (6 bounces), BVH builds on CPU threads excluding worker startup.

## Packages

| Import | Contents |
| --- | --- |
| `@meimu/mutracer` | Engine, renders, display, scene classes, material graphs |
| `@meimu/mutracer/three` | `THREESync` and Three.js scene conversion; needs `three` (and `@types/three` for TypeScript) |
| `@meimu/mutracer/materialx` | `parseMaterialX` |
| `@meimu/mutracer/oidn` | OIDN weight helpers and `createOIDNFilter` |
| `@meimu/mutracer/temporal` | `TemporalDenoiser` for previews and offline animation |
| `@meimu/mutracer/video` | `renderVideo` for H.264 MP4 with Three.js, WebCodecs and `mp4box` |
| `@meimu/mutracer/video/frames` | `renderFrames` for PNG sequences with Three.js |

The package is ESM with TypeScript declarations. A UMD build with a `MuTracer`
global is at `dist/mutracer.umd.js`; deploy its `dist/assets/` alongside it. See
[loading and deployment](./docs/getting-started.md#loading-and-deployment).

**Browsers:** A browser with WebGPU support is required.
The first frame compiles large shaders, which can take several seconds.

## Documentation

| Guide | Contents |
| --- | --- |
| [Getting started](./docs/getting-started.md) | Scene model, render loop, lights, export, workers, your own `GPUDevice` |
| [Scene updates](./docs/updates.md) | Editing a rendering scene, animation, visibility, update costs |
| [API reference](./docs/api.md) | Engine, Display and Render options, methods and scene types |
| [Materials](./docs/materials.md) | OpenPBR inputs, textures, UDIM, alpha, bevel, displacement |
| [Material graphs](./docs/material-graphs.md) | Procedural and image node graphs on OpenPBR |
| [MaterialX](./docs/materialx.md) | Parsing `.mtlx` documents |
| [Three.js](./docs/threejs.md) | `THREESync`, supported materials and lights, `userData` keys |
| [Progressive rendering](./docs/progressive-rendering.md) | Independent renders, sample batching, fallbacks |
| [Caustics](./docs/caustics.md) | Light tracing and photon mapping on WebGPU and native GPUs |
| [Denoising](./docs/denoising.md) | JNLM and OIDN denoisers, OIDN weights hosting |
| [Animation](./docs/animation.md) | Three.js video export, presets, timing and cuts |
| [Temporal denoising](./docs/temporal-denoising.md) | OIDN 3 Temporal, custom filters, offline quality and memory costs |
| [Post-processing](./docs/post-processing.md) | Display passes, GPU output textures, upscaling |
| [Sampling](./docs/sampling.md) | Patterns, dimensions and progressive budgets |
| [BVH](./docs/bvh.md) | BVH builders, TinyBVH layouts, worker preparation |
| [Performance](./docs/performance.md) | Tuning checklist |
| [Viewer](./docs/viewer.md) | Using the online viewer, MaterialX import, shareable links |
| [Node projects](./cli/README.md#create-an-editable-project) | [Offline guides](./cli/README.md#offline-guides) for materials, lighting, camera moves, simulation and Sculta |
| [Sketches](./docs/sketches.md) | Scene modules for the viewers and `mutracer-node` |
| [`llms.txt`](./llms.txt) | Compact usage guide for coding agents |

Run the [examples](./examples) locally with `npm install` and `npm run dev`.

## Contributing

Pull requests are not accepted at the moment; please open an
[issue](https://github.com/pissang/mutracer/issues) instead. See
[CONTRIBUTING.md](./CONTRIBUTING.md) for development setup, required checks
and GPU validation.

## License

MuTracer is released under the [MIT License](./LICENSE). The Web SDK includes
third-party code and data under MIT, Apache-2.0 and BSD-3-Clause licenses.
See the [third-party notices](./THIRD_PARTY_NOTICES.md). The Web SDK and its
runtime dependencies contain no GPL or other copyleft code. Gallery models
keep their own licenses, linked under each image.
