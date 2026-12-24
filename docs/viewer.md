# Using the viewer

Open **Examples → MuTracer collection** for models curated for this viewer, or
**Examples → glTF Research Scenes** for the independently maintained
[glTF Research Scenes](https://github.com/ErfanMo77/gltf-research-scenes) collection.
Research scenes download on demand from GitHub. Their cards show approximate
download sizes and link to the author credit, glTF conversion and license.
Large scenes need more memory.
glTF Research Scenes load with **Ground shadow** off; you can enable it in Lighting.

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

On WebGPU, moving the camera, editing the scene or playing animation starts an
interactive preview automatically. With Final output selected and Denoise enabled,
OIDN 3 Temporal reconstructs the preview. Both the tracing and OIDN output
resolutions adapt toward the **Render → Viewport → Preview frame budget**
(16–500 ms, default 100 ms or 10 FPS). A larger budget allows more detail at a
lower frame rate. Resolution changes use sustained frame timings.
Lower resolutions must improve frame time. Higher resolutions must fit the frame
budget, or preserve frame time when resolution changes cannot reach the target.
An unsuccessful change returns to the previous resolution.
When OIDN outputs a smaller image, EASU upscales it to the viewport. Set
**Render → Viewport → Preview bounces** to adjust the interactive path depth
(default 4). Smaller previews can lose fine detail.
The viewer can fall below the target frame rate when reducing resolution offers little benefit.

The WebGPU preview keeps history through lighting, material and sampling edits.
Fine details stay more stable, but sudden brightness changes can take several
frames to catch up. Loading another scene, cutting to another camera or
changing the tracing or output resolution starts fresh.

OIDN 3 downloads about 1.8 MB of weights on first use. The regular preview
takes over while weights load or if OIDN 3 cannot run, for example when GPU
memory is insufficient. Final renders and image exports use their own resolution
and denoiser settings.

After motion stops, WebGPU holds the last temporal image while the final render
accumulates. Set **Render → Viewport → Final handoff samples** to choose how
many samples per pixel the final image needs before taking over. The default is
4, or the configured sample limit if lower. With live denoising enabled, the
viewer also waits for a denoised image at or above that sample count. Camera
inertia and the in-flight preview frame finish before final accumulation starts.
Scene edits need 150 ms without changes. Opaque SDR views briefly fade into the
final image when reduced motion is off. Previews include ground shadows when enabled.

The Native Viewer uses the same preview frame budget and bundled OIDN 3 Temporal
weights for full-frame pinhole views, reconstructing to the viewport within a
1–3× scale.
It also uses the same preview bounces and handoff controls. Active
DLSS Ray Reconstruction takes precedence when denoising is enabled. Disabling
Denoise uses raw preview samples on both backends.

### Radiance cache

**Radiance cache** is on by default in the WebGPU and Native viewers. On WebGPU,
the final viewport render can reuse the preview's cache for its first eight
samples. Native uses the cache during progressive viewport rendering. With OIDN,
the benefit is concentrated in the first few frames. Cached samples can brighten
small regions at low sample counts. This fades as more full-path samples
accumulate. Independent image exports trace full paths from the start.

The viewer remembers your choice.
See [reuse indirect lighting](progressive-rendering.md#reuse-indirect-lighting)
for repeatability and the library's raw-render sample limit.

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
| Lighting | `lighting`, `studioPreset`, `studioIntensity`, `studioRotation`, `studioSize`, `studioAmbient`, `studioAmbientColor`, `envId`, `envIntensity`, `envRotation`, `envResolution` |
| Background and ground | `background`, `backgroundColor`, `groundedHeight`, `groundedRadius`, `groundShadow`, `groundOpacity` |
| Quality | `maxSamples`, `bounces`, `resolutionScale`, `samplingPattern`, `bvhBuilder`, `clamping`, `previewHandoffSamples`, `previewFrameBudgetMs`, `previewBounces` |
| Denoising | `denoise`, `denoiseModel`, `denoiseWhileConverging`, `jnlmStrength`, `jnlmSearchRadius`, `jnlmPatchRadius`, `jnlmAlbedoBandwidth`, `jnlmNormalBandwidth`, `jnlmIterations`, `oidnModel`, `oidnMaxTileSize` |
| Display | `hdrOutputEnabled`, `toneMapping`, [`agxContrast`](./api.md#agx-contrast), `exposure`, `contrast`, `saturation`, `temperature`, `tint`, `bloomIntensity`, `bloomThreshold`, `bloomRadius`, `vignette`, `output` |

Booleans accept `true`/`false` or `1`/`0`. Numbers must be finite and within
the setting's supported range. Colors use URL-encoded hex, for example
`backgroundColor=%232a2b30`. Use `null` for automatic `groundedHeight` or
`groundedRadius`. Choices use the setting's value, for example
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
