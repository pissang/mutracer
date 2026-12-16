import type {SceneVolume} from '../scene/SceneVolume.js';

type Fog = {color: {r: number; g: number; b: number}} &
  ({isFog: boolean; near: number; far: number} | {isFogExp2: boolean; density: number});
type Matrix = {elements: number[]; toArray(): number[]};
type Box<M> = {
  min: {toArray(): number[]}; max: {toArray(): number[]};
  clone(): Box<M>; applyMatrix4(matrix: M): Box<M>;
};
type Material = {visible: boolean; userData: Record<string, unknown>};
type BoxMesh<M> = {
  name: string; uuid: string; matrixWorld: M; material: Material | Material[];
  geometry: {type: string; computeBoundingBox(): void; boundingBox: Box<M> | null};
};

function fogBox(fog: Fog, bounds: SceneVolume['bounds']): SceneVolume {
  const linear = 'isFog' in fog;
  if (linear && !(Number.isFinite(fog.near) && fog.near >= 0 && Number.isFinite(fog.far) && fog.far > fog.near))
    throw new Error('Fog needs finite 0 <= near < far.');
  // Match linear fog at half transmission and exponential-squared fog at 1/e.
  const density = linear ? Math.LN2 / ((fog.near + fog.far) / 2) : fog.density;
  return {bounds, density, color: [fog.color.r, fog.color.g, fog.color.b]};
}

function materialBox<M extends Matrix>(mesh: BoxMesh<M>, label: string): SceneVolume {
  const material = mesh.material;
  if (Array.isArray(material) || 'isInstancedMesh' in mesh || 'isSkinnedMesh' in mesh || 'isBatchedMesh' in mesh ||
      mesh.geometry?.type !== 'BoxGeometry') {
    throw new Error(`${label}: VolumeNodeMaterial requires a single material on an ordinary BoxGeometry mesh.`);
  }
  const medium = material.userData.mutracerVolume as Omit<SceneVolume, 'bounds' | 'transform'> | undefined;
  if (!medium || typeof medium !== 'object' || 'bounds' in medium || 'transform' in medium || (medium.shape && medium.shape !== 'box')) {
    throw new Error(`${label}: set material.userData.mutracerVolume = {density, color, anisotropy}. MuTracer uses the box bounds and cannot evaluate TSL scattering nodes.`);
  }
  const bounds = (box: Box<M>): SceneVolume['bounds'] => ({
    min: box.min.toArray() as [number, number, number],
    max: box.max.toArray() as [number, number, number]
  });
  const m = mesh.matrixWorld;
  mesh.geometry.computeBoundingBox();
  const local = mesh.geometry.boundingBox!;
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
  if (axes.size !== 3) throw new Error(`${label}: degenerate volume transform.`);
  const box = local.clone().applyMatrix4(m);
  return {...medium, bounds: bounds(box)};
}

export function threeVolumes(scene: {fog: Fog | null; userData: Record<string, unknown>}): SceneVolume[] {
  const authored = scene.userData.mutracerVolumes;
  if (authored !== undefined && !Array.isArray(authored))
    throw new Error('scene.userData.mutracerVolumes must be an array.');
  const volumes = authored ? authored.slice() : [];
  if (scene.fog && scene.userData.mutracerFogBounds)
    volumes.push(fogBox(scene.fog, scene.userData.mutracerFogBounds as SceneVolume['bounds']));
  return volumes;
}

function isVolume(m: Material) {
  return m && 'isVolumeNodeMaterial' in m && m.isVolumeNodeMaterial;
}

export function collectVolume<M extends Matrix>(mesh: BoxMesh<M>, volumes: SceneVolume[]) {
  const m = mesh.material;
  if (!(Array.isArray(m) ? m.some(isVolume) : isVolume(m))) return false;
  if (Array.isArray(m) || m.visible) volumes.push(materialBox(mesh, mesh.name || mesh.uuid));
  return true;
}
