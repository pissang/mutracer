import {RoundedBoxGeometry} from 'three/addons/geometries/RoundedBoxGeometry.js';
import {textured} from './materials.mjs';

export const output = {
  duration: 3, fps: 24, size: [960, 640],
  display: {toneMapping: 'agx'},
};

// Linear HDR. Row zero faces down, the last row faces up.
function sky(T, load) {
  const pixels = new Float32Array(64 * 32 * 4);
  const haze = new T.Color(4.2, 1.67, .36);
  const blue = new T.Color(.055, .155, .4);
  const ground = new T.Color(.06, .038, .026);
  for (let y = 0; y < 32; y++) {
    const h = (y + .5) / 16 - 1;
    const color = haze.clone().lerp(h > 0 ? blue : ground, 1 - Math.exp(-Math.abs(h) * (h > 0 ? 10 : 18)));
    for (let x = 0; x < 64; x++) pixels.set([...color, 1], (y * 64 + x) * 4);
  }
  return load.pixels(64, 32, pixels, {environment: true});
}

export async function setup({THREE: T, size, load, rng}) {
  const scene = new T.Scene();
  const camera = new T.PerspectiveCamera(33, size[0] / size[1]);
  scene.environment = scene.background = sky(T, load); // Or await load.hdr('./sky.hdr')
  const sun = new T.DirectionalLight(0xffce8d, 13);
  sun.name = 'Sun';
  scene.add(sun, sun.target);

  function block(material, w, h, d, x, y, z) {
    const mesh = new T.Mesh(new RoundedBoxGeometry(w, h, d, 2, .014), material);
    // Scale each pair of faces in metres so short risers keep the same grain as wide treads.
    const uv = mesh.geometry.attributes.uv;
    for (let i = 0; i < uv.count; i++) {
      const face = Math.floor(3 * i / uv.count);
      uv.setXY(i, uv.getX(i) * (face === 0 ? d : w) + z, uv.getY(i) * (face === 1 ? d : h) + x);
    }
    mesh.position.set(x, y, z);
    scene.add(mesh);
    return mesh;
  }
  // The waterline is Y = 0. Keep the gravel just inside the water volume.
  const gravel = textured(T, 'gravel', {repeat: [2, 2]});
  gravel.color.set(0x605248);
  const water = textured(T, 'ripples', {repeat: [.55, .55], strength: .7});
  block(gravel, 10, .1, 8, 0, -.18, 0);
  block(water, 10, .16, 8, 0, -.08, 0);

  // Break the steps into staggered courses and leave a gap for sunlight.
  const stone = textured(T, 'sandstone', {repeat: [1.2, 1.1], strength: .55});
  const slate = textured(T, 'slate', {strength: .55});
  const lime = textured(T, 'plaster');
  for (let i = 0; i < 5; i++) {
    const h = .3 + i * .15;
    for (let j = -2; j < 2; j++) {
      block(i === 0 ? slate : stone, 1.85, h, .48, 1.86 * j + (i % 2 ? .8 : .16), h / 2 - .2, -.95 - .49 * i);
    }
  }
  block(lime, 7, 3.7, .7, 3.62, 1.65, -3.8);
  block(lime, 7, 3.7, .7, -8.62, 1.65, -4.2);
  block(slate, .65, 1.05, 6, -2.65, .32, -.5);
  block(gravel, 1.25, .34, 3, -2.05, -.045, .8);
  block(gravel, 1.16, .32, 1.1, 1.9, -.05, .22);
  block(slate, 1.26, .4, 1.14, 0, .02, 0);
  block(stone, 1.32, .08, 1.2, 0, .26, 0);

  // Replace Subject with a product or sculpture resting at Y = .30 m.
  const loop = new T.TorusGeometry(.46, .145, 48, 160);
  const p = loop.attributes.position;
  for (let i = 0; i < p.count; i++) {
    const x = p.getX(i), y = p.getY(i);
    p.setXYZ(i, x * (.87 - .42 * y) + .18 * y, y * 1.04, p.getZ(i) + .74 * x * y);
  }
  loop.computeVertexNormals();
  loop.computeBoundingBox();
  const glaze = textured(T, 'plaster', {repeat: [3, 1], strength: .42});
  glaze.color.set(0x399eaa);
  Object.assign(glaze, {metalness: .52, roughness: .32, clearcoat: .5, clearcoatRoughness: .15});
  const subject = new T.Mesh(loop, glaze);
  subject.name = 'Subject';
  subject.position.y = .30 - loop.boundingBox.min.y;
  scene.add(subject);

  // Clumps of reeds along the pool edges.
  const leaf = new T.SphereGeometry(1, 6, 8).translate(0, 1, 0);
  const green = textured(T, 'leaf');
  for (const [x,y,z] of [[-1.9,.12,.54], [-1.62,.12,-.24], [1.89,.11,.32], [-2.69,.84,-3.1]]) {
    for (let i = 0; i < 80; i++) {
      const blade = new T.Mesh(leaf, green);
      blade.scale.set(.018, .12 + .33 * rng(), .004);
      blade.position.set(x + .42 * (rng() - .5), y, z + .39 * (rng() - .5));
      blade.rotation.set(.15 + rng(), i * 2.4, 0, 'YXZ');
      scene.add(blade);
    }
  }
  // Slatted pergola above the pool.
  const oak = textured(T, 'oak');
  for (let i = -5; i <= 5; i++) block(oak, .16, .1, 6.6, -5.28 + i * .96, 4.8, -10).rotation.y = .12;
  camera.userData.mutracerLens = {fStop: 1.6, focusDistance: 'Subject'};
  frame({scene, camera, t: 0});
  return {scene, camera};
}

export function frame({scene, camera, t}) {
  const u = t / output.duration;
  scene.getObjectByName('Sun').position.set(-.78 + .17 * u, .51 - .145 * u, -1);
  camera.position.set(1.66 - .18 * u, 1.4 - .3 * u, 4.45 - .34 * u);
  camera.lookAt(0, .58, 0);
}
