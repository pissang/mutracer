import {afterEach, expect, it, vi} from 'vitest';
import {AmbientLight, Mesh, OpenPBRMaterial, Render, createPlaneGeometry} from '@meimu/mutracer';
import {renderFixture} from '../../tests/helpers/renderPipeline';
import {FrameTiming} from '../src/engine/frameTiming';
import {oidnJitter} from '../../src/temporal/interactiveGuides';
import {interactiveResolution} from '../../src/temporal/interactiveResolution';
import {loadTemporalDenoiser, type TemporalDenoiser} from '../src/engine/oidn3Runtime';
import {oidn3Resolution} from '../src/engine/oidn3Resolution';
import {WEBGPU_RASTER_ALIGNMENT} from '../../src/renderer/rasterWindow';
import {TemporalPreview, type TemporalPreviewConfig} from '../src/engine/temporalPreview';

vi.mock('../src/engine/oidn3Runtime', () => ({loadTemporalDenoiser: vi.fn()}));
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

const resolutionRender = (input: {width: number; height: number}, maxTextureDimension2D = 8192) =>
  ({_temporalCaptureSize: () => input, engine: {device: {limits: {maxTextureDimension2D}}}} as unknown as Render);

it('allocates the exact viewport size or rejects unsupported extents', () => {
  const input = {width: 320, height: 192}, viewport = {width: 613, height: 380};
  expect(interactiveResolution(resolutionRender(input), viewport).output).toEqual(viewport);
  expect(() => interactiveResolution(resolutionRender(input), {width: 961, height: 380})).toThrow(/3×/);
  expect(() => interactiveResolution(resolutionRender(input, 600), viewport)).toThrow(/WebGPU texture dimension/);
});

it('keeps both stages within their raster and reconstruction limits at non-multiple viewport dimensions', () => {
  for (const viewport of [{width: 49, height: 607}, {width: 809, height: 601}, {width: 1280, height: 720}]) {
    const pair = oidn3Resolution(viewport, .18, .42)!;
    expect(pair).toBeDefined();
    expect(pair.input.width % WEBGPU_RASTER_ALIGNMENT).toBe(0);
    expect(pair.input.height % WEBGPU_RASTER_ALIGNMENT).toBe(0);
    expect(interactiveResolution(resolutionRender(pair.input), pair.output).output).toEqual(pair.output);
    expect(pair.output.width).toBeLessThanOrEqual(viewport.width);
    expect(pair.output.height).toBeLessThanOrEqual(viewport.height);
    expect(oidn3Resolution(viewport, .5, 1)!.output).toEqual(viewport);
  }
  expect(oidn3Resolution({width: 809, height: 601}, .18, 1)).toBeUndefined();
  expect(oidn3Resolution({width: 8, height: 20}, .5, .5)).toBeUndefined();
});

function previewFixture() {
  const {engine, targets} = renderFixture({backend: 'webgpu'});
  vi.stubGlobal('GPUBufferUsage', {STORAGE: 1, COPY_SRC: 2, UNIFORM: 4, COPY_DST: 8});
  vi.stubGlobal('GPUTextureUsage', {STORAGE_BINDING: 1, TEXTURE_BINDING: 2, COPY_SRC: 4, COPY_DST: 8});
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
  const denoise = vi.fn(async (_images: unknown, _options: {output: GPUTexture}) => {});
  const reset = vi.fn(), prepareForImage = vi.fn(async () => {});
  const closeModel = vi.fn();
  vi.mocked(loadTemporalDenoiser).mockResolvedValue({getDevice: () => device, denoise, reset, prepareForImage, dispose: closeModel} as unknown as TemporalDenoiser);
  const color = {createView: vi.fn()} as unknown as GPUTexture;
  let flatBackground = false;
  vi.spyOn(Render.prototype, '_captureTemporal').mockImplementation(async function(this: Render, callback, _sequence, useRecords) {
    expect(useRecords).toBe(true);
    await callback({...this._temporalCaptureSize(), color, albedo: color, normal: color, flatBackground,
      records: {center: {} as GPUBuffer, accumulation: {} as GPUBuffer, samples: 1}});
  });
  return {engine, targets, device, denoise, reset, prepareForImage, closeModel, copyBufferToTexture, color,
    setFlatBackground(value: boolean) { flatBackground = value; }};
}

