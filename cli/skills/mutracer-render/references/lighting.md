# Studio lighting

In [scene.mjs](../assets/studio/scene.mjs), pose the camera first. Pass the
product alone, excluding floor and backdrop. Add the returned group once
to an untransformed scene. It stays fixed as the camera moves.

```js
import {lightRig} from './lights.mjs';
const rig = lightRig(THREE, subject, camera, 'strip');
scene.add(rig);
rig.children[0].intensity *= .8;
```

Inspect existing lights, emissive surfaces and environment first. Preserve
a lit GLB or interior by default. Try one extra panel for a missing highlight.
Remove the trial group with `scene.remove(rig)` before comparing another.

| Style | Choose for | First adjustment |
| --- | --- | --- |
| soft | Headphones, plastic or mixed finishes | Widen the key to smooth the shell and keep a narrow rim on the padding. |
| strip | Dark metal, a lens barrel or polished bevels | Move the tall side panels until the edge reflects an unbroken line. |
| glass | A perfume bottle like Essence | Put the broad source behind the liquid and offset the two rims to separate both walls. |
| window | A desk or tabletop | Align the warm side with the opening. Keep the cool fill low enough to see contact shadows. |

Edit the panel rows in [lights.mjs](../assets/studio/lights.mjs). Positive X is
camera right, Y is up and Z approaches the camera in the ground plane.
Overhead shots use +Z as front. Width, height and offsets scale with the
largest subject dimension. Larger apparent sources soften shadows and widen
reflections. Re-aim a moved panel at the subject center with `lookAt`.

For black metal, rotate a broad white card into the reflected view. Use a
lit, rough plane outside the frame or an area light for direct control.
For washed-out glass, place matte black planes beside the bottle as negative
fill. Check that cards stay out of view through the entire move.

In shot setup use `scene.environment = await load.hdr('./room.hdr')` for
reflections and `scene.background = new THREE.Color(0x202124)` for an
independent backdrop. Reduce environment intensity if the strips disappear.
Hold exposure fixed across comparisons. Try `output.display = {toneMapping:
'agx', toneMappingExposure: .8}` for a 20% reduction. If only one edge clips,
reduce that panel before darkening the whole shot.
