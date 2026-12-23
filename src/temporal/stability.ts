import type {Scene, SceneLight} from '../scene/Scene.js';
import type {ColorRGB} from '../types.js';
import {mat4} from '../math.js';

type Light = {shape: number[]; type: SceneLight['type']; power: number[]; axis?: number[]};
type Emissions = ReadonlyMap<number, ColorRGB>;
type Lighting = {sources?: Light[]; emissions: Emissions; revision: number; emissionRevision: number};
const stepLimit = .16;
const detailStepLimit = stepLimit / 4;
const dark = [0, 0, 0];

function snapshot(lights: readonly SceneLight[]) {
  const result: Light[] = [];
  for (const light of lights) {
    const {type} = light;
    if (type !== 'AmbientLight' && type !== 'DirectionalLight' && type !== 'RectLight' && type !== 'SpotLight') return;
    if (type === 'RectLight' && light.texture || type === 'SpotLight' && light.iesProfile) return;
    const shape = type === 'RectLight' ? [...light.transform, ...light.size, light.spread]
      : type === 'SpotLight' ? [...light.transform, light.radius, light.innerAngle, light.outerAngle] : [];
    const axis = type === 'DirectionalLight' ? Array.from(light.transform).slice(8, 11) : undefined;
    result.push({type, shape, axis, power: light.color.map(c => c * light.intensity)});
  }
  return result;
}

// A fade through black can have a 100% relative change. Require a second
// slope in the same direction before carrying detail across such a step.
function powerStep(a: number[], b: number[], before?: number[], after?: number[]) {
  const delta = a.map((v, k) => b[k] - v);
  const magnitude = Math.max(...delta.map(Math.abs));
  if (!magnitude) return 0;
  const relative = magnitude / Math.max(...a, ...b);
  if (relative < stepLimit) return relative;
  const continues = (x?: number[], y?: number[]) => {
    if (!x || !y) return false;
    const adjacent = x.map((v, k) => y[k] - v);
    const scale = Math.max(...adjacent.map(Math.abs)) / magnitude;
    // The final fractional frame of a fade may be much shorter than a full step.
    const endpoint = Math.min(Math.max(...a), Math.max(...b)) === 0;
    return scale >= .65 && scale <= (endpoint ? 6 : 1.35) &&
      delta.every((v, k) => Math.abs(adjacent[k] / scale - v) <= .25 * magnitude);
  };
  return continues(before, a) || continues(b, after) ? detailStepLimit : Infinity;
}

function distance(a: Lighting, b: Lighting, before?: Lighting, after?: Lighting) {
  if (a.revision === b.revision) return 0;
  if (!a.sources || !b.sources || a.sources.length !== b.sources.length) return Infinity;
  let change = 0;
  for (let k = 0; k < a.sources.length; k++) {
    const x = a.sources[k], y = b.sources[k];
    if (x.type !== y.type || x.shape.some((v, c) => v !== y.shape[c])) return Infinity;
    if (x.axis && y.axis) change = Math.max(change, 4 * Math.hypot(...x.axis.map((v, c) => v - y.axis![c])));
    change = Math.max(change, powerStep(x.power, y.power, before?.sources?.[k]?.power, after?.sources?.[k]?.power));
  }
  if (a.emissionRevision !== b.emissionRevision) {
    for (const id of new Set([...a.emissions.keys(), ...b.emissions.keys()])) {
      change = Math.max(change, powerStep(a.emissions.get(id) ?? dark, b.emissions.get(id) ?? dark,
        before && (before.emissions.get(id) ?? dark), after && (after.emissions.get(id) ?? dark)));
    }
  }
  return change < stepLimit ? change : Infinity;
}

export class LightPath {
  private recent: Lighting[] = [];
  private epoch = 0;
  private steps: number[] = [];
  private detail: number[] = [];

  /** True for equivalent lighting, even when an adapter rebuilt the list. */
  add(lights: readonly SceneLight[], revision: number, emissions: Emissions, emissionRevision: number, epoch = 0) {
    if (this.epoch !== epoch) {
      this.recent.length = 0;
      this.epoch = epoch;
    }
    const next = {sources: snapshot(lights), revision, emissions, emissionRevision};
    const prev = this.recent.at(-1);
    // The HDR and short display windows keep their stricter cut at emission steps.
    this.steps.push(prev && prev.emissionRevision === emissionRevision ? distance(prev, next) : Infinity);
    this.detail.push(this.steps.at(-1)!);
    if (prev && this.recent.length >= 2) {
      this.detail[this.detail.length - 2] = distance(this.recent.at(-2)!, prev, this.recent.at(-3), next);
    }
    this.recent.push(next);
    if (this.recent.length > 3) this.recent.shift();
    return this.steps.at(-1) === 0;
  }

