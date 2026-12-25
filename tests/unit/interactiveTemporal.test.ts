import {afterEach, expect, it, vi} from 'vitest';
import AmbientLight from '../../src/scene/AmbientLight';
import Mesh from '../../src/scene/Mesh';
import OpenPBRMaterial from '../../src/scene/OpenPBRMaterial';
import {createPlaneGeometry} from '../../src/util/commonGeometry';
import Render from '../../src/Render';
import {TemporalDenoiser, type OIDNTemporalModel} from '../../src/temporal';
import {renderFixture} from '../helpers/renderPipeline';

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

function fixture() {
  const {engine, targets} = renderFixture({backend: 'webgpu'});
  vi.stubGlobal('GPUBufferUsage', {STORAGE: 1, COPY_SRC: 2, UNIFORM: 4, COPY_DST: 8, MAP_READ: 16});
  vi.stubGlobal('GPUTextureUsage', {STORAGE_BINDING: 1, TEXTURE_BINDING: 2, COPY_SRC: 4, COPY_DST: 8});
  vi.stubGlobal('GPUMapMode', {READ: 1});
  const pass = {setPipeline: vi.fn(), setBindGroup: vi.fn(), dispatchWorkgroups: vi.fn(), end: vi.fn()};
  const copyTextureToBuffer = vi.fn();
  const device = {
    limits: {maxTextureDimension2D: 8192},
    createComputePipelineAsync: vi.fn(async () => ({getBindGroupLayout: vi.fn()})), createShaderModule: vi.fn(),
    createBuffer: vi.fn(({label, size}: GPUBufferDescriptor) => ({label, size, destroy: vi.fn(), mapAsync: vi.fn(async () => {}), getMappedRange: () => new ArrayBuffer(size)})),
    createTexture: vi.fn(({label, size}) => ({label, ...size, createView: vi.fn(), destroy: vi.fn()})), createBindGroup: vi.fn(),
    createCommandEncoder: () => ({beginComputePass: () => pass, copyTextureToBuffer, finish: vi.fn()}),
    pushErrorScope: vi.fn(), popErrorScope: vi.fn(async () => null),
    queue: {...engine.device!.queue, writeBuffer: vi.fn(), submit: vi.fn()},
  } as unknown as GPUDevice;
  vi.spyOn(engine, 'device', 'get').mockReturnValue(device);
  const model = {getDevice: () => device, createInstance: vi.fn(), prepareForImage: vi.fn(async () => {}),
    denoise: vi.fn(async () => {}), reset: vi.fn(), dispose: vi.fn()} satisfies OIDNTemporalModel;
  const color = {createView: vi.fn()} as unknown as GPUTexture;
  vi.spyOn(Render.prototype, '_captureTemporal').mockImplementation(async function(this: Render, callback, _sequence, useRecords) {
    expect(useRecords).toBe(true);
    await callback({...this._temporalCaptureSize(), color, albedo: color, normal: color,
      records: {center: {} as GPUBuffer, material: {buffer: {} as GPUBuffer}, samples: 1}});
  });
  return {engine, device, model, targets, copyTextureToBuffer};
}