it('keeps OIDN history across light fades, mesh emission and background edits', async () => {
  const {engine, reset, denoise} = previewFixture();
  const light = new AmbientLight();
  const material = new OpenPBRMaterial({emissionColor: [1, 1, 1]});
  engine.scene = {meshes: [new Mesh(createPlaneGeometry(), material)], lights: [light]};
  const preview = new TemporalPreview(engine);
  const config: TemporalPreviewConfig = {resolutionScale: .5, outputScale: 1, samples: 1, bounces: 2, samplingPattern: 'sobol',
    clamping: 0, caustics: undefined, radianceCache: false};
  async function frame() {
    engine.update();
    await preview.prepare(config);
    await expect(preview.step(config)).resolves.toBe(true);
  }
  try {
    await frame();
    light.intensity = .5;
    await frame();
    material.emissionLuminance = 4;
    await frame();
    engine.scene.background = [.1, .2, .3, 1];
    await frame();
    expect(denoise).toHaveBeenCalledTimes(4);
    expect(reset).not.toHaveBeenCalled();
    preview.cut();
    await frame();
    expect(reset).toHaveBeenCalledOnce();
  } finally {
    preview.dispose();
    engine.dispose();
  }
});

it('presents reconstructed OIDN frames, resets history on a cut and reuses weights at a new scale', async () => {
  const {engine, targets, device, denoise, reset, prepareForImage, closeModel, copyBufferToTexture, color, setFlatBackground} = previewFixture();
  const normalPreview = new Render(engine), final = new Render(engine);
  const timing = new FrameTiming(engine.display, normalPreview, final);
  const preview = new TemporalPreview(engine);
  const config: TemporalPreviewConfig = {resolutionScale: .5, outputScale: 1, samples: 1, bounces: 2, samplingPattern: 'sobol',
    clamping: 0, caustics: undefined, radianceCache: false};
  try {
    await preview.prepare(config);
    expect(prepareForImage).toHaveBeenNthCalledWith(1, 400, 304, {upscale: {width: 800, height: 600}});
    expect(denoise).not.toHaveBeenCalled();
    timing.beginTemporal(preview.directPresentationRender);
    await expect(preview.step(config)).resolves.toBe(true);
    expect(timing.timing.source).toBe('temporal');
    const output = denoise.mock.calls[0][1].output;
    const input = {width: 400, height: 304, format: 'float32'};
    expect(denoise).toHaveBeenCalledWith({
      color,
      diffuseAlbedo: {...input, channels: 3, data: expect.objectContaining({label: 'OIDN 3 diffuse albedo'})},
      specularAlbedo: {...input, channels: 3, data: expect.objectContaining({label: 'OIDN 3 specular albedo'})},
      normal: {...input, channels: 3, data: expect.objectContaining({label: 'OIDN 3 normal'})},
      roughness: {...input, channels: 1, data: expect.objectContaining({label: 'OIDN 3 roughness'})},
      depth: {...input, channels: 1, data: expect.objectContaining({label: 'OIDN 3 depth'})},
      motion: {...input, channels: 3, data: expect.objectContaining({label: 'OIDN 3 motion'})}
    }, {jitter: expect.any(Array), output, signal: expect.any(AbortSignal)});
    expect(output).toMatchObject({label: 'OIDN 3 reconstruction', width: 800, height: 600});
    expect(device.createTexture).toHaveBeenCalledWith(expect.objectContaining({label: 'OIDN 3 reconstruction',
      format: 'rgba32float', usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC | GPUTextureUsage.COPY_DST}));
    expect(copyBufferToTexture).not.toHaveBeenCalled();
    expect(targets[0].setReconstructedHDR).toHaveBeenCalledWith(output);

    setFlatBackground(true);
    preview.cut();
    await expect(preview.step(config)).resolves.toBe(true);
    expect(reset).toHaveBeenCalledOnce();
    expect(denoise.mock.calls[1][0]).toMatchObject({color: {label: 'OIDN 3 color and coverage'}});
    setFlatBackground(false);

    denoise.mockImplementationOnce(async () => { engine.display.channel = 'depth'; });
    await expect(preview.step(config, undefined, () => engine.display.channel === 'final')).resolves.toBe(false);
    expect(targets[0].setReconstructedHDR).toHaveBeenCalledTimes(2);
    expect(preview.state).toBe('ready');
    engine.display.channel = 'final';

    const resized = {...config, resolutionScale: .35};
    await preview.prepare(resized);
    expect(reset).toHaveBeenCalledTimes(2);
    expect(loadTemporalDenoiser).toHaveBeenCalledOnce();
    expect(prepareForImage).toHaveBeenNthCalledWith(2, 288, 224, {upscale: {width: 800, height: 600}});
    await expect(preview.step(resized)).resolves.toBe(true);
    expect(denoise.mock.lastCall![1].output).toBe(output);
    expect(output.destroy).not.toHaveBeenCalled();

    const sameSize = {...resized, radianceCache: true};
    const allocations = vi.mocked(device.createBuffer).mock.calls.length;
    await preview.prepare(sameSize);
    await expect(preview.step(sameSize)).resolves.toBe(true);
    expect(reset).toHaveBeenCalledTimes(2);
    expect(device.createBuffer).toHaveBeenCalledTimes(allocations);
    expect(prepareForImage).toHaveBeenCalledTimes(2);

    engine.display.setSize(901, 601);
    prepareForImage.mockRejectedValueOnce(new Error('Output exceeds the model workspace budget'));
    await expect(preview.prepare(sameSize)).rejects.toThrow('Output exceeds the model workspace budget');
    expect(prepareForImage).toHaveBeenCalledTimes(3);
    expect(prepareForImage.mock.lastCall).toEqual([320, 224, {upscale: {width: 901, height: 601}}]);
    expect(output.destroy).toHaveBeenCalledOnce();
    expect(preview.state).toBe('failed');
    expect(preview.prepare(sameSize)).toBeUndefined();
    expect(closeModel).toHaveBeenCalledOnce();
  } finally {
    preview.dispose();
    timing.dispose();
    engine.dispose();
  }
});

