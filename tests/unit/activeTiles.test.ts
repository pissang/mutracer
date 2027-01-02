import {afterEach, expect, test, vi} from 'vitest';
import {activeTiles, tileDispatch, QUEUED_TILES} from '../../src/renderer/activeTiles.js';
import {WGPUAdaptiveSampling} from '../../src/renderer/WGPUAdaptiveSampling.js';

afterEach(() => { vi.unstubAllGlobals(); });

test('each unfinished tile is dispatched once across subpasses at every sample', () => {
  const counts = Uint32Array.of(20, 8, 16, 20, 12, 8, 12, 12, 8, 20, 8);
  const work = activeTiles(counts);
  for (const [nx, ny] of [[1, 1], [3, 2], [4, 5]]) {
    const executed = new Uint32Array(counts.length).fill(8);
    for (let sample = 8; sample <= 20; sample++) {
      const seen: number[] = [];
      for (let y = 0; y < ny; y++) for (let x = 0; x < nx; x++) {
        const [width, height] = tileDispatch(work, sample, [nx, ny, x, y], 88, 8, 8);
        expect(height).toBe(8);
        for (let g = 0; g < width / 8; g++) {
          const i = work.order[g * nx * ny + y * nx + x];
          seen.push(i);
          executed[i]++;
        }
      }
      expect(seen.sort((a, b) => a - b)).toEqual(Array.from(counts.keys()).filter(i => counts[i] > sample));
    }
    expect(executed).toEqual(counts);
  }
  expect(tileDispatch(undefined, 9, [3, 2, 0, 0], 88, 8, 8)).toEqual([30, 4]);
});

test('queues whole workgroups within device limits and restores dense targets on fallback', () => {
  vi.stubGlobal('GPUTextureUsage', {TEXTURE_BINDING: 4, COPY_DST: 2, STORAGE_BINDING: 8});
  const writeTexture = vi.fn();
  const state = new WGPUAdaptiveSampling({
    limits: {maxComputeWorkgroupsPerDimension: 3},
    queue: {writeTexture}, createTexture: () => ({width: 24, height: 8, destroy() {}})
  } as unknown as GPUDevice);
  const map = {width: 24, height: 8, tileSize: 8, counts: Uint32Array.of(48, 80, 64)};
  state.upload(map, 8);
  expect(state.mode).toBe(QUEUED_TILES);
  expect(writeTexture.mock.calls[0][1].slice(0, 3)).toEqual(Float32Array.of(1, 2, 0));
  expect(state.work?.remaining(64)).toBe(1);
  state.upload(map);
  expect(state.work).toBeUndefined();
  expect(writeTexture.mock.calls[1][1].filter((_: number, i: number) => !(i % 8)).slice(0, 3))
    .toEqual(Float32Array.of(48, 80, 64));
  state.upload({...map, width: 32, counts: Uint32Array.of(48, 64, 80, 64)}, 8);
  expect(state.work).toBeUndefined();
  expect(state.mode).toBe(1);
  state.upload();
  expect(state.mode).toBe(0);
  state.dispose();
});
