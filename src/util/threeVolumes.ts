import {packVolumes} from '../renderer/volumeData.js';
import type {SceneVolume} from '../scene/SceneVolume.js';

type Fog = {color: {r: number; g: number; b: number}} &
  ({isFog: boolean; near: number; far: number} | {isFogExp2: boolean; density: number});
type Matrix = {elements: number[]; toArray(): number[]};
type Box<M> = {
  min: {toArray(): number[]}; max: {toArray(): number[]};
  clone(): Box<M>; applyMatrix4(matrix: M): Box<M>;
};
/** Medium settings for material.userData.mutracerVolume. The mesh supplies the shape, bounds and transform. */
export type THREEVolumeOverride = Omit<SceneVolume, 'bounds' | 'transform' | 'shape'>;
type Material = {
  visible: boolean; userData: Record<string, unknown>;
  isVolumeNodeMaterial?: boolean;
};
type VolumeMesh<M> = {
  name: string; uuid: string; userData: Record<string, unknown>; matrixWorld: M; material: Material | Material[];
  geometry: {
    type: string; computeBoundingBox(): void; boundingBox: Box<M> | null;
    drawRange: {start: number; count: number}; index: {count: number} | null;
    attributes: {position?: {count: number}};
  };
};

function fogBox(fog: Fog, bounds: SceneVolume['bounds']): SceneVolume {
  const linear = 'isFog' in fog;
  if (linear && !(Number.isFinite(fog.near) && fog.near >= 0 && Number.isFinite(fog.far) && fog.far > fog.near))
    throw new Error('Fog needs finite 0 <= near < far.');
  // Match linear fog at half transmission and exponential-squared fog at 1/e.
  const density = linear ? Math.LN2 / ((fog.near + fog.far) / 2) : fog.density;
  return {bounds, density, color: [fog.color.r, fog.color.g, fog.color.b]};
}

function warnOnce(warned: WeakSet<object>, key: object, source: object, reason: string) {
  if (warned.has(key)) return;
  console.warn(`MuTracer: ${reason}`, source);
  warned.add(key);
}

function materialMedium(material: Material, label: string): THREEVolumeOverride | undefined {
  const medium = material.userData.mutracerVolume as THREEVolumeOverride | undefined;
  if (medium === undefined) return;
  if (!medium || typeof medium !== 'object' || Array.isArray(medium) ||
      'bounds' in medium || 'transform' in medium || 'shape' in medium) {
    throw new Error(`${label}: material.userData.mutracerVolume must be a THREEVolumeOverride. Omit shape, bounds and transform.`);
  }
  return medium;
}

function unsupportedShape<M>(mesh: VolumeMesh<M>): string | undefined {
  if ('isInstancedMesh' in mesh || 'isSkinnedMesh' in mesh || 'isBatchedMesh' in mesh)
    return 'InstancedMesh, SkinnedMesh and BatchedMesh cannot define a volume.';
  const g = mesh.geometry;
  if (g?.type === 'BoxGeometry') return;
  const required = 'Volume meshes require BoxGeometry or a complete SphereGeometry.';
  if (g?.type !== 'SphereGeometry') return required;
  const p = 'parameters' in g ? g.parameters as {
    phiLength: number; thetaStart: number; thetaLength: number;
  } : undefined;
  // A different longitude seam still covers the entire sphere.
  const count = g.index?.count ?? g.attributes.position?.count;
  if (p?.phiLength !== 2 * Math.PI || p.thetaStart !== 0 || p.thetaLength !== Math.PI ||
      g.drawRange.start !== 0 || count === undefined || g.drawRange.count < count)
    return required;
}

