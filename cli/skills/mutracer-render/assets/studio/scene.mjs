import {finish} from './materials.mjs';
import {cameraMove} from './motion.mjs';

const model = null; // Set to './model.glb' for your own or Sculta-exported GLB.
const cut = 1;
export const output = {
  duration: 3, fps: 24, size: [960, 640],
  temporal: {cuts: model ? [] : [{time: cut}]},
  display: {toneMapping: 'agx'},
};
export const controls = {explode: {type: 'toggle', label: 'Exploded view', default: true}};
const poses = new WeakMap();

// Lens dimensions in millimetres. Each ring slides along the optical axis.
function lens(T) {
  const subject = new T.Group();
  subject.name = 'Subject';
  subject.scale.setScalar(.001);
  const alloy = finish(T, 'brushed');
  const brass = finish(T, 'brass');
  const blue = new T.MeshStandardMaterial({color: 0x126773, metalness: .8, roughness: .29});
  const ink = new T.MeshStandardMaterial({color: 0x191e24, metalness: .55, roughness: .34});
  const glass = finish(T, 'glass');
  glass.attenuationColor.set(0x166593);
  glass.attenuationDistance = .018;
  function ring(name, material, z, width, radius, bore) {
    const h = width / 2, b = Math.min(.65, h / 3);
    const profile = [[bore,-h], [radius-b,-h], [radius,-h+b], [radius,h-b],
      [radius-b,h], [bore+b,h], [bore,h-b], [bore,-h]];
    const points = profile.map(([x,y]) => new T.Vector2(x,y));
    const part = new T.Mesh(new T.LatheGeometry(points, 128).rotateX(Math.PI/2), material);
    part.name = name;
    part.position.z = z;
    subject.add(part);
    return part;
  }
  ring('Bayonet', alloy, -45, 12, 35, 23);
  const barrel = ring('Barrel', blue, -24, 30, 41, 26);
  ring('Trim', brass, -7, 4, 41, 28);
  const grip = ring('Focus', ink, 8, 26, 41, 29);
  ring('Bezel', blue, 30, 18, 42, 30);
  const optic = new T.Mesh(new T.SphereGeometry(30, 96, 48).scale(1, 1, .26), glass);
  optic.name = 'Optic';
  optic.position.z = 37;
  subject.add(optic);
  ring('Retainer', alloy, 42, 6, 41, 32);

  // Knurling and scale marks travel with their rings.
  const rib = new T.BoxGeometry(.95, 1.4, 23);
  const tick = new T.BoxGeometry(.65, .25, 4);
  for (let i = 0; i < 144; i++) {
    const ridge = new T.Mesh(rib, ink);
    ridge.rotation.z = i * Math.PI / 72;
    grip.add(ridge.translateY(41.3));
    if (i % 3) continue;
    const mark = new T.Mesh(tick, i % 12 ? alloy : brass);
    mark.rotation.z = ridge.rotation.z;
    mark.scale.z = i % 12 ? 1 : 2;
    barrel.add(mark.translateY(41).translateZ(13 - 2 * mark.scale.z));
  }
  return subject;
}

export async function setup({THREE: T, load, size, source = model}) {
  const scene = new T.Scene();
  const camera = new T.PerspectiveCamera(30, size[0] / size[1]);
  const subject = source ? (await load.gltf(source)).scene : lens(T);
  scene.add(subject);
  const bounds = new T.Box3().setFromObject(subject, true);
  const center = bounds.getCenter(new T.Vector3());
  const span = bounds.getSize(new T.Vector3()).length();
  const floor = new T.Mesh(new T.PlaneGeometry(span * 60, span * 60),
    new T.MeshStandardMaterial({color: 0x344451, roughness: .32}));
  floor.rotation.x = -Math.PI / 2;
  floor.position.set(center.x, bounds.min.y, center.z);
  scene.add(floor);
  scene.background = new T.Color(0x4b6073);
  function panel(color, power, width, height, x, y, z) {
    const light = new T.RectAreaLight(color, power, width * span, height * span);
    light.position.set(x, y, z).multiplyScalar(span).add(center);
    light.lookAt(center);
    scene.add(light);
  }
  let lit = false;
  subject.traverseVisible(node => { if (node.isLight && node.intensity > 0) lit = true; });
  if (!lit) {
    panel(0xffebd1, 12, 1.1, 1.35, -1, 1.1, .72);
    panel(0xcbeaff, 9, .32, 1.5, 1.1, .66, .7);
    panel(0xffe0ad, 21, 1.1, .28, .5, .78, -1.1);
  }
  const orbit = cameraMove(T, camera, subject, {yaw: -.92, arc: 1.3, elevation: .34,
    duration: output.duration, margin: source ? 1.12 : .84});
  const parts = source ? [] : subject.children.map(part => [part, part.position.z]);
  const side = !source && cameraMove(T, camera, subject, {yaw: -1.475, arc: .12, duration: output.duration - cut,
    margin: 2.18 / T.MathUtils.clamp(camera.aspect, 1, 1.5)});
  poses.set(scene, (t, explode) => {
    const split = explode && side && t >= cut;
    const phase = T.MathUtils.clamp((t - cut) / (output.duration - cut), 0, 1);
    const gap = split ? 31 * T.MathUtils.smoothstep(Math.min(phase, 1 - phase), .04, .46) : 0;
    parts.forEach(([part, z], i) => { part.position.z = z + (i - (parts.length - 1) / 2) * gap; });
    if (split) side(t - cut);
    else orbit(explode && side ? t * output.duration / cut : t);
  });
  orbit(0);
  return {scene, camera};
}

export function frame({scene, t, state}) {
  poses.get(scene)(t, state?.explode ?? controls.explode.default);
}