it('warms and reuses an independent OIDN model instance, preserves exact output and supports borrowed frame presentation and readback', async () => {
  const {engine, device, model, targets, copyTextureToBuffer} = fixture();
  const source = {...model, createInstance: vi.fn(() => model), dispose: vi.fn()};
  const temporal = new TemporalDenoiser(engine, {type: 'oidn', model: source});
  const render = new Render(engine, {width: 321, height: 193, maxSamples: 1});
  const detach = temporal.attach(render);
  try {
    expect(temporal.type).toBe('oidn'); expect(temporal.latency).toBe(0); expect(temporal.plan).toBeUndefined();
    await temporal.prepare(render);
    expect(source.createInstance).toHaveBeenCalledOnce();
    expect(model.prepareForImage).toHaveBeenCalledWith(336, 208, {upscale: {width: 336, height: 208}});
    expect(model.denoise).not.toHaveBeenCalled();
    await render.converge({samples: 1});
    expect(targets[0].configure).toHaveBeenLastCalledWith(expect.objectContaining({reflectedMetalGuides: true, viewportGuides: true}));
    const frame = await temporal.denoise(render);
    expect([frame.width, frame.height, frame.index]).toEqual([321, 193, 0]);
    expect(model.prepareForImage).toHaveBeenCalledOnce();
    const applyPostProcesses = targets[0].applyPostProcesses = vi.fn();
    expect(engine.display.present(frame)).toBe(frame);
    expect(applyPostProcesses).toHaveBeenCalledWith([], render, [], {width: 321, height: 193});
    const pixels = await frame.readPixels();
    expect(pixels).toMatchObject({width: 321, height: 193});
    expect(pixels.data).toHaveLength(321 * 193 * 4);
    expect(copyTextureToBuffer).toHaveBeenCalledWith(expect.objectContaining({origin: {x: 7, y: 7}}), expect.anything(), {width: 321, height: 193});
    temporal.reset();
    expect(engine.display.present(frame)).toBe(frame);
    await temporal.prepare(render);
    expect(model.prepareForImage).toHaveBeenCalledOnce();
    await render.converge({samples: 1, sampleSequenceOffset: 1});
    expect(() => engine.display.present(frame)).toThrow(/no longer borrowed/);
    const second = await temporal.denoise(render, {upscale: 1.5});
    expect([second.width, second.height, second.index]).toEqual([482, 290, 1]);
    expect(model.prepareForImage).toHaveBeenLastCalledWith(336, 208, {upscale: {width: 505, height: 313}});
    expect(device.createComputePipelineAsync).toHaveBeenCalledOnce();
    expect(source.createInstance).toHaveBeenCalledOnce();
    expect(engine.display.present(second)).toBe(second);
    detach();
    await expect(second.readPixels()).rejects.toThrow(/no longer borrowed/);
    expect(model.dispose).not.toHaveBeenCalled();
  } finally { temporal.dispose(); render.dispose(); engine.dispose(); }
  expect(model.dispose).toHaveBeenCalledOnce();
  expect(source.dispose).not.toHaveBeenCalled();
});

it('keeps OIDN history across scene replacement and sample changes until a rendered frame is skipped', async () => {
  const {engine, model} = fixture();
  const light = new AmbientLight();
  engine.scene = {meshes: [], lights: [light]};
  const render = new Render(engine, {width: 32, height: 16, maxSamples: 1});
  const temporal = new TemporalDenoiser(engine, {type: 'oidn', model: async () => model});
  temporal.attach(render);
  let offset = 0;
  async function step() {
    engine.update();
    await render.converge({samples: render.maxSamples, sampleSequenceOffset: offset++});
    await temporal.denoise(render);
  }
  try {
    await step();
    light.intensity = .9;
    await step();
    light.intensity = 0;
    await step();
    expect(model.reset).not.toHaveBeenCalled();
    engine.scene = {meshes: [], lights: [light]};
    await step();
    render.maxSamples = 16;
    await step();
    render.maxSamples = 1;
    await step();
    expect(model.reset).not.toHaveBeenCalled();
    await render.converge({samples: 1, sampleSequenceOffset: offset++});
    await step();
    expect(model.reset).toHaveBeenCalledOnce();
    expect(model.prepareForImage).toHaveBeenCalledOnce();
  } finally { temporal.dispose(); render.dispose(); engine.dispose(); }
});

