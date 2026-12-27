# MuTracer video CLI

Render a [shot](schema/shot.md) on the native GPU and encode the result to MP4.
Start with the [CLI guide](guide.md). See [video output](video-output.md) for EXR frames,
temporal filtering and captioned cuts.
Use `mutracer schema` to inspect or export the JSON Schema, and `mutracer guide`
to print the command-line guide. Author procedural scenes with
[Node](../../cli/README.md) or [Python and USD](../python/README.md).

## Build the CLI from source

[Build the native SDK](../README.md#build-from-source) and set
`MUTRACER_AOT_ARCHIVE` to the absolute path of the resulting core archive.

```sh
cargo build --release --locked --manifest-path native/cli/Cargo.toml --target-dir native/cli/target
native/cli/target/release/mutracer guide
```

On Windows the binary is `mutracer.exe`. Rendering uses the GPU driver and
bundled Standard OIDN weights. For Large, get the
[external guide and beauty weights](schema/shot.md#output-and-animation).
macOS and Windows use their system encoders. On Linux, install ffmpeg with
H.264 encoding to produce MP4 or use the PNG sequence.

## Run in a Linux GPU container

The public image `ghcr.io/pissang/mutracer-cli` is a Linux x64 build with
`mutracer`, `mutracer-node`, ffmpeg and the sample shots in
`/opt/mutracer/examples`. Releases are tagged with the native SDK version,
such as `0.1.0`, and never change. `0.1` follows that minor version's patch
releases, `latest` the newest release, and `dev` the development branch. Pin
an exact version, or a `@sha256:` digest, for reproducible renders and in
RunPod templates, where hosts may keep a cached image for a moving tag.

On a host with the NVIDIA Container Toolkit, mount the shot directory at
`/workspace`:

```sh
docker run --rm --gpus all -v "$PWD:/workspace" ghcr.io/pissang/mutracer-cli:VERSION \
  mutracer render shot.json -o shot.mp4
```

To build the image yourself, run this from the repository root:

```sh
docker build --platform linux/amd64 -f native/cli/Dockerfile -t mutracer-cli .
```

Without a command the container stays running. If `PUBLIC_KEY` is set, it
also accepts SSH logins as root with that key. On RunPod, create a Pod
template with the image, expose TCP port 22 and keep the network volume at
`/workspace`; RunPod sets `PUBLIC_KEY` from your account's SSH keys.

Vulkan needs the driver's graphics capability, which the image requests with
`NVIDIA_DRIVER_CAPABILITIES=all`. Run `vulkaninfo --summary` in the container
to check that the GPU is listed. On a host that withholds it, the container
reports that the driver is not mounted and rendering fails. Use `--gpu` to pick
an adapter when the host has several.

To render jobs on RunPod without keeping a pod running, use the
[Serverless worker](serverless/README.md).

## Install a release package

Native GitHub Releases (`native-v*` tags) carry the standalone archive and the
Python wheel for macOS arm64, Linux x64 and Windows x64. The archive contains the executable
and sample shots. Install the wheel with `python -m pip install PATH.whl` to get
the `mutracer` executable and Python API.

The `@meimu/mutracer-node` package provides the Node SDK and the `mutracer-node`
command. Until it is published, [build the packages locally](../CONTRIBUTING.md#video-cli-packages)
and [install both archives](../../docs/animation.md#node) for your platform.

For editors with agent skills, use [the MuTracer video skill](skills/mutracer-video/SKILL.md)
to follow the validate, still, preview and render workflow, and
[the RunPod skill](skills/mutracer-runpod/SKILL.md) to render on a RunPod
Serverless endpoint.
