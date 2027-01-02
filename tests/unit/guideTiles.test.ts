import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {GuideTiles, guideBytes, taskBytes} from '../../src/renderer/guideTiles.js';
import {CONTINUATION_BINDING, WORKGROUP_SIZE as edge} from '../../src/renderer/continuationLayout.js';

describe('paired guide dispatch', () => {
  beforeEach(() => { vi.stubGlobal('GPUBufferUsage', {UNIFORM: 64}); });
  afterEach(() => { vi.unstubAllGlobals(); });
  it('defers scratch storage until the first paired walk and reuses it across binds', () => {
    const device = {
      createBuffer: ({size}: GPUBufferDescriptor) => ({size, getMappedRange: () => new ArrayBuffer(size), unmap() {}}),
      createBindGroup: ({entries}: GPUBindGroupDescriptor) => Array.from(entries)[0].resource
    } as unknown as GPUDevice;
    const tiles = new GuideTiles(device, 1920, 1080, edge, false);
    const bind = () => tiles.bind({layout: {} as GPUBindGroupLayout, entries: [
      {binding: CONTINUATION_BINDING, resource: {buffer: tiles.buffer!}}
    ]});
    const tasks = new Set<GPUBuffer>();
    const pass = {
      setBindGroup(index: number, binding: GPUBufferBinding) { if (index === 3) tasks.add(binding.buffer); },
      setPipeline() {}, dispatchWorkgroups() {}
    } as unknown as GPUComputePassEncoder;
    const pipeline = {} as GPUComputePipeline;
    bind();
    expect(tiles.buffers.every(buffer => buffer.size <= taskBytes)).toBe(true);
    for (let i = 0; i < 2; i++) {
      tiles.dispatch(pass, pipeline, pipeline, [], 1920, 1080);
      bind();
    }
    expect(tasks.size).toBe(1);
    expect([...tasks][0].size).toBe(guideBytes(1920, 1080, edge));
    expect(tiles.buffers).toContain([...tasks][0]);
  });

  it.each([[13, 21], [768, 432], [3840, 2160], [60000, edge], [0, edge]])(
    'covers every workgroup once and consumes its guides before reuse at %i x %i', (width, height) => {
      const device = {
        createBuffer({size}: GPUBufferDescriptor) {
          const data = new ArrayBuffer(size);
          return {size, getMappedRange: () => data, unmap() {}};
        },
        createBindGroup({entries}: GPUBindGroupDescriptor) {
          const resource = Array.from(entries).at(-1)!.resource as GPUBufferBinding;
          return new Uint32Array(resource.buffer.getMappedRange());
        }
      } as unknown as GPUDevice;
      const main = {} as GPUComputePipeline, guide = {} as GPUComputePipeline;
      const xCount = Math.ceil(width / edge), yCount = Math.ceil(height / edge);
      const hits = new Uint8Array(xCount * yCount);
      let offset: Uint32Array, pipeline: GPUComputePipeline, active: number[] | undefined;
      const pass = {
        setBindGroup(i: number, group: Uint32Array) { if (i === 3) offset = group; },
        setPipeline(p: GPUComputePipeline) { pipeline = p; },
        dispatchWorkgroups(w: number, h: number) {
          const [x, y] = offset;
          if (pipeline === main) {
            expect(active).toBeUndefined();
            expect(guideBytes(w * edge, h * edge, edge)).toBe(w * h * edge * edge * taskBytes);
            active = [x, y, w, h];
            for (let i = 0; i < w; i++) for (let j = 0; j < h; j++) hits[x / edge + i + (y / edge + j) * xCount]++;
          } else {
            expect(pipeline).toBe(guide);
            expect(active).toEqual([x, y, w, h]);
            active = undefined;
          }
        }
      } as unknown as GPUComputePassEncoder;
      const tiles = new GuideTiles(device, Math.max(width, edge), height, edge, true);
      tiles.bind({layout: {} as GPUBindGroupLayout, entries: []});
      tiles.dispatch(pass, main, guide, [], width, height);
      expect(active).toBeUndefined();
      expect(hits.every(n => n === 1)).toBe(true);
    });
});
