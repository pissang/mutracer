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
  scatteringNode?: unknown; scatteringEmissiveNode?: unknown;
};
type VolumeMesh<M> = {
  name: string; uuid: string; matrixWorld: M; material: Material | Material[];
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

// A scene and its converter can load separate copies of the adapter.
const scatteringConstant = Symbol.for('@meimu/mutracer/constantScattering');

/**
 * Create a Three.js VolumeNodeMaterial.scatteringNode callback from a TSL
 * float literal. Under unit white light, a value of 1
 * gives MuTracer extinction 0.01 per world unit with white, isotropic scattering.
 */
export function constantScattering<T extends {
  readonly isVarNode: true;
  readonly intent: boolean;
  readonly node: {readonly isConstNode: true; readonly value: number};
  // r185 types distinguish float from int with this type-only tag.
  readonly __TypeScript_NODE_TYPE__?: 'float';
}>(node: T): () => T {
  return Object.defineProperty(() => node, scatteringConstant, {value: node});
}

// Read data properties only. Never invoke a shader callback or evaluate a graph.
function field(input: unknown, key: PropertyKey): unknown {
  if (input === null || (typeof input !== 'object' && typeof input !== 'function')) return;
  return Object.getOwnPropertyDescriptor(input, key)?.value;
}

function scatteringScale(material: Material): number | undefined {
  const descriptor = Object.getOwnPropertyDescriptor(material, 'scatteringNode');
  if (!descriptor) return 'scatteringNode' in material ? undefined : 1;
  if (!('value' in descriptor)) return;
  const input = descriptor.value;
  if (input == null) return 1;
  if (typeof input !== 'function') return;

  // r185 wraps float(k) in a variable intent. Do not unwrap arbitrary variables.
  const literal = field(input, scatteringConstant);
  if (field(literal, 'isVarNode') !== true || field(literal, 'intent') !== true) return;
  const node = field(literal, 'node');
  if (field(node, 'isConstNode') !== true || field(node, 'nodeType') !== 'float') return;
  const value = field(node, 'value');
  if (typeof value === 'number') return value;
}

function warnOnce(warned: WeakSet<object>, key: object, source: object, reason: string) {
  if (warned.has(key)) return;
  console.warn(`MuTracer: ${reason}`, source);
  warned.add(key);
}

function materialMedium(material: Material, label: string): THREEVolumeOverride | string {
  const medium = material.userData.mutracerVolume as THREEVolumeOverride | undefined;
  if (medium !== undefined) {
    if (!medium || typeof medium !== 'object' || Array.isArray(medium) || 'bounds' in medium || 'transform' in medium || 'shape' in medium) {
      throw new Error(`${label}: material.userData.mutracerVolume must be a THREEVolumeOverride. Omit shape, bounds and transform.`);
    }
    return medium;
  }

  const override = 'Alternatively, set material.userData.mutracerVolume (THREEVolumeOverride).';
  const scale = scatteringScale(material);
  if (scale === undefined)
    return `unsupported scatteringNode. Omit it or use constantScattering(float(k)). ${override}`;

  // Three r185 VolumetricLightingModel uses light * scale * 0.01 for both
  // the source and Beer falloff. Assume unit white light, no absorption.
  const density = scale * 0.01;
  if (scale < 0 || !Number.isFinite(Math.fround(density)))
    throw new Error(`${label}: constantScattering requires a finite, nonnegative multiplier with float32 extinction. ${override}`);
  if (material.scatteringEmissiveNode != null) return `volume emission is unsupported. ${override}`;
  return {density};
}

function unsupportedShape<M>(mesh: VolumeMesh<M>): string | undefined {
  if ('isInstancedMesh' in mesh || 'isSkinnedMesh' in mesh || 'isBatchedMesh' in mesh)
    return 'InstancedMesh, SkinnedMesh and BatchedMesh cannot define a volume.';
  const g = mesh.geometry;
  if (g?.type === 'BoxGeometry') return;
  if (g?.type !== 'SphereGeometry')
    return 'VolumeNodeMaterial requires BoxGeometry or SphereGeometry.';
  const p = 'parameters' in g ? g.parameters as {
    phiLength: number; thetaStart: number; thetaLength: number;
  } : undefined;
  // A different longitude seam still covers the entire sphere.
  const count = g.index?.count ?? g.attributes.position?.count;
  if (p?.phiLength !== 2 * Math.PI || p.thetaStart !== 0 || p.thetaLength !== Math.PI ||
      g.drawRange.start !== 0 || count === undefined || g.drawRange.count < count)
    return 'VolumeNodeMaterial requires a complete SphereGeometry.';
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

export function threeVolumes(scene: {fog: Fog | null; fogNode?: unknown; userData: Record<string, unknown>},
    warned: WeakSet<object>): SceneVolume[] {
  if (scene.fogNode != null) warnOnce(warned, scene, scene, 'Skipping unsupported scene.fogNode.');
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

export function collectVolume<M extends Matrix>(mesh: VolumeMesh<M>, volumes: SceneVolume[], warned: WeakSet<object>) {
  const m = mesh.material;
  if (Array.isArray(m)) {
    const materials = m.filter(isVolume);
    for (const material of materials)
      warnOnce(warned, material, mesh, 'Skipping volume mesh with multiple materials.');
    return materials.length > 0;
  }
  if (!isVolume(m)) return false;
  if (!m.visible) return true;
  const medium = materialMedium(m, mesh.name || mesh.uuid);
  if (typeof medium === 'string') {
    warnOnce(warned, m, mesh, `Skipping volume: ${medium}`);
    return true;
  }
  const reason = unsupportedShape(mesh);
  if (reason) warnOnce(warned, m, mesh, `Skipping volume: ${reason}`);
  else volumes.push(placedMedium(mesh, medium));
  return true;
}