function placedMedium<M extends Matrix>(mesh: VolumeMesh<M>, medium: THREEVolumeOverride): SceneVolume {
  const bounds = (box: Box<M>): SceneVolume['bounds'] => ({
    min: box.min.toArray() as [number, number, number],
    max: box.max.toArray() as [number, number, number]
  });
  const m = mesh.matrixWorld;
  mesh.geometry.computeBoundingBox();
  const local = mesh.geometry.boundingBox!;
  if (mesh.geometry.type === 'SphereGeometry')
    return {...medium, shape: 'ellipsoid', bounds: bounds(local), transform: m.toArray()};
  // Keep rotations and shear in local space. Only bake axis permutations
  // and reflections, which preserve the exact world-space box.
  const axes = new Set();
  for (let col = 0; col < 3; col++) {
    const v = m.elements.slice(4 * col, 4 * col + 3).map(Math.abs);
    const max = Math.max(...v);
    if (!(max > 0) || v.filter(x => x > max * 1e-10).length !== 1)
      return {...medium, bounds: bounds(local), transform: m.toArray()};
    axes.add(v.indexOf(max));
  }
  if (axes.size !== 3) throw new Error(`${mesh.name || mesh.uuid}: degenerate volume transform.`);
  const box = local.clone().applyMatrix4(m);
  return {...medium, bounds: bounds(box)};
}

function authoredVolumes(scene: {userData: Record<string, unknown>}): SceneVolume[] | undefined {
  const volumes = scene.userData.mutracerVolumes;
  if (volumes !== undefined && !Array.isArray(volumes))
    throw new TypeError('scene.userData.mutracerVolumes must be an array of SceneVolume objects.');
  return volumes;
}

export function validateSketchVolumes(scene: {userData: Record<string, unknown>}) {
  const volumes = authoredVolumes(scene);
  if (!volumes) return;
  try {
    packVolumes(volumes);
  } catch (error) {
    throw new Error(`scene.userData.mutracerVolumes: ${error instanceof Error ? error.message : error}`);
  }
}

export function threeVolumes(scene: {fog: Fog | null; fogNode?: unknown; userData: Record<string, unknown>},
    warned: WeakSet<object>): SceneVolume[] {
  if (scene.fogNode != null) warnOnce(warned, scene, scene, 'Skipping unsupported scene.fogNode.');
  const bounds = scene.userData.mutracerFogBounds;
  const volumes = authoredVolumes(scene)?.slice() ?? [];
  if (scene.fog && bounds) volumes.push(fogBox(scene.fog, bounds as SceneVolume['bounds']));
  return volumes;
}

function checkVolumeMaterial(m: Material) {
  if (m?.userData?.mutracerVolume === undefined) return m?.isVolumeNodeMaterial === true;
  if (m.userData.mutracerShadowCatcher === true)
    throw new Error('A material cannot set both mutracerVolume and mutracerShadowCatcher.');
  return true;
}

export function collectVolume<M extends Matrix>(mesh: VolumeMesh<M>, volumes: SceneVolume[], warned: WeakSet<object>) {
  if (mesh.userData.mutracerVolume !== undefined)
    throw new Error('Move mesh.userData.mutracerVolume to material.userData.mutracerVolume.');
  const m = mesh.material;
  if (Array.isArray(m)) {
    const materials = m.filter(checkVolumeMaterial);
    const first = materials.find(material => !warned.has(material));
    if (first) {
      warnOnce(warned, first, mesh, 'Skipping volume mesh with multiple materials.');
      for (const material of materials) warned.add(material);
    }
    return materials.length > 0;
  }
  if (!checkVolumeMaterial(m)) return false;
  if (!m.visible) return true;
  const medium = materialMedium(m, mesh.name || mesh.uuid);
  if (!medium) {
    warnOnce(warned, m, mesh, 'Skipping VolumeNodeMaterial without material.userData.mutracerVolume (THREEVolumeOverride).');
    return true;
  }
  const reason = unsupportedShape(mesh);
  if (reason) warnOnce(warned, m, mesh, `Skipping volume: ${reason}`);
  else volumes.push(placedMedium(mesh, medium));
  return true;
}
