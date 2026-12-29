# Lighting a shot

Inspect the existing lights, emissive surfaces and environment before adding
sources. Choose a direction that explains the shadows. Compare first frames
at fixed exposure and check highlights throughout the move. In `scene.mjs`, replace
the starter lights in `setup` with one example below. Keep `scene.add(floor)`.
The examples use Three.js as `T`, Y up and metres.

## Studio

Shape the reflections seen by the camera. A large apparent source softens
shadows and widens highlights. For glass, move the key behind the subject
and place a black flag beside it to separate the edges. Keep flags outside
the frame. For dark metal try a lit white card instead.

```js
const key = new T.RectAreaLight(0xfff2df, 7, .35, .5);
key.position.set(-.28, .35, .25);
key.lookAt(0, .08, 0);
const flag = new T.Mesh(new T.PlaneGeometry(.35,.5),
  new T.MeshStandardMaterial({color:0x080808, side:T.DoubleSide}));
flag.position.set(.22,.14,0);
flag.rotation.y = Math.PI/2;
scene.add(key, flag);
```

For a quick preview, import `lightRig` from `./materials/lights.mjs`. Pose the camera and call
`scene.add(lightRig(T, subject, camera, 'strip'))` with the subject alone.
[lights.mjs](../assets/studio/materials/lights.mjs) offers broad panels (`soft`),
narrow reflections (`strip`), backlight (`glass`) and side light (`window`).
Offsets and sizes scale with the subject. The panels stay fixed as the
camera moves. Replace them freely after inspecting the first frame.

## Interior

Leave an opening in the wall and aim the sun through it at the table.
Animate the sun position in `frame` to move the window shadow. For focused
highlights through glass, see the caustics settings in
`node_modules/@meimu/mutracer-node/examples/indoor.js`. Caustics increase render time.
Check small highlights in a still before committing to video.

```js
const sun = new T.DirectionalLight(0xffdfae, 4);
sun.position.set(-6, 3.2, -.4);
sun.target.position.set(0, .7, -.45);
scene.add(sun, sun.target);
scene.background = new T.Color(0x87949c);
```

## Outdoor

Use a warm horizon and a low sun for golden hour. The sky stores linear HDR
pixels with row 0 = nadir and last row = zenith.

```js
const sky = new Float32Array(64 * 32 * 4);
const haze = new T.Color(4.2, 1.67, .36);
const blue = new T.Color(.055, .155, .4), ground = new T.Color(.06, .038, .026);
for (let y = 0; y < 32; y++) {
  const h = (y + .5) / 16 - 1;
  const color = haze.clone().lerp(h > 0 ? blue : ground, 1 - Math.exp(-Math.abs(h) * 10));
  for (let x = 0; x < 64; x++) sky.set([...color, 1], (y * 64 + x) * 4);
}
scene.environment = scene.background = load.pixels(64, 32, sky, {environment: true});
const sun = new T.DirectionalLight(0xffce8d, 13);
sun.position.set(-6, 2, 0);
scene.add(sun, sun.target);
```

For a local equirectangular sky, replace the pixel generation and assignment with
`scene.environment = scene.background = await load.hdr('./sky.hdr');`.
Omit the directional light if the HDR already casts a distinct shadow.

For a controlled close-up, the [woodland study](materials.md#reproduce-the-woodland-shot)
uses a gap in the canopy and small panels to highlight a leaf above water.

## Moody and practical lighting

Place a PointLight inside an open shade or use a SpotLight for a pool of
light. An emissive filament can make the source visible. Avoid blocking
the light with an opaque bulb or counting the same output twice. Keep
fill low and use bounded fog only when the beam itself should be visible.

```js
const lamp = new T.SpotLight(0xffbb74, 12, 0, .38, .45);
lamp.position.set(-.8, 2, .5);
lamp.target.position.set(0, .7, 0);
scene.add(lamp, lamp.target);
scene.background = new T.Color(0x080b12);
scene.fog = new T.FogExp2(0xe1e6ed, .06);
scene.userData.mutracerFogBounds = {min:[-2,0,-2], max:[2,3,2]};
```

The Node shot loader requires world bounds for fog. Check noise in the
beam before increasing density or committing to a full sequence.
