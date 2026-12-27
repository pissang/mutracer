import {readFile} from 'node:fs/promises';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {parseArgs} from 'node:util';
import * as THREE from 'three';
import {GLTFLoader} from 'three/addons/loaders/GLTFLoader.js';
import {renderImage, renderVideo, validateVideo} from '@meimu/mutracer-node';

const {values: {simulation, cache, bake}, positionals: [output, quality, pose]} = parseArgs({
  options: {
    simulation: {type: 'string'}, cache: {type: 'string'}, bake: {type: 'boolean', default: false},
  },
  allowPositionals: true,
});
if (!output || !/\.(png|mp4)$/i.test(output)) {
  throw Error('Use node render.mjs still.png [spp] [seconds] or node render.mjs film.mp4 [preset]');
}
/** @type {[number, number]} */
const size = [1280, 720];
if (cache !== undefined && (!cache || !simulation)) throw Error('Use --cache DIRECTORY with --simulation');
if (bake && (!simulation || cache)) throw Error('Use --bake with a Rapier simulation without --cache');
const duration = cache ? 2 : 4;
const fps = 24;
const finish = (color, metalness, roughness) =>
  new THREE.MeshStandardMaterial({color, metalness, roughness});

async function product() {
  const bytes = await readFile(new URL('./model.glb', import.meta.url));
  const data = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  const {scene: model} = await new GLTFLoader().parseAsync(data, '');

  // Optional finishes keyed by the example's part names. Keep other GLB materials.
  const finishes = new Map(Object.entries({
    teal: finish(0x166567, 0.12, 0.42),
    ivory: finish(0xffecd2, 0.08, 0.32),
    orange: finish(0xf05320, 0.12, 0.28),
    brass: finish(0xe4ac59, 0.86, 0.23),
    chrome: finish(0xc7d0d2, 0.85, 0.26),
    ink: finish(0x202332, 0.41, 0.31),
    glass: new THREE.MeshPhysicalMaterial({
      color: 0x153648, metalness: 0.55, roughness: 0.12, clearcoat: 1,
    }),
  }));
  model.traverse(object => {
    if (!(object instanceof THREE.Mesh)) return;
    const material = finishes.get(object.name.split('_')[0]);
    if (material) object.material = material;
  });

  // Keep imported transforms. Put the orbit target at the bounding-box centre.
  const box = new THREE.Box3().setFromObject(model, true);
  if (box.isEmpty()) throw Error('The model has no visible extent.');
  const centre = box.getCenter(new THREE.Vector3());
  const span = box.getSize(new THREE.Vector3()).length();
  return {
    model, centre, span, ground: box.min.y,
    poseAt(t, camera) {
      const yaw = 0.63 * Math.cos(2 * Math.PI * t / duration);
      camera.position.set(Math.sin(yaw), 0.35, Math.cos(yaw))
        .multiplyScalar(span * 1.54).add(centre);
    },
  };
}

async function studio() {
  if (simulation === undefined) return product();
  if (simulation === 'drop') {
    if (cache) throw Error('Use --cache with water, cloth or soft');
    return (await import('./drop.mjs')).dropStudio(await product(), duration, fps, {bake});
  }
  return (await import('./simulation.mjs')).simulationStudio(simulation, duration, fps,
    cache ? index => readFileSync(join(cache, index + '.bin')) : undefined, {bake});
}

async function render({model, centre, span, ground, poseAt, floorColor = 0xb9a693}) {
  const scene = new THREE.Scene();
  scene.add(model);
  const floor = new THREE.Mesh(new THREE.PlaneGeometry(span * 100, span * 100),
    finish(floorColor, 0, 0.76));
  floor.rotation.x = -Math.PI / 2;
  floor.position.set(centre.x, ground, centre.z);
  scene.add(floor, new THREE.AmbientLight(0xfff5e8, 0.34));
  scene.background = new THREE.Color(0xdcc8af);
  for (const [color, intensity, width, height, x, y, z] of [
    [0xffe4c8, 13, 1.8, 1.3, -1.2, 1.8, 1.3],
    [0xc1e2ff, 8, 1.0, 1.6, 1.5, 0.8, 0.6],
    [0xffedc9, 16, 1.6, 0.6, 0.2, 1.3, -1.4],
  ]) {
    const light = new THREE.RectAreaLight(color, intensity, width * span, height * span);
    light.position.set(x, y, z).multiplyScalar(span).add(centre);
    light.lookAt(centre);
    scene.add(light);
  }

  const camera = new THREE.PerspectiveCamera(28, size[0] / size[1], span / 100, span * 100);
  const shot = {
    scene, camera, size, duration, fps,
    frame({t}) {
      poseAt(t, camera);
      camera.lookAt(centre);
    },
  };

  if (output.toLowerCase().endsWith('.png')) {
    console.log(await renderImage({...shot, output, spp: Number(quality ?? 32), time: Number(pose ?? 0)}));
  } else {
    const video = {...shot, preset: quality ?? 'draft'};
    const plan = await validateVideo(video);
    console.log({frames: plan.frames, pixelSamples: plan.pixelSamples, warnings: plan.warnings});
    const report = await renderVideo({...video, output});
    console.log(report);
    if (report.encoded !== Math.ceil(duration * fps)) throw Error('Unexpected frame count');
  }
}

const input = await studio();
try {
  await render(input);
} finally {
  input.dispose?.();
}
