import {finish, textured} from './materials.mjs';

export const output = {
  duration: 3, fps: 24, size: [960, 640],
  render: {bounces: 10, caustics: {lightTracing: true, photonMapping: true}},
  display: {toneMapping: 'agx'},
};

export function setup({THREE: T, size}) {
  const scene = new T.Scene();
  const camera = new T.PerspectiveCamera(32, size[0] / size[1]);
  camera.position.set(.98, 1.65, 2.08);
  camera.lookAt(-.065, 1.035, -.13);

  // Metres. Leave a west-facing opening between the sill and lintel.
  const blocks = [];
  function block(width, height, depth, x, y, z) {
    const mesh = new T.Mesh(new T.BoxGeometry(width, height, depth));
    mesh.position.set(x, y, z);
    blocks.push(mesh);
    scene.add(mesh);
    return mesh;
  }
  block(5, .1, 5, 0, -.05, 1.5); // floor
  block(5, .1, 5, 0, 3.05, 1.5); // ceiling
  block(5, 3, .1, 0, 1.5, -1.05); // back wall
  block(.15, .8, 5, -1.45, .4, 1.5);
  block(.15, .6, 5, -1.45, 2.7, 1.5);
  block(.15, 1.6, .6, -1.45, 1.6, -.7);
  block(.15, 1.6, 2.1, -1.45, 1.6, 2.95);
  const mullion = block(.09, 1.6, .065, -1.45, 1.6, .75);
  const rail = block(.09, .06, 2.3, -1.45, 1.72, .75);
  const tableHeight = .8;
  const thickness = .07;
  const baseHeight = tableHeight - thickness;
  const base = block(2.4, baseHeight, 1.46, 0, baseHeight / 2, -.27);
  const top = block(2.5, thickness, 1.52, 0, tableHeight - thickness / 2, -.24);

  // Profiles are [radius, height] from the base up and back down the inside.
  // Replace the vessels with a subject resting at tableHeight.
  function vessel(x, z, profile) {
    const points = profile.map(([r, y]) => new T.Vector2(r, y));
    const curve = new T.SplineCurve(points).getPoints(96);
    for (const point of curve) point.y = Math.max(0, point.y);
    const mesh = new T.Mesh(new T.LatheGeometry(curve, 96));
    mesh.position.set(x, tableHeight, z);
    scene.add(mesh);
    return mesh;
  }
  const vase = vessel(-.415, -.25, [
    [0,0], [.1,0], [.14,0], [.18,.04], [.21,.2], [.2,.31], [.17,.38], [.09,.46],
    [.07,.51], [.07,.68], [.055,.68], [.055,.51], [.15,.35], [.15,.05], [0,.05],
  ]);
  const flask = vessel(.165, .08, [
    [0,0], [.1,0], [.15,.035], [.17,.12], [.15,.21], [.06,.29], [.05,.4],
    [.035,.4], [.035,.28], [.125,.19], [.14,.12], [.11,.055], [0,.055],
  ]);
  const bowl = vessel(.51, -.31, [
    [0,0], [.085,0], [.09,.02], [.17,.07], [.2,.14], [.204,.19],
    [.19,.19], [.18,.14], [.15,.085], [.08,.05], [0,.05],
  ]);

  // Warm plaster bounces the sun back onto the shaded sides.
  const plaster = textured(T, 'plaster', {repeat: [3, 3]});
  for (const block of blocks) block.material = plaster;
  base.material = textured(T, 'walnut');
  top.material = new T.MeshStandardMaterial({color: 0xe7d7bf, roughness: .54});
  mullion.material = rail.material = finish(T, 'iron');
  vase.material = finish(T, 'ceramic');
  vase.material.color.set(0x326668);
  flask.material = finish(T, 'glass');
  flask.material.attenuationColor.set(0xffc071);
  flask.material.attenuationDistance = .075;
  bowl.material = finish(T, 'ceramic');

  // Adjust direct sun and cool skylight separately.
  const sun = new T.DirectionalLight(0xffe0ad, 7);
  sun.name = 'Sun';
  scene.add(sun, sun.target);
  scene.background = new T.Color(0xa3c2e0);
  const sky = new T.RectAreaLight(0xc7dfff, 1.7, 2.3, 1.6);
  sky.position.set(-1.6, 1.6, .75);
  sky.lookAt(0, 1.6, .75);
  scene.add(sky);
  return {scene, camera};
}

// Sweep the window shadow across the table by changing the sun direction.
export function frame({scene, t}) {
  const u = t / output.duration;
  scene.getObjectByName('Sun').position.set(-1, .6 - .22 * u, .41 + .54 * u);
}
