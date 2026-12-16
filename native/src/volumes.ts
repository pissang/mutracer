import {HEADER, VOLUME as V, VOLUME_SHAPE as Shape, VOLUME_TABLE as T} from './layout.js';
import {packVolumes} from '../../src/renderer/volumeData.js';
import type {SceneVolume} from '../../src/scene/SceneVolume.js';
import {makeRayTraceUniform, withSceneVolumes, type copyTraceUniform} from '../../src/renderer/wgpuSceneUniform.js';

export function readVolumes(u: Uint32Array, f: Float32Array) {
  const offset = u[HEADER.VOLUMES];
  const volumes: SceneVolume[] = [];
  if (!offset) return volumes;
  const count = u[offset + T.COUNT];
  if (offset + T.WORDS > u.length || !count || T.DATA + count * V.WORDS > T.WORDS)
    throw new Error('Invalid native volume table');
  for (let i = 0; i < count; i++) {
    const at = offset + T.DATA + i * V.WORDS;
    const shape = u[at + V.SHAPE];
    if (shape !== Shape.BOX && shape !== Shape.ELLIPSOID) throw new Error('Invalid volume shape');
    for (let j = V.RESERVED; j < V.WORDS; j++) {
      if (u[at + j] !== 0) throw new Error('Reserved volume words must be zero');
    }
    const density = f[at + V.DENSITY];
    if (density === 0) continue;
    const vec = (j: number): [number, number, number] => [f[at + j], f[at + j + 1], f[at + j + 2]];
    volumes.push({
      bounds: {min: vec(V.MIN), max: vec(V.MAX)}, density, color: vec(V.COLOR),
      anisotropy: f[at + V.ANISOTROPY],
      shape: shape === Shape.ELLIPSOID ? 'ellipsoid' : 'box',
      transform: u[at + V.HAS_TRANSFORM] ? f.slice(at + V.TRANSFORM, at + V.TRANSFORM + 16) : undefined,
      heightFalloff: f[at + V.HEIGHT_FALLOFF],
      baseHeight: u[at + V.HAS_BASE_HEIGHT] ? f[at + V.BASE_HEIGHT] : undefined,
      edgeFade: f[at + V.EDGE_FADE],
      noise: u[at + V.HAS_NOISE] ? {
        size: vec(V.SIZE), octaves: u[at + V.OCTAVES], offset: vec(V.OFFSET),
        coverage: f[at + V.COVERAGE], softness: f[at + V.SOFTNESS], warp: f[at + V.WARP]
      } : undefined
    });
  }
  return volumes;
}

export function sceneTraceUniform(volumes: SceneVolume[], constants: Record<string, boolean | number>): ReturnType<typeof copyTraceUniform> & {singleBox?: boolean} {
  const base = makeRayTraceUniform();
  if (!volumes.length) return base;
  return withSceneVolumes(base, packVolumes(volumes), constants, false, 'target');
}
