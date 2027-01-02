import { describe, expect, it, vi } from 'vitest';
import { renderFixture } from '../helpers/renderPipeline';
import { packDepthSampleArea, unpackDepthSamples } from '../../src/renderer/depthQuery';

describe('GPU depth query contract', () => {
  it('maps top-left viewport coordinates to a square bottom-left UV area', () => {
    expect(Array.from(packDepthSampleArea({ x: 0.25, y: 0.75, size: 0.125 }, 2)))
      .toEqual([0.25, 0.25, 0.0625, 0.125]);
    expect(Array.from(packDepthSampleArea({ x: 1, y: 0, size: 0 }, 0.5)))
      .toEqual([1, 1, 0, 0]);
    expect(() => packDepthSampleArea({ x: NaN, y: 0.5, size: 0.1 }, 1)).toThrow(RangeError);
    expect(() => packDepthSampleArea({ x: 0.5, y: 0.5, size: -1 }, 1)).toThrow(RangeError);
  });

  it('copies only the depth component out of the compact GPU result', () => {
    const rgba = new Float32Array(49 * 4).fill(99);
    for (let i = 0; i < 49; i++) rgba[i * 4] = i;
    const samples = unpackDepthSamples(rgba);
    rgba.fill(0);
    expect(Array.from(samples)).toEqual(Array.from({ length: 49 }, (_, i) => i));
  });

  it('returns no result before preparation, limits concurrent reads and discards disposed results', async () => {
    const {engine: renderer, pipeline} = renderFixture();
    const area = { x: 0.5, y: 0.5, size: 0.07 };
    renderer.camera = undefined; renderer.update();
    expect(await renderer.readDepthSamples(area)).toBeUndefined();
    const Camera = (await import('../../src/scene/Camera')).default; renderer.camera = new Camera({projection: 'perspective'}); renderer.update();
    let resolve!: (samples: Float32Array) => void;
    const read = vi.fn(() => new Promise<Float32Array>(r => { resolve = r; }));
    const dispose = vi.fn();
    pipeline.readDepthSamples = read; pipeline.dispose = dispose;
    const first = renderer.readDepthSamples(area);
    expect(await renderer.readDepthSamples(area)).toBeUndefined();
    expect(read).toHaveBeenCalledOnce();
    resolve(new Float32Array(49).fill(3));
    expect(await first).toEqual(new Float32Array(49).fill(3));
    const second = renderer.readDepthSamples(area);
    renderer.dispose();
    resolve(new Float32Array(49).fill(4));
    expect(await second).toBeUndefined();
    expect(dispose).toHaveBeenCalledOnce();
  });

  it('releases the read guard after a GPU failure', async () => {
    const {engine: renderer, pipeline} = renderFixture();
    const read = vi.fn().mockRejectedValueOnce(new Error('device lost'))
      .mockResolvedValueOnce(new Float32Array(49));
    pipeline.readDepthSamples = read;
    const area = { x: 0.5, y: 0.5, size: 0.07 };
    await expect(renderer.readDepthSamples(area)).rejects.toThrow('device lost');
    expect(await renderer.readDepthSamples(area)).toHaveLength(49);
    expect(read).toHaveBeenCalledTimes(2);
  });
});
