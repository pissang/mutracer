# Camera moves and focus

## Move and pull focus

Replace `frame` in `scene.mjs` with the block below. Call
`planMove(T, camera, subject)` once before returning from `setup`.
Use a perspective camera with the output aspect ratio. Keep the floor and
lights outside the subject and substitute two named parts of your model.

```js
import {cameraMove} from './materials/motion.mjs';
const poses = new WeakMap();

function planMove(T, camera, subject) {
  poses.set(camera, cameraMove(T, camera, subject, {
    move:'push', duration:output.duration, fStop:3.2,
    focus:subject.getObjectByName('Optic'),
    endFocus:subject.getObjectByName('Bayonet'),
  }));
}

export function frame({camera, t}) {
  poses.get(camera)(t);
}
```

Pose moving parts from absolute seconds before calling the camera function.
Use `focus` and `endFocus` with any move and a positive `fStop` to pull focus
along the current view axis. Choose `rack` to hold the camera still.
All moves clamp pitch just short of the poles.

## Custom path

For a small product near the origin in metres, replace `planMove` with this
function and omit the helper import. Check for collisions between control points.

```js
function planMove(T, camera) {
  const path = new T.CatmullRomCurve3([
    new T.Vector3(-.24,.05,.18),
    new T.Vector3(0,.12,.32),
    new T.Vector3(.19,.06,.22),
  ]);
  poses.set(camera, t => {
    camera.position.copy(path.getPointAt(T.MathUtils.clamp(t / output.duration, 0, 1)));
    camera.lookAt(0,.02,0);
  });
}
```

## Exploded view with a hard cut

For a two-second shot, add `temporal: {cuts: [{time: 1}]}` to `output`.
In `setup`, name the group `Assembly`, order its children along local Z and
save each starting offset with `part.userData.homeZ = part.position.z`.
Use this `frame` for a side view at the cut. The denoiser resets as the
camera switches. Each gap grows by 4 cm for an unscaled model in metres.

```js
export function frame({scene, camera, t}) {
  const parts = scene.getObjectByName('Assembly').children;
  const dt = t - output.temporal.cuts[0].time;
  const u = Math.max(0, Math.min(1, dt));
  const gap = .04 * u * u * (3 - 2 * u);
  parts.forEach((p, i) => p.position.z = p.userData.homeZ + (i - (parts.length - 1) / 2) * gap);
  camera.position.set(dt < 0 ? .4 : 1, .2, dt < 0 ? 1 : 0);
  camera.lookAt(0, 0, 0);
}
```

## Vector motion blur

In `scene.mjs`, set `output.denoise` to `'temporal'` and add
`motionBlur: {shutterAngle: 120}` to `output.temporal`. Keep any existing
`cuts`. Render with `--preset balanced`, `high` or `final`.
The `draft` and `fast` presets skip motion blur.

The angle ranges from 0° (off) to 360° (one frame). At 24 fps, 120° gives
1/72 s. Lower it if fast rotations or overlapping objects leave streaks.

## Preview moves

| move | Use |
| --- | --- |
| orbit | Sweep around a product. Set yaw and arc in radians. Use arc 2π for a loop with ease false. |
| push / pull | Move between 1.4× and 1× fitted distance, keeping focal length fixed. |
| reveal | Truck sideways past a foreground edge while aiming at the center. |
| rise | Raise the viewpoint along an arc. |
| macro | Slide across a detail. The camera stays outside the framing sphere even at wide angles. |
| follow | Track the current bounds center of a moving group with a fixed world offset. |
| rack | Hold framing and interpolate axial depth between two mesh or group references. |

Defaults are orbit, 3 seconds, smooth start and stop, yaw −0.55, arc 0.95,
elevation 0.25 radians and margin 1.12. Set `ease:false` for constant path
speed or a linear focus pull. Time clamps at the endpoints. The final video
frame falls before duration. For a non-looping move that must land exactly,
use `(Math.ceil(duration*fps)-1)/fps` for the move duration at two or more frames.

The fit uses the tighter horizontal or vertical angle. Recreate the move
after changing aspect. Vertical FOV in radians is
`2*Math.atan(sensorHeight/(2*focal))` with defaults 24 and 55 mm.
Increase margin for extra space. To aim off center, pass a world-space
`THREE.Vector3` as `target`. The default is the center of the subject bounds.
The `follow` move always tracks the current center. Check the first, middle
and last poses after changing the subject or aspect ratio.

The helper writes `camera.userData.mutracerLens`. Start in metres.
Use a nonnegative fStop. The default 0 disables depth of field. Try 5.6 for a small
product and increase it if the label softens. Focus defaults to the subject center along the
view axis. Pass a mesh or a unique visible name like `focus:'Optic'` for
tracking. Inspect names after loading a GLB. Spaces and punctuation may
change during import. Check both focus marks at full size.
