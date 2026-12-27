# Sketches in the web and native viewers

A sketch is an ES module that builds a Three.js scene in code. The viewer
opens it with view and control overlays, click scripts and, when it is
animated, a timeline. `mutracer-node` renders the same file as a [shot module](../cli/README.md).

Open a sketch from **Examples**. Choose a camera, use the sketch controls
or play and scrub the timeline. Drag to orbit. **Reset view** (F) returns
to the selected sketch camera. **Reset all** reloads the sketch and restores its
defaults, including script state.

## Write a sketch

Use a self-contained ES module with no imports. Give units and orientation
in the first comment. Supply the camera, illumination and any background,
ground or fog the scene needs. The viewer keeps the authored coordinates
and focus. An unlit scene can appear black.

Both viewers and the CLI accept [Three.js volumes](threejs.md#volumes),
including `scene.userData.mutracerVolumes`. Invalid descriptors stop the sketch
from loading.

```js
// Y up, metres
export const output = { duration: 4, fps: 24, render: { bounces: 6 } }
export const ui = { layout: 'bar', theme: 'dark', accent: '#e8913a' }
export const controls = {
  lamp: { type: 'toggle', label: 'Lamp', icon: 'lamp', default: true, transition: { duration: 0.3 } }
}
export function setup({ THREE }) {
  const scene = new THREE.Scene()
  const camera = new THREE.PerspectiveCamera(45, 1, 0.01, 20)
  camera.position.z = 3
  const box = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial())
  const light = new THREE.PointLight(0xffffff, 16)
  light.position.set(1, 2, 2)
  scene.add(box, light)
  return { scene, camera }
}
export function frame({ scene, t, state }) {
  scene.children[0].rotation.y = t * Math.PI / 2
  scene.children[1].intensity = 16 * state.lamp
}
```

## Options

- Set a positive `output.duration` in seconds for an animated sketch. The
  viewer defaults to 24 fps. Omit it for a still sketch: the viewer shows no
  timeline and `frame` receives `t = 0`.
- Set initial bounces and caustics with `output.render.bounces`,
  `output.render.caustics.lightTracing` and `output.render.caustics.photonMapping`.
- Use `output.display` for tone mapping, linear exposure, AgX contrast, color
  grading, vignette and bloom. Use constant values in sketches. See the
  [display fields and ranges](../native/cli/schema/shot.md#output-and-animation).
  Explicit link settings take precedence over sketch settings.
- `setup({ THREE, load, mutracer, rng })` may be async. Return a Three.js scene
  and perspective or orthographic camera. Use `rng()` for repeatable randomness.
  Await `load.texture(path)`, `load.hdr(path)`, `load.gltf(path)` or
  `load.materialX(pathOrSource)` with module-relative paths or inline MaterialX
  `{ source: xml }`. See the [CLI guide](../cli/README.md) for lens and material assignments.
- In `async setup({ progress })`, call
  `await progress?.(built / total, 'Building walls')` between batches.
  Use a fraction from 0 to 1 for the whole setup. The label is optional.
  Split long calculations into batches and await each report so the
  viewer can repaint. Reports after setup are ignored. Use `?.` for
  CLI compatibility because the CLI omits `progress`.
- For rigid bodies, soft bodies or cloth, export `const requires = ['rapier']`
  and read `RAPIER` from the `setup` context. The web viewer also supplies
  it to `behavior`. The web viewer and CLI load Rapier 0.21.0 on demand
  from jsDelivr or UNPKG. The native viewer cannot open these sketches.
- For progressive loading in the web viewer, read `signal`, `changed` and
  `fail` from the setup context. Return the scene and camera with the first
  batch. Call `changed()` after each later batch or texture update so the
  tree and counts stay current. Group changes to reduce sampling restarts.
  Stop pending work when `signal` aborts. If loading fails after setup,
  call `fail(error)` to stop the load and keep the partial scene visible.
  For the CLI, finish building the scene before returning from setup.
- Assign absolute values in `frame({ t, frame, scene, camera, state })`.
  Time is in seconds and the frame index is `Math.floor(t * fps)`.
  The viewer supplies current control values in `state`. The CLI uses
  the defaults unless overridden with `--set`. Without controls, `state` is empty.
- Each optional control needs a name matching `[a-z][A-Za-z0-9]*`, a label
  and a default. A `toggle` takes a boolean and yields 0 to 1. A `number`
  requires `min` and `max` and accepts `step`. A `color` opens a color picker.
  Give it a `#rrggbb` default. Its value in `state` is an sRGB integer
  from `0x000000` to `0xffffff` for use with `THREE.Color.setHex()`.
  A `choice` takes string `options` and a matching default string. It yields
  a zero-based index.
  To show color buttons for a non-camera choice, set `swatches` to one
  `#rrggbb` string per option in the same order. Without it, choices use
  text buttons or a menu.
  Mark at most one choice with `camera: true` to make its options the views of
  the controls overlay. Without one, the bottom bar offers the sketch camera
  and orbiting. A control may name an `icon`: `car`, `clock`,
  `door`, `droplet`, `fan`, `flame`, `lamp`, `laptop`, `lightbulb`, `monitor`,
  `moon`, `music`, `play`, `power`, `sparkles`, `sun` or `wind`. Unknown names
  show the label alone.
- Optional `ui = { layout, theme, accent }` styles the controls overlay.
  `layout` is `card` (default, a panel at the lower left) or `bar` (a strip
  along the bottom, where toggles with an icon become round buttons). `theme`
  is `light` (default) or `dark`. `accent` is a `#rrggbb` color for switches,
  sliders and pressed buttons; it defaults to the viewer's accent.
- Changes are immediate unless a toggle or number specifies
  `transition: { duration, ease }`. Duration is seconds across the full range.
  Reversals start at the current value. Ease defaults to `linear` and also
  accepts `step`, `inOutSine`, `inOutQuad` and `inOutCubic`.
- Optional `behavior({ THREE, scene, camera, state, set, rng, load })` runs
  once after setup and may asynchronously return `{ click, advance }`.
  Both hooks are optional. Use `set(name, value)` with numeric choice indices.
  With `click({ object, point, normal })`, mesh clicks go to the script with
  world-space hit coordinates. Select with Alt-click or the scene tree.
- After `frame`, the viewer calls `advance(dt)` zero or more times in 1/60 s
  steps. Return true to keep running, false to sleep until a hit or control
  change. Keep script-owned properties separate from those assigned by `frame`.
  For other viewer-only libraries, await `load.module('./lib.mjs')` in
  `behavior`. The file must be a single module without imports.

## Limits

Both viewers download sketches from the catalog. Links, local files and drops
cannot supply custom scripts. The web viewer runs modules from the
[asset repository’s main branch](https://github.com/pissang/mutracer-assets/tree/main/sources)
with page privileges. Files loaded with `load.module` must come from the same source tree.
The native viewer loads only the sketches and libraries approved for that
app version, so its examples can differ from the web viewer’s.

Viewer edits to materials, lights, the environment and the lens stay applied
when the script sets those values again; resetting an edit returns control to
the script. Control values and script state are excluded from links and undo. The viewer
does not export the sketch timeline as video. The CLI skips `behavior` and `ui`.
Motion restarts sampling.
Let scripts sleep to allow convergence and prefer transforms over changing
mesh vertices every frame.
