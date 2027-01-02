# Scene updates and animation

Edit the scene, arrays and resources in place. Call `engine.update()` once
per frame to commit scene and camera edits. Each render uses the last committed
values and restarts at its next refine when those values change.

Replacing the camera with one that has the same transform, projection and
lens settings preserves accumulated samples and temporal history. Use
[`sequence.reset()`](./temporal-denoising.md) to start a new shot. See
[progressive rendering](./progressive-rendering.md) for preview selection.

## What to do after a change

`engine.update()` compares the scene with its last commit. It detects every
property assignment, membership change and small value such as matrices,
material parameters, light parameters and background fields. It does not read
the contents of large arrays or images, so in-place edits to them need a
notification first:

| Edited in place | Notification |
| --- | --- |
| Texture pixels or UV-array elements | `texture.markUpdated()` |
| Vertex attributes; indices and `materialIndex` unchanged | `geometry.markVerticesUpdated()` |
| Indices, `materialIndex` or other geometry data | `geometry.markUpdated()` |
| `instancedMesh.transforms` elements | `instancedMesh.markTransformsUpdated(start?, count?)` |
| `instancedMesh.colors` elements | `instancedMesh.markColorsUpdated(start?, count?)` |
| Both instance matrices and colors | `instancedMesh.markUpdated()` |

Everything else, including the camera, `scene.meshes`, `mesh.transform`,
`mesh.visible`, replaced geometry, materials, textures or arrays, and
`instancedMesh.count`, needs only `engine.update()`. Engine BVH settings also
take effect at the next update; see [BVH](./bvh.md).

```ts
mesh.transform[12] += 0.1;           // detected
material.specularRoughness = 0.6;    // detected
// ...edit texture pixels...
texture.markUpdated();               // pixels: notify
engine.update(); final.refine(); engine.display.present(final);
```

