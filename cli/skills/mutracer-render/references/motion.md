# Camera moves and focus

Use [scene.mjs](../assets/studio/scene.mjs) for the setup and frame exports.
Pass a root-level perspective camera with aspect `size[0]/size[1]` and a
subject with finite bounds. Pose the subject from absolute seconds before
calling `pose(t)`. Keep the floor and lights outside those bounds.

```js
import {cameraMove} from './motion.mjs';
const pose = cameraMove(THREE, camera, subject, {
  move:'rack', duration:3, fStop:3.2,
  focus:subject.getObjectByName('Lens'),
  endFocus:subject.getObjectByName('Release'),
});
pose(0);
```

| move | Use |
| --- | --- |
| orbit | Sweep around a product. Set yaw and arc in radians. Use arc 2π for a loop with ease false. |
| push / pull | Move between 1.4× and 1× fitted distance, keeping focal length fixed. |
| reveal | Truck sideways past a foreground edge while aiming at the center. |
| rise | Raise the viewpoint along an arc to show top controls. |
| macro | Crop to a detail and slide parallel to its face. Frame the part itself and check near clipping. |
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
Increase margin for extra space. Check first, middle and last poses in both
orientations, especially if the subject changes size.

The helper writes `camera.userData.mutracerLens`. Start in metres.
Default fStop 0 disables blur. Try 5.6 for a small product and increase
it if the label softens. Focus defaults to the subject center along the
view axis. Pass a mesh or a unique visible name like `focus:'Lens'` for
tracking. Inspect names after loading a GLB. Spaces and punctuation may
change during import. A rack needs two objects and a positive fStop. Check both marks
at full size. For a hard cut at 1.5 seconds select the next pose from t
and set `output.temporal = {cuts:[{time:1.5}]}` to reset temporal history.
