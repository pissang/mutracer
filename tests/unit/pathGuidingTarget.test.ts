import {afterEach, describe, expect, it, vi} from 'vitest';
import {makeShaderDataDefinitions} from 'webgpu-utils';
import {WGPUPathGuiding} from '../../src/renderer/WGPUPathGuiding.js';
import {pathGuidingCellBytes, pathGuidingUpdateWgsl, pathGuidingWgsl} from '../../src/renderer/wgsl/pathGuiding.wgsl.js';

function fixedDevice(maxStorageBufferBindingSize = 128) {
  const createBuffer = vi.fn(() => ({destroy: vi.fn()}));
  const writeBuffer = vi.fn((_buffer: GPUBuffer, _offset: number, _data: ArrayBuffer) => undefined);
  const device = {
    createBuffer,
    queue: {writeBuffer},
    limits: {maxStorageBufferBindingSize, maxBufferSize: 128, maxStorageBuffersPerShaderStage: 10}
  } as unknown as GPUDevice;
  vi.stubGlobal('GPUBufferUsage', {STORAGE: 1, COPY_SRC: 2, COPY_DST: 4});
  return {device, createBuffer, writeBuffer};
}

afterEach(() => { vi.unstubAllGlobals(); });

describe('vMF target cells', () => {
  it('matches the host stride in both generated layouts', () => {
    vi.stubGlobal('GPUShaderStage', {VERTEX: 1, FRAGMENT: 2, COMPUTE: 4});
    for (const target of [false, true]) {
      const trace = pathGuidingWgsl(6, 3, 15, 4096, 26, false, 'vmf', target);
      const update = pathGuidingUpdateWgsl(6, 0.88, 4096, 26, 'vmf', target);
      for (const source of [trace, update]) {
        const {GuideCell, GuideVmfLobe, GuideVmfBatch} = makeShaderDataDefinitions(source).structs;
        expect(GuideCell.size).toBe(pathGuidingCellBytes(6, 'vmf', target));
        expect(GuideCell.fields.distribution.offset).toBe(24);
        expect(GuideCell.fields.observations.offset).toBe(target ? 60 : 44);
        expect(GuideVmfLobe.size).toBe(target ? 16 : 8);
        expect(GuideVmfBatch.size).toBe(target ? 32 : 16);
      }
    }
  });

  it('packs two independent lobes and sizes the target buffer for the GPU layout', () => {
    const {device, createBuffer, writeBuffer} = fixedDevice();
    const guide = WGPUPathGuiding.create(device, {target: true, fixedBin: 0, kappaPrior: 0.0625}, false);
    expect(guide?.kappaPrior).toBe(0.0625);
    expect(createBuffer).toHaveBeenCalledWith(expect.objectContaining({size: 128}));
    const words = new Uint32Array(writeBuffer.mock.calls[0][2]);
    expect(words).toHaveLength(32);
    expect([...words.slice(7, 15)]).toEqual([
      0, 0x42003b00, 0x800, 0x7fff0800,
      0x4000, 0x3c003a00, 0xfc00, 0x7fff0600,
    ]);
    expect(pathGuidingCellBytes(6, 'vmf')).toBe(76);
    expect(pathGuidingCellBytes(6, 'histogram', true)).toBe(pathGuidingCellBytes(6, 'histogram'));
    expect((pathGuidingCellBytes(6, 'vmf', true) - pathGuidingCellBytes(6, 'vmf')) * 32768).toBe(1703936);
  });

  it('falls back before allocation when only the directional layout fits', () => {
    const {device, createBuffer} = fixedDevice(76);
    expect(WGPUPathGuiding.create(device, {target: true, fixedBin: 0}, false)).toBeUndefined();
    expect(createBuffer).not.toHaveBeenCalled();
    const guide = WGPUPathGuiding.create(device, {fixedBin: 0, kappaPrior: 0.0625}, false);
    expect(guide?.kappaPrior).toBe(0);
    expect(createBuffer).toHaveBeenCalledWith(expect.objectContaining({size: 76}));
  });
});
