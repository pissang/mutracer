import type { THREE } from './fromTHREE.js';
import { Camera, Mesh, OpenPBRMaterial } from '../main.js';

export function applyLens({ Box3, Vector3 }: Pick<typeof THREE, 'Box3' | 'Vector3'>, target: Camera, camera: THREE.Camera, scene?: THREE.Scene) {
  const lens = camera.userData.mutracerLens;
  if (lens === undefined) return target;
  if (!lens || typeof lens !== 'object' || Array.isArray(lens)) throw new Error('camera.userData.mutracerLens must be an object.');
  for (const key of Object.keys(lens)) {
    if (!['fStop','focusDistance','sensorHeight'].includes(key)) throw new Error(`Unknown mutracerLens field ${key}.`);
  }
  const {fStop = 0, sensorHeight = 24} = lens;
  let {focusDistance = 10} = lens;
  if (typeof focusDistance === 'string') {
    if (!scene) throw new Error('A named focusDistance requires a Three.js Scene.');
    const matches: THREE.Object3D[] = [];
    scene.traverseVisible(node => { if (node.name === focusDistance) matches.push(node); });
    if (matches.length !== 1) throw new Error(`focusDistance must name one visible object. Found ${matches.length} named "${focusDistance}".`);
    const bounds = new Box3().setFromObject(matches[0]);
    if (bounds.isEmpty()) throw new Error(`Focus object "${focusDistance}" has no bounds.`);
    const offset = bounds.getCenter(new Vector3()).sub(camera.getWorldPosition(new Vector3()));
    focusDistance = offset.dot(camera.getWorldDirection(new Vector3()));
  }
  for (const [key, value, min] of [['fStop',fStop,0], ['focusDistance',focusDistance,Number.MIN_VALUE], ['sensorHeight',sensorHeight,Number.MIN_VALUE]] as const) {
    if (typeof value !== 'number' || !Number.isFinite(Math.fround(value)) || Math.fround(value) < min) {
      throw new Error(`mutracerLens.${key} must be a finite ${min ? 'positive' : 'nonnegative'} number.`);
    }
    target[key] = value;
  }
  return target;
}

export function createMaterialXBinding() {
  const graphMaterials = new WeakMap<object, WeakMap<OpenPBRMaterial, OpenPBRMaterial>>();
  return (mesh: Pick<Mesh, 'materials'>, original: THREE.Material) => {
    const materialX = original?.userData.mutracerMaterialX;
    if (materialX === undefined) return;
    if (!materialX || typeof materialX !== 'object' || !materialX.values) {
      throw new Error(`Material "${original.name}": assign the result of await load.materialX() to mutracerMaterialX.`);
    }
    const base = mesh.materials[0];
    let variants = graphMaterials.get(materialX);
    if (!variants) graphMaterials.set(materialX, variants = new WeakMap());
    let converted = variants.get(base);
    if (!converted) variants.set(base, converted = new OpenPBRMaterial());
    Object.assign(converted, base, materialX.values);
    converted.graph = materialX.graph;
    mesh.materials = [converted];
    return converted;
  };
}
