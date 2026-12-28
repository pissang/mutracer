import {finish} from './materials.mjs';
import {cameraMove} from './motion.mjs';

export const output = {
  duration: 3, fps: 24, size: [960, 640],
  display: {toneMapping: 'agx'},
};
const poses = new WeakMap();

export async function setup({THREE: T, load, size}) {
  const scene = new T.Scene();
  const camera = new T.PerspectiveCamera(30, size[0] / size[1]);

  // Swap model.glb for a standalone product. Keep its original transforms.
  const {scene: subject} = await load.gltf('./model.glb');
  scene.add(subject);
  const bounds = new T.Box3().setFromObject(subject, true);
  const center = bounds.getCenter(new T.Vector3());
  const span = bounds.getSize(new T.Vector3()).length();

  // Match the part prefixes in camera.sculta.
  const body = subject.getObjectByName('teal_body');
  const enamel = new T.MeshPhysicalMaterial({
    color: 0x075459, roughness: .34, clearcoat: .42, clearcoatRoughness: .23,
  });
  const lens = finish(T, 'glass');
  lens.attenuationColor.set(0x1e546d);
  lens.attenuationDistance = .003;
  const finishes = {
    teal: enamel, glass: lens, chrome: finish(T, 'brushed'), brass: finish(T, 'brass'),
    ink: new T.MeshStandardMaterial({color: 0x20252a, metalness: .42, roughness: .3}),
    ivory: new T.MeshStandardMaterial({color: 0xffe8cc, roughness: .35}),
    orange: new T.MeshStandardMaterial({color: 0xff4d17, roughness: .24}),
  };
  if (body) subject.traverse(part => {
    if (!part.isMesh || Array.isArray(part.material)) return;
    const prefix = part.name.split('_')[0];
    if (Object.hasOwn(finishes, prefix)) part.material = finishes[prefix];
  });

  // Rest the product on a satin surface without moving its hierarchy.
  const floor = new T.Mesh(new T.PlaneGeometry(span * 60, span * 60),
    new T.MeshStandardMaterial({color: 0x435565, roughness: .34}));
  floor.rotation.x = -Math.PI / 2;
  floor.position.set(center.x, bounds.min.y, center.z);
  scene.add(floor);

  // Tune the key, cool vertical strip and rim in units of the model diagonal.
  scene.background = new T.Color(0x4b6073);
  function panel(color, power, width, height, x, y, z) {
    const light = new T.RectAreaLight(color, power, width * span, height * span);
    light.position.set(x, y, z).multiplyScalar(span).add(center);
    light.lookAt(center);
    scene.add(light);
  }
  let lit = false;
  subject.traverseVisible(node => {
    if (node.isLight && node.intensity > 0) lit = true;
  });
  if (!lit) {
    panel(0xffebd1, 12, 1.1, 1.35, -1, 1.1, .72);
    panel(0xcbeaff, 9, .32, 1.6, 1.1, .45, .7);
    panel(0xffe0ad, 21, 1.1, .28, .5, .78, -1.1);
    panel(0xb0eaff, 3, .72, .22, 0, .56, 1.3);
  }

  // Aim just ahead of the body, behind the tip of the lens.
  if (body) {
    const bodyCenter = new T.Box3().setFromObject(body).getCenter(new T.Vector3());
    center.z = T.MathUtils.lerp(center.z, bodyCenter.z, .75);
    center.y -= span * .025;
  }
  const pose = cameraMove(T, camera, subject, {
    duration: output.duration, move: 'orbit', yaw: -.72, arc: 1.26,
    elevation: .32, margin: body ? .82 : undefined, target: center,
    fStop: 16, focus: body && subject.getObjectByName('chrome_mount'),
  });
  poses.set(scene, pose);
  pose(0);
  return {scene, camera};
}

// Change the orbit above or replace this call with your own path in seconds.
export function frame({scene, t}) {
  poses.get(scene)(t);
}
