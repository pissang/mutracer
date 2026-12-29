# Third-party notices

MuTracer is released under the MIT License (see [`LICENSE`](./LICENSE)). It
includes or adapts the following third-party work. License texts are in
[`LICENSES/`](./LICENSES) unless noted otherwise.

## Web viewer modeling

The web viewer includes a WebAssembly build of
[Sculta 0.6.0](https://github.com/wrong-nebula/sculta/tree/b7079ac750f59270f8466f65af9dbf2e28db71de)
with a MuTracer vertex exporter. Copyright (c) 2026 wrong-nebula and Sculta contributors.
See the [MIT license](LICENSES/Sculta-MIT.txt) and
[licenses of the linked Rust crates](LICENSES/Sculta-dependencies.md).

## Node espresso machine demo

`cli/examples/crema.mjs` adapts [Crema by Yi Shen](https://github.com/pissang/mutracer-assets/tree/42297c0c75ecee1f3bbe3f3f9c93f6c633b75f49/sources/crema)
under [CC0 1.0 Universal](LICENSES/Classroom-CC0.txt).

## Browser animation export

The MP4 examples use [MP4Box.js 2.6.0](https://github.com/gpac/mp4box.js)
under the [BSD 3-Clause license](LICENSES/MP4Box-BSD-3-Clause.txt).

## Viewer video export

The web and native viewers bundle [Mediabunny 1.66.7](https://www.npmjs.com/package/mediabunny/v/1.66.7)
by Vanilagy under the [Mozilla Public License 2.0](LICENSES/Mediabunny-MPL-2.0.txt).
The [source package](https://registry.npmjs.org/mediabunny/-/mediabunny-1.66.7.tgz)
includes the original TypeScript files.

## gl-matrix numeric functions

The internal vector and matrix functions in `src/math/` are adapted from
[gl-matrix 3.4.4](https://github.com/toji/gl-matrix/tree/v3.4.4/src).

Copyright (c) 2015-2025 Brandon Jones and Colin MacKenzie IV. MIT License
([`LICENSES/GlMatrix-MIT.txt`](./LICENSES/GlMatrix-MIT.txt)).

## TinyBVH

The WebAssembly BVH builder (`src/tinybvh/`) wraps
[jbikker/tinybvh](https://github.com/jbikker/tinybvh) at commit
`c9be3103cc9693b456b0a0353927c11cac7d710f` (TinyBVH 1.9.1). The JavaScript binned SAH builder
(`src/renderer/binnedSahBvh.ts`) is ported from TinyBVH's reference builder
(`BVH::Build`) at commit `0e4584287823252cf83f0e9cd072848bec5f79c5`.

Copyright (c) 2024-2026 Jacco Bikker / Breda University of Applied Sciences.
MIT License. The license text is at
[`src/tinybvh/LICENSE`](./src/tinybvh/LICENSE) and is copied next to
`tinybvh.wasm` in published builds.

## Adobe OpenPBR BSDF

The opaque-dielectric energy lookup tables (`src/renderer/openPbrEnergyLut.ts`)
and parts of the energy-conserving rough diffuse, GGX spherical-cap VNDF
sampling, thin-film Airy interference and thin-wall implementations in the
OpenPBR shader chunks are adapted from
[adobe/openpbr-bsdf](https://github.com/adobe/openpbr-bsdf) at commit
`9edf806740d2140846d9bef76e4342fc458e2ef5`.

The F82 saturation, coat passage absorption, directional-energy partition,
base albedo, internal-reflection darkening, independent coat-frame layering
and coat/thin-film IOR resolution
helpers additionally adapt
`impl/openpbr_lobe_utils.h`, `impl/openpbr_coating_lobe.h`, and
`impl/openpbr_bsdf.h` at commit `c91aad1d1ce1693e803f039d7c92c2965c4eb013`.

The ideal-metal direction/average energy tables and multiple-scattering lobe
additionally adapt `impl/openpbr_microfacet_multiple_scattering_lobes.h`,
`impl/openpbr_microfacet_multiple_scattering_data.h`, and
`impl/data/openpbr_ideal_metal_{,avg_}energy_complement_data.h` at the same
`c91aad1d1ce1693e803f039d7c92c2965c4eb013` commit.

The ideal-dielectric reflection/transmission multiple-scattering lobe and
three additional tables adapt the same commit's
`impl/openpbr_microfacet_multiple_scattering_lobes.h`,
`impl/openpbr_microfacet_multiple_scattering_data.h`, and
`impl/data/openpbr_ideal_dielectric_{energy_complement,avg_energy_complement,reflection_ratio}_data.h`.
They are translated to WGSL/GLSL and appended to the shared row-normalized
texture; each average uses a repeated degenerate row to retain small u16
values. The reference hemisphere-ratio proposal shares the existing
transmission-lobe interval and direction random dimensions; the combined
response and PDF are evaluated together. This addition is restricted to
solid transmissive materials, preserves the renderer's exact null boundary,
and retains the reference's isotropic alpha and scale factors.

Copyright 2026 Adobe. Apache License 2.0
([`LICENSES/Apache-2.0.txt`](./LICENSES/Apache-2.0.txt)). Modified for WGSL and
GLSL; this repository re-quantized the Adobe energy lookup data to 8-bit
row-normalized values with 16-bit row minimum/maximum headers. Encoded rows
are stored as reversible differences from the preceding row, then Base64. The upstream
project has no NOTICE file.

## GLSL-PathTracer

The PCG random number generator in the `rand` shader chunks, and parts of the
original GLSL path tracing structure, are adapted from
[knightcrawler25/GLSL-PathTracer](https://github.com/knightcrawler25/GLSL-PathTracer).
The generator in that project credits Moroz Mykhailo
([Shadertoy wltcRS](https://www.shadertoy.com/view/wltcRS)).

Copyright (c) 2019 Asif Ali. MIT License
([`LICENSES/GLSL-PathTracer-MIT.txt`](./LICENSES/GLSL-PathTracer-MIT.txt)).

## ZetaRay

The histogram auto exposure pass (`src/renderer/WGPUAutoExposure.ts`) is
adapted from [alipbcs/ZetaRay](https://github.com/alipbcs/ZetaRay).

Copyright (c) 2023-2024 Ali Behnoudfar. MIT License
([`LICENSES/ZetaRay-MIT.txt`](./LICENSES/ZetaRay-MIT.txt)).


## KinoBloom

The bloom prefilter's median filter follows
[keijiro/KinoBloom](https://github.com/keijiro/KinoBloom).

Copyright (c) 2015-2017 Keijiro Takahashi. MIT License
([`LICENSES/KinoBloom-MIT.txt`](./LICENSES/KinoBloom-MIT.txt)).

## Intel Open Image Denoise weights

The `.tza` files in [`oidn/weights/`](./oidn/weights) are trained weights from
[Intel Open Image Denoise](https://github.com/OpenImageDenoise/oidn). The OIDN 2
weights are also distributed in `oidn-weights@2.3.0-1`. MuTracer includes the
standard, small and Native OIDN 3 Temporal models; see the
[weight sources](./oidn/weights/README.md).

Copyright Intel Corporation. Apache License 2.0
([`oidn/weights/LICENSE.txt`](./oidn/weights/LICENSE.txt)). Denoising runs
through the [`oidn-webgpu`](https://github.com/pissang/oidn-webgpu) package, which
carries its own license.

## pbrt-v4 ZSobol

The ZSobol digit permutation walk in `src/renderer/{wgsl,glsl}/chunks/sobol.*`,
its permutation table in `src/renderer/sampling.ts`, and the test reference
adapt `ZSobolSampler::GetSampleIndex` from
[pbrt-v4](https://github.com/mmp/pbrt-v4/blob/master/src/pbrt/samplers.h).
Copyright (c) 1998-2020 Matt Pharr, Wenzel Jakob, and Greg Humphreys.
Apache License 2.0 ([`LICENSES/Apache-2.0.txt`](./LICENSES/Apache-2.0.txt)).
Modified for 32-bit tiled WGSL and GLSL ES 3.00. The upstream project has no
NOTICE file. Owen scrambling follows Burley's 2020 paper.

## GitHub Octicons

The GitHub icon in `viewer/src/components/Toolbar.tsx` is adapted from
[`mark-github-16.svg`](https://github.com/primer/octicons/blob/main/icons/mark-github-16.svg)
in [GitHub Octicons](https://github.com/primer/octicons).

Copyright (c) 2026 GitHub Inc. MIT License
([`LICENSES/Octicons-MIT.txt`](./LICENSES/Octicons-MIT.txt)).

## ray-tracing-renderer

Parts of the original renderer are adapted from
[hoverinc/ray-tracing-renderer](https://github.com/hoverinc/ray-tracing-renderer),
npm version 0.10.15. Copyright (c) 2019 HOVER. MIT License
([`LICENSES/RayTracingRenderer-MIT.txt`](./LICENSES/RayTracingRenderer-MIT.txt)).

The adapted files under `src/renderer/` include:

- `TileRender.ts`, `envMapDistribution.ts`,
  `mergeMeshesToGeometry.ts`, `envMapCreation.ts`, `MaterialTable.ts`,
  `texturesFromMaterials.ts`, `materialTextures.ts`, `materialParams.ts`, `util.ts`, and parts of
  `WGPURenderingPipeline.ts` / `WebGLRenderingPipeline.ts`.
- `glsl/chunks/{intersect,envMap,rayTraceCore,materialBuffer,textureLinear,common,sampleShadowCatcher}.glsl.ts`,
  `glsl/rayTrace.frag.ts`, and `glsl/shadowCatcher.frag.ts`.
- WGSL ports: `wgsl/chunks/{intersect,envMap,materialBuffer,materialSurfaceTextures,sampleShadowCatcher}.wgsl.ts`
  and `wgsl/rayTrace.compute.ts`.

## Bundled dependencies

The standalone browser builds and the Node SDK and CLI bundle MIT-licensed
dependencies. The `lib/` ESM modules keep npm dependency imports.

- [webgpu-utils](https://github.com/greggman/webgpu-utils): Copyright (c) 2022
  Gregg Tavares.
  [`LICENSES/WebGPUUtils-MIT.txt`](./LICENSES/WebGPUUtils-MIT.txt).
- [@petamoriken/float16](https://github.com/petamoriken/float16) bundled in the Node SDK and CLI. Copyright (c) 2017-2025 Kenta Moriuchi.
  [MIT license](LICENSES/Float16-MIT.txt).
- [oidn-webgpu](https://github.com/pissang/oidn-webgpu): Copyright (c) 2024 pissang.
  [`LICENSES/OIDNWeb-MIT.txt`](./LICENSES/OIDNWeb-MIT.txt).

The optional TinyBVH wasm is inlined in the standalone build. Its copyright
and MIT license are described in the TinyBVH section above; the full text is
also included in [`LICENSES/TinyBVH-MIT.txt`](./LICENSES/TinyBVH-MIT.txt).
These license files are copied without modification from the installed
packages and the checked-in TinyBVH license.

## PBRT-v4 spectral data and Loop subdivision

The developer/viewer PBRT importer includes spectral tables derived from
[`mmp/pbrt-v4@b0bdf461ba5dd6504b70ebf0932acc0fe7aa744f`](https://github.com/mmp/pbrt-v4/tree/b0bdf461ba5dd6504b70ebf0932acc0fe7aa744f),
`src/pbrt/util/spectrum.cpp` and measured scattering coefficients from
`src/pbrt/media.cpp`, and Loop subdivision weights and limit projection
from `src/pbrt/util/loopsubdiv.cpp`, copyright (c) 1998-2020 Matt Pharr, Wenzel Jakob,
and Greg Humphreys. Licensed under Apache-2.0; the license is reproduced in
[`LICENSES/pbrt-v4-Apache-2.0.txt`](LICENSES/pbrt-v4-Apache-2.0.txt).

## AMD FidelityFX FSR 1

The optional Web and native EASU display upscale adapts the 32-bit EASU functions from
[FidelityFX FSR 1](https://github.com/GPUOpen-Effects/FidelityFX-FSR),
`ffx_fsr1.h` v1.20210629, copyright (c) 2021 Advanced Micro Devices, Inc.
Licensed under MIT; see [LICENSES/FidelityFX-FSR.txt](LICENSES/FidelityFX-FSR.txt).

## OpenUSD Hydra integration shells

`native/integrations/hydra/bridge.h`, `delegate.cpp` and `scene.cpp` adapt Hydra
plugin shells and instancer transform composition from OpenUSD v26.03,
`pxr/imaging/plugin/hdEmbree`, commit
`1818e14bae0036ac4bc7b4e60826b5797076a4fe`. Copyright 2016–2019 Pixar.
They replace Embree rendering with the MuTracer C SDK, queued scene snapshots,
identity mapping and CPU AOV resolve. Applicable license: Tomorrow Open Source
Technology License 1.0 (TOST), [full text](LICENSES/OpenUSD-TOST.txt) and
[upstream NOTICE](LICENSES/OpenUSD-NOTICE.txt).
Source: <https://github.com/PixarAnimationStudios/OpenUSD/tree/v26.03/pxr/imaging/plugin/hdEmbree>.
OpenUSD and its build dependencies are external requirements, not bundled here.

## oidn-webgpu-native Metal imports

Device import and timeline staging in `native/host/src/api/metal.rs` adapt
`src/gpu_capi/metal.rs` from [oidn-webgpu-native 0.2.0](https://crates.io/crates/oidn-webgpu-native/0.2.0).
Copyright (c) 2024 pissang. MIT License
([LICENSES/OIDNWebNative-MIT.txt](LICENSES/OIDNWebNative-MIT.txt)).
Modified for MuTracer renderer features, texture exports and batched timelines.

## MaterialX node operators

The shared browser/native material graph's node defaults, placement, normal-map, adjustment, compositing, ramp and noise
operators follow MaterialX 1.39.4's standard library definitions and implementations.
The MaterialX parser and Hydra delegate also include the official Standard Surface to OpenPBR translation:
https://github.com/AcademySoftwareFoundation/MaterialX/blob/v1.39.4/libraries/bxdf/translation/standard_surface_to_open_pbr.mtlx.
The parser's legacy normal-map and atan2 upgrades follow
https://github.com/AcademySoftwareFoundation/MaterialX/blob/v1.39.4/source/MaterialXCore/Version.cpp.
HSV adjustment follows the `NG_hsvadjust_color3/4` definitions in
https://github.com/AcademySoftwareFoundation/MaterialX/blob/v1.39.4/libraries/stdlib/stdlib_ng.mtlx.
Its HSV and noise operators derive from Sony Pictures Imageworks' Open Shading Language color operators (Copyright 2009–2010 Sony Pictures Imageworks
Inc., et al.). Source: https://github.com/AcademySoftwareFoundation/MaterialX/blob/v1.39.4/libraries/stdlib/genglsl/lib/mx_hsv.glsl.
Noise source: https://github.com/AcademySoftwareFoundation/MaterialX/blob/v1.39.4/libraries/stdlib/genglsl/lib/mx_noise.glsl.
See `LICENSES/MaterialX-Apache-2.0.txt` and `LICENSES/MaterialX-OSL-BSD-3-Clause.txt`.

## AgX references

MuTracer’s AgX is an independent implementation of the continuous
color transform. The contrast settings and numerical parameters follow
[Blender 5.2’s OpenColorIO configuration](https://github.com/blender/blender/blob/v5.2.0/release/datafiles/colormanagement/config.ocio)
and [Eary Chow’s AgX generation scripts](https://github.com/EaryChow/AgX_LUT_Gen/tree/8485072ffe81d67be10b87dd7e2dc2e73e1d9d3a),
building on [Troy Sobotka’s AgX](https://github.com/sobotka/SB2383-Configuration-Generation).
No upstream code, configuration files or lookup tables are included.