it('uses a viewport-sized display pass only for a smaller OIDN output and reuses its model', async () => {
  const {engine, targets, denoise, reset, prepareForImage} = previewFixture();
  const preview = new TemporalPreview(engine);
  const config: TemporalPreviewConfig = {resolutionScale: .5, outputScale: 1, samples: 1, bounces: 2,
    samplingPattern: 'sobol', clamping: 0, caustics: undefined, radianceCache: false};
  try {
    await preview.prepare(config);
    await preview.step(config);
    const apply = vi.fn();
    targets[0].applyPostProcesses = apply;
    await preview.step(config);
    expect(apply.mock.lastCall![0]).toEqual([]);

    const intermediate = {...config, outputScale: .7};
    await preview.prepare(intermediate);
    expect(prepareForImage.mock.lastCall).toEqual([400, 304, {upscale: {width: 560, height: 432}}]);
    expect(reset).toHaveBeenCalledOnce();
    expect(loadTemporalDenoiser).toHaveBeenCalledOnce();
    await expect(preview.step(intermediate)).resolves.toBe(true);
    expect(denoise.mock.lastCall![1].output).toMatchObject({width: 560, height: 432});
    const [passes, , options, crop] = apply.mock.lastCall!;
    expect(passes).toHaveLength(1);
    expect(crop).toEqual({width: 560, height: 432});
    expect(options[0].outputSize(crop, {width: 800, height: 600})).toEqual({width: 800, height: 600});
    engine.display.present(preview.directPresentationRender);
    expect(apply.mock.lastCall![0]).toEqual([]);

    await preview.prepare(config);
    await preview.step(config);
    expect(apply.mock.lastCall![0]).toEqual([]);
    expect(loadTemporalDenoiser).toHaveBeenCalledOnce();
  } finally {
    preview.dispose();
    engine.dispose();
  }
});
