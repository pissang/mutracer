# Third-party notices

MuTracer is released under the [MIT License](./LICENSE). These notices cover
the Web SDK and shared renderer. License texts are in [LICENSES/](./LICENSES)
unless noted otherwise. The Web SDK provides the [Apache License 2.0](./oidn/weights/LICENSE.txt)
with the OIDN weights. Other distributions include it at `LICENSES/Apache-2.0.txt`.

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
MIT License. The Web SDK includes the license beside the WebAssembly
module at `lib/tinybvh/LICENSE`. The source and native distributions
include it at `LICENSES/TinyBVH-MIT.txt`.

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

Copyright 2026 Adobe. Apache License 2.0. MuTracer translated the shader
code to WGSL and re-quantized the energy tables using row-normalized
8-bit values and 16-bit row bounds. The upstream project has no NOTICE file.

## GLSL-PathTracer

The PCG random number generator in the `rand` shader chunks, and parts of the
original GLSL path tracing structure, are adapted from
[knightcrawler25/GLSL-PathTracer](https://github.com/knightcrawler25/GLSL-PathTracer).
The generator in that project credits Moroz Mykhailo
([Shadertoy wltcRS](https://www.shadertoy.com/view/wltcRS)).

Copyright (c) 2019 Asif Ali. MIT License
([`LICENSES/GLSL-PathTracer-MIT.txt`](./LICENSES/GLSL-PathTracer-MIT.txt)).

## KinoBloom

The bloom prefilter's median filter follows
[keijiro/KinoBloom](https://github.com/keijiro/KinoBloom).

Copyright (c) 2015-2017 Keijiro Takahashi. MIT License
([`LICENSES/KinoBloom-MIT.txt`](./LICENSES/KinoBloom-MIT.txt)).

## Intel Open Image Denoise weights

The Web SDK bundles the standard and small models from
[Intel Open Image Denoise](https://github.com/OpenImageDenoise/oidn).
Copyright Intel Corporation. [Apache License 2.0](./oidn/weights/LICENSE.txt).
See the [weight sources](./oidn/weights/README.md).

## pbrt-v4 ZSobol

The ZSobol shader and the permutation table in `src/renderer/sampling.ts`
adapt `ZSobolSampler::GetSampleIndex` from
[pbrt-v4](https://github.com/mmp/pbrt-v4/blob/master/src/pbrt/samplers.h).
Copyright (c) 1998-2020 Matt Pharr, Wenzel Jakob, and Greg Humphreys.
Apache License 2.0. Modified for 32-bit tiled WGSL. The upstream project has no
NOTICE file. Owen scrambling follows Burley's 2020 paper.

## ray-tracing-renderer

Parts of the original renderer are adapted from
[hoverinc/ray-tracing-renderer](https://github.com/hoverinc/ray-tracing-renderer),
npm version 0.10.15. Copyright (c) 2019 HOVER. MIT License
([`LICENSES/RayTracingRenderer-MIT.txt`](./LICENSES/RayTracingRenderer-MIT.txt)).

The adaptations cover the rendering pipeline, geometry and material
conversion, environment lighting, intersection and shadow catcher shaders.

## Bundled dependencies

The standalone browser build, Node SDK and CLI bundle these MIT-licensed
dependencies. The Web SDK’s ESM modules import `oidn-webgpu` from npm,
which in turn depends on `@petamoriken/float16`.

- [oidn-webgpu](https://github.com/pissang/oidn-webgpu), Copyright (c) 2024 pissang.
  [MIT license](./LICENSES/OIDNWeb-MIT.txt).
- [@petamoriken/float16](https://github.com/petamoriken/float16), Copyright (c) 2017-2025 Kenta Moriuchi.
  [MIT license](./LICENSES/Float16-MIT.txt).

## AMD FidelityFX FSR 1

The optional Web and native EASU display upscale adapts the 32-bit EASU functions from
[FidelityFX FSR 1](https://github.com/GPUOpen-Effects/FidelityFX-FSR),
`ffx_fsr1.h` v1.20210629, copyright (c) 2021 Advanced Micro Devices, Inc.
[MIT license](./LICENSES/FidelityFX-FSR.txt).

## MaterialX node operators

MuTracer adapts [MaterialX 1.39.4](https://github.com/AcademySoftwareFoundation/MaterialX/tree/v1.39.4)
node definitions and operators under the Apache License 2.0. These include
the [Standard Surface to OpenPBR translation](https://github.com/AcademySoftwareFoundation/MaterialX/blob/v1.39.4/libraries/bxdf/translation/standard_surface_to_open_pbr.mtlx),
[legacy normal-map and atan2 upgrades](https://github.com/AcademySoftwareFoundation/MaterialX/blob/v1.39.4/source/MaterialXCore/Version.cpp)
and [HSV adjustment](https://github.com/AcademySoftwareFoundation/MaterialX/blob/v1.39.4/libraries/stdlib/stdlib_ng.mtlx).

The [HSV](https://github.com/AcademySoftwareFoundation/MaterialX/blob/v1.39.4/libraries/stdlib/genglsl/lib/mx_hsv.glsl)
and [noise](https://github.com/AcademySoftwareFoundation/MaterialX/blob/v1.39.4/libraries/stdlib/genglsl/lib/mx_noise.glsl)
operators derive from Open Shading Language. Copyright (c) 2009–2010 Sony
Pictures Imageworks Inc., et al. [BSD 3-Clause license](./LICENSES/MaterialX-OSL-BSD-3-Clause.txt).

## AgX references

MuTracer’s AgX is an independent implementation of the continuous
color transform. The contrast settings and numerical parameters follow
[Blender 5.2’s OpenColorIO configuration](https://github.com/blender/blender/blob/v5.2.0/release/datafiles/colormanagement/config.ocio)
and [Eary Chow’s AgX generation scripts](https://github.com/EaryChow/AgX_LUT_Gen/tree/8485072ffe81d67be10b87dd7e2dc2e73e1d9d3a),
building on [Troy Sobotka’s AgX](https://github.com/sobotka/SB2383-Configuration-Generation).
No upstream code, configuration files or lookup tables are included.
