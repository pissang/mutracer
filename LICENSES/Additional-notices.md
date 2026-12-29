# Additional third-party notices

These notices cover the Node and native packages, viewer, tools and examples.

## Node espresso machine demo

`cli/examples/crema.mjs` adapts [Crema by Yi Shen](https://github.com/pissang/mutracer-assets/tree/42297c0c75ecee1f3bbe3f3f9c93f6c633b75f49/sources/crema)
under [CC0 1.0 Universal](./Classroom-CC0.txt).

## Browser animation export

The MP4 examples bundle [MP4Box.js 2.6.0](https://github.com/gpac/mp4box.js)
under the [BSD 3-Clause license](./MP4Box-BSD-3-Clause.txt).

## Viewer video export

The web and native viewers bundle [Mediabunny 1.66.7](https://www.npmjs.com/package/mediabunny/v/1.66.7)
by Vanilagy under the [Mozilla Public License 2.0](./Mediabunny-MPL-2.0.txt).
The [source package](https://registry.npmjs.org/mediabunny/-/mediabunny-1.66.7.tgz)
includes the original TypeScript files.

## GitHub Octicons

The GitHub icon in `viewer/src/components/Toolbar.tsx` is adapted from
[`mark-github-16.svg`](https://github.com/primer/octicons/blob/main/icons/mark-github-16.svg)
in [GitHub Octicons](https://github.com/primer/octicons).

Copyright (c) 2026 GitHub Inc. MIT License
([`Octicons-MIT.txt`](./Octicons-MIT.txt)).

## PBRT-v4 spectral data and Loop subdivision

The developer/viewer PBRT importer includes spectral tables derived from
[`mmp/pbrt-v4@b0bdf461ba5dd6504b70ebf0932acc0fe7aa744f`](https://github.com/mmp/pbrt-v4/tree/b0bdf461ba5dd6504b70ebf0932acc0fe7aa744f),
`src/pbrt/util/spectrum.cpp` and measured scattering coefficients from
`src/pbrt/media.cpp`, and Loop subdivision weights and limit projection
from `src/pbrt/util/loopsubdiv.cpp`, copyright (c) 1998-2020 Matt Pharr, Wenzel Jakob,
and Greg Humphreys. Apache License 2.0 is reproduced in
[`pbrt-v4-Apache-2.0.txt`](./pbrt-v4-Apache-2.0.txt).

## OpenUSD Hydra integration shells

`native/integrations/hydra/bridge.h`, `delegate.cpp` and `scene.cpp` adapt Hydra
plugin shells and instancer transform composition from OpenUSD v26.03,
`pxr/imaging/plugin/hdEmbree`, commit
`1818e14bae0036ac4bc7b4e60826b5797076a4fe`. Copyright 2016–2019 Pixar.
MuTracer replaces [Embree rendering](https://github.com/PixarAnimationStudios/OpenUSD/tree/v26.03/pxr/imaging/plugin/hdEmbree)
with the MuTracer C SDK, queued scene snapshots, identity mapping and CPU AOV resolve.
See the [Tomorrow Open Source Technology License 1.0](./OpenUSD-TOST.txt) and
[upstream NOTICE](./OpenUSD-NOTICE.txt). OpenUSD is an external dependency.

## oidn-webgpu-native Metal imports

Device import and timeline staging in `native/host/src/api/metal.rs` adapt
`src/gpu_capi/metal.rs` from [oidn-webgpu-native 0.2.0](https://crates.io/crates/oidn-webgpu-native/0.2.0).
Copyright (c) 2024 pissang. MIT License
([OIDNWebNative-MIT.txt](./OIDNWebNative-MIT.txt)).
Modified for MuTracer renderer features, texture exports and batched timelines.

## Test utilities

Tests use [webgpu-utils](https://github.com/greggman/webgpu-utils).
Copyright (c) 2022 Gregg Tavares. [MIT license](./WebGPUUtils-MIT.txt).
