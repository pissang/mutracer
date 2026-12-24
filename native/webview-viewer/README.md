# MuTracer Viewer

The desktop version of the [web viewer](../../viewer/README.md), rendering with
the native renderer.

## Install a release

Download the archive for your platform from the
[native releases](https://github.com/pissang/mutracer/releases?q=native-v&expanded=true):

| Platform | Archive | Requirements |
| --- | --- | --- |
| macOS arm64 | `MuTracer-Viewer-VERSION-macos-arm64.zip` | macOS 14.0 or later |
| Linux x64 | `MuTracer-Viewer-VERSION-linux-x64.tar.gz` | Vulkan driver, GTK 3 and WebKitGTK 4.1 (2.40 or later) |
| Windows x64 | `MuTracer-Viewer-VERSION-windows-x64.zip` | DirectX 12 or Vulkan driver, Microsoft WebView2 Runtime |

On macOS, unzip the archive and move **MuTracer Viewer** to Applications. The
app is signed and notarized. On Linux, extract the archive and run
`MuTracer-Viewer/mutracer-viewer`; on Debian and Ubuntu, install the
libraries with `sudo apt install libgtk-3-0 libwebkit2gtk-4.1-0 libvulkan1`.
On Windows, extract the archive and run `MuTracer-Viewer\mutracer-viewer.exe`.
The executable is not code-signed, so SmartScreen may ask you to confirm the
first launch.
Each archive has a `.sha256` checksum beside it.

## Use the viewer

The app opens without a local server. Use **Open**, drop files or a folder, or
choose an example. A local `.gltf` also loads its referenced buffers and images.
Models opened with **Open** or a command-line path reopen from their original
paths after restarting; keep the model and its referenced files unchanged. URLs need the remote
server's CORS permission.

Choose a [sketch](../../docs/sketches.md) in **Examples** to use its custom
controls and cameras. Animated sketches also have a timeline. Opening a
sketch or choosing **Reset all** requires an internet connection.

The viewport offers **Orbit**, **Fly**, and **Walk**. See
[camera navigation](../../docs/viewer.md#camera-navigation) for controls and
the examples that open in Walk mode.

[Image and animation exports](../../viewer/README.md#export) use an OS save
dialog. Code export produces a JavaScript scene setup.

Open **Debug** to see GPU pass and per-sample times. During temporal preview,
the panel breaks out path tracing, the temporal window, denoising and
presentation. The graph shows the interval between displayed frames.
Unavailable GPU measurements appear as a dash.

## Options

- The rendering backend menu offers hardware ray tracing where supported,
  software traversal and available GPUs. Changing device or traversal restarts
  the app. Unsupported HWRT scenes can fall back to software.
- HDR output is available when the window surface supports extended linear
  sRGB. Unsupported surfaces stay SDR; PNG exports stay SDR.
- JNLM and OIDN run on the native renderer. The optional Windows DLSS RR package
  exposes Ray Reconstruction when its NVIDIA runtime is active. Independent exports use OIDN when Ray Reconstruction is selected.

## Requirements and limits

macOS uses WKWebView. Windows needs Microsoft WebView2 Runtime. Linux needs
GTK 3 and WebKitGTK 4.1 version 2.40 or later, with either Wayland or X11.
macOS and Windows place the controls over the native viewport. Linux uses a
separate control window and viewport; place them side by side.

MaterialX height baking can take longer than in the web viewer.
The BVH builder selector is unavailable. Environment and background rotations
support yaw only. Imports are limited by available memory and the
[scene and texture limits](../docs/scene-format.md#limits). Large models can
need substantially more RAM than their file size. GPUOpen
retains the web viewer's package download limit. Image and denoising output can
differ between the browser and native backends. See the
[known native rendering limits](../README.md#limitations).

If the interface crashes on macOS, the app restores the default scene and shows
an error. Unsaved edits are lost, and the interrupted file is not reopened
automatically.

If GPU rendering fails, accumulation stops and the viewer shows the error.
Use **Restart renderer** beside the sample count to restart the app. You can
also choose Software traversal from the backend menu.

## Build from source

From the repository root, after the [native build setup](../README.md#build-from-source):

```sh
npm run native:viewer
npm run native:viewer -- /absolute/path/model.glb
npm run native:viewer:build
```

`npm run native:viewer` builds and opens the app; `native:viewer:build` only
builds it.

See [viewport preview settings](../../docs/viewer.md#viewport) for Native OIDN 3 Temporal behavior and limitations.
