import {textured} from './materials.mjs';

export const output = {
  duration: 3, fps: 24, size: [960, 640],
  display: {toneMapping: 'agx'},
};

export function setup({THREE: T, size, rng}) {
  const scene = new T.Scene();
  const camera = new T.PerspectiveCamera(32, size[0] / size[1], .005, 20);
  camera.position.set(.08, .42, .46);
  camera.lookAt(0, 0, 0);
  camera.userData.mutracerLens = {fStop: 3.2, focusDistance: 'Subject'};

  function place(geometry, x, y, z) {
    const mesh = new T.Mesh(geometry);
    mesh.position.set(x, y, z);
    scene.add(mesh);
    return mesh;
  }
  // Bend one leaf and reuse it on the banks and in the canopy.
  const blade = new T.PlaneGeometry(1, 1, 12, 48);
  const points = blade.attributes.position;
  for (let i = 0; i < points.count; i++) {
    const u = points.getX(i), v = points.getY(i);
    const width = Math.cos(Math.PI * v) ** .8 * (1 - .55 * v);
    const curl = .04 * u * u * width + .034 * v * v + .02 * u * v * width;
    points.setXYZ(i, u * width * .12, curl, -v * .24);
  }
  blade.computeVertexNormals();
  // Replace the leaf inside this group. Its origin rides the water at y = 0.
  const subject = new T.Group();
  subject.name = 'Subject';
  const leaf = new T.Mesh(blade);
  subject.add(leaf);
  scene.add(subject);

  // A shallow stream over gravel, framed by two uneven banks.
  const bed = place(new T.BoxGeometry(4, .1, 4), 0, -.12, 0);
  const pool = place(new T.BoxGeometry(3.9, .08, 3.9), 0, -.04, 0);
  const rock = new T.IcosahedronGeometry(1, 2);
  const stones = [];
  for (const side of [-1, 1]) {
    for (let i = 0; i < 14; i++) {
      const x = side * (.26 + .18 * rng());
      const stone = place(rock, x, -.025, .4 - i * .09);
      const radius = .06 + .12 * rng();
      stone.scale.set(radius, radius * (.35 + .55 * rng()), radius * .88);
      stone.rotation.y = rng() * Math.PI;
      stones.push(stone);
    }
  }

  // Adjust the water relief and bank colors here. All maps are local.
  leaf.material = textured(T, 'autumn-leaf', {size: 512, seed: 12});
  leaf.material.ior = 1.26;
  leaf.material.color.set(0xffc782);
  bed.material = textured(T, 'gravel', {repeat: [14, 14]});
  pool.material = textured(T, 'ripples', {repeat: [14, 14], strength: 1.1});
  bed.material.color.set(0x83a5a8);
  const moss = textured(T, 'moss');
  const slate = textured(T, 'slate');
  for (const [i, stone] of stones.entries()) stone.material = i % 3 ? moss : slate;

  const green = textured(T, 'leaf');
  const sprig = blade.clone().translate(0, 0, -.12);
  for (const [x, z] of [[-.25, -.13], [.2, -.23], [.275, .12], [-.255, .19]]) {
    for (let i = 0; i < 7; i++) {
      const shoot = place(sprig, x, 0, z);
      shoot.material = green;
      shoot.scale.set(.31, .6, .57);
      shoot.rotation.set(.28 + rng(), i * 2.4, 0, 'YXZ');
    }
  }

  // Set the angle of the low sun and the color of the sky reflected in the stream.
  const sun = new T.DirectionalLight(0xffe0a4, 8);
  sun.position.set(-1.4, 3, -3);
  // Center the canopy gap on the ray from the subject to the sun.
  const canopy = sun.position.clone().multiplyScalar(.45 / sun.position.y);
  for (let i = 0; i < 44; i++) {
    const x = rng() - .5, z = rng() - .5;
    if (Math.hypot(x, z) < .19) continue;
    const shade = place(blade, x + canopy.x, canopy.y, z + canopy.z);
    shade.material = green;
    shade.rotation.y = 2 * Math.PI * rng();
  }
  scene.add(sun, sun.target, new T.AmbientLight(0xc7e0ff, .54));
  scene.background = new T.Color(0x89c6e2);
  return {scene, camera};
}

// Change the drift and turn independently, using absolute time for replay.
export function frame({scene, t}) {
  const u = t / output.duration;
  const subject = scene.getObjectByName('Subject');
  subject.position.set(-.05 + .11 * u, 0, -.07 + .12 * u);
  subject.rotation.y = -.46 - 1.86 * u;
}
