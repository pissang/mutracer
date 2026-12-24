import {afterEach, expect, it, vi} from 'vitest';
import {Render} from '@meimu/mutracer';
import {renderFixture} from '../../tests/helpers/renderPipeline';
import {FrameTiming} from '../src/engine/frameTiming';
import {oidnJitter} from '../src/engine/oidn3Preview';
import {loadViewportDenoiser} from '../src/engine/oidn3Runtime';
import {oidn3OutputLayout, oidn3TraceScale} from '../src/engine/oidn3Resolution';
import {WEBGPU_RASTER_ALIGNMENT} from '../../src/renderer/rasterWindow';
import {TemporalPreview, type TemporalPreviewConfig} from '../src/engine/temporalPreview';

vi.mock('../src/engine/oidn3Runtime', () => ({loadViewportDenoiser: vi.fn()}));
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it('removes the projected raster shift from backward motion and passes the image shift to OIDN', () => {
  const previous = oidnJitter([.0625, -.03125]);
  const {jitter, correction} = oidnJitter([-.03125, .0625], previous.jitter);
  expect(previous.jitter).toEqual([-.0625, -.03125]);
  expect(jitter).toEqual([.03125, .0625]);
  expect(correction).toEqual([.09375, .09375]);
  const staticRasterMotion = [-.09375, -.09375];
  expect(staticRasterMotion.map((delta, axis) => delta + correction[axis])).toEqual([0, 0]);
});

const limits = {maxTextureDimension2D: 8192, maxStorageBufferBindingSize: 128 * 1024 * 1024, maxBufferSize: 256 * 1024 * 1024};

it('allocates the exact viewport size or rejects unsupported extents', () => {
  const input = {width: 320, height: 192}, viewport = {width: 613, height: 380};
  expect(oidn3OutputLayout(input, viewport, limits)).toMatchObject({...viewport, rowStride: 9984});
  expect(() => oidn3OutputLayout(input, {width: 961, height: 380}, limits)).toThrow(/3×/);
  expect(() => oidn3OutputLayout(input, viewport, {...limits, maxStorageBufferBindingSize: 2_000_000})).toThrow(/WebGPU limits/);
});

it('keeps aligned trace sizes within the reconstruction range at either adaptive bound', () => {
  const align = (n: number) => Math.ceil(Math.round(n) / WEBGPU_RASTER_ALIGNMENT) * WEBGPU_RASTER_ALIGNMENT;
  for (const viewport of [{width: 49, height: 607}, {width: 809, height: 601}, {width: 1280, height: 720}]) {
    for (const cap of [.25, .5, 1]) {
      const range = oidn3TraceScale(viewport, cap)!;
      for (const scale of [range.min, range.max]) {
        const input = {width: align(viewport.width * scale), height: align(viewport.height * scale)};
        expect(oidn3OutputLayout(input, viewport, limits)).toMatchObject(viewport);
      }
    }
  }
  expect(oidn3TraceScale({width: 8, height: 20}, .5)).toBeUndefined();
});