With RenderLoop, edit sources before the next tick; the loop calls sync.update
and engine.update. THREESync sends resource notifications for you. See
[Three.js](./threejs.md#keeping-scenes-in-sync).

## Update costs

`engine.update()` checks every mesh and distinct material, even when only one
object changed. The cost of the next refinement depends on the edit.

| Edit | Work |
| --- | --- |
| Material parameters | Repack material parameters; emission also refreshes light sampling |
| `mesh.transform`, instance matrices | Refit the top-level BVH; small edits limit instance uploads to affected ranges |
| Vertex attributes with unchanged storage and topology | Refit or rebuild the changed BLAS, upload that geometry, and refresh bounds of every instance sharing it |
| `mesh.visible` | Rebuild the top-level BVH and instance data; geometry, BLASes and materials stay on the GPU |
| Add, remove or reorder single-material meshes without displacement or `materialIndex` | Same as visibility, plus the material table when the set of materials changes; new geometry builds and appends only its own BLAS and vertex data. See [adding and removing](#adding-removing-and-reassigning-meshes) |
| Texture references, such as `material.map = other` | Rebuild the texture atlas, or with bindless bindings upload the newly referenced images; geometry and BVHs are untouched |
| [Volume](./api.md#scenevolume) bounds, density or noise | Restarts accumulation. Enabling noise or edge fading for the first time can trigger shader compilation. |
| Material graph values or structure | Parameter repack, or a background compile; see [material graph edits](#material-graph-edits) |
| Displacement, array replacement, or incompatible geometry/material structure | [Full mesh update](#full-mesh-updates) |

## Transforms

Edit `mesh.transform` in place while retaining the mesh objects and the
`scene.meshes` array. MuTracer refits the top-level BVH over the
changed instances. Small edits upload only the affected instance ranges; large
edits can upload the whole top-level BVH and instance buffer. Geometry and BLAS
data stay resident.

## Visibility

Set `mesh.visible = false` (default `true`) to hide a mesh without removing it:

```ts
lamp.visible = false;   // detected
engine.update();
```

A hidden mesh renders exactly as if it were removed from `scene.meshes`: it is
not seen by the camera, casts no shadows, takes no part in indirect light,
emits no light and is not sampled as a light, and is absent from picking and
AOVs. Unlike removal, its geometry, BLAS and materials stay resident, so showing
it again does not prepare mesh data. `InstancedMesh.visible` hides the whole
batch; to hide single instances, reduce `count` or split the batch.

Caveats: hidden meshes keep their materials' shader features prepared. Hiding
or showing the last emissive mesh can still change the shader, as removing or
adding it would. A mesh that is hidden when the scene is first committed is
prepared in full and costs the same as a visible one.

## Instanced meshes

Use `InstancedMesh` for many copies of the same geometry and materials:

```ts
const batch = new InstancedMesh(geometry, material, {count: 1000});
// Omitted transforms initialize every local matrix to identity.
for (let i = 0; i < batch.count; i++) batch.transforms[i * 16 + 12] = i * 2;
batch.markTransformsUpdated();
scene.meshes.push(batch);
engine.update();

batch.transforms[16 + 12] += 1;
batch.markTransformsUpdated(1, 1); // start/count are in instances, not floats
engine.update();
```

`transforms` contains column-major Float32 matrices; the constructor retains a
supplied array. Each world matrix is `batch.transform * transforms[i]`, so the
inherited `position` and `lookAt` move the whole batch. Every instance uses the
same material list, selected by the geometry's `materialIndex` exactly as for Mesh.

`count` selects an active prefix and must be a nonnegative integer within the
transforms and colors array capacity. Shrinking it retains the stored matrices; increase it again to
reactivate that prefix. To grow beyond capacity, assign a larger Float32Array
with the previous prefix copied. The default count and capacity come from the
constructor. Empty batches are supported.

Optional `colors` contains linear RGB multipliers, three Float32 values per
instance; omitted colors are white. The array is retained and must hold at least
`3 * count` values. All materials of an instance share its color. Colors multiply
baseColor after texture sampling, and emissionColor only for unlit materials.
They do not affect alpha, other layer colors, non-unlit emission or light sampling.
Values are not clamped; results for nonfinite colors are undefined.

```ts
batch.colors = new Float32Array(batch.count * 3).fill(1); // replacement: detected
batch.colors.set([0.2, 0.6, 1], 3);
batch.markColorsUpdated(1, 1);
engine.update();
```

After editing both matrices and colors, call `batch.markUpdated()` to notify
both for all active instances. This does not notify geometry or material edits.
For edits to just one array, use the dedicated notification (default range: all
active instances):

| Notification | Work avoided compared with `markUpdated()` |
| --- | --- |
| `markTransformsUpdated(start?, count?)` | Copying unchanged instance colors |
| `markColorsUpdated(start?, count?)` | Copying instance matrices and refitting or rebuilding BVHs; only instance colors are uploaded |

Each notification advances the read-only `version` once, initially zero.
Replacing either array, removing colors, and changing count are detected automatically.
Arrays are copied into the engine snapshot on their own version or storage change;
unnotified edits remain uncommitted even when another scene resource changes. Call
`engine.update()` before refining or converging.

Caveats: individual instances have no names, transforms or materials as JS
objects. Use separate batches for distinct material sets. Nonfinite world
matrices are excluded, as with Mesh.
The notification range is validated. Notifications still commit the whole array;
only matrices whose values changed need new instance records. Copying and comparing
that array costs time proportional to its capacity, even for a small edit. Many
updates without refining can require refreshing the whole batch.

## Materials, textures and lights

Material parameter edits repack material parameters without touching geometry
or BVHs. Emission edits also refresh light-sampling state. With atlas bindings,
texture edits rebuild the texture atlas. With [bindless bindings](./api.md#texture-bindings),
UV assignments, wrap and color-space edits update sampling metadata, while pixel edits
upload the changed images. Dimension, budget or shared storage-precision changes
can require more images to be uploaded. `Texture.markUpdated()` invalidates image
pixels as well as in-place UV edits. Displacement settings that move geometry require a
[full mesh update](#full-mesh-updates).

WebGPU can compile a new path-tracing shader for the following changes. Feature
presence is scene-wide: adding another material or light that uses an already
supported feature does not by itself need another variant.

With compatible transport settings and data layouts, WebGPU can reuse a prepared
shader when you turn a feature off and back on. Changing `baseMetalness` between
0 and 1 needs no new shader. The first use of coat or fuzz prepares both.

Scenes with volumes can often reuse the initial shader when you first raise
`transmissionWeight` above zero. On supported GPUs, this also works for simple
Sobol scenes with untextured materials and only directional or environment
lighting. In scenes without volumes, using a material graph, coat or area light
can require compilation on the first transmission edit. If a solid material
has `transmissionDepth > 0`, enabling transmission can also introduce a medium
and require a different shader.

| Change | When a different shader variant is needed |
| --- | --- |
| Material, texture or lighting features | Newly required support is not covered by a prepared shader: coat/fuzz, thin film, subsurface, transmission, shadow catchers, a texture type, an analytic-light type, sampled emissive triangles or environment illumination |
| Transport and transparency | Enabling/disabling medium or dispersion support, changing whether any non-opaque material exists, or changing whether deterministic primary BLEND splitting is needed |
| Shading and geometry structure | Changing required UV/tangent/coat-normal frames, displacement or material-bevel support, vertex/BVH layouts or required traversal capacity |
| Render settings | Changing `samplingPattern`, `bevelSamples`, or `alphaBlendStrategy` while BLEND materials exist |
| Temporal denoising | With material graphs and independent coat normals, the first OIDN or custom temporal sequence can require a new shader. Start the sequence before the first render to prepare it directly. |
| Texture capacity | Atlas: increasing the texture count beyond the current capacity. Both modes: first use or last removal of UV1 texture sampling also changes the shader |

Replacing a `UdimTexture` reference follows the same texture-reference path as
an ordinary `Texture`. Editing its existing tile pixels requires `markUpdated()`;
changing tile membership requires constructing and assigning a new `UdimTexture`.

With `alphaMode: 'auto'`, opacity, cutoff or alpha-map edits can change the
resolved transparency mode. Texture edits can also enable independent coat-normal
or anisotropy frames. These count as structural changes above.

Within an unchanged feature/structure combination, colors, roughness, metalness,
existing layer weights, light transforms/intensity, texture pixels and camera/output size
do not recompile the path tracer. Neither do changes to `bounces`,
`directLightCandidates`, clamping, `dispersionWavelengths` (1 or 3), the render's
bevel switch, sample count or seed. Data uploads, atlas/BVH work and accumulation
restarts may still be needed.

A render waiting for a shader keeps its samples and image, and other renders keep
sampling. Returning to a cached compatible combination reuses its pipeline,
even while another combination is still compiling. Many different edits can
evict older shaders. Recreating the engine or recovering a lost device also
requires preparing shaders again. Compilation time depends on the feature
combination, BVH layout, browser and GPU driver. Switching
between ordinary rendering and OIDN 3 temporal preview can require another
path tracing shader on first use. Denoising and post-processing passes also
have their own initialization costs.

Analytic-light edits keep the environment map. Ambient and environment edits
rebuild it. Rect-light texture edits require a full mesh update, because those
textures live in the material atlas.

### Material graph edits

Changing an input value of a [material graph](./material-graphs.md) avoids
compilation when the current shader or [texture slots](./material-graphs.md#texture-slots)
can represent the new value. Texture references and pixel edits cost the same
as texture edits above.

Changing categories, types, connections or terminals, or losing texture-slot
eligibility, can trigger compilation after a short debounce. Materials with
the same reachable structure share code and keep their own parameters.
Compilation can take hundreds of milliseconds or longer, especially with
many distinct structures.

Interactive rendering, including `refineUntil()`, can show the
[graph fallback](./material-graphs.md#waiting-for-graphs) while compilation
runs, then restarts accumulation when the new graph installs. [Editing
prefetch](#editing-prefetch) can avoid recompiling the path tracer for a
compatible edit. The graph itself may still need compilation.
Use [`converge()`](./api.md#convergeoptions) for fixed-sample offline
output and frames for temporal denoising.

Graphs add work at each hit of their materials. Opacity graphs also run on
shadow rays. Shader caches grow as you try new structures. Disposing the
engine releases them.

### Editing prefetch

On WebGPU, choose `shaderPrefetch` when constructing the engine.

- `'off'` (default) skips preparation for future edits to save memory and power.
- `'idle'` prepares common edits such as enabling coat, dispersion or
  transparency once the final image is ready and the GPU queue drains.
  Preview frames and temporal sequences do not trigger this work. After a
  blocking `converge()`, preparation allows about 80 ms for readback and
  the next render.
- `'editing'` also prepares a shared shader for interactive material and graph
  edits. The Web editor uses this mode. Call `engine.init()` before loading the
  model to overlap preparation with loading on D3D12 and Metal. Other WebGPU
  backends start with the committed scene. Sampling can be slower while the
  shared shader is active. On initial load, the engine can prepare a faster
  shader once the scene has been stable for about two seconds. After you
  change a graph's structure, the shared shader can stay active even while
  idle. Undo can reuse a cached shader.

The shared editing shader supports up to 250 atlas entries with the default
BVH2 layout. Larger atlases, other BVH layouts, displacement maps, bevel,
dispersion, caustics, different sampling or transparency settings and some
graph structures can require separate shaders.

Idle preparation compiles up to four variants at once. After an edit uses a
prepared shader, at most two more related variants are prepared for that
shader. Resuming rendering stops new requests. Work in progress can still
compete with rendering.
Compilation time depends on the device, scene and driver cache. An early edit,
a new combination of features or an evicted shader can still require compilation.
Geometry preparation, texture uploads and BVH construction still take their usual time.

To show the first image after the committed scene is ready, call
`await render.converge({samples: 1})`. This does not wait for future edits.

## Geometry

Choose the notification that matches the edit:

| Edit | Notification | Effect |
| --- | --- | --- |
| Vertex attributes only; indices and `materialIndex` unchanged | `geometry.markVerticesUpdated()` | Advances `version`; keeps `topologyVersion`. Allows vertex updates and BLAS refits |
| Indices, `materialIndex`, or any other geometry change | `geometry.markUpdated()` | Advances `version` and `topologyVersion`. Rebuilds the affected BLAS |

```ts
geometry.dynamic = true;               // for frequent deformation
geometry.position.array[0] += 0.1;
geometry.markVerticesUpdated();
// The next engine.update commits this geometry and every mesh that uses it.
```

- Neither method recalculates normals or tangents. Update them before
  notifying the renderer.
- `markUpdated()` is valid for vertex edits too, but it can rebuild the BLAS
  unnecessarily.
- Keep the attribute arrays, their lengths and item sizes. Then MuTracer
  updates only the edited geometry's ranges and BLAS and refits every instance
  that shares it. Deforming geometry shared by many instances can therefore cost
  more than updating the same vertex count on a single mesh. Vertex, transform and
  material edits can be combined in one frame.
- Replaced arrays, changed lengths or item sizes, and displaced geometry
  require a [full mesh update](#full-mesh-updates), whichever method you call.

### Dynamic geometry

Set `geometry.dynamic = true` (default `false`) for geometry that deforms
every frame. Dynamic geometry always uses the built-in builder and the binary
`'bvh2'` layout, whatever `engine.bvhBuilder` and `engine.bvhLayout` say,
so its BLAS can be refitted. A refitted BLAS is rebuilt once its total node
surface area exceeds twice the total of its last build, which limits quality
loss during long deformations. Non-dynamic geometry refits layouts that
support it and rebuilds the others.

Refits and rebuilds run synchronously during committed GPU uploads. Three.js skinning
and morph targets set `dynamic` automatically; try the
[animation example](../examples/animation.html).

## Adding, removing and reassigning meshes

Adding, removing or reordering meshes, or replacing a mesh's material, is cheap
when every mesh uses a single material without displacement or `materialIndex`:
the renderer rebuilds the top-level BVH and instance data, and builds and uploads
only geometry it has not seen before. Displacement, per-triangle materials or a
change to the material-table structure need a [full mesh update](#full-mesh-updates).

Geometry and BLAS buffers reserve room to grow. When an addition exceeds it, the
buffer grows by about 50% (at most 64 MiB of spare space) and its contents upload
again. Removed geometry is not compacted; its space is reused by later additions
and released when the buffer grows again or the engine is recreated. To take a
mesh out temporarily, prefer [visibility](#visibility), which keeps it resident.

## Full mesh updates

A full mesh update repacks and uploads all mesh data, and its cost grows with
the whole scene rather than with the edit. It happens when:

- attribute or index arrays are replaced, or their lengths or item sizes change;
- displaced geometry or its displacement settings change;
- a rect-light texture changes;
- geometry with displacement or per-triangle materials is added, removed or
  reassigned, or the edit also changes the material-table structure.

Avoid these in per-frame animation.

## Preview and animation

Create a cheaper preview Render and use it during motion. Give the final render
`fallback: preview`; it transitions when its first complete sample is ready.
Selection and coalescing of continuous animation changes belong to the
application. Render.refine only executes the chosen settings, and samples
always count that render's complete samples. For fixed-quality animation, use
converge on each frame with disjoint sequence offsets.
