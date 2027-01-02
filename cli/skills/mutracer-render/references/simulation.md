# Simulate motion in Node

Use the [Node setup](../SKILL.md#check-the-tools). Copy the whole
[assets folder](../assets) into a writable project and run commands from
the copy. Examples use metres, Y up, 4 seconds and 24 fps. Change duration,
fps and resolution in `render.mjs`.

## Rapier contact

Only these shots need WebAssembly and
`npm install --save-exact @dimforge/rapier3d-compat@0.21.0`.
Keep the lockfile, initial conditions, creation order and time steps fixed
for [repeatable motion](https://rapier.rs/docs/user_guides/javascript/determinism/).

| Request | Command | Scope |
| --- | --- | --- |
| Domino chain | `node render.mjs --simulation rigid domino.mp4 draft` | Box colliders approximate rounded edges. |
| Drop a GLB | `node render.mjs --simulation drop drop.mp4 draft` | Export the [Sculta camera](../SKILL.md#optional-sculta-camera-example) or supply an untextured solid assembly as `model.glb`. |
| Fabric on a sphere | `node render.mjs --simulation drape drape.mp4 draft` | Sheet with self-contact over a fixed sphere. |
| Deformable ball | `node render.mjs --simulation jelly jelly.mp4 draft` | Soft sphere falling onto the floor. |
| Rigid and soft contact | `node render.mjs --simulation impact impact.mp4 draft` | A falling block hits a soft sphere. |

For the camera near first contact, run
`node render.mjs --simulation drop contact.png 8 0.167`.
Adjust gravity (−9.81 m/s² on Y), release height, spin, friction and restitution
in [drop.mjs](../assets/drop.mjs). Both surfaces affect sliding and bounce.
Check framing and contact after changing scale. Use [physics.mjs](../assets/physics.mjs)
for the [soft-body](https://rapier.rs/docs/user_guides/javascript/soft_bodies/) examples.
Replay assumes fixed connectivity and cannot show tearing.

### Choose how to replay motion

By default Rapier advances on demand. It keeps the initial world snapshot
and up to two adjacent poses in memory. Seeking further back restarts the
simulation from the snapshot. Use this default for stills and long videos.
No simulation files are written.

For frequent backward seeks in one process, add `--bake` to compute all
poses before rendering. Each soft body needs about
`12 × particles × (frames + 1)` bytes for cached positions alone.
The cache ends with the process. Neither mode changes the video preset.

Both modes take a fixed number of steps per frame (at least 120 Hz)
and interpolate between frame poses. Fast contacts can fall between
samples. Increase fps to capture them.

## Previews without Rapier

| Request | Command | Scope |
| --- | --- | --- |
| Water ripples | `node render.mjs --simulation water pool.mp4 draft` | Reflective height field with fixed edges. Use an external fluid bake for pouring, foam or breaking waves. |
| Windblown cloth | `node render.mjs --simulation cloth fabric.mp4 draft` | Pinned sheet with stretch, shear and bend constraints. No self-collision or contact with props. |
| Soft impact | `node render.mjs --simulation soft ball.mp4 draft` | Elastic shell falling onto a floor. Shape recovery assumes a vertical drop with no rotation. Volume can change. |
| Rising smoke | `node render.mjs --simulation smoke plume.mp4 draft` | Eight animated, noisy volumes use the full scene allowance. This procedural preview does not solve gas flow or react to obstacles. |

For a still at impact, run `node render.mjs --simulation soft impact.png 16 0.6`.
To refine motion, edit the selected function in `simulation.mjs`. Change the
drop times, wind, shape recovery or plume drift before increasing
render samples. Review a draft for contact, flicker, clipping and drift.
Use a fresh filename and `balanced` for a higher-quality pass.

## Bake a more detailed shot

Run only the requested job in a separate writable project. Copy the
[bakes](../assets/bakes) folder there. Each command creates a new directory
with 48 frames at 24 fps. Use Node 22+ on a little-endian machine.
Keep solvers and weights outside the renderer. No Blender install is needed.

- **Liquid** — Run `node bakes/liquid.mjs cache 40`, then try `88` in a new
  directory for a smoother surface. Both reconstruct the same 1,800-particle
  water column in an invisible box. Finer cells cannot recover unresolved
  spray or prevent volume drift. No extra packages are required.
- **Cloth and soft bodies** — Use the NeDO job below for a sheet over a sphere
  or a tetrahedral ball hitting the floor. For contact with moving rigid props, try
  `impact` above or use [Jolt](https://github.com/jrouwe/JoltPhysics.js)
  (`npm install jolt-physics@1.1.2`) in a separate project and export the
  surface in world coordinates. Jolt requires a custom scene and exporter.
- **Smoke** — Use the gas job below for buoyant flow with a static obstacle.

From the copied assets directory, render a two-second cache with one of
these commands. Replace the directory name with the path to your bake.

```sh
node render.mjs --simulation water --cache cache water.mp4 draft
node render.mjs --simulation cloth --cache fine cloth.mp4 draft
node render.mjs --simulation soft --cache impact ball.mp4 draft
```

For custom scenes, [replay a cached surface](#replay-a-baked-surface).
Check the silhouette, penetration and timing at impact. Increase simulation
resolution for missing folds or splashes. Change stiffness, damping or
substeps for poor recovery or contact. More render samples reduce noise.

### NeDO with Chrome WebGPU

The [WebGPU port](https://github.com/manthrax/nedo-webgpu) uses
[NeDO](https://github.com/zhojyu/nedo) weights. Use a trusted local checkout
with Chrome and hardware WebGPU. Keep the checkout and weights local.
In the new project run the following setup.

```sh
npm init -y
npm install --no-save esbuild playwright-core three@0.185.0
git clone https://github.com/manthrax/nedo-webgpu.git solver
git -C solver checkout 49d0611761fd8899d0f74e4754dc811c0d81fb29
```

On Apple Metal, this revision can diverge at first contact. Before baking,
edit the external checkout's `src/solver.wgsl`. In the final output branches
of `blockNet` and `scaleNet`, have lane zero compute all three components
in a loop using the component index for `dense`. Assign the complete vector
once to `nodes[i].direction` or `logScale`, preserving any fourth component.
Keep all barriers outside the branch. Stop on divergence and discard
partial caches.

```sh
node bakes/nedo.mjs solver coarse drape21
node bakes/nedo.mjs solver fine drape41
node bakes/nedo.mjs solver impact ball
```

Start with the 21 × 21 sheet. The 41 × 41 sheet cost about three times as
much solver time on an M4 Max. Cloth folds can differ between GPU runs.
Keep one approved cache for all camera angles and retries.
These jobs use the port's example shapes.
Custom garments need their own rest mesh, constraints and collision setup.

### Gas density and preview

```sh
node bakes/gas.mjs clear clear
node bakes/gas.mjs block block
npm install --no-save playwright-core
node bakes/preview-gas.mjs clear block frames
ffmpeg -framerate 24 -start_number 1 -i frames/%d.png -pix_fmt yuv420p gas.mp4
```

The Node solver needs no packages. Each 2 m cube uses 48³ cells and stores
about 20 MiB per sequence. Files start at `1.raw` and contain little-endian
float32 density, X fastest, Z up. The optional Chrome WebGPU preview shows
free flow on the left and a solid cube on the right. It approximates lighting.
MuTracer cannot read arbitrary density grids. For a final composite, match
the external volume camera and occluders to the shot and check shadows and
reflections.

## Use existing Three.js or Sculta parts

For a single rigid assembly, use `drop` above. For independently moving
parts, select disjoint mesh or group nodes by name after loading the GLB.
Sculta exports metres with Y up. Keep the original world transforms.
The following example assumes an identity scene, a floor at Y = 0 and a
part initially above it. Add every interacting part to the same world.

```js
import {renderVideo, validateVideo} from '@meimu/mutracer-node';
import {bindPart} from './drop.mjs';
import {createPhysics, rapier} from './physics.mjs';

const R = await rapier();
const motion = createPhysics(R, duration, fps, world => {
  const pair = bindPart(R, world, part, 0.52, 0.55);
  part.removeFromParent();
  scene.add(pair.root);
  world.createCollider(R.ColliderDesc.cuboid(5, 0.1, 5)
    .setTranslation(0, -0.1, 0).setFriction(0.52).setRestitution(0.55));
  return {rigid: [pair]};
});
try {
  const shot = {
    scene, camera, duration, fps, preset: 'draft',
    frame({t}) { motion.seek(t); },
  };
  await validateVideo(shot);
  await renderVideo({...shot, output: 'part.mp4'});
} finally {
  motion.dispose();
}
```

`createPhysics` accepts an optional fifth argument with defaults
`{bake: false, gravity: {x: 0, y: -9.81, z: 0}}`. For soft bodies return
`deformable: [{body, mesh}]` alongside `rigid`. Give each mesh its own
empty geometry and an identity world transform. Call `seek(t)` with
absolute seconds, including on retries. Keep the Three.js objects for
rendering. Rapier body references can change when seeking backward.

`bindPart` clones the hierarchy and fits one convex hull per mesh, including
nested rotations and scales. Geometry and materials stay shared. Use closed
solid meshes without skinning, morphs or instancing. Split concave parts
into convex pieces to keep openings clear. Overlapping hulls add mass.
For dense models, use simple collision proxies instead. Rapier boxes take
half-extents. Align the top of the floor collider with the visible floor.

- For water or cloth, use a separate indexed grid. For another soft shape,
  weld seams on a simulation proxy and map the result to the visible surface.
  Preserve vertex order and indices. After updating local positions, set
  `position.needsUpdate = true` and recompute normals and bounds.
- For external simulation data, sample cached poses by absolute time.
  Interpolate only when vertex identities and connectivity match. Mark
  actual shot cuts in `temporal.cuts`.

## Replay a baked surface

Use `applySurfaceFrame` from the copied `simulation.mjs` for a single smooth,
untextured surface. Start with an empty geometry owned by this mesh. The
helper controls visibility and may dispose of the old geometry. Keep the mesh
and its parents at identity. Use the bake's frame rate and frame count.

```js
import * as THREE from 'three';
import {readFile} from 'node:fs/promises';
import {applySurfaceFrame} from './simulation.mjs';

const surface = new THREE.Mesh(new THREE.BufferGeometry(), material);
scene.add(surface);
const shot = {
  scene, camera, fps: 24, duration: 48 / 24,
  async frame({frame}) {
    const file = new URL(`./cache/${frame + 1}.bin`, import.meta.url);
    applySurfaceFrame(surface, await readFile(file));
  },
};
```

Export one little-endian binary file per frame starting at `1.bin`. Write two
uint32 counts (vertices, triangles), then float32 XYZ triples in world metres
and zero-based uint32 triangle triples. For Z-up inputs,
map (x, y, z) to (x, z, −y) after applying the world transform. Use two zero
counts for an empty frame. Preserve vertex order for deforming surfaces.
In a browser, pass `new Uint8Array(await response.arrayBuffer())` after a
successful fetch.

Allow `8 + 12 × (vertices + triangles)` bytes per frame. Changing mesh sizes
can make Node drafts expensive. Time a short sequence with the largest
splash before committing to the full shot. Avoid interpolating remeshed
frames even when their counts match.