  // Accumulating the path length, not just comparing endpoints, preserves flashes.
  weight(i: number, j: number, detail = false) {
    let change = 0;
    for (let k = Math.min(i, j) + 1; k <= Math.max(i, j); k++) {
      const step = (detail ? this.detail : this.steps)[k];
      change += detail && Number.isFinite(step) ? Math.min(detailStepLimit, step) : step;
    }
    if (detail) return Math.exp(-((change / .55) ** 2));
    return change < stepLimit ? Math.exp(-((change / .10) ** 2)) : 0;
  }
}

type Mesh = Scene['meshes'][number];
type Pose = {geometry: Mesh['geometry']; version: number; transform: number[]; token: number; instances: Mesh['instanceData']};

// A new token marks a continuous stationary interval. Returning to a former
// position must not reconnect a moving surface to its old history.
export class StationarySurfaces {
  private poses = new WeakMap<Mesh, Pose>();
  private token = 0;
  capture(meshes: Scene['meshes']) {
    const entries: [number, number][] = [];
    for (const mesh of meshes) {
      if (!mesh.visible) continue;
      const pose = this.poses.get(mesh);
      const {geometry, transform, instanceData: batch} = mesh;
      // One stationary interval per batch. Snapshot the counters, since
      // InstancedMesh exposes a live view and can edit either array in place.
      const old = pose?.instances;
      const moved = pose && (geometry !== pose.geometry || geometry.version !== pose.version ||
        old?.count !== batch?.count || old?.transforms !== batch?.transforms || old?.colors !== batch?.colors ||
        old?.transformsVersion !== batch?.transformsVersion || old?.colorsVersion !== batch?.colorsVersion ||
        pose.transform.some((v, k) => v !== transform[k]));
      if (!pose || moved) this.poses.set(mesh, {geometry, transform: Array.from(transform), version: geometry.version,
        instances: batch && {count: batch.count, transforms: batch.transforms, colors: batch.colors,
          transformsVersion: batch.transformsVersion, colorsVersion: batch.colorsVersion}, token: ++this.token});
      if (!moved) entries.push([mesh.aovId, this.poses.get(mesh)!.token]);
    }
    return entries.sort((a, b) => a[0] - b[0]);
  }
}

// Keep linear camera depth instead of reconstructing it from a quantized clip Z.
// The four coordinates are (clip X, clip Y, view depth, 1) in both projections.
export function stabilityCamera(projection: ArrayLike<number>, view: Float32Array | number[]) {
  const linear = Array.from(projection);
  for (let column = 0; column < 4; column++) {
    linear[column * 4 + 2] = column === 2 ? -1 : 0;
    linear[column * 4 + 3] = column === 3 ? 1 : 0;
  }
  const matrix = mat4.mul(new Float64Array(16), linear, view);
  const inverse = mat4.invert(new Float64Array(16), matrix);
  if (!inverse) throw new Error('Stabilization requires an invertible camera.');
  return {matrix, inverse, perspective: projection[11] !== 0};
}

// Keep a quarter of the history through 32–64 spp. At 64 spp a full
// cutoff still increased both edge error and temporal variation.
export function edgeHistoryWeight(samples: number) {
  const stops = Math.log2(samples / 4);
  const fade = stops <= 3 ? stops : Math.max(3, stops - 1);
  return Math.max(0, Math.min(1, 1 - .25 * fade));
}

export const stabilitySlots = (radius: number) => radius * 2 + 1;
export const tapBytes = 80; // reprojection matrix and four scalar parameters
// The other four F2 planes borrow dead post scratch. These three survive
// between frames and are the only additional full-size GPU allocations.
export const adaptivePlanes = ['residual', 'center', 'left'] as const;
export const adaptiveParamsBytes = 32;

export function stabilityBytes(pixels: number, radius: number, meshes: number, pendingBytes: number) {
  // Two half-float images and one integer key per slot, the pending bytes of
  // each frame waiting for future taps and one resolve scratch image.
  return stabilitySlots(radius) * (32 * pixels + tapBytes) + (pendingBytes * radius + 16) * pixels + 16 + Math.max(1, meshes) * 8;
}
