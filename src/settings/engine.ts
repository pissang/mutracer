import type Engine from '../Engine.js';
import type { BvhBuildConfig } from '../renderer/geometryBvh.js';
import { DEFAULT_MAX_TEXTURE_ARRAY_BYTES } from '../renderer/MaterialTable.js';
import { resolveBvhWorkerCount } from '../renderer/bvhWorkerClient.js';

const webgpu = ['webgpu'] as const;
export const engineSchema = [
  {key: 'bvhBuilder', default: 'builtin', kind: 'bvh', backends: webgpu, parameter: 'builder'},
  {key: 'bvhLayout', default: 'bvh2', kind: 'bvh', backends: webgpu, parameter: 'layout'},
  {key: 'bvhSpatialSplits', default: false, kind: 'bvh', backends: webgpu, parameter: 'spatialSplits'},
  // Worker count changes execution only, without invalidating existing BLASes.
  {key: 'bvhWorkerCount', default: 'auto', kind: 'bvh', backends: webgpu, normalize: resolveBvhWorkerCount},
  {key: 'textureAtlasBudgetBytes', default: DEFAULT_MAX_TEXTURE_ARRAY_BYTES, kind: 'resources', backends: webgpu},
] as const satisfies readonly {key: keyof Engine; default: unknown; kind: 'bvh' | 'resources'; backends: readonly string[]; parameter?: string; normalize?: (value: number | 'auto') => number}[];
export function bvhConfig(engine: Engine): BvhBuildConfig {
  return Object.fromEntries(engineSchema.flatMap(field => 'parameter' in field ? [[field.parameter, engine[field.key]]] : [])) as unknown as BvhBuildConfig;
}
export function engineSettingsKey(engine: Engine, kind: 'bvh' | 'resources') {
  return JSON.stringify(engineSchema.filter(field => field.kind === kind && !('normalize' in field)).map(field => engine[field.key]));
}
export function workerCount(engine: Engine) {
  const field = engineSchema.find(field => 'normalize' in field)!;
  return 'normalize' in field ? field.normalize(engine.bvhWorkerCount) : 1;
}
export function textureBudget(engine: Engine) {
  const field = engineSchema.find(field => field.kind === 'resources')!;
  return engine[field.key] as number;
}
