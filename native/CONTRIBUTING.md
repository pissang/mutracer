# Native contributor guide

This guide covers building, validating and maintaining the native SDK and viewer.
Per-call and per-field API details belong on the declarations (C headers and
Rust doc comments); workflows, behavior across calls, costs and limits belong in
[README.md](README.md) and [docs/](docs). License notices are separate for the
[native library](THIRD_PARTY_NOTICES.md) and the
[viewer](THIRD_PARTY_NOTICES.md#native-webview-viewer).

## Layout

- `src/`: TypeScript AOT entry points, runtime adapters and shader generators.
- `host/src/`: Rust library; `host/diagnostics/`: CI probe executables and
  shaders.
- `include/`: public C headers; `schemas/`: frozen wire-property IDs and error
  codes.
- `docs/`: user guides and the scene format reference.
- `scripts/`: compiler lowering, contract generators, CI and viewer packaging.
- `examples/`: C consumers and validation hosts; `tests/`: AOT fixtures and the
  C module test harness.
- `validation/`: render and contract checks and browser reference tools;
  `validation/compiler/` holds whole-browser-API and async compilation probes.
- `webview-viewer/`: default standalone app; `toolchain/`: pinned compiler; `LICENSES/`:
  license texts.

## Setup

```bash
npm ci
npm ci --prefix native/toolchain --include=optional
export MUTRACER_SCRIPTC="$(node native/toolchain/compiler.mjs)"
export MUTRACER_NATIVE_OUTPUT=/absolute/evidence/directory
```

- Use Rust with locked dependencies and a C++20 compiler. Install scriptc
  0.4.4 on every platform with the toolchain command above. Rerun it after
  switching compiler versions. The resolver restores executable permissions
  on macOS and Linux.
- Keep `MUTRACER_NATIVE_OUTPUT` outside the checkout.
- For direct Cargo builds, run `npm run fetch:tinybvh` to
  [prepare the headers](../src/tinybvh/CONTRIBUTING.md#preparing-headers) and
  set `MUTRACER_AOT_ARCHIVE` to the built archive.
- **Use separate `CARGO_TARGET_DIR` values for the `host` and `viewer`
  manifests.** Their different wgpu feature graphs can otherwise overwrite the
  host's unhashed multi-crate-type rlib and produce incompatible wgpu crates.
- Run rustfmt before committing Rust.

### Windows

Windows builds use the x64 MSVC Developer environment, Windows SDK, Rust's
`stable-x86_64-pc-windows-msvc` toolchain and Zig 0.15.2 for scriptc's archiver.
C/C++ consumers compile with `/MD`; no MinGW CRT or GCC C++ runtime is linked.

The existing Vulkan validation host borrows MuTracer-owned images on the exact
queue negotiated during device creation. Foreign `VkImage`/timeline-semaphore
and D3D12 shared-resource/fence output are not accepted by the current wgpu HAL;
do not add a handle-taking API that returns success without ownership and fence
validation. Record a design and use `MT_ERROR_UNAVAILABLE` until the dedicated
HAL ownership layer and debug-layer tests are available.
SDK packaging converts rustc's `/DEFAULTLIB:msvcrt` and `/DEFAULTLIB:oldnames`
directives to relocatable library names for both direct C and CMake consumers.
Other default-library directives, including static or debug CRT variants, are
rejected; do not package a `/MT` build as the `/MD` SDK.

Set `WGPU_BACKEND=dx12` or `WGPU_BACKEND=vulkan` to select the native graphics
API for SDK-created devices, adapter probes and GPU tests. Without that variable,
wgpu chooses its usual default. Explicit platform device imports still use their
declared API. Confirm the backend in the adapter probe before comparing runs.

For D3D12 scene kernels, set `WGPU_DX12_COMPILER=dxc` before enumerating
adapters or creating the engine. The tested Windows C hosts exceed FXC's
instruction limits. Keep the SDK's `dxcompiler.dll` and `dxil.dll` beside the
executable, together with the other packaged runtime DLLs. This is a process
environment setting; the SDK does not change the system compiler configuration.

The Windows bridge handles GNU-compatible imports from scriptc runtime objects.
`windows-msvc-archive.mjs` edits only MuTracer's generated COFF archives: it
maps constructor sections to `.CRT$XCU`, uses MSVC's stack probe, and prefixes
runtime compatibility imports to avoid collisions with the independently linked
OIDN core. An appended, MSVC-compiled `windows-msvc-compat.c` object implements
those imports with UCRT and Win32. The installed runtime pack remains unchanged.

### Linux

Linux builds need a C++20 compiler, patchelf for the shared SDK, and the X11/Wayland
development libraries installed by the CI workflow. GPU package checks also
need `xvfb-run`.

### Optional DLSS viewer

The Windows viewer's `dlss-rr` Cargo feature compiles an application adapter over
the native SDK's public `CustomDenoiser` and `TemporalGpu` APIs. Default builds
do not load NGX or require NVIDIA files. Use SDK/runtime 310.9.16 from the
[official DLSS repository](https://github.com/NVIDIA/DLSS); headers, loader and
runtime must belong to the same SDK version. NVIDIA's SDK license applies to
the optional binary components separately from MuTracer's MIT source.

In the x64 MSVC developer environment, set the ordinary native build variables
above, then run:

```powershell
$env:MUTRACER_DLSS_SDK = 'C:/SDK/DLSS'
$env:MUTRACER_DLSS_RUNTIME = 'C:/SDK/DLSS/lib/Windows_x86_64/rel'
$env:MUTRACER_VULKAN_INCLUDE = 'C:/VulkanSDK/Include'
$env:MUTRACER_NATIVE_OUTPUT = 'C:/build/mutracer-dlss'
node native/scripts/dlss-build.mjs
```

`MUTRACER_NGX_LIBRARY` optionally overrides the default
`lib/Windows_x86_64/x64/nvsdk_ngx_s.lib` loader path. The script builds a separate
MSVC shim DLL, the feature-enabled viewer and the local app directory, including
the NVIDIA runtime and its license. It does not download SDK files. The regular
viewer packaging command does not create DLSS packages.

The build checks the pinned loader/runtime SHA-256 values and writes
`dlss-build.json` with binary and adapter-source hashes.

Use the optional package on an NVIDIA Vulkan device and follow the
[DLSS and platform checks](webview-viewer/CONTRIBUTING.md#manual-platform-validation). Set `MUTRACER_DLSS_LOG=1` for
verbose NGX diagnostics. This check does not establish glass or animation quality;
inspect fixed-sample images separately.

## Commands

| Command | GPU | Checks |
| --- | --- | --- |
| `npm run native:ci` | No | Rust CPU suites, C picking consumer, AOT module/storage contracts and `native:scene:static` |
| `npm run native:ci:gpu` | Yes, with ray queries | `native:ci` plus GPU tests and packaged-app checks; run before a native release |
| `npm run native:ci:hosts` | Yes, with ray queries | `native:ci:gpu` plus the C hosts at 8 samples |
| `npm run native:scene` | Yes | Builds the AOT archive and library; verifies preparation and rendering on 33 fixtures |
| `npm run native:scene:static` | No | The same build with descriptor, packet, resource and WGSL contracts, without rendering |
| `npm run native:context`, `native:jobs`, `native:camera`, `native:settings`, `native:engine` | Yes | One C host each: retained scenes, polling and cancellation, camera updates, render settings, engine API |
| `npm run native:edit-cost -- --scales S,M,L,LI` | Yes | Measures scene edit latency and shader cache reuse on Software and HWRT; run `native:scene:static` first; performance evidence only, outside CI |
| `node native/validation/scene-api-render.mjs` | Yes | C ABI, selected adapter, scene handles, exact AOV readback and custom-filter snapshots |
| `node native/validation/metal-render.mjs` | Yes, Metal | Objective-C host: GPU color/depth/display, timelines, cancellation, resize and backpressure on Software/HWRT; `--shared` checks a shared queue, `--bench` measures readback/export and `--gpu-timing` records optional kernel timestamps |
| `node native/validation/vulkan-render.mjs` | Yes | C Vulkan device negotiation/import, queue/image leases, host copies, post-processing and retirement, on Software and HWRT |
| `npm run native:modules:verify`, `native:storage:verify` | No | AOT module and storage contracts |
| `node native/validation/matrix-verify.mjs`, `vector-verify.mjs` | No | Precision checks |
| `npm run native:viewer:build` | No | Full AOT graph and platform app |
| `npm run native:viewer:package` | No | Archives the app, extracts it elsewhere and checks embedded UI and denoising weights |
| `npm run native:viewer:package -- --gpu` | Yes | Also checks rendering, denoising and real-window startup |
| `npm run native:sdk:package` | No | Packages the SDK and checks C/CMake shared and static linking after relocation |
| `npm run native:check` | No | Compiler capability probe; reports the incomplete browser API port and exits with status 1 |

- The host commands build on `native:scene`, and `native:engine` chains the
  other four. Each rebuilds and rerenders its whole chain; prefer the focused
  checks below during local iteration.
- Before final native review, run the root typechecks, library and viewer tests,
  `npm run build` and the applicable native CI gate below. `native:ci` already
  runs both Rust CPU suites, `native:modules:verify` and `native:storage:verify`;
  do not repeat those separately on unchanged inputs. Compilation does not
  validate GPU output.

### Iteration

With the pinned compiler, native CI, scene and viewer builds reuse successful
AOT archives and coverage reports in `.cache/native-aot/`. Module and storage
checks reuse compilation but still run their C and JavaScript comparisons.
Each entry tracks its imported sources and declarations. Changing a shared
dependency invalidates the entries that use it. Changes to the compiler,
lowering passes, TypeScript configuration or dependency locks invalidate all
entries. Set `MUTRACER_AOT_CACHE` to a trusted cache directory or `0` to bypass
reads and writes, for example after local edits to external tools.

On GitHub-hosted runners, the Cargo cache includes the host input timestamps.
Only identical sources, headers, fixtures, weights, AOT archive and build
environment qualify for timestamp restoration. Cargo still checks freshness
and all test suites run. Local builds leave checkout timestamps alone.

By default `native:ci` writes reports to a fresh temporary directory and keeps
the render-core archive and Cargo targets in `.cache/native-ci/`. Set
`MUTRACER_NATIVE_OUTPUT` to keep all three together and reuse the directory
across runs. `CARGO_TARGET_DIR` overrides the host target. Both default caches
can be deleted between builds to reclaim space.

For explicit reuse, `native:viewer:build` accepts `MUTRACER_AOT_PREBUILT`
pointing to `render-core.lib.a` (`render-core.lib` on Windows) and
`MUTRACER_WEBVIEW_PREBUILT` pointing to the run's `viewer-ui/ui` directory.
Each override skips freshness checks for that input. Unset it when its
sources or toolchain change.

With `MUTRACER_AOT_ARCHIVE` set to a current built archive and separate persistent
host/viewer Cargo targets, run the affected Rust tests directly:

```sh
cargo test --locked --manifest-path native/host/Cargo.toml --lib TEST_FILTER
cargo test --locked --manifest-path native/webview-viewer/Cargo.toml TEST_FILTER
```

Set `CARGO_TARGET_DIR` to the appropriate target before each command. Reuse it
across edits instead of creating a fresh target for each check. A changed AOT
input requires rebuilding the archive before testing its consumers. For a
compile-only check use `cargo check`; a subsequent `cargo test` already checks
compilation, so running both on unchanged inputs is unnecessary.

Run an affected GPU test directly with `-- --ignored --nocapture` while iterating
on rendering. Keep GPU work sequential. Run the applicable full `native:ci`,
`native:ci:gpu` or `native:ci:hosts` gate for the completed change; repeat it after
changes to inputs it validates, rather than after every intermediate edit.
Filtered Rust tests do not replace the final AOT, C consumer or GPU validation.

### Focused regression runs

Run `node native/scripts/generate-cli-materialx-fixtures.mjs --check` after
changing the browser MaterialX compiler or viewer MaterialX assets. Run the
same command without `--check` to regenerate the native CLI IR fixtures.

Run `npm run test:parity` for browser WebGPU and native display images,
execution traces and schedule events. Set `MUTRACER_PARITY_OUTPUT` outside the
checkout and `MUTRACER_OIDN_DISPLAY_INPUT` to the frozen HDR/guide directory to
include the frozen highlight comparison; without it, the command explicitly
reports that item as skipped. The command builds the native archive; it accepts
the ordinary host `CARGO_TARGET_DIR` for reuse.

Use `node native/scripts/ci.mjs --only host-tests --gpu-tests 'display|jnlm'
--batch-gpu-tests` with an existing `MUTRACER_AOT_ARCHIVE` and host
`CARGO_TARGET_DIR` during iteration. `--only` and `--skip` select comma-separated
step names; `--gpu-tests` selects ignored host tests by regular expression.
Batch mode shares a process and is intended for focused tests. Subset reports
always leave `validated` false. Run the complete gate once at final review.

`node tests/scripts/reference-capture.mjs capture COMMIT` caches fixed inputs and
browser/native outputs by commit; `compare COMMIT` captures the current checkout
and reports byte and float differences. Comparisons skip WebGL outputs in older
reference archives. Set `MUTRACER_REFERENCE_CACHE` outside the
checkout and `MUTRACER_OIDN_DISPLAY_INPUT` to the frozen HDR/guide directory.
`node tests/scripts/reference-performance.mjs COMMIT` measures active CPU frames and
live JS heap after forced GC. It expands from one to three rounds when active
CPU frame time increases by both more than 3% and more than 0.05 ms/frame, or
when live JS heap increases by more than 3%. Submillisecond CPU frame times are
sensitive to timer precision, so a relative threshold alone can report false
regressions.

### Environment variables

| Variable | Purpose |
| --- | --- |
| `MUTRACER_SCRIPTC` | scriptc executable matching the version in [Setup](#setup) |
| `MUTRACER_NATIVE_OUTPUT` | Output and evidence directory |
| `MUTRACER_AOT_ARCHIVE` | Archive for direct Cargo builds |
| `MUTRACER_NATIVE_SAMPLES` | Fixture sample count; byte comparisons across stages need the same count and seed |
| `MT_LOOP_ITERATIONS`, `MT_LOOP_BATCHED`, `MT_LOOP_L0`, `MT_LOOP_REAL_CAP` | [HWRT loop test](#metal-hwrt-sample-miss) |
| `MUTRACER_TEST_CAPTURE` | Saves mismatching AOVs, scene descriptors and render settings |
| `MUTRACER_TEST_ADAPTER` | Explicit adapter index for `scene-api-render.mjs` and Rust AOV GPU tests; enumerate with the `adapter-validation` host example |
| `MUTRACER_VULKAN_INCLUDE` | Vulkan SDK include directory for `vulkan-render.mjs`; otherwise uses `VULKAN_SDK/Include` |
| `MUTRACER_OIDN_LIBRARY` | Optional external OIDN for Rust SDK tests |
| `MUTRACER_TEST_OIDN_CUDA`, `_HIP`, `_NO_GPU` | [OIDN backend requirements](#oidn) |
| `MUTRACER_KERNEL_FIXTURES` | [Native kernel](#shared-source-and-typed-resources) byte comparisons |
| `MUTRACER_NATIVE_PROFILE=1` | [Preparation profile](#performance) on stderr |
| `MUTRACER_NATIVE_GPU_TIMESTAMPS=1` | [Per-frame GPU timings and CPU waits](#cli-frame-timings) in CLI video exports |
| `MUTRACER_GLTF_EVIDENCE` | glTF material fixture and native values for `validation/gltf-material-reference.mjs` |
| `MUTRACER_ANIMATION_EVIDENCE` | Animation test fixtures, poses, images and report |
| `MUTRACER_TEST_VULKAN_LIBRARY` | Optional Vulkan driver/loader library for the interop GPU test |
| `MUTRACER_NATIVE_GUI_SMOKE=1` | Same as `native:viewer:package -- --gpu` |

## CI and releases

`native:ci` validates CPU behavior and static shader contracts without creating
a GPU device. Rust's default suites ignore device-dependent tests; the CPU suite
still parses, validates and emits SPIR-V/HLSL with Naga for the generated
software and hardware WGSL. Reports mark GPU rendering and windows as
**not validated**. Finding a software adapter cannot turn CPU checks into a
rendering gate.

`native:ci:gpu` adds the ignored host GPU tests, shared viewer scene comparisons, all 33
rendered fixtures, ray-query execution, the `webview-viewer/examples/surface.rs` window,
HDR negotiation and lifecycle smoke, and the packaged render/AOV and
window-startup checks. Software or unknown adapters and missing ray-query
support are errors. GitHub-hosted CI does not run it.

- Each ignored host test runs in its own process. Failed tests are listed when
  the ignored tests finish; the remaining GPU steps still run, and CI fails at
  the end.
- `frozen_offline_replay` and `render_offline_sequence` replay captured inputs.
  CI skips them unless their `MUTRACER_TEMPORAL_*` input and output variables
  are set, and lists them under `manual` in `host-gpu-tests/summary.json`.
- On hardware Metal, the known image mismatches in
  `hardware_renders_match_fresh_l0_contexts`,
  `hardware_shared_scene_renders_match_fresh_l0_contexts` and
  `hardware_loop_against_fresh_l0_contexts` are reported without stopping CI
  and leave `gpu.validated` false.
- The incremental oracle reports full-reference render errors as skipped cases;
  any skip leaves `gpu.validated` false. Review those records before a release.
- `native:ci:hosts` reuses the GPU run's fixtures, archive and Cargo target. C
  engine HWRT differences are counted in `gpu.cHosts.hardwareDifferences`, leave
  `gpu.validated` false, and keep per-fixture records and logs in `hosts/`.
- The engine host compares every image with a fresh context in the same
  process: Software must match byte for byte; HWRT differences are counted in
  `engine-verification.json`.
- CPU-only module and viewer builds run beside the GPU steps; step durations are
  recorded in `checks.json`.

Pull requests and pushes to `main` and `dev` run the Web checks. Manual dispatch
and `native-v*` tag pushes also validate native CPU and static contracts and
build the SDK and viewer for the selected platforms.

- Artifacts `native-macos-arm64`, `native-linux-x64` and `native-windows-x64`
  hold the app and SDK archives and SHA-256 checksums for 14 days;
  `native-PLATFORM-symbols` holds the separate SDK debug material for 14 days;
  `native-PLATFORM-diagnostics` keeps logs and check summaries for 7 days,
  including failed runs.
- Manual dispatch builds all three platforms by default (`release`);
  `native_platform` selects one for diagnosis and never publishes a release.
- Pushing a `native-v*` tag (for example `native-v0.1.0`) runs the same checks
  and, after the Web checks and the macOS, Linux and Windows native jobs pass, publishes
  their app, SDK, video CLI archive and wheel, separate symbol archives and
  checksums to that tag's GitHub Release. Tags with a suffix such as `-rc.1` create prereleases. Native
  releases never become the repository's latest release, and rerunning a tag
  replaces matching assets. Publishing uses
  `GITHUB_TOKEN` with `contents: write`.
- CI signs macOS archives ad hoc and holds no signing keys. Before announcing a
  release, sign and notarize them on a Mac that has the Developer ID
  certificate in its login keychain:

  ```sh
  xcrun notarytool store-credentials mutracer-notary --key AuthKey_KEYID.p8 --key-id KEYID --issuer ISSUER_ID
  MUTRACER_MACOS_SIGN_IDENTITY="Developer ID Application: NAME (TEAMID)" npm run native:release:sign -- native-v0.1.0 --upload
  ```

  The first command stores the App Store Connect API key in the keychain once.
  The second downloads the macOS app, SDK and CLI archives from the release,
  signs the app, `libmutracer.dylib` and `mutracer` with the hardened runtime,
  notarizes them, staples the app, checks Gatekeeper, and replaces the archives
  and checksums on the release. Without `--upload` it leaves them in
  `.native-build/macos-release-sign/`; `--from DIRECTORY` signs a downloaded CI
  artifact instead of a release. Notarization can take hours, the first
  submission of a team most of all; a rerun reuses every archive it already
  finished from the same source. `MUTRACER_NOTARY_PROFILE` overrides the
  profile name. The macOS wheel keeps its ad-hoc signature; pip does not mark
  installed files as quarantined.

### SDK release artifacts

After `native:ci`, run `native:sdk:package` with the same
`MUTRACER_NATIVE_OUTPUT` and its `CARGO_TARGET_DIR=.../host-target`.
For `native:scene:static` outputs, the default `.../cargo-target` applies.
`MUTRACER_NATIVE_DIST` selects the archive destination. Packages contain C headers
and shared/static libraries plus a relocatable CMake config; debug symbols are
archived separately in `sdk-symbols/`. Change the native version only in
`host/Cargo.toml`, then run `node native/scripts/generate-sdk-version.mjs` and
refresh both `native/host/Cargo.lock` and `native/Cargo.lock`. The build rejects a stale C version
header. macOS builds through the native scripts set `MACOSX_DEPLOYMENT_TARGET=14.0`
for Rust, C and Objective-C dependencies; set the same variable for direct Cargo
builds. Hydra defaults `CMAKE_OSX_DEPLOYMENT_TARGET` to 14.0. Packaging excludes
resource forks and extended attributes and rejects `._*` or `__MACOSX` entries
in SDK and Blender archives. Packaging requires CMake 3.20+ and checks
all C exports and direct C linking. It also extracts the archive elsewhere,
hides the staged SDK, and configures, builds and runs CMake consumers of both
targets with Node, npm, scriptc and Rust tools removed from `PATH`. These CPU
consumers check the ABI and scene creation/destruction. Rendering still requires
`native:ci:gpu` validation.

## Combined CLI and viewer build

Run `npm run native:apps:build` to test and package the CLI and build the standalone
viewer together. Run `npm run native:viewer:package` afterwards to archive the app.
Both commands default to `.native-build/viewer` for output. The combined build
uses `apps-target` under that directory. If overriding `CARGO_TARGET_DIR`, keep
separate directories for combined, CLI-only, viewer-only and SDK builds because
their host dependencies can have different features.

## Video CLI packages

Build the SDK on the target platform and point `MUTRACER_AOT_ARCHIVE` to the
core archive.

```sh
npm run native:cli:package
```

In this combined build, the CLI, Python wheel and Node package use the SDK version in `host/Cargo.toml`.
The command runs the Rust CLI tests, builds the executable and Node wrapper,
then runs `native/cli/pack.py`. Set `MUTRACER_CLI_TARGET` to choose the Cargo
target directory.

- `MUTRACER_NATIVE_DIST` receives the standalone archive, Python wheel and
  checksums. The command also verifies the extracted executable.
- `MUTRACER_NATIVE_OUTPUT/npm-candidates/` receives the tarballs for
  `@meimu/mutracer-node` and the matching `@meimu/mutracer-node-<os>-<arch>`.

Test the extracted CLI and installed wheel on each target. For local development
with unpublished archives, install both tarballs in one command, for example
`npm install ./meimu-mutracer-node-0.1.0.tgz ./meimu-mutracer-node-darwin-arm64-0.1.0.tgz three@0.185`.
Use the version and platform from the build.

### Node Alpha releases

Use the **Node Alpha** workflow in `.github/workflows/node-release.yml`.
It builds the render core and CLI for macOS arm64, Linux x64 and Windows x64.
It skips the SDK, viewer, Python wheel, standalone archives and container images.
The workflow sets the wrapper, optional dependencies and worker to the same
`X.Y.Z-alpha.N` version in a disposable checkout. Leave SDK versions unchanged.

1. To rehearse without uploading to npm, push a branch named
   `node-check/X.Y.Z-alpha.N` or use the workflow's manual version input.
   For a release, push a new `node-vX.Y.Z-alpha.N` tag at the reviewed commit.
   Both paths test the Rust CLI and install the same four tarballs on all
   platforms. Linux supplies the wrapper and runs npm publish in dry-run mode.
2. Before approving the tag run, download that run's three artifacts into
   one empty directory. Review notices and hashes. In a disposable checkout
   of the tag, run `npm ci`, then `npm pkg set --prefix cli version=X.Y.Z-alpha.N`.
   Run the native GPU gate and `MUTRACER_BIN=/path/to/mutracer npm --prefix cli test`
   with the matching worker. Check skipped tests. Run
   `python3 -B tests/scripts/check-node-packages.py DIR --all --gpu` on clean
   target hosts with Python 3.11+ and Node 22+. Review traversal, PNG and MP4
   output and retain logs. Verify macOS deployment target and signing, Linux
   glibc, Vulkan and ffmpeg, and Windows D3D12 without developer tools or DXC on PATH.
3. Approve the `npm-node` environment only for the reviewed tag and artifacts.
   Each package trusts GitHub Actions in `pissang/mutracer` with workflow
   `node-release.yml` and environment `npm-node`. Only the publish job requests
   an OIDC token. It publishes with `--tag alpha`, checks anonymous downloads
   of all three platform packages before uploading the wrapper, and verifies
   that `latest` stays unchanged. If interrupted, rerun failed jobs with the
   original artifacts. An existing version with different bytes blocks publication.
4. The public installation jobs check all four downloads and repeat the empty
   project tests on each platform. Repeat the GPU check with `--published all --gpu`
   in place of `--all --gpu`. If a consumer installed before a platform package
   became available, run `npm install --include=optional` to refresh its lockfile.

If npm rejects OIDC after approval, wait for any previous uploads to appear
on the public registry. Use a trusted checkout with Python 3.11+, authenticated
GitHub CLI and a local npm login. Replace VERSION and RUN_ID with the tag
version without `node-v` and the failed Actions run ID from its URL.

```sh
python3 -B native/cli/recover.py VERSION RUN_ID
python3 -B native/cli/recover.py VERSION RUN_ID --publish
gh run rerun RUN_ID --failed --repo pissang/mutracer
```

The first command checks the original artifacts and simulates missing uploads.
The second uses local browser authentication and skips matching releases.
Approve the rerun to verify the published packages on all three platforms.
Recovery requires the original tag, successful platform checks, environment
approval and unexpired artifacts. Never rebuild a partially published version.

For a local Node-only build, prepare the pinned compiler, TinyBVH headers and
`MUTRACER_NATIVE_OUTPUT` as in the workflow. Run
`node native/scripts/ci.mjs --only compiler-version,windows-msvc-runtime,aot-build`,
then `npm run native:cli:package -- --node-only`. Check the local pair with
`python3 -B tests/scripts/check-node-packages.py "$MUTRACER_NATIVE_OUTPUT/npm-candidates" --gpu`.
Only foreign platform metadata is simulated in this mode.

## Architecture

### Runtime, ownership and errors

- C context and job calls may come from any thread. Short registry operations
  serialize, and overlapping calls may return busy. A full commit builds its
  candidate outside the registry lock, so the old scene keeps rendering and
  polling.
- A process-wide dedicated worker owns the AOT runtime and its preparation
  roots. Copy AOT results before reset or collection, and initialize the module
  once. There is no dynamic-unload shutdown for that worker.
- A commit token identifies cancellation and publication. Cancel drains the
  current preparation step; destroy waits until the candidate's roots and
  resources retire. A candidate keeps its GPU resources until publication, and
  rejection preserves the old scene, settings and samples. Publication cancels
  and drains old render work. Incremental updates reject active jobs and pending
  full commits.
- Handles are monotonic, with no fixed context cap. Two resource generations
  and at most 32 pipeline variants coexist; keep commits transactional when
  changing that retention.
- TS errors carry an operation code and message in a bounded UTF-8 packet that
  Rust validates. Caught Rust panics mark the touched context failed while
  guards stay alive, avoiding poisoned locks; a successful full commit recovers.
  AOT OOM and abort traps terminate the process.
- Logs go through `mutracer-log.h` and are silent by default; standalone Rust
  tools enable stderr logging explicitly.

### Public headers and layouts

`include/` is the supported C API, except `mutracer-debug.h`, which holds
validation-only entry points. The layout generator writes caller-facing
descriptor offsets to `include/mutracer-layout.h`, and host records, resource IDs
and shader layouts to the uninstalled `src/mutracer-internal-layout.h`. The
hand-written structs in `include/mutracer-scene.h` assert their offsets against
the generated header, so a schema change that resizes a record or moves a
checked field fails to compile until the structs and `docs/scene-format.md` are
updated.

### Shared source and typed resources

For accepted raw descriptors see [the scene format](docs/scene-format.md#header).
The validation-only Web oracle records writes through
`validation/resource-recorder.mjs`; production never reads those captures.

Shared TypeScript owns scene decoding and assembly, material, light and
environment packing, render settings, layouts, shader generation and
incremental preparation. The host uses typed resource IDs, texture formats,
layout entries and pipeline keys.

- JNLM shaders and pass uniforms share `../src/renderer/wgsl/jnlm.compute.ts`.
  `src/jnlm-core.ts` exposes them through AOT; Rust binds resources and dispatches
  the passes. Native CI runs `validation/jnlm-shaders.mjs` to compare complete
  JS/AOT packets and defaults.
- After schema edits, update `scripts/generate-layout-schema.mjs`; its `--check`
  runs with typecheck.
- Material wire IDs in `schemas/material-properties.json` are frozen. Regenerate
  with `scripts/generate-material-properties.mjs` without renumbering.
- `scripts/storage-lowering.mjs` instantiates numeric generics and nested
  closures without changing arithmetic or control flow;
  `scripts/attribute-lowering.mjs` lowers proven concrete accesses;
  `scripts/vector-lowering.mjs` specializes shared math storage. The
  numeric-access report traces the production graph and rejects loop storage
  dispatch. Open unions, ordinary arrays and callbacks keep fallback
  implementations. Keep emitted compiler inputs separate from browser source.
- Bounds, generated tangents and compact vertex packing have Rust kernels.
  TS owns layouts and the triangle-material plane; compact packing uses the
  validated Rust descriptor and writes the final Rust attribute resource.
  Geometries that need generated normals or tangents, and incremental writes, retain the
  shared TS packer. Workers only access Rust-owned slices and join before
  publication. Tangent normalization uses compiled TS `Math.hypot` to keep
  rounding; compact encoding preserves f64 arithmetic and JS half-tie rounding.
  `MUTRACER_NATIVE_COMPACT=ts|serial|parallel` selects the preparation diagnostic
  path (default `parallel`, up to 12 available CPU threads for large inputs).
  With `MUTRACER_KERNEL_FIXTURES=/absolute/manifest.json`, host tests compare
  kernel packets and production resources with compiled TS byte for byte. The
  `compact_large_scene_production_assets_match_ts` test accepts a local
  GLB in `MUTRACER_COMPACT_MODEL` and reports a skip when unset. Qualify kernels
  on complex scenes and the same concrete specialization, not only procedural
  fixtures.
- The optional MaterialTable whole-module probe has known compiler blockers;
  all 15 required modules must build and verify.

### Engine API

The Rust `api` module commits each engine's scene once to a scene-only L0
context through the crate-internal `CommitPath`: compatible retained edits run
on the calling thread; new geometry appends share the existing library thread
with full preparation. Append CPU packets are prepared outside the context
registry. Each render's context owns a
`Target` linked to that scene (`context::set_target`), with camera and trace
uniforms from `sceneTargetParameters`, its own accumulation and, for another
sampling pattern or bevel sample count, its own shader variant. Standalone L0
contexts use the same `Target` execution and readback paths. Every scene
publication drains linked targets and sets them again.

Rust context operations and C wrappers share `with_registry`: `try_lock` reports
Busy and platform-scoped panic handling keeps the guard alive. An unclassified
execution error that newly fails a touched context reports ContextFailed;
explicit error statuses remain unchanged. Only C wrappers encode
statuses and bounded error strings. Full commits and background incremental
candidates use a blocking publication lock after preparation, so a short ABI
operation cannot strand an accepted candidate as preparing. Publication and
cancellation keep their ordering.

Tests compare every render's HDR, normal and albedo with a fresh L0 context
given the same overridden descriptor, settings and sample count, byte for byte
on Software. The HWRT variant is `--ignored` while the
[Metal sample miss](#metal-hwrt-sample-miss) is open. With
`MUTRACER_OIDN_LIBRARY` set, converged OIDN is compared with direct CPU
filtering of the same inputs.

### Incremental preparation

The viewer and scene-module CLI share `native/src/scene-descriptor.ts` for
change detection, descriptor packing and snapshot acceptance, and
`native/src/descriptor-transport.ts` for word-span packets. Keep client
adapters responsible only for transport and reconnect handling. Native
descriptor hydration, when needed, precedes shared validation and publication
in `native/host/src/scene_api/descriptor_transport.rs`.

The staged TS adapters reuse the original camera math, material repacking,
environment distributions, light PMFs and emissive caches. Acknowledge candidate
state only after layout validation and GPU upload or reset. Transform and vertex
edits must use the latest accepted source state; reject unsupported shape or
shader-stack changes with a full-commit requirement. Keep shared tuple storage
when scriptc copies Map-indexed records.

### HWRT

HWRT uses authoritative hardware hits. Assert the actual backend after every
commit; a software fallback never counts as hardware success. All
acceleration-structure build paths submit BLASes and wait for completion
**before encoding TLAS construction**, because Metal's indirect instance
descriptors and empty HAL barriers make one encoder insufficient. This wait has
not fixed the [sample miss](#metal-hwrt-sample-miss). `PreferUpdate` is not a
refit. Metal stable-topology BLAS edits use HAL refit by default, with separate
candidate inputs and AS storage. `MUTRACER_NATIVE_METAL_REFIT=0` retains the wgpu
rebuild path for A/B diagnostics. Preserve the HAL thread and owning-handle
lifetime assumptions.

Metal matrix edits with stable membership retain their instance descriptors
and upload changed ranges. The TLAS refits through half the active instances
and rebuilds for larger edits. The retained command buffer declares every
referenced BLAS resident and completes successfully before publication or
reuse of its inputs. Subsequent trace passes use the dependencies from the
tracked wgpu build.

Membership changes use a tracked rebuild to register their BLAS dependencies.
While masked slots remain after a shrink, further matrix edits also use a
tracked rebuild so the instance counts used by a build and its refit agree.
Camera-only updates skip TLAS work. For A/B runs, use
`MUTRACER_NATIVE_TLAS_BUILD=refit|rebuild` to select the retained operation
or `MUTRACER_NATIVE_METAL_TLAS=0` to use wgpu's tracked rebuild for all edits.
Geometry candidates reconstruct instance metadata from retained state plus
destination spans, never by treating one dirty span as a complete instance array.

### TinyBVH

Raw scene commits and transform/vertex TLAS updates use the official TinyBVH
headers pinned in `src/tinybvh/upstream.json` (1.9.1, the same revision as Web;
all six cached headers are unmodified). The host compiles the browser's C++
wrapper directly. Keep pointer-width-safe result addresses and
`-ffp-contract=off` for conservative float bounds. See the
[adapter contributor guide](../src/tinybvh/CONTRIBUTING.md) for Wasm rebuilds
and CWBVH conversion.

- Native builds enable ARM NEON/Bonsai construction and upstream workers, with
  aligned float4 vertices kept through serialization. Web uses its scalar Wasm
  build and browser worker pool. Spatial splits are off natively, matching the
  browser default. Small BVHs stay on the calling thread.
- Stable-topology BLAS refits still use the TS `updatePreparedGeometries`; the
  TS SAH builder remains for browser fixtures and legacy stateless AOT
  comparison exports.
- The synchronous AOT steps return geometry, displacement and AABB jobs, keep
  source state across arena resets, and consume the host's BVH2 results.
- The 1.9 process-wide worker pool survives host threads and joins at shutdown.
  On Windows, a generated header copy skips pool cleanup after DLL process
  termination has stopped the other threads; static-executable teardown and
  explicit shutdown still join. Native CI checks DLL exit without a GPU.
- The license belongs in `native/LICENSES/` and is copied into the app bundle.

Check host exit, explicit shutdown, restart and process exit with
ThreadSanitizer:

```sh
c++ -std=c++20 -O1 -g -fsanitize=thread -ffp-contract=off \
  -I "$(node scripts/fetch-tinybvh.mjs)" native/host/tinybvh.cpp \
  native/tests/tinybvh-thread-exit.cpp -o /tmp/mutracer-tinybvh-thread-exit
TSAN_OPTIONS=halt_on_error=1 /tmp/mutracer-tinybvh-thread-exit
```

Compare native and Wasm builds on identical inputs, including degenerate
triangles and every displacement projection. SIMD/Bonsai and scalar builds can
choose different trees: validate primitive identity, conservative bounds and GPU
output, and compare bytes only between matching builder configurations. Full
and incremental results must agree on HDR, normal and albedo, survive failed
candidates and other contexts, and keep the HWRT identity mapping after TLAS leaf
reordering. Switching builders can change leaf order, packed displacement
heights and output; archive those differences rather than claiming pixel parity.

### Viewer

The default app is `native/webview-viewer`; see its
[contributor guide](webview-viewer/CONTRIBUTING.md) for Engine-boundary contracts,
scene comparisons and manual platform checks. React UI and scene construction
run in the system WebView. The native SDK owns rendering, denoising and display.
The sky shader still comes from `scripts/generate-sky.mjs --check`; display,
Bloom and OIDN generators remain shared with the SDK.

## Validation

Keep raw images, failure samples, hashes, logs and experiment reports outside
the repository.

### GPU output

Compare fixed-seed HDR, normal and albedo on real WebGPU devices.
Use the independent high-sample Software reference for image statistics. When
statistics exceed the gate, find the first differing hit and path event; report
edge and tie cases and reject unexplained differences. Displacement random
streams depend on traversal order.

### Context, jobs and incremental commits

- `native:camera` compares six camera records on every fixture.
- `native:jobs` checks queued, running, cancelling, cancelled and completed
  states, completed-sample accounting, stale handles and accumulation
  equivalence. Poll submits at most one bounded batch and never waits for the
  GPU; callbacks only update owned completion flags.
- Test arbitrary calling threads, cancel and destroy during preparation, failed
  commit rollback and continued rendering of the previous scene.
- Use ThreadSanitizer and state which Rust/C++ dependencies it instruments; AOT,
  Metal and OIDN are outside that coverage.

### Viewer

Run the shared viewer suite with `npm run test:viewer` and the WebView crate's
CPU tests through `native:ci`. `native:ci:gpu` adds shared glTF, MaterialX,
HDR/studio and OIDN scene comparisons on Software and HWRT, the SDK surface
probe and the relocated app check. Keep GPU checks sequential.

The packaged executable accepts `--package-smoke DIR` for CPU resource checks;
`MUTRACER_NATIVE_GPU_VALIDATION=1` adds GPU rendering and OIDN to that mode.
`--evidence DIR` captures a real native window. The full import, material,
lighting, denoising and independent-export workflow uses
`--workflow-evidence DIR MODEL.glb`. Both window modes need an unlocked desktop.
See the [platform checklist](webview-viewer/CONTRIBUTING.md#manual-platform-validation)
for input, compositing, DPI, HDR and package validation.

### OIDN

Check CPU, Metal, CUDA, HIP and Auto; malformed inputs; rollback; in-place
output; and arbitrary calling threads. Set `MUTRACER_OIDN_LIBRARY` for the Rust
SDK tests.

- `MUTRACER_TEST_OIDN_HIP=1` (or `_CUDA=1`) on a supported machine requires that
  backend to run and asserts it.
- To require CPU fallback and explicit GPU rejection, set
  `MUTRACER_TEST_OIDN_NO_GPU=1` with `OIDN_DEVICE_METAL=0`,
  `OIDN_DEVICE_CUDA=0` and `OIDN_DEVICE_HIP=0`, and leave the GPU requirement
  flags unset.

### Robustness

Caught TypeScript exceptions must keep their operation code and message across
the packet boundary; test with the actual AOT archive, not JavaScript alone.

### C window consumer

On macOS, build the host cdylib with the current archive and run the C consumer
(AppKit glue is in `examples/window-appkit.m`):

```sh
node native/scripts/window-host.mjs /absolute/libmutracer.dylib \
  /absolute/scene-input.bin /absolute/evidence/c-window
```

It opens a real window, presents through the C SDK and checks suspension,
resize, detach and reattach, clear and reload, diagnostics, callbacks and final
callback release. It needs an unlocked desktop and does not cover the Windows
and Linux handle paths; keep its report separate from the Rust surface gate.

## Performance

`MUTRACER_NATIVE_PROFILE=1` reports validation, source preparation, BLAS/TLAS,
composition, GPU setup and pipeline time (a subset of setup). Full-commit wall
time also includes flush, publication and retirement. Retained append profiles
separate sync, CPU packet preparation, buffer upload/growth and HWRT BLAS/TLAS
completion and submission times. Timestamp profiling is separate from formal
timing:

- Metal pass timestamps measure kernels. Acceleration-structure
  `completedWallMs` is wall time after earlier uploads drain, not a GPU
  timestamp. Invalid or missing timestamps produce a diagnostic and a missing
  measurement; rendering continues.
- Upload payload counts come from the write calls, separate from buffer
  capacity and acceleration-structure storage.
- Native peak RSS and the browser JS heap are different metrics.
- `nativeGeometryKernelProfile` separates kernel bodies; its time is already
  part of preparation.

Full scene preparation uses up to 12 CPU threads for independent geometry checks
and bounds scans. Validation switches at 131,072 vertices plus indices to scan;
bounds switches at 131,072 vertices. Single-geometry inputs remain serial.
Validation reports the first error in descriptor order, and each bounds reduction
retains its vertex order. `MUTRACER_NATIVE_GEOMETRY_SCANS=serial` selects the serial
path for same-binary performance comparisons.

### CLI frame timings

Set `MUTRACER_NATIVE_GPU_TIMESTAMPS=1` on a video export and read
`timing.profile` on each JSONL `frame` event. This covers ordinary, spatial
OIDN and OIDN 3 Temporal exports. The older offline temporal filter has no
per-output profile. Exclude frames containing warmup from steady-state
comparisons. Run throughput measurements separately with timestamps off.

- Check `status` before comparing frames. Unavailable GPU readings are
  `null`, for example when timestamp queries are unsupported or the frame
  exceeds the query limit. A zero stage time means no separate work was
  recorded for that stage. `passes` counts timestamp intervals, with ordinary
  sampling batches counted separately in `samplingBatches`.
- `gpuRenderMs` measures beauty tracing, including any guides produced in
  the same pass. `gpuAovMs` covers separate guide and AOV passes. When
  `aovMerged` is true, sampling and AOV timing can overlap.
- `gpuDenoiseMs` measures filtering. `gpuTemporalMs` covers OIDN 3 input,
  detail and output processing. `gpuDisplayMs` covers display passes.
  These intervals omit work such as uploads and image readback.
- `cpuWaitMs` counts explicit waits on the submitting thread. Its `cpuWait`
  breakdown separates completion and pacing, filter polling, scene preparation
  and AOT replies. A worker can be computing while this thread waits.
- For asynchronous PNGs, `timing.gpuWaitMs` covers worker wait and pixel
  readback. `pngJoinMs` measures how long the caller spent waiting
  for the PNG job. `profileWaitMs` measures collecting timestamp results.

`timing.submitMs` spans the native call through PNG job creation, including
synchronous waits and query submission. GPU execution and background readback
can overlap this interval and later frames. Adding these durations would
double-count work.

### Metal HWRT path continuation

For Metal HWRT RGB Sobol beauty and viewport targets,
`MUTRACER_NATIVE_VOLUME_CONTINUATION` defaults to `auto` on both the
default fragment path and the compute fallback (`MUTRACER_METAL_FRAGMENT_HWRT=0`).
Set overrides before startup. CLI workers inherit them.
Automatic and forced modes support surface paths with at least six bounces,
without deterministic alpha blending or unified editing queries. Ordinary
targets also support six-bounce fog with a single uniform axis-aligned box
or an active volume with noise or edge fade.

- `auto` surveys the first sample of a new view when the raster can meet
  the minimum savings threshold. A later target or convergence restart can
  compact after depth 2. Reusing a target during progressive accumulation
  never switches its pipeline. The fragment path skips compaction when
  at least one third of surveyed lanes would enter the queue. It resumes
  compacted paths with an indirect draw. An empty queue draws no instances.
  The survey uses two 32 KiB buffers. The survey and first compact
  frame can each incur pipeline compilation.
- `on` requests compaction immediately, with a 64 MiB default. `fixed` requires
  an explicit tier. Set `MUTRACER_NATIVE_CONTINUATION_MIB` to 64, 128, 256 or
  512 for a fixed tier. In `auto`, this variable caps each target's queue.
  The default ceiling is 512 MiB for volume compaction and 2048 MiB for
  material graphs. Graph queues use the active record size and target dimensions.
  Smaller queues split the work into tiles. If allocation fails, the renderer
  retries with a smaller graph queue down to 64 MiB.
  A replacement may briefly coexist with
  the old allocation. Device and memory limits can reduce capacity or prevent
  compaction. Overflow paths continue in place. Rejected modes and invalid
  budgets are reported through the native log callback.
- For comparisons, `box` specializes the single fog box without compaction,
  `compact` and `surface` request only their respective integrators, and
  `count` enables fog queue diagnostics. Compare equal seeds, cameras and
  sample ranges in one process and include the survey and switch in sequence
  timings.

A scene remembers up to four recent views. A new size or distant camera
needs its own survey. Structural edits clear all observations. Auto checks
eligibility and budget on every target. A target counts toward refresh only
once its first sampling batch completes successfully. Reconfiguration before
sampling and additional batches do not advance the interval.

Every 16 rendered targets, Auto retries a disabled view or checks queue demand
asynchronously while continuing to compact. The latter uses a 32-byte readback
of the first batch's last sample. Viewports and fragment targets above
262,144 pixels repeat the full survey because each strip resets the header.
A failed check or a change of more than 20% from the surveyed demand calls
for a new survey. Queue counts alone cannot
measure the benefit of compaction, so Auto repeats the full survey after at
most three header checks. Animated parameters can make predictions stale in
the meantime. While a measurement is pending, another context can take over
after 15 matching target configurations.

### glTF import profiling

`MUTRACER_NATIVE_PROFILE=1` reports attribute reads, local/world bounds, index
validation and initial deformation separately, with bulk-copy byte counts and
bounds worker counts. `MUTRACER_NATIVE_GLTF_ATTRIBUTES=reader` selects the gltf-rs
reference reads; the default copies aligned contiguous F32 Vec2/3/4 accessors
directly into Arc slices and retains Reader for other layouts. Local bounds run
on up to 12 available CPU threads for large imports; each geometry retains its
vertex reduction order. `MUTRACER_NATIVE_GLTF_BOUNDS=serial` selects the original
in-visit scan. World bounds retain the tight per-vertex transform scan.

`nativeDecodeProfile` separates buffer loading, meshopt, source-buffer retirement,
quantized attribute expansion, document validation and image decoding. Meshopt
writes independent, aligned views directly into their final buffers and uses up
to 12 available CPU threads above 1 MiB decoded data. Layouts with overlapping
targets, source/target dependencies or unaligned destinations retain the scratch
reference path. `MUTRACER_NATIVE_MESHOPT=legacy` selects that reference;
`serial` selects direct writes on one thread; the default enables parallelism.
Run `optional_large_asset_decoded_buffer_oracle` with `cargo test --release` and
`MUTRACER_MESHOPT_ORACLE=/absolute/model.glb` to compare complete decoded buffers
against the reference; unset means skip. Compare these modes in the same binary
and measure CPU-only import peaks separately from GPU upload/setup peaks.

Run `large_local_import_matches_reader_when_requested` with `cargo test --release`
and `MUTRACER_GLTF_IMPORT_ORACLE=/absolute/model.glb` for a local-asset bit/bounds
comparison; it reports a skip when unset. Keep large assets out of the debug
suite, and run performance comparisons separately from builds and other checks.

## Metal HWRT sample miss

Metal ray queries can miss every intersection for part of a dispatch or
across consecutive dispatches while the command buffers report success.
This has also occurred in a standalone Metal test with a single static
triangle on an M4 Max. The cause is unknown.

The Metal sampling kernels probe an independent triangle before and after
tracing. Compute uses one lane per workgroup with barriers. Fragment uses
a 128×128 pixel grid starting at the origin of each draw, without barriers.
Beauty, caustic emission and surface AOVs share a sticky flag per target.
A short miss between probes can escape detection. Picking and independent
frame guides do not run this probe.

Check the flag before crediting the batch. On observed queues, copy the
committed sums at submission so a prepared batch cannot snapshot an unfinished
one. Restore these sums and retry through normal sampling with the original
frame records.
Run `a_missed_workgroup_retries_only_the_failed_batch_once` to exercise
the normal and caustic paths with a temporarily hidden probe triangle.
Run `metal_fragment_hwrt_matches_compute_pixel_by_pixel` for a same-device
comparison of both paths at even and odd sizes, including strip boundaries.

Run `changed_blas_and_tlas_are_ready_after_interleaved_retained_edits` to
compare HDR, normal and albedo after each edit with a fresh scene. The test
uses the production shaders and fails on the first difference or nonfinite value.

For native Metal command-buffer status, set
`MUTRACER_NATIVE_COMMAND_STATUS=1`. SDK-created devices and `Engine::on_metal`
record status, NSError domain/code/description and the context/job/flight range
for sampling submissions; retained raw TLAS updates are also checked. Status 4
means Completed and 5 means Error. The JSON field `gpuInterval` gives
the Metal start and end times in seconds when available. Merge overlapping
intervals before totaling trace time. Execution checks run regardless of
logging. This adds no GPU markers or readback, but logging and retaining
buffers can perturb timing. A successful status cannot verify every pixel.
`Engine::on_device` retains observation for
queues created by `viewer_support::request_device`; other host-owned wgpu queues
report unavailable coverage.

The observer forwards a private Metal queue wrapper to wgpu-hal, retaining
buffers submitted on the recording thread through their completion check. It
includes wgpu's upload/barrier buffers without changing encoding or queue
ordering. Do not call `CommandEncoder::as_hal_mut` after wgpu encoding: wgpu 30
rejects mixed encoding APIs even for a read-only inspection.

Each sampling dispatch reads a separate aligned uniform range; target-uniform
updates refresh the cached template, and buffers/bindings are reused between
batches. Batching changes no sample order or display scheduling. Timestamp
pairs cover groups of dispatches while sample-time denominators retain the
actual sample count. Other backends and caustics keep one sample per buffer.

Only retired tracing commands, their scratch clears and dedicated sample
uploads can use the same retry after a Metal timeout or collateral discard.
Reject failed checkpoints, shared uploads and history copies. Run `probe_tests`
and `metal_hangs` for upload isolation, temporal output and retry limits.
See [error handling and restarting](docs/context.md#jobs).

To reproduce repeated full-preparation failures, run the ignored loop with the
archive and a separate host Cargo target:

```sh
MT_LOOP_ITERATIONS=2000 MT_LOOP_BATCHED=1 cargo test \
  --manifest-path native/host/Cargo.toml --lib \
  hardware_loop_against_fresh_l0_contexts -- --ignored --nocapture
```

- The loop compares HDR, normal and albedo against a fresh hardware context.
  `MT_LOOP_ITERATIONS` must be a positive safe integer (CI uses 200).
  `MT_LOOP_L0=1 MT_LOOP_REAL_CAP=1` selects a direct L0 control with one sample
  per job poll and the real Sobol cap.
- Set `MUTRACER_TEST_CAPTURE` to a directory outside the checkout to save
  mismatching images, scene descriptors and settings.
- Repeat runs in independent processes. A clean run cannot rule out intermittent
  faults.

For Hydra failures, set `MUTRACER_HYDRA_CAPTURE_SCENE=/absolute/scene.bin` to
capture the resolved scene with the current camera and render dimensions. The
file is overwritten when the view or scene changes. Build
`validation/scene-replay.c` against the same SDK and run
`scene-replay scene.bin /absolute/output-prefix BACKEND SAMPLES [BOUNCES]`
without Hydra. It uses seed 12345, Sobol, four direct-light candidates and one
sample per batch; the default scattering depth is three. HDR and depth are SDK
top-first RGBA32F, and IDs are raw uint32 records, rather than Hydra's mapped
formats. Keep captures outside the checkout; they contain the scene's asset data.

Path tracing, AOV tracing, AS builds, HDR readback and Metal exports carry
diagnostic labels or signposts. Check system GPU-restart logs even when a host
exits successfully. `hardware_shadow_excludes_only_the_origin_primitive` is a
focused real-GPU visibility check for both indexed layouts and opaque/candidate
geometry; it also checks that another instance or a farther occluder still blocks
the ray. These diagnostics do not establish a fix for the intermittent sample
miss described above.

### oidn-webgpu release integration

The Rust adapter uses the crate's documented Model, Denoiser,
PreparedDenoise, ViewportModel, PreparedViewport and wgpu APIs. The pinned
Native OIDN 3 alpha includes the compiled core for supported targets.
For the native GPU checks, configure the MuTracer AOT archive and host Cargo
target:

```sh
cargo test --release --locked --manifest-path native/host/Cargo.toml --lib \
  oidn_webgpu -- --include-ignored --nocapture
cargo test --release --locked --manifest-path native/host/Cargo.toml --lib \
  oidn3_temporal_native_gpu -- --ignored --nocapture
```

These checks compare accumulated GPU inputs with CPU HDR normalization followed
by a direct Rust API call, preserve alpha and retained output, and exercise
progressive/every-sample schedules, resizing, target replacement and device loss.
The viewer's relocated `native:viewer:package -- --gpu` gate also runs denoising
and real-window startup. Windows uses the same Rust runtime through its MSVC core. Hosted Windows CI
checks compilation and CPU contracts; it does not establish GPU correctness.
CPU CI excludes the optional image oracles even when WARP/llvmpipe is available;
`native:ci:gpu` runs them and requires a hardware adapter.

For the browser release, serve `tests/gpu/oidnNativeIntegration.html` and run
`captureOIDNRelease()` in its console. It exercises
Small, Standard and Clean Aux Large with local weights, checks GPU errors and
confirms that filtering leaves fixed-seed raw HDR unchanged. It does not replace
same-input output comparisons between runtimes.

The 0.1.1 dependency propagated its install name or ELF SONAME into downstream
cdylibs; 0.2.0 scopes those linker arguments to its own cdylib.
`finalize-host-library.mjs` still verifies and sets MuTracer's identity after
the host build in the scene/CI drivers, using
install_name_tool plus ad-hoc signing on macOS and patchelf on Linux.
After a direct Cargo shared-library build, call
`finalizeHostLibrary(CARGO_TARGET_DIR)` from that module before linking C
consumers. Rust rlib consumers and the statically linked viewer do not need it.


## Vulkan C interop validation

Linux/Windows include the Vulkan bridge in ordinary builds; the ignored interop
GPU test is part of `native:ci:gpu`. On macOS, compile that same bridge explicitly
with `--features vulkan-interop` and set `MUTRACER_TEST_VULKAN_LIBRARY` to a Vulkan
portability driver's library, for example a local MoltenVK dylib. With the AOT
archive and separate host Cargo target configured:

```sh
cargo test --locked --manifest-path native/host/Cargo.toml --features vulkan-interop \
  --lib external_vulkan_device_images_and_native_post_process -- --ignored --nocapture
```

The test creates the host instance/device from the C requirements, imports them,
checks queue/image leases, copies an image with host Vulkan commands across a
render resize, and exercises native plus Rust display passes, failure rollback
and retirement notifications. A portability-driver pass does not validate
Linux/Windows drivers or Vulkan HWRT. C callers also need their Vulkan SDK headers
when including `mutracer-vulkan.h`; the ordinary headers do not require them.

On Windows, compile `examples/vulkan-export-host.c` with the SDK Vulkan headers
and `examples/d3d12-export-host.c` with the Windows SDK, using the C++ compiler
mode (`/TP`) because the COM interfaces use C++ methods even though the files
keep the `.c` extension. These are host integration harnesses: create the native
image/resource and timeline objects on the device returned by the corresponding
`*_info` call, fill the descriptor handles, then submit `mt_render_export_gpu`
and poll `mt_engine_gpu_poll` with a deadline. Run the resulting host only
through `gpu-lock.ps1 W3`. Destroy the render and MuTracer import wrappers
before destroying host images, memory, fences or semaphores; destroy the
borrowed engine/device last. MuTracer only retains wrappers and never releases
the host-owned native objects.

## glTF material comparison

Set `MUTRACER_GLTF_EVIDENCE` outside the checkout and run the host CPU test
`gltf_browser_reference_fixture`. After `npm run build:lib`, run
`node native/validation/gltf-material-reference.mjs EVIDENCE_DIRECTORY` to compare
24 scalar/color fields and ten texture bindings with GLTFLoader/THREESync.
Node substitutes decoded pixels for the two known 1×1 PNGs; it still uses the
actual loader extension handlers and browser material conversion. The comparison
records the deliberate volume thin-wall difference separately. Run the ignored
`gltf_layers_render_and_retained_texture_edit_match_full` test on a real GPU to
compare HDR, normal and albedo after extension texture edits with full preparation.

## Scene picking consumer

`native:ci` builds and runs `native/examples/scene-picking.c` without a GPU. For a
direct rerun, set `CARGO_TARGET_DIR` to the built host target and
`MUTRACER_NATIVE_OUTPUT` outside the checkout, then run
`node native/validation/scene-picking.mjs [PATH_TO_LAYERS_GLTF]`. The optional path
uses the fixture from `gltf_browser_reference_fixture` to check glTF C import and
picking together. Rust picking tests additionally compare 500 rays with an
independent double-precision brute-force oracle over transformed triangles.

## Offline temporal artifact scan

Build the native worker and run `npm run build --prefix cli`. Set
`MUTRACER_BIN` to the worker and `MUTRACER_OIDN_WEIGHTS` to the three
[cleanAuxLarge weights](docs/denoising.md). The scan uses Python 3.10 or later,
NumPy, SciPy, Pillow and FFmpeg with libx264. Set `MUTRACER_SCAN_FFMPEG` if
FFmpeg is outside your PATH.

```sh
python3 native/validation/temporal-artifact-scan.py run native/validation/temporal-promo.shot.mjs \
  --frames 0-399 --spp 3 --size 1280x720 -o /tmp/promo-scan
```

Use a zero-based inclusive frame range. The scan uses hardware traversal and
the shot's display and temporal settings. Use `--gpu-lock PATH` for a shared
GPU and `--history-radius`, `--post-radius`, `--reflection-motion` or
`--sample-stride` for paired trials. `--fine` renders up to three short
reference intervals by default. Use repeated `--fine-frames A-B` to choose
intervals, including quiet footage. The reference defaults to 256 spp.
`--fine-spp 64` and `--fine-spp 128` trade reference quality for render time.

- `issues.md` and `issues.json` show grouped flicker and trails with object
  and material names, ranked by severity. `--max-issues` defaults to 40
  per section. A limited report prioritizes distinct surfaces and gives
  the full group count. A fine report prioritizes repeated reference support
  when limiting the list. Use `--max-issues 0` for every group. JSON includes
  the per-frame bounds, original IDs, window weights, accepted-tap changes
  and any identified prior foreground object.
- `heatmaps.mp4` shows flicker on the left and trail evidence on the right.
- Fine reports show how often the reference supports each issue in measured
  frames. `calibration.json` reports frame-tile precision, recall and a
  threshold sweep. Use `--thresholds FILE` for JSON overrides such as
  `flicker`, `oidn_ratio`, `ghost`, `reference_flicker` and `reference_ghost`.

For existing paired captures, use `analyze TEMPORAL OIDN` with repeated
`--reference DIR` options. Add `--calibration-only` to score reference
intervals without rebuilding the issue list or heatmap. Captures in each
low-spp pair must share a seed. Use an independent fixed-seed reference to
compare several pairs against the same target.

Provide mesh and material names in the shot for readable reports. A shot
can export `artifactEvents` with entries like
`{label: 'Screen changes color', first: 30, last: 32, objects: ['screen']}`.
An entry can include a top-left, half-open pixel `box: [x0, y0, x1, y1]`.
Without a spatial selector, the event applies to the whole frame. Include
receivers of known lighting changes when they matter to the review.

Quick scan costs two low-spp captures plus readback and analysis. At 720p,
allow roughly 85 MiB of temporary storage per saved frame before PNGs. Use
`--scratch DIR` to choose the volume. The command removes temporary captures
on exit. A reference render adds the selected sample count and OIDN per frame,
plus up to four context frames per interval. Reports give measured seconds
per saved frame for each stage.

Quick results need visual review on reflective and transparent surfaces.
Center motion can follow a different trajectory from reflected or refracted
detail. Newly visible surfaces need five consecutive observations, and small
regions or brief glitches can be missed. Reference support covers only the
measured frames. See the
[measurement method](../docs/technical/temporal-denoising.md#offline-artifact-scan).

## AOV integration checks

The scene API C host in `native:ci:hosts` compares explicit descriptor IDs with
scene-handle IDs, verifies AOV readback, and compares each C custom-filter depth
and uint32 ID snapshot with vertically flipped engine readback. It asserts the
actual render backend on both Software and HWRT. A direct rerun uses
`node native/validation/scene-api-render.mjs` with the release host target and an
external output directory configured.

The ignored `gltf_layers_render_and_retained_texture_edit_match_full` test also
checks AOV beauty preservation, stable imported IDs and reflectance invalidity
for unsupported glTF layers. The Vulkan interop test enables depth/ID outputs,
checks readback exclusion during an image lease, and reads them after release.

## Metal texture export validation

The macOS `native:ci:gpu` gate runs `metal-render.mjs` with Metal API Validation.
For focused iteration, build/finalize the host cdylib with the current archive,
set `CARGO_TARGET_DIR` to that host target and `MUTRACER_NATIVE_OUTPUT` outside
the checkout, then run the script directly. `--shared` tests a supplied host queue;
the default uses independent queues. Run `--bench` without validation/timestamps
for CPU call and throughput measurements, then separately use
`MUTRACER_NATIVE_GPU_TIMESTAMPS=1 --gpu-timing` for GPU conversion timings.
The latter flag is a script argument; the environment variable enables timers.
The reported GPU timeline interval includes CPU submission gaps; only the optional
`metalExportGpuMs` pass timestamps measure kernels. Record measurement windows and
other GPU/build workloads. Neither this host nor the injected loss-notification
Rust test validates physical GPU removal or a real Hgi/Hydra consumer.
