# Camera moves and focus

The camera orbits the [studio lens](../assets/studio/scene.mjs) for one
second, then cuts to a side view. The parts slide apart along Z, reach full separation
at 2 s and close by the last frame. Use `--set explode=false` for a continuous
orbit. A replacement GLB always stays intact.

In [interior](../assets/studio/interior.mjs), window shadows move across
the table. In [outdoor](../assets/studio/outdoor.mjs), the camera pushes in as the
sun drops. Keep the name `Subject` on the sculpture or update `focusDistance`.

## Change the studio move

Pass a root-level perspective camera with aspect `size[0]/size[1]` and a
subject with finite bounds. Pose the subject from absolute seconds before
calling `pose(t)`. Keep the floor and lights outside those bounds.

```js
import {cameraMove} from './motion.mjs';
const pose = cameraMove(T, camera, subject, {
  move:'push', duration:3, fStop:3.2,
  focus:subject.getObjectByName('Optic'),
  endFocus:subject.getObjectByName('Bayonet'),
});
pose(0);
```

Use `focus` and `endFocus` with any move to pull focus between two objects.
Set a positive `fStop`. Each pose measures both depths along the current
view axis. Choose `rack` to hold the camera still during the pull.

After a preview, replace `cameraMove` with your own `pose(t)` for a path
through the scene. For example, with the subject near the origin in metres,
sample a Three.js curve from absolute time. Keep the camera above the floor
and check for collisions between the control points.

```js
const path = new T.CatmullRomCurve3([
  new T.Vector3(-.24,.05,.18), new T.Vector3(0,.12,.32), new T.Vector3(.19,.06,.22),
]);
function pose(t) {
  camera.position.copy(path.getPointAt(T.MathUtils.clamp(t/3,0,1)));
  camera.lookAt(0,.02,0);
}
```

## Preview moves

| move | Use |
| --- | --- |
| orbit | Sweep around a product. Set yaw and arc in radians. Use arc 2π for a loop with ease false. |
| push / pull | Move between 1.4× and 1× fitted distance, keeping focal length fixed. |
| reveal | Truck sideways past a foreground edge while aiming at the center. |
| rise | Raise the viewpoint along an arc. The move stops short of the poles. |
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
Use a nonnegative fStop. The default 0 disables blur. Try 5.6 for a small
product and increase it if the label softens. Focus defaults to the subject center along the
view axis. Pass a mesh or a unique visible name like `focus:'Optic'` for
tracking. Inspect names after loading a GLB. Spaces and punctuation may
change during import. Check both focus marks at full size.
For a hard cut, switch poses at the same time as the entry in
`output.temporal.cuts` so the denoiser resets on the first frame of the new shot.