it.each([
  {type: 'oidn', historyInvalidation: undefined, cuts: [8]},
  {type: 'oidn', historyInvalidation: 'auto', cuts: [8]},
  {type: 'oidn', historyInvalidation: 'manual', cuts: [8]},
  {type: 'custom', historyInvalidation: 'auto', cuts: [1, 2, 3, 4, 5, 6, 7, 8]},
  {type: 'custom', historyInvalidation: 'manual', cuts: [8]},
] as const)('cuts $type animation history at the expected frames with $historyInvalidation', async policy => {
  const {engine, model} = fixture();
  const light = new AmbientLight();
  const material = new OpenPBRMaterial({emissionColor: [1, 1, 1], emissionLuminance: 1});
  const mesh = new Mesh(createPlaneGeometry(), material);
  engine.scene = {meshes: [mesh], lights: [light]};
  const render = new Render(engine, {width: 32, height: 16, maxSamples: 4});
  const temporal = policy.type === 'oidn'
    ? new TemporalDenoiser(engine, {type: 'oidn', model: () => model, historyInvalidation: policy.historyInvalidation})
    : new TemporalDenoiser(engine, {type: 'custom', denoiser: model, historyInvalidation: policy.historyInvalidation});
  const cuts: number[] = [];
  try {
    for await (const frame of temporal.denoiseFrames(render, {
      frameCount: 10,
      async renderFrame(i) {
        model.reset.mockClear(); // Exclude attachment and count only cuts within the sequence.
        if (i === 1) light.intensity = .95;
        if (i === 2) material.emissionLuminance = 0;
        if (i === 3) mesh.visible = false;
        if (i === 4) engine.scene = {...engine.scene!};
        if (i === 5) engine.scene!.meshes.push(new Mesh(mesh.geometry, material));
        if (i === 6) engine.scene!.meshes.reverse();
        if (i === 7) engine.scene!.background = [.2, .2, .2, 1];
        if (i === 8) temporal.reset();
        engine.update();
        await render.converge({samples: 4, sampleSequenceOffset: i * 4});
      }
    })) {
      if (model.reset.mock.calls.length) cuts.push(frame.index);
    }
    expect(cuts).toEqual(policy.cuts);
    expect(model.denoise).toHaveBeenCalledTimes(10);
  } finally { temporal.dispose(); render.dispose(); engine.dispose(); }
});

it('reuses material history across resets and releases it when switching to one sample or upscaling', async () => {
  const {engine, device, model} = fixture();
  const temporal = new TemporalDenoiser(engine, {type: 'oidn', model: async () => model});
  const render = new Render(engine, {width: 32, height: 16, maxSamples: 4});
  temporal.attach(render);
  const histories = () => vi.mocked(device.createBuffer).mock.results.map(result => result.value as GPUBuffer)
    .filter(buffer => buffer.label === 'OIDN 3 material history');
  try {
    await render.converge({samples: 4});
    await temporal.denoise(render);
    temporal.reset();
    await render.converge({samples: 4, sampleSequenceOffset: 4});
    await temporal.denoise(render);
    expect(histories()).toHaveLength(1);
    const [first] = histories();
    expect(first.destroy).not.toHaveBeenCalled();
    render.maxSamples = 1;
    await render.converge({samples: 1, sampleSequenceOffset: 8});
    await temporal.denoise(render);
    expect(first.destroy).toHaveBeenCalledOnce();
    render.maxSamples = 4;
    await render.converge({samples: 4, sampleSequenceOffset: 9});
    await temporal.denoise(render);
    expect(histories()).toHaveLength(2);
    await temporal.prepare(render, {upscale: 2});
    expect(histories()[1].destroy).toHaveBeenCalledOnce();
  } finally { temporal.dispose(); render.dispose(); engine.dispose(); }
});

it('prepares and denoises lazily and clears history for an exact size change', async () => {
  const {engine, device, model} = fixture();
  const loader = vi.fn(async () => model);
  const render = new Render(engine, {resolutionScale: .5, maxSamples: 1});
  const temporal = new TemporalDenoiser(engine, {type: 'oidn', model: loader});
  temporal.attach(render);
  try {
    expect(loader).not.toHaveBeenCalled();
    await render.converge({samples: 1});
    const first = await temporal.denoise(render, {upscale: {width: 800, height: 600}});
    expect(loader).toHaveBeenCalledWith(device);
    expect(model.prepareForImage).toHaveBeenCalledOnce();
    expect([first.width, first.height]).toEqual([800, 600]);
    await render.converge({samples: 1, sampleSequenceOffset: 1});
    const second = await temporal.denoise(render, {upscale: {width: 801, height: 601}});
    expect([second.width, second.height]).toEqual([801, 601]);
    expect(model.reset).toHaveBeenCalledOnce();
    expect(model.prepareForImage).toHaveBeenCalledTimes(2);
    await expect(first.readPixels()).rejects.toThrow(/borrowed/);
    expect(loader).toHaveBeenCalledOnce();
    expect(device.createComputePipelineAsync).toHaveBeenCalledOnce();
  } finally { temporal.dispose(); render.dispose(); engine.dispose(); }
  expect(model.dispose).toHaveBeenCalledOnce();
});

