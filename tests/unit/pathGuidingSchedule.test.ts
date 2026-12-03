import {setImmediate} from 'node:timers/promises';
import {afterEach, expect, test, vi} from 'vitest';
import {WGPUPathGuiding} from '../../src/renderer/WGPUPathGuiding';
import {installFakeGPU} from '../helpers/fakeGPU';

afterEach(() => vi.unstubAllGlobals());

test.each([
  {interval: 0, limit: 10, publications: [1, 3, 7, 10]},
  {interval: 4, limit: 10, publications: [4, 8, 10]},
  {interval: 8, limit: 3, publications: [3]}
])('publishes at $publications with update interval $interval and training limit $limit', async ({
  interval, limit, publications
}) => {
  const gpu = installFakeGPU();
  const adapter = await navigator.gpu.requestAdapter();
  const device = await adapter!.requestDevice();
  const captureBatch = vi.fn();
  const guide = WGPUPathGuiding.create(device, {
    trainingUpdateInterval: interval, trainingSamples: limit, capacity: 1,
    volume: false, maxSplitRounds: 0, captureBatch
  })!;
  await setImmediate();
  gpu.settle();
  await guide.ready;
  try {
    const submitTile = (completeSample: boolean) => {
      const encoder = device.createCommandEncoder();
      guide.beginTrace(encoder);
      guide.encodeTraining(encoder, completeSample, false);
      guide.submitted();
    };
    for (let generation = 0; generation < 2; generation++) {
      if (generation) guide.invalidate();
      const published = [];
      for (let spp = 1; spp <= limit; spp++) {
        expect(guide.isTraining).toBe(true);
        const front = guide.buffer;
        captureBatch.mockClear();
        submitTile(false);
        expect(guide.buffer).toBe(front);
        expect(captureBatch).not.toHaveBeenCalled();
        submitTile(true);
        if (guide.buffer !== front) published.push(spp);
        expect(captureBatch).toHaveBeenCalledTimes(guide.buffer !== front ? 1 : 0);
      }
      expect(published).toEqual(publications);
      expect(guide.isTraining).toBe(false);
      captureBatch.mockClear();
      submitTile(true);
      expect(captureBatch).not.toHaveBeenCalled();
    }
  } finally {
    guide.dispose();
  }
});
