# MuTracer shot v1

A shot is a UTF-8 JSON file. Set `version` to `1` and give the shot an
`output.duration`, at least one object and a camera. Use metres, degrees and
seconds in a right-handed, Y-up world. Cameras and lights point along local
−Z. Color triples use linear RGB and can exceed 1.

See the [JSON Schema](mutracer-shot-v1.json) for fields and individual ranges.
The [CLI guide](../guide.md#authoring) shows how to author procedural shots and
turntables.

## Output and animation

Set `output.preset` to `draft`, `fast`, `balanced`, `high` or `final` for
[video defaults](../../../docs/animation.md#quality-and-timing).
Explicit output fields override preset defaults.

Without a preset, output defaults are 1280 × 720, 24 fps, 32 samples per pixel, fixed seed
12345, OIDN, the hardware tracer and AgX with a linear exposure of 1.
Frames are numbered from 0. Frame `i` evaluates the shot at `i / fps` seconds, and
`ceil(duration × fps)` frames are produced. Duration excludes its endpoint.

Set `output.render` for bounce depth, caustics, clamping, sampling pattern,
direct-light candidates, dispersion, bevel and alpha blending. An omitted
`bounces` retains the video CLI default of 6. Set `bounces: 3` to match the
browser's default. `directLightCandidates` defaults to `"auto"`, which selects
1, 4 or 8 from the lights sampled in each frame. Set an integer from 1 to 16
to fix the count.

`seed: "frame"` uses `seedValue + i` modulo 2³². With
`sampleSequence: "frame"`, frame `i` uses `sampleSequenceOffset + i × spp`
at the effective samples per pixel. `sampleSequence` defaults to `"frame"` for
`"temporal"` and `"oidn3Temporal"`, otherwise `"fixed"`. The seed mode defaults
to `"fixed"` and the base offset to 0. Sample indices must fit in an unsigned 32-bit
integer. To keep the sampling ranges used by another renderer, match its
frame index, seed, sample count and offset. OIDN 3's initial warmup advances
the frame sample sequence by the configured warmup count. See
[OIDN 3 Temporal](../guide.md#oidn-3-temporal).

Set `output.display.toneMapping` and `toneMappingExposure` to use the browser
tone-mapping name and a nonnegative linear exposure multiplier. A multiplier
of 2 doubles the exposure. For AgX, set `output.display.agxContrast` to a
number or a keyframe track. See [AgX contrast](../../../docs/api.md#agx-contrast)
for the Blender settings.

Set `output.display.autoExposure` to `{}` to adapt to scene brightness or omit
it to keep manual exposure. The [automatic exposure options](../../../docs/api.md#automatic-exposure)
are constant for the shot. The CLI supplies frame time. For consistent adaptation,
render the shot in order from the start. A partial render can begin with a different exposure.

Use these additional `output.display` fields for color and lens effects.
Each accepts a number or a keyframe track in a JSON shot.

| Fields | Range |
| --- | --- |
| `contrast`, `saturation`, `bloomIntensity`, `bloomThreshold` | 0 or higher |
| `temperature`, `tint` | −1 to 1, with 0 neutral |
| `vignette`, `bloomRadius` | 0 to 1 |

Set `bloomIntensity` to 0 to disable bloom.

The schema marks compatible older spellings as
deprecated, and `validate` reports the replacement for each one.

Use `denoise: "none"` for raw frames and `"oidn"` for the bundled Standard
model. The Node platform package includes the Large weights. To provide
your own set for `"cleanAuxLarge"`, put `rt_hdr_calb_cnrm_large.tza`,
`rt_alb_large.tza` and `rt_nrm_large.tza` in one directory and set
`MUTRACER_OIDN_WEIGHTS` to it. The three files are available in
[oidn-weights 2.3.0-1](https://cdn.jsdelivr.net/npm/oidn-weights@2.3.0-1/).
Large takes more time and GPU memory because it filters the guides first.

For past-only OIDN 3 reconstruction, including `output.temporal.warmupFrames`, see
[OIDN 3 Temporal](../guide.md#oidn-3-temporal).

For builtin denoising, set `output.denoise` to `"temporal"`. Use `render` at stride 1.
The CLI uses the Large weights above when available. Otherwise it uses bundled weights and reports warning `W3`.

| `output.temporal` option | Behavior |
| --- | --- |
| `mode` | `"offline"` (default). |
| `strength` | How much history to trust, 0–1. The default 0.5 adds up to four frames per side for stationary surfaces when tracking reflections with automatic history invalidation. Higher values can reduce flicker and add latency, memory use and trails. See [strength](../../../docs/temporal-denoising.md#strength). |
| `motionBlur` | Set `{"shutterAngle":120}` for [vector motion blur](../../../docs/temporal-denoising.md#vector-motion-blur) from camera and object motion. Use 0° (default, off) through 360° (one frame). |
| `reflectionMotion` | `"auto"` (default) enables reflection motion for smooth reflectors when the GPU budget allows. `false` disables it. `true` requires it. File sequences use the scene at time zero even on resume. Stills and streams use the first submitted scene. See [capture cost and limits](../../docs/denoising.md#offline-animation). |
| `historyInvalidation` | `"auto"` (default) reacts to scene and material changes. Choose `"manual"` when supplying shot boundaries yourself. |
| `cuts` | Frame indices or `{"time": seconds}` entries. Each begins a new segment at the first frame at or after the cut. Default empty. |
| `memoryBudget` | Maximum estimated temporal GPU bytes. Tighter budgets shorten or remove the extra window before disabling automatic reflection tracking. A budget below the minimum plan fails. |

The CLI rejects unknown `output.temporal` fields. Manual history invalidation
or disabled reflection tracking skips the extra window at any strength.

`mutracer validate` estimates `cost.temporal` assuming smooth reflectors for
`"auto"`. The `temporal` event from `mutracer render` shows the request and
the effective settings in `temporal.requested` and `temporal.selected`.
A budget or device limit that shortens the windows or disables automatic
reflection motion sets `temporal.reduced` to true. Keep the frame directory
intact to resume. Use a new directory if the selected settings have changed
or if `temporal-plan.json` is missing or lacks the selected `strength`.

At default strength the first output needs 23 future frames with the full
extra window or 19 without it. A partial render samples neighboring frames
outside the requested range. At shot boundaries it uses the available neighbors.
A temporal EXR contains the stabilized display-linear result.

An animatable value can be a constant or a channel such as
`{"keys":[[0,0.2],[1,0.65]],"ease":"inOutSine"}`. Use strictly increasing
times in `[0, duration]` and the same value shape at every key. A channel holds
the first and last values before and after its keys. Easing applies per
interval. `step` holds the earlier key until the next key's exact time.
`{"bezier":[x1,y1,x2,y2]}` maps normalized time through a cubic curve from
(0, 0) to (1, 1). The four control coordinates must be in [0, 1].

Rotation channels accept XYZ Euler angles or XYZW quaternions for the whole
channel. Euler matrices use `Rx · Ry · Rz` and angles interpolate component-wise.
Quaternions are normalized and follow shortest-arc spherical interpolation.
A zero quaternion is invalid. Object transforms apply scale, then rotation,
then translation.

## Objects, framing and lights

Give each object a unique `name` and one source, either an asset name pointing
to glTF/GLB, a primitive `shape`, or indexed `geometry`. The plane lies in XZ
with +Y normal. Box and sphere are centered at the origin. `size` is the plane
width, cube edge or sphere diameter and defaults to 1 metre. A glTF
`fit.height` scales its loaded bounds uniformly to that height, centers the
footprint on the origin and sets the base at Y = 0 before the object's
transform. An `instances` asset adds matrices in object space.

A camera or light target can be a point, a point channel or an object name.
A named target updates to the center of that object's current bounds. Camera
orbits around a named object use its bounding sphere and the smaller of the
horizontal and vertical fields of view. `distance: 1` fits that sphere in the
frame. For a point target, distance is in metres. Orbit azimuth starts at +Z
and moves toward +X. Positive elevation moves toward +Y. Positions and targets
must define a nonzero direction. The camera defaults to vertical FOV 45°.

Set `fStop` for depth of field, `focusDistance` in metres and `sensorHeight`
in millimetres. Defaults are 0 (pinhole), 10 and 24. Each numeric field can
be keyframed. `focusDistance` can also name an object. Each frame focuses on
the plane through its current bounds center, perpendicular to the viewing
direction. Keep the focus object in front of the camera.

Light properties are in scene units. Rect sizes give full width and height,
disk and sphere sizes use radius, and cylinders use radius and full length.
Spot lights take a full cone angle in degrees. Choose a nonnegative intensity
and linear RGB tint. Omitted intensity and color
are 1 and white. The environment defaults to black. A map lights the scene and supplies the
background unless a solid color is specified. A color alone supplies both
constant illumination and the background. Intensity scales ambient light and
map backgrounds. Rotation affects environment maps.

## Volume fog

Add `volumes` at the top level of a shot. Both tracers support up to eight
static boxes or ellipsoids. Omit the array for clear air.

```json
{
  "volumes": [{
    "bounds": {"min": [-16, -5, -11.5], "max": [10, 15, 9]},
    "density": 0.01,
    "color": [0.91, 0.87, 0.79],
    "anisotropy": 0.25,
    "heightFalloff": 0.12,
    "noise": {"size": [8, 1.5, 8], "warp": 0.5},
    "edgeFade": 0.2
  }]
}
```

Use local `bounds` and set `shape` to `"box"` (default) or `"ellipsoid"`.
`transform` accepts 16 column-major values for an invertible affine
local-to-world matrix. Scaling changes the shape. Density stays in world
units. With `heightFalloff`, density decays along world +Y from `baseHeight`,
which defaults to the shape's lowest world Y.

The [SceneVolume fields](../../../docs/api.md#scenevolume) give ranges and
defaults. Noise stays in world space. Noise and edge fading can increase
render time and the number of samples needed for clean shadows. Overlapping
volumes add extinction. Set `density` to 0 to disable a volume.

Fog works with temporal denoising. For surface caustics, set `lightTracing`,
`photonMapping` or both to `true` under `output.render.caustics`. Both default
to `false`. The usual [material graph limits](../../docs/scene.md#material-graphs)
on casting caustics apply.

Fog attenuates surface caustics. Scattering in the fog still uses ordinary
path tracing, so light shafts may need more samples.

## Assets and limits

File references are relative to the shot's directory. glTF dependencies are
relative to the glTF itself. Use local files. An object material overrides glTF
materials when specified, otherwise imported materials are retained. Texture
maps reference `image` assets. A material `asset` references a MaterialX
document and `inputs` names its exposed numeric interfaces. A glTF animation
channel selects a named clip and explicit clip time in seconds. Clip time clamps to the clip's range. A glTF clip and a separate instance
sidecar cannot be combined on one object.

The built-in `catalog:animated-card` glTF is a procedural CC0 sample. A
render using it records its attribution in `credits.txt` alongside the frames.

Use OpenPBR property names such as `baseColor`, `specularRoughness` and
`transmissionScatter`. Numeric values are animatable. Set a texture slot
such as `map`, `normalMap` or `fuzzColorMap` to the name of an image asset.
Supply each property once. See the
[material schema](mutracer-shot-v1.json#/$defs/material) for all properties and
[OpenPBR material options](../../../docs/materials.md) for their
effects.

MaterialX selects the first surface in a local UTF-8 `.mtlx` file. It accepts
OpenPBR, Standard Surface, glTF PBR and USD Preview Surface inputs supported
by the [material graph](../../../docs/materialx.md). Use `graph/input` to
disambiguate a named input. Unsupported shaders, nodes and inputs produce
validation errors (exit code 2) with their material and XML locations.
File reads and invalid UTF-8 produce asset errors (exit code 3). Use a shot
`displacementMap` for displacement.

Inline positions, normals and UVs are arrays of triples or pairs. Indices
are a flat list of zero-based triangle indices. Use inline geometry for up
to 10,000 vertices and 30,000 indices, or [binary sidecars](sidecars.md) or
glTF for larger meshes. Normals and UVs must match the position count.

Unknown keys, duplicate object names, invalid references and values outside
their ranges are validation errors. The CLI reports a JSON pointer and a
correction when available. Schema validation covers JSON structure. Asset
decoding, reference types, key order, effective camera placement and total
pixel and memory limits are checked separately. Output is limited to
16,777,216 pixels and 8,192 pixels per edge. See the
[native scene limits](../../docs/scene-format.md#limits) for geometry and textures.
