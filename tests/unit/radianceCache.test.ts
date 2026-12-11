import {afterEach, describe, expect, it, vi} from 'vitest';
import {EnvironmentLight, Mesh, OpenPBRMaterial, Render, Texture, createPlaneGeometry} from '../../src/main';
import {radianceCacheFits, WGPURadianceCache} from '../../src/renderer/WGPURadianceCache';
import {renderFixture} from '../helpers/renderPipeline';

describe('radiance cache settings', () => {
  it.each([null, 1, [], 'on', {shareAcrossRenders: 1}])('rejects an invalid option (%j)', radianceCache => {
    const {engine} = renderFixture();
    try {
      expect(() => new Render(engine, {radianceCache} as never)).toThrow(TypeError);
    } finally {engine.dispose();}
  });

  it('keeps equivalent shared options and restarts on isolation', () => {
    const {engine, targets} = renderFixture();
    const render = new Render(engine, {radianceCache: true});
    try {
      render.refine();
      render.radianceCache = {}; render.refine();
      render.radianceCache = {shareAcrossRenders: true}; render.refine();
      expect(targets[0].restartSamples).toHaveBeenCalledOnce();
      render.radianceCache.shareAcrossRenders = false; render.refine();
      expect(targets[0].restartSamples).toHaveBeenCalledTimes(2);
      expect(targets[0].configure).toHaveBeenLastCalledWith(expect.objectContaining({radianceCache: {shareAcrossRenders: false}}));
    } finally {engine.dispose();}
  });

  it.each([0, -1, 8.5, 16385, Infinity, NaN, '8', null])('rejects invalid maxCachedSamples (%j)', maxCachedSamples => {
    const {engine} = renderFixture();
    try {
      expect(() => new Render(engine, {radianceCache: {maxCachedSamples}} as never)).toThrow(RangeError);
    } finally {engine.dispose();}
  });

  it('uses the default equivalently and restarts accumulation for a changed cutoff', () => {
    const {engine, targets} = renderFixture();
    const render = new Render(engine, {radianceCache: true});
    try {
      render.refine();
      render.radianceCache = {maxCachedSamples: 8}; render.refine();
      expect(targets[0].restartSamples).toHaveBeenCalledOnce();
      render.radianceCache.maxCachedSamples = 64; render.refine();
      expect(targets[0].restartSamples).toHaveBeenCalledTimes(2);
      expect(targets[0].configure).toHaveBeenLastCalledWith(expect.objectContaining({radianceCache: {maxCachedSamples: 64}}));
      render.radianceCache = {shareAcrossRenders: false, maxCachedSamples: 1}; render.refine();
      expect(targets[0].configure).toHaveBeenLastCalledWith(expect.objectContaining({
        radianceCache: {shareAcrossRenders: false, maxCachedSamples: 1}
      }));
    } finally {engine.dispose();}
  });

  it('ignores valid cache options on WebGL 2', () => {
    const {engine, targets} = renderFixture({backend: 'webgl'});
    const render = new Render(engine, {radianceCache: undefined});
    try {
      expect(render.radianceCache).toBe(false);
      render.refine();
      render.radianceCache = true; render.refine();
      expect(targets[0].restartSamples).toHaveBeenCalledOnce();
      expect(targets[0].configure).toHaveBeenLastCalledWith(expect.objectContaining({radianceCache: false}));
    } finally {engine.dispose();}
  });
});

describe('radiance cache resources', () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it('accounts for atlas, bindless, reflected-radiance and buffer-size limits', () => {
    const fits = (maxStorageBuffersPerShaderStage: number, bindless = false, reflection = false, size = 2 ** 21) =>
      radianceCacheFits({maxStorageBuffersPerShaderStage, maxStorageBufferBindingSize: size, maxBufferSize: size} as GPUSupportedLimits,
        bindless, reflection);
    expect(fits(9)).toBe(false);
    expect(fits(10)).toBe(true);
    expect(fits(10, true)).toBe(false);
    expect(fits(10, false, true)).toBe(false);
    expect(fits(12, true, true)).toBe(true);
    expect(fits(12, false, false, 2 ** 20)).toBe(false);
  });

  it('retains compatible shared tables, isolates renders and clears every table after invalidation', () => {
    vi.stubGlobal('GPUBufferUsage', {STORAGE: 1, COPY_DST: 2});
    const device = {
      createShaderModule: vi.fn(), createComputePipeline: () => ({getBindGroupLayout: () => ({})}),
      createBuffer: vi.fn(() => ({destroy: vi.fn()})), createBindGroup: vi.fn()
    };
    const owner = new WGPURadianceCache(device as unknown as GPUDevice);
    const preview = {}, final = {}, isolated = {};
    const shared = owner.select(preview, 'compatible', true);
    owner.release(preview);
    expect(owner.select(final, 'compatible', true)).toBe(shared);
    const privateTable = owner.select(isolated, 'compatible', false);
    const otherKey = owner.select(preview, 'other', true);
    expect(new Set([shared.buffer, privateTable.buffer, otherKey.buffer]).size).toBe(3);
    const clear = vi.fn(), encoder = {clearBuffer: clear} as unknown as GPUCommandEncoder;
    owner.prepare(encoder, shared, 1);
    expect(clear).not.toHaveBeenCalled();
    owner.invalidate();
    for (const table of [shared, privateTable, otherKey]) {
      owner.prepare(encoder, table, 1); owner.prepare(encoder, table, 1);
    }
    expect(clear.mock.calls).toEqual([[shared.buffer], [privateTable.buffer], [otherKey.buffer]]);
    // Cells are sized in metres: a new scene scale reinterprets every key.
    clear.mockClear();
    owner.prepare(encoder, shared, .01); owner.prepare(encoder, shared, .01);
    expect(clear.mock.calls).toEqual([[shared.buffer]]);
    owner.release(isolated);
    expect(privateTable.buffer.destroy).toHaveBeenCalledOnce();
    owner.dispose();
    expect(shared.buffer.destroy).toHaveBeenCalledOnce();
    expect(otherKey.buffer.destroy).toHaveBeenCalledOnce();
  });

  it('invalidates on committed geometry, material, light, background and scene changes', () => {
    const {engine, camera, pipeline} = renderFixture();
    const invalidate = vi.fn();
    pipeline.invalidateRadianceCache = invalidate;
    const material = new OpenPBRMaterial();
    const geometry = createPlaneGeometry();
    const light = new EnvironmentLight({map: new Texture({width: 4, height: 2, data: new Float32Array(32).fill(1)})});
    const scene = {meshes: [new Mesh(geometry, material)], lights: [light], background: [0, 0, 0, 1] as [number,number,number,number]};
    try {
      engine.scene = scene; engine.update();
      expect(invalidate).toHaveBeenCalledOnce();
      camera.position = [0, 1, 2]; engine.update();
      expect(invalidate).toHaveBeenCalledOnce();
      for (const edit of [
        () => geometry.markVerticesUpdated(),
        () => { material.baseColor = [.4, .6, .2]; },
        () => { light.intensity = .5; },
        () => { scene.background = [.5, .5, .5, 1]; },
        () => { engine.scene = {...scene}; }
      ]) {
        invalidate.mockClear(); edit(); engine.update();
        expect(invalidate).toHaveBeenCalledOnce();
      }
    } finally {engine.dispose();}
  });
});