it('presents reconstructed OIDN frames, resets history on a cut and reuses weights at a new scale', async () => {
  const {engine, targets} = renderFixture({backend: 'webgpu'});
  vi.stubGlobal('GPUBufferUsage', {STORAGE: 1, COPY_SRC: 2, UNIFORM: 4, COPY_DST: 8});
  vi.stubGlobal('GPUTextureUsage', {STORAGE_BINDING: 1, TEXTURE_BINDING: 2, COPY_DST: 4});
  const pass = {setPipeline: vi.fn(), setBindGroup: vi.fn(), dispatchWorkgroups: vi.fn(), end: vi.fn()};
  const copyBufferToTexture = vi.fn();
  const device = {
    limits,
    createComputePipelineAsync: vi.fn(async () => ({getBindGroupLayout: vi.fn()})), createShaderModule: vi.fn(),
    createBuffer: vi.fn(({label}: GPUBufferDescriptor) => ({label, destroy: vi.fn()})), createBindGroup: vi.fn(),
    createTexture: vi.fn(({label, size}) => ({label, ...size, createView: vi.fn(), destroy: vi.fn()})),
    createCommandEncoder: () => ({beginComputePass: () => pass, copyBufferToTexture, finish: vi.fn()}),
    pushErrorScope: vi.fn(), popErrorScope: vi.fn(async () => null),
    queue: {...engine.device!.queue, writeBuffer: vi.fn(), submit: vi.fn()},
  } as unknown as GPUDevice;
  vi.spyOn(engine, 'device', 'get').mockReturnValue(device);
  const run = vi.fn(async () => {}), reset = vi.fn(), dispose = vi.fn();
  const createSequence = vi.fn(async () => ({run, reset, dispose}));
  const closeModel = vi.fn();
  vi.mocked(loadViewportDenoiser).mockResolvedValue({kind: 'temporal', device, createSequence, dispose: closeModel});
  const color = {createView: vi.fn()} as unknown as GPUTexture;
  vi.spyOn(Render.prototype, '_captureTemporal').mockImplementation(async function(this: Render, callback, _sequence, useRecords) {
    expect(useRecords).toBe(true);
    await callback({...this._temporalCaptureSize(), color, albedo: color, normal: color,
      records: {center: {} as GPUBuffer, accumulation: {} as GPUBuffer, samples: 1}});
  });
  const normalPreview = new Render(engine), final = new Render(engine);
  const timing = new FrameTiming(engine.display, normalPreview, final);
  const preview = new TemporalPreview(engine);
  const config: TemporalPreviewConfig = {resolutionScale: .5, samples: 1, bounces: 2, samplingPattern: 'sobol',
    clamping: 0, caustics: undefined, radianceCache: false};
  try {
    await preview.prepare(config);
    timing.beginTemporal(preview.directPresentationRender);
    await expect(preview.step(config)).resolves.toBe(true);
    expect(timing.timing.source).toBe('temporal');
    expect(createSequence).toHaveBeenNthCalledWith(1, {inputSize: [400, 304], outputSize: [800, 600],
      pixels: {color: {channels: 4}, output: {channels: 4, rowStride: 12800}}});
    expect(run).toHaveBeenCalledWith(expect.objectContaining({images: expect.objectContaining({
      color: {texture: color}, depth: {buffer: expect.objectContaining({label: 'OIDN 3 depth'})},
      motion: {buffer: expect.objectContaining({label: 'OIDN 3 motion'})},
    })}));
    expect(copyBufferToTexture).toHaveBeenCalledWith(expect.objectContaining({bytesPerRow: 12800}),
      {texture: expect.objectContaining({label: 'OIDN 3 reconstruction'})}, expect.objectContaining({width: 800, height: 600}));
    expect(targets[0].setReconstructedHDR).toHaveBeenCalledOnce();

    preview.cut();
    await expect(preview.step(config)).resolves.toBe(true);
    expect(reset).toHaveBeenCalledOnce();

    run.mockImplementationOnce(async () => { engine.display.channel = 'depth'; });
    await expect(preview.step(config, undefined, () => engine.display.channel === 'final')).resolves.toBe(false);
    expect(targets[0].setReconstructedHDR).toHaveBeenCalledTimes(2);
    expect(preview.state).toBe('ready');
    engine.display.channel = 'final';

    const resized = {...config, resolutionScale: .35};
    await preview.prepare(resized);
    expect(dispose).toHaveBeenCalledOnce();
    expect(loadViewportDenoiser).toHaveBeenCalledOnce();
    expect(createSequence).toHaveBeenCalledTimes(2);
    expect(createSequence).toHaveBeenNthCalledWith(2, expect.objectContaining({inputSize: [288, 224], outputSize: [800, 600]}));
    await expect(preview.step(resized)).resolves.toBe(true);

    engine.display.setSize(901, 601);
    createSequence.mockRejectedValueOnce(new Error('Output exceeds the model workspace budget'));
    await expect(preview.prepare(resized)).rejects.toThrow('Output exceeds the model workspace budget');
    expect(createSequence).toHaveBeenCalledTimes(3);
    expect(createSequence).toHaveBeenNthCalledWith(3, expect.objectContaining({outputSize: [901, 601]}));
    expect(preview.state).toBe('failed');
    expect(preview.prepare(resized)).toBeUndefined();
    expect(closeModel).toHaveBeenCalledOnce();
  } finally {
    preview.dispose();
    timing.dispose();
    engine.dispose();
  }
});