it('rejects concurrent operations and releases a model that finishes loading after disposal', async () => {
  const {engine, model} = fixture();
  const loading = Promise.withResolvers<typeof model>();
  const started = Promise.withResolvers<void>();
  const temporal = new TemporalDenoiser(engine, {type: 'oidn', model: () => {started.resolve(); return loading.promise;}});
  const render = new Render(engine, {maxSamples: 1});
  temporal.attach(render);
  const preparing = temporal.prepare(render);
  await started.promise;
  await expect(temporal.prepare(render)).rejects.toThrow(/already active/);
  await expect(temporal.denoise(render)).rejects.toThrow(/already active/);
  expect(() => temporal.reset()).toThrow(/already active/);
  temporal.dispose();
  loading.resolve(model);
  await expect(preparing).rejects.toThrow(/disposed/);
  expect(model.dispose).toHaveBeenCalledOnce();
  await expect(temporal.prepare(render)).rejects.toThrow(/disposed/);
  render.dispose(); engine.dispose();
});

it('rejects incompatible options, wrong modes, missing attachment and a different device', async () => {
  const {engine, model} = fixture();
  const render = new Render(engine, {maxSamples: 1});
  const temporal = new TemporalDenoiser(engine, {type: 'oidn', model: {...model, getDevice: () => ({} as GPUDevice)}});
  try {
    expect(() => new TemporalDenoiser(engine, {type: 'oidn'} as never)).toThrow(/model or loader/);
    expect(() => new TemporalDenoiser(engine, {type: 'oidn', model, historyInvalidation: 'unknown'} as never)).toThrow(/historyInvalidation/);
    for (const field of ['strength', 'denoiser', 'taa', 'modelSpec', 'historyRadius', 'memoryBudget']) {
      expect(() => new TemporalDenoiser(engine, {type: 'oidn', model, [field]: 1} as never)).toThrow(/Unknown oidn/);
    }
    await expect(temporal.prepare(render)).rejects.toThrow(/attached/);
    temporal.attach(render);
    await expect(temporal.prepare(render)).rejects.toThrow(/different WebGPU device/);
    for (const removed of ['push', 'drain', 'flush', 'cut']) expect(removed in temporal).toBe(false);
    const offline = new TemporalDenoiser(engine) as unknown as TemporalDenoiser<'oidn'>;
    await expect(offline.prepare(render)).rejects.toThrow(/oidn or custom/);
    await expect(offline.denoise(render)).rejects.toThrow(/oidn or custom/);
    expect(() => offline.reset()).not.toThrow();
    offline.dispose();
  } finally { temporal.dispose(); render.dispose(); engine.dispose(); }
});

