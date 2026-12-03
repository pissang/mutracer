import { Engine, Render, RenderLoop, type RenderOptions, type RenderLoopOptions } from '@meimu/mutracer';
import { internalPathGuiding } from '../../../src/renderer/WGPUPathGuiding.js';
import { NativeRenderHost, NativeRender, NativeLoop } from './NativeRenderHost';
export const isNative = () => import.meta.env.MODE === 'native';
export function createRenderEngine(canvas: HTMLCanvasElement): Engine {
  if (isNative()) return new NativeRenderHost(canvas);
  const query = new URLSearchParams(location.search);
  const engine = new Engine({canvas, backend: query.has('webgl') ? 'webgl' : 'auto', shaderPrefetch: 'editing'});
  if (import.meta.env.DEV) {
    const cacheBounce = Number(query.get('_radianceCache'));
    const cacheWarmup = Number(query.get('_radianceCacheWarmup'));
    const cacheSchedule = Number(query.get('_radianceCacheSchedule'));
    const cacheMaxFrames = Number(query.get('_radianceCacheMaxFrames'));
    const cacheTrainDepth = Number(query.get('_radianceCacheTrainDepth'));
    const cacheSpread = Math.fround(Number(query.get('_radianceCacheSpread')));
    const guide = query.get('_pathGuiding');
    const grid = guide === 'vmf' ? 6 : Number(guide);
    if (cacheBounce === 1 || cacheBounce === 2) {
      internalPathGuiding.set(engine, {
        radianceCache: cacheBounce,
        cacheJitter: query.get('_radianceCacheJitter') === '1',
        cacheTail: query.get('_radianceCacheTail') === '1',
        cacheShortRay: query.get('_radianceCacheShortRay') === '1',
        cacheProjected: query.get('_radianceCacheProjected') === '1',
        cacheCoarse: query.get('_radianceCacheCoarse') === '1',
        cacheMaxSamples: query.get('_radianceCacheAccum') === 'count'
          ? (Number.isInteger(cacheMaxFrames) && cacheMaxFrames >= 16 && cacheMaxFrames <= 65535 ? cacheMaxFrames : 64)
          : undefined,
        cacheTrainDepth: cacheTrainDepth === 2 || cacheTrainDepth === 3 ? cacheTrainDepth : undefined,
        cacheWarmup: Number.isInteger(cacheWarmup) && cacheWarmup > 0 && cacheWarmup <= 0x1000000
          ? cacheWarmup : undefined,
        cacheSchedule: Number.isInteger(cacheSchedule) && cacheSchedule > 0 && cacheSchedule <= 0x1000000
          ? cacheSchedule : undefined,
        cacheSpread: cacheSpread > 0 && Number.isFinite(cacheSpread) ? cacheSpread : undefined,
      });
    } else if (grid === 4 || grid === 6 || grid === 8) {
      const capacity = Number(query.get('_pathGuidingCapacity'));
      const normalBuckets = Number(query.get('_pathGuidingNormalBuckets'));
      const probability = Number(query.get('_pathGuidingProbability'));
      const retention = Number(query.get('_pathGuidingRetention') ?? NaN);
      const candidates = Number(query.get('_pathGuidingCandidates'));
      const kappaPrior = Number(query.get('_pathGuidingKappaPrior'));
      const cellSize = Number(query.get('_pathGuidingCellSize'));
      internalPathGuiding.set(engine, {
        grid,
        distribution: guide === 'vmf' ? 'vmf' : 'histogram',
        capacity: capacity === 32768 || capacity === 65536 ? capacity : undefined,
        normalBuckets: normalBuckets === 6 || normalBuckets === 14 || normalBuckets === 26 ? normalBuckets : undefined,
        adaptive: query.get('_pathGuidingAdaptive') !== '0',
        twoLevel: query.get('_pathGuidingTiers') !== '1',
        bounces: query.get('_pathGuidingBounces') === '1' ? 1 : 2,
        probability: probability > 0 && probability < 1 ? probability : undefined,
        retention: retention >= 0 && retention < 1 ? retention : undefined,
        cellSize: cellSize >= 0.01 && cellSize <= 10 ? cellSize : undefined,
        bsdfMis: query.get('_pathGuidingMis') === 'bsdf',
        indirectTraining: query.get('_pathGuidingTrain') === 'indirect',
        diffuseShare: query.get('_pathGuidingDiffuseShare') === '1',
        candidates: candidates === 2 || candidates === 4 ? candidates : undefined,
        target: query.get('_pathGuidingTarget') === '1',
        kappaPrior: kappaPrior > 0 && Number.isFinite(Math.fround(kappaPrior)) ? kappaPrior : undefined,
      });
    }
  }
  return engine;
}
export const createRender = (engine: Engine, options: RenderOptions): Render => engine instanceof NativeRenderHost ? new NativeRender(engine, options) : new Render(engine, options);
export const createRenderLoop = (engine: Engine, options: RenderLoopOptions): RenderLoop => engine instanceof NativeRenderHost ? new NativeLoop(engine, options) : new RenderLoop(engine, options);
