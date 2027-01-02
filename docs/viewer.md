# Using the viewer

Drop a GLB or a glTF folder into the [web viewer](https://mutracer.meimu-studio.com/viewer/)
or open a scene from **Examples**. For the desktop app, see
[MuTracer Viewer](../native/webview-viewer/README.md).

## Examples

The **MuTracer collection** includes models and [sketches](sketches.md) with
custom controls, camera views and animations. Choose **glTF Research Scenes**
to browse the [research collection](https://github.com/ErfanMo77/gltf-research-scenes).
Research scenes download on demand from GitHub. Their cards show approximate
download sizes and link to the author credit, glTF conversion and license.
Research scenes open with **Ground shadow** off. Enable it in **Lighting**.

On desktop, choose **Pin to right panel** in Examples to keep the collection
open while loading models. **Unpin examples** returns it to the popover.
The pinned layout is saved in this browser.

glTF/GLB imports include directional, point and spot lights and emissive meshes.
Benchmark scenes also load their sunlight and available environment maps.
Under **Lighting → Environment**, **Scene lighting** is available only when the
model provides lights or environment lighting. Choose it to use the imported
lighting alone, or select an HDRI or Studio to add lighting. Emissive materials
still work with HDRI and Studio. Environment maps add download time and are
resampled to at most 2K width. If a source map is missing, the model still opens
and the Lighting panel explains which map is unavailable; choose an environment
there to replace it.

Some MuTracer collection examples use their own tone mapping and bloom.
Those overrides reset when you leave the example.

## Camera navigation

Choose **Orbit**, **Fly**, or **Walk** in the viewport's camera controls.
**Sunlit Apartment**, **Dustfall**, and **Solstice** open in **Walk**.
Sunlit Apartment starts at its **Entry** camera.

- **Orbit** uses drag to rotate, right-drag to pan, and scroll to zoom.
- In **Fly** or **Walk**, click the viewport to capture the mouse. Move the
  mouse to look around and press **Esc** to release it. You can also drag to look
  with the mouse released. Use **WASD** or the arrow keys to move and hold
  **Shift** to move faster. In **Fly**, **Q** descends and **E** rises.
- With the mouse released, **Alt-click** selects an object in **Fly** or **Walk**.
  If the browser or desktop disallows mouse capture, drag to look.
- **Walk** keeps movement level as you look up or down. In the three examples
  above, it also follows nearby floors, climbs small steps, and checks for walls.
  For large height changes or to move freely through geometry, use **Fly**.

Models with authored cameras start with a preset view or their first camera.
Use the camera menu to return to an authored view. You can also apply an
imported camera from the scene tree. **Reset view** returns to the selected
sketch view, and **Fit to model** frames an imported model. **F** does either
when the viewer controls have focus. Reopening an imported model restores its
saved camera selection.

Picking an object in the viewport reveals it in the scene tree and scrolls it
into view. Selection follows the rendered geometry, including
[displacement on WebGPU](materials.md#displacement) and alpha-cutout holes;
it becomes available once the scene is ready to render.
Material rows start collapsed; expand a mesh to see its materials.

## Model cache

The viewer caches prepared BVHs to speed up reopening unchanged models.
Models still need to be loaded and decoded. The cache has a 4 GiB browser-storage
budget; entries are removed as space is needed. Cached data is reused only when
geometry, displacement and BVH settings match. Loading still works if storage
is unavailable or full.
Clear the site's browser storage to remove the cache.

## Viewport

With **Final** output and **Denoise** enabled, OIDN 3 Temporal reconstructs
the preview as you move the camera, edit the scene or play an animation.
Turning off **Denoise** shows raw previews.

Under **Render → Viewport**, choose how the viewer responds to motion.

| Control | Default | Effect |
| --- | --- | --- |
| Preview frame budget | 100 ms | Raise it for detail or lower it for faster feedback. The viewer adjusts resolution toward this target (16–500 ms). |
| Preview bounces | 4 | Raise it to see more indirect light during interaction. |
| Final handoff samples | 2 | After motion stops, keep the preview visible until the final render reaches this sample count or the sample limit, whichever is lower. Live denoising also waits for a filtered image. |
| Keep temporal preview | Off | Stay at preview quality after motion stops. Each new frame adds one sample per pixel until **Max samples**. This replaces the handoff to the final render. |

New renders in **Export** use their own quality settings.
Reduced resolution can hide fine detail. Sudden changes in lighting,
materials or visibility can leave brief trails. Loading another model,
switching cameras or changing the tracing or output resolution clears history.

- The web viewer downloads about 1.8 MB of OIDN 3 weights on first use. It uses the regular preview while loading or if reconstruction fails.
- The desktop viewer bundles the weights. Its OIDN 3 preview requires depth of field to be off. Active DLSS Ray Reconstruction takes precedence.

## Export

Use **Export → Still** for a PNG or scene-linear OpenEXR. For animation,
choose **Turntable** to orbit the current pose or **Scene clip** to play a
selected glTF clip. Choose MP4 or WebM for video, PNG ZIP for transparent
frames or EXR ZIP for HDR. See [export settings and limits](../viewer/README.md#export).

To render a sketch timeline, run its trusted `.mjs` file as a
[Node shot module](../cli/README.md#shot-modules). The viewer's **Scene clip**
option is unavailable for sketches.

## MaterialX

Import a `.mtlx` file with its textures, a ZIP containing them, or a folder.
Drop it on an object to replace that object's material and select it. Over empty
space, the drop replaces the selected material, or asks for a target if nothing
is selected. Dropping on the material panel replaces the material shown there.
To replace a single texture, drop a PNG, JPEG, WebP or AVIF image on its slot,
or click the slot to choose a file.

Choose **GPUOpen** in the material panel to search the
[GPUOpen MaterialX Library](https://matlib.gpuopen.com/main/materials/all), filter
by category and pick a package; **1k 8b** is selected when available. Follow
each material's license when sharing it. MIT and CC0 packages download directly;
other licenses link to GPUOpen. Packages over 128 MiB cannot be applied. Cancelling,
closing the browser, choosing another target or a failed download keeps the
existing material.

The **MaterialX** preset category holds 55 procedural samples, from
car paint, woods, stones, metals and leathers to textiles, tiles, glass and seven
emissive materials. They use graph nodes. Natural materials such as wood, stone,
metal and glass use object-space position and scale with the model; woven,
tiled, plated and other repeating patterns use UV0 and expose a repeat count.
Default repeats assume square UV units; on a UV sphere, halve the V repeat.
Moss, verdigris, stains and rust runs follow an **Up** input in world space
(scene +Y by default), so rotating the object moves them.

### Imported materials

The viewer converts the first material in the shallowest `.mtlx` document with
the library's [MaterialX parser](materialx.md), which lists the supported surface
models. The material panel shows when a graph compiles or falls back, and the
browser console lists each unsupported node and port. When a
network can also be baked into ordinary maps, those maps are the fallback during
compilation and after a failure. Missing images use the node default
with a warning. Imported graphs, images and maps are saved with the cached model
and take part in undo and reset.

### Displacement

Scalar MaterialX displacement imports as a height map, applied on WebGPU only.
A single image with height scale and bias keeps its pixels. Other networks that
depend on one UV set are baked in the background at the largest input image size,
or 1024 × 1024 without images, on the GPU when available. Baked heights are an
8-bit PNG normalized to their range, adding up to `(max - min) / 510` of error,
and cover one 0–1 UV tile, so repeats can show seams. Networks using position,
geometric normals, the shading frame or both UV sets report a diagnostic and
leave displacement off. Vector displacement is unsupported.

Without a displacement connection, the viewer offers package images with
`height`, `displacement` or `disp` in their file name. In **Displacement**,
choose a **Package height map**, click **Apply height map**, then adjust
**Scale** (initially 1% of the mesh's longest dimension) and **Bias**. Set both
to `0` or remove the texture to turn it off. The map uses a surface image's UV
repeat and offset when possible, otherwise UV0; adjust **Wrap & repeat** on the
displacement slot if needed.

## Sharing viewer settings

Add settings to a viewer link to override the recipient's saved preferences.
For example, open the viewer with HDR output enabled:

```text
https://mutracer.meimu-studio.com/viewer/?hdrOutputEnabled=true
```

Combine settings with `&`, and use `#model=…` to choose an example:

```text
https://mutracer.meimu-studio.com/viewer/?hdrOutputEnabled=true&maxSamples=128#model=crystal-lens
```

The viewer updates the URL as lighting, render and display settings change.
Copy the address bar to share those settings and the selected example model.
Settings also work in the hash, such as `#model=crystal-lens&hdrOutputEnabled=true`.
A link with only `#model=…` opens the example with its own render settings, as
the Examples menu does. Settings in a link win over the example's.

### Options

Parameter names match the viewer settings and are case-sensitive:

| Group | Parameters |
| --- | --- |
| Lighting | `lighting`, `studioPreset`, `studioIntensity`, `studioRotation`, `studioSize`, `studioAmbient`, `studioAmbientColor`, `envId`, `envIntensity`, `envRotation`, `envResolution`, `skyTime` |
| Background and ground | `background`, `backgroundColor`, `groundedHeight`, `groundedRadius`, `groundShadow`, `groundOpacity` |
| Quality | `maxSamples`, `bounces`, `resolutionScale`, `resolutionHeight`, `outputAspect`, `samplingPattern`, `bvhBuilder`, `clamping` |
| Caustics | `caustics`, `causticLightTracing`, `causticPhotonMapping` |
| Preview | `keepTemporalPreview`, `previewHandoffSamples`, `previewFrameBudgetMs`, `previewBounces` |
| Denoising | `denoise`, `denoiseModel`, `denoiseWhileConverging`, `jnlmStrength`, `jnlmSearchRadius`, `jnlmPatchRadius`, `jnlmAlbedoBandwidth`, `jnlmNormalBandwidth`, `jnlmIterations`, `oidnModel`, `oidnMaxTileSize` |
| Display | `hdrOutputEnabled`, `toneMapping`, [`agxContrast`](./api.md#agx-contrast), `exposure`, `contrast`, `saturation`, `temperature`, `tint`, `bloomIntensity`, `bloomThreshold`, `bloomRadius`, `vignette`, `output` |
| AOV visualization | `aovDepthFar`, `aovPositionScale`, `aovMotionScale`, `aovIdComponent` |

Booleans accept `true`/`false` or `1`/`0`. Numbers must be finite and within
the setting's supported range. Colors use URL-encoded hex, for example
`backgroundColor=%232a2b30`. Use `null` for automatic `groundedHeight` or
`groundedRadius`, or to clear `resolutionHeight` or `outputAspect`.
Choices use the setting's value, for example
`toneMapping=agx`, `envResolution=2k` or `denoiseModel=jnlm`.

With HDR output off, select **AgX** under **Render → Color** and adjust
**AgX contrast**, or open `?toneMapping=agx&agxContrast=1.4`. Switching to
another tone mapper removes `agxContrast` from the link.

Valid query parameters take priority over hash parameters, then saved local
preferences, then defaults. Unknown parameters and invalid values are ignored.
Explicit defaults such as `hdrOutputEnabled=false` remain in the link so they
can override a recipient's different preference. When the viewer updates the
address, settings move into the hash; unrelated query parameters are preserved.

### Caveats

HDR output requires WebGPU, an HDR display and a compatible browser. Unsupported
devices fall back to SDR.

Links do not include uploaded models or environments, camera state, material
edits, object visibility or panel layout. Camera state continues to follow the
locally saved view for the current model. URL settings are applied on page load;
reload after editing parameters in the address bar.