it('drives a custom sequence with ordered, borrowed results and reuses resources after an early break', async () => {
  const {engine, device} = fixture();
  const render = new Render(engine, {width: 32, height: 16, maxSamples: 1});
  const prepare = vi.fn(async () => {}), denoise = vi.fn(async () => {}), reset = vi.fn();
  const temporal = new TemporalDenoiser(engine, {type: 'custom', denoiser: {prepare, denoise, reset}});
  const options = {frameCount: 3, upscale: {width: 61, height: 31}, async renderFrame(index: number) {
    if (index === 1) temporal.reset();
    await render.converge({samples: 1, sampleSequenceOffset: index});
  }};
  try {
    let first;
    for await (const frame of temporal.denoiseFrames(render, options)) {
      first = frame;
      expect([frame.index, frame.width, frame.height]).toEqual([0, 61, 31]);
      await expect(temporal.denoiseFrames(render, options).next()).rejects.toThrow(/already active/);
      break;
    }
    await expect(first!.readPixels()).rejects.toThrow(/borrowed/);
    const indices: number[] = [];
    for await (const frame of temporal.denoiseFrames(render, options)) {
      expect(engine.display.present(frame)).toBe(frame);
      indices.push(frame.index);
    }
    expect(indices).toEqual([0, 1, 2]);
    expect(prepare).toHaveBeenCalledOnce();
    expect(denoise).toHaveBeenCalledTimes(4);
    expect(denoise).toHaveBeenCalledWith(expect.objectContaining({color: expect.anything(), motion: expect.objectContaining({channels: 3})}),
      expect.objectContaining({device, inputSize: {width: 32, height: 16}, outputSize: {width: 61, height: 31},
        output: expect.objectContaining({width: 61, height: 31}), signal: expect.any(AbortSignal), jitter: expect.any(Array)}));
    expect(reset.mock.calls.length).toBeGreaterThanOrEqual(5);
  } finally { temporal.dispose(); render.dispose(); engine.dispose(); }
});

it('cleans a cancelled or failed animation and allows the next sequence to start at zero', async () => {
  const {engine, model} = fixture();
  const render = new Render(engine, {width: 32, height: 16, maxSamples: 1});
  const temporal = new TemporalDenoiser(engine, {type: 'oidn', model: () => model});
  const start = async () => render.converge({samples: 1});
  try {
    const controller = new AbortController();
    const sequence = temporal.denoiseFrames(render, {frameCount: 3, signal: controller.signal, async renderFrame(index) {
      if (index === 1) controller.abort(new Error('cancelled clip'));
      await start();
    }});
    const first = await sequence.next(); expect(first.value!.index).toBe(0);
    await expect(sequence.next()).rejects.toThrow(/cancelled clip/);
    await expect(first.value!.readPixels()).rejects.toThrow(/borrowed/);
    const failing = temporal.denoiseFrames(render, {frameCount: 2, async renderFrame(index) {
      if (index === 1) throw new Error('failed callback');
      await start();
    }});
    expect((await failing.next()).value!.index).toBe(0);
    await expect(failing.next()).rejects.toThrow(/failed callback/);
    const indices = [];
    for await (const frame of temporal.denoiseFrames(render, {frameCount: 2, renderFrame: async () => {await start();}})) indices.push(frame.index);
    expect(indices).toEqual([0, 1]);
    expect(model.dispose).not.toHaveBeenCalled();
  } finally { temporal.dispose(); render.dispose(); engine.dispose(); }
  expect(model.dispose).toHaveBeenCalledOnce();
});

it('releases a borrowed yielded frame immediately on dispose and cancels an active callback', async () => {
  const {engine, model} = fixture();
  const render = new Render(engine, {width: 32, height: 16, maxSamples: 1});
  const temporal = new TemporalDenoiser(engine, {type: 'oidn', model: () => model});
  const sequence = temporal.denoiseFrames(render, {frameCount: 2, async renderFrame() {await render.converge({samples: 1});}});
  const first = await sequence.next(); expect(first.value!.index).toBe(0);
  temporal.dispose();
  await expect(first.value!.readPixels()).rejects.toThrow(/borrowed/);
  await sequence.return(undefined);
  expect(model.dispose).toHaveBeenCalledOnce();
  const next = new TemporalDenoiser(engine, {type: 'custom', denoiser: {reset() {}, async denoise() {}}});
  const started = Promise.withResolvers<AbortSignal>(), done = Promise.withResolvers<void>();
  const active = next.denoiseFrames(render, {frameCount: 1, async renderFrame(_index, signal) {started.resolve(signal); await done.promise;}});
  const pending = active.next();
  const signal = await started.promise;
  next.dispose(); expect(signal.aborted).toBe(true);
  done.resolve(); await expect(pending).rejects.toThrow(/disposed/);
  render.dispose(); engine.dispose();
});
