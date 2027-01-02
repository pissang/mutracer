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
  const sequence = temporal.begin(render);
  try {
    expect(temporal.type).toBe('oidn'); expect(sequence.latency).toBe(0); expect(sequence.plan).toBeUndefined();
    await sequence.prepare();
    expect(source.createInstance).toHaveBeenCalledOnce();
    expect(model.prepareForImage).toHaveBeenCalledWith(336, 208, {upscale: {width: 336, height: 208}});
    expect(model.denoise).not.toHaveBeenCalled();
    await render.converge({samples: 1});
    expect(targets[0].configure).toHaveBeenLastCalledWith(expect.objectContaining({reflectedMetalGuides: true, viewportGuides: true}));
    const frame = await sequence.push();
    expect([frame.width, frame.height, frame.index]).toEqual([321, 193, 0]);
    expect(model.prepareForImage).toHaveBeenCalledOnce();
    const applyPostProcesses = targets[0].applyPostProcesses = vi.fn();
    expect(engine.display.present(frame)).toBe(frame);
    expect(applyPostProcesses).toHaveBeenCalledWith([], render, [], {width: 321, height: 193});
    const pixels = await frame.readPixels();
    expect(pixels).toMatchObject({width: 321, height: 193});
    expect(pixels.data).toHaveLength(321 * 193 * 4);
    expect(copyTextureToBuffer).toHaveBeenCalledWith(expect.objectContaining({origin: {x: 7, y: 7}}), expect.anything(), {width: 321, height: 193});
    sequence.reset();
    expect(engine.display.present(frame)).toBe(frame);
    await sequence.prepare();
    expect(model.prepareForImage).toHaveBeenCalledOnce();
    await render.converge({samples: 1, sampleSequenceOffset: 1});
    expect(() => engine.display.present(frame)).toThrow(/no longer borrowed/);
    expect((await sequence.push()).index).toBe(1);
    sequence.dispose();
    const scaled = temporal.begin(render, {upscale: 1.5});
    await render.converge({samples: 1});
    const second = await scaled.push();
    expect([second.width, second.height, second.index]).toEqual([482, 290, 0]);
    expect(model.prepareForImage).toHaveBeenLastCalledWith(336, 208, {upscale: {width: 505, height: 313}});
    expect(device.createComputePipelineAsync).toHaveBeenCalledOnce();
    expect(source.createInstance).toHaveBeenCalledOnce();
    expect(engine.display.present(second)).toBe(second);
    scaled.dispose();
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
  const sequence = temporal.begin(render);
  let offset = 0;
  async function step() {
    engine.update();
    await render.converge({samples: render.maxSamples, sampleSequenceOffset: offset++});
    await sequence.push();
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
    ? new TemporalDenoiser(engine, {type: 'oidn', model: () => model})
    : new TemporalDenoiser(engine, {type: 'custom', denoiser: model, historyInvalidation: policy.historyInvalidation});
  const cuts: number[] = [];
  try {
    const sequence = temporal.begin(render);
    for (let i = 0; i < 10; i++) {
      model.reset.mockClear(); // Exclude attachment and count only cuts within the sequence.
      if (i === 1) light.intensity = .95;
      if (i === 2) material.emissionLuminance = 0;
      if (i === 3) mesh.visible = false;
      if (i === 4) engine.scene = {...engine.scene!};
      if (i === 5) engine.scene!.meshes.push(new Mesh(mesh.geometry, material));
      if (i === 6) engine.scene!.meshes.reverse();
      if (i === 7) engine.scene!.background = [.2, .2, .2, 1];
      if (i === 8) sequence.reset();
      engine.update();
      await render.converge({samples: 4, sampleSequenceOffset: i * 4});
      const frame = await sequence.push();
      if (model.reset.mock.calls.length) cuts.push(frame.index);
    }
    expect(cuts).toEqual(policy.cuts);
    expect(model.denoise).toHaveBeenCalledTimes(policy.type === 'oidn' ? 18 : 10);
  } finally { temporal.dispose(); render.dispose(); engine.dispose(); }
});

it('reuses material history across resets and releases it when switching to one sample or upscaling', async () => {
  const {engine, device, model} = fixture();
  const temporal = new TemporalDenoiser(engine, {type: 'oidn', model: async () => model});
  const render = new Render(engine, {width: 32, height: 16, maxSamples: 4});
  const sequence = temporal.begin(render);
  const histories = () => vi.mocked(device.createBuffer).mock.results.map(result => result.value as GPUBuffer)
    .filter(buffer => buffer.label === 'OIDN 3 material history');
  try {
    await render.converge({samples: 4});
    await sequence.push();
    sequence.reset();
    await render.converge({samples: 4, sampleSequenceOffset: 4});
    await sequence.push();
    expect(histories()).toHaveLength(1);
    const [first] = histories();
    expect(first.destroy).not.toHaveBeenCalled();
    render.maxSamples = 1;
    await render.converge({samples: 1, sampleSequenceOffset: 8});
    await sequence.push();
    expect(first.destroy).toHaveBeenCalledOnce();
    render.maxSamples = 4;
    await render.converge({samples: 4, sampleSequenceOffset: 9});
    await sequence.push();
    expect(histories()).toHaveLength(2);
    sequence.dispose();
    await temporal.begin(render, {upscale: 2}).prepare();
    expect(histories()[1].destroy).toHaveBeenCalledOnce();
  } finally { temporal.dispose(); render.dispose(); engine.dispose(); }
});

it('prepares and denoises lazily and clears history for an exact size change', async () => {
  const {engine, device, model} = fixture();
  const loader = vi.fn(async () => model);
  const render = new Render(engine, {resolutionScale: .5, maxSamples: 1});
  const temporal = new TemporalDenoiser(engine, {type: 'oidn', model: loader});
  const sequence = temporal.begin(render, {upscale: {width: 800, height: 600}});
  try {
    expect(loader).not.toHaveBeenCalled();
    await render.converge({samples: 1});
    const first = await sequence.push();
    expect(loader).toHaveBeenCalledWith(device);
    expect(model.prepareForImage).toHaveBeenCalledOnce();
    expect([first.width, first.height]).toEqual([800, 600]);
    sequence.dispose();
    const resized = temporal.begin(render, {upscale: {width: 801, height: 601}});
    await render.converge({samples: 1});
    const second = await resized.push();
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
  const sequence = temporal.begin(render);
  const preparing = sequence.prepare();
  await started.promise;
  await expect(sequence.prepare()).rejects.toThrow(/already active/);
  await expect(sequence.push()).rejects.toThrow(/already active/);
  expect(() => sequence.reset()).toThrow(/already active/);
  temporal.dispose();
  loading.resolve(model);
  await expect(preparing).rejects.toThrow(/disposed/);
  expect(model.dispose).toHaveBeenCalledOnce();
  await expect(sequence.prepare()).rejects.toThrow(/disposed/);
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
    const sequence = temporal.begin(render);
    await expect(sequence.prepare()).rejects.toThrow(/different WebGPU device/);
    for (const removed of ['push', 'drain', 'flush', 'cut']) expect(removed in temporal).toBe(false);
    const offline = new TemporalDenoiser(engine) as unknown as TemporalDenoiser<'oidn'>;
    expect(() => offline.begin(render, {upscale: 2})).toThrow(/upscale/);
    expect(() => offline.begin(render)).toThrow(/attached/);
    offline.dispose();
  } finally { temporal.dispose(); render.dispose(); engine.dispose(); }
});

it('drives a custom sequence with ordered, borrowed results and reuses resources after an early break', async () => {
  const {engine, device} = fixture();
  const render = new Render(engine, {width: 32, height: 16, maxSamples: 1});
  const prepare = vi.fn(async () => {}), denoise = vi.fn(async () => {}), reset = vi.fn();
  const temporal = new TemporalDenoiser(engine, {type: 'custom', denoiser: {prepare, denoise, reset}});
  const options = {upscale: {width: 61, height: 31}};
  try {
    const early = temporal.begin(render, options);
    await render.converge({samples: 1});
    const first = await early.push();
    expect([first.index, first.width, first.height]).toEqual([0, 61, 31]);
    expect(() => temporal.begin(render)).toThrow(/already active/);
    early.dispose();
    await expect(first.readPixels()).rejects.toThrow(/borrowed/);
    const indices: number[] = [];
    const sequence = temporal.begin(render, options);
    for (let i = 0; i < 3; i++) {
      if (i === 1) sequence.reset();
      await render.converge({samples: 1});
      const frame = await sequence.push();
      expect(engine.display.present(frame)).toBe(frame);
      indices.push(frame.index);
    }
    expect(await sequence.flush().next()).toEqual({done: true, value: undefined});
    await expect(sequence.push()).rejects.toThrow(/disposed/);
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
    const sequence = temporal.begin(render, {signal: controller.signal});
    await start();
    const first = await sequence.push();
    controller.abort(new Error('cancelled clip'));
    await expect(sequence.push()).rejects.toThrow(/cancelled clip/);
    await expect(first.readPixels()).rejects.toThrow(/borrowed/);
    const failing = temporal.begin(render);
    await start();
    model.denoise.mockRejectedValueOnce(new Error('failed model'));
    await expect(failing.push()).rejects.toThrow(/failed model/);
    const indices = [];
    const resumed = temporal.begin(render);
    for (let i = 0; i < 2; i++) { await start(); indices.push((await resumed.push()).index); }
    expect(indices).toEqual([0, 1]);
    expect(model.dispose).not.toHaveBeenCalled();
  } finally { temporal.dispose(); render.dispose(); engine.dispose(); }
  expect(model.dispose).toHaveBeenCalledOnce();
});

it('releases borrowed output and aborts in-flight custom work on disposal', async () => {
  const {engine, model} = fixture();
  const render = new Render(engine, {width: 32, height: 16, maxSamples: 1});
  const temporal = new TemporalDenoiser(engine, {type: 'oidn', model: () => model});
  const sequence = temporal.begin(render);
  await render.converge({samples: 1});
  const first = await sequence.push();
  temporal.dispose();
  await expect(first.readPixels()).rejects.toThrow(/borrowed/);
  expect(model.dispose).toHaveBeenCalledOnce();
  const started = Promise.withResolvers<AbortSignal>(), done = Promise.withResolvers<void>();
  const next = new TemporalDenoiser(engine, {type: 'custom', denoiser: {reset() {}, async denoise(_, {signal}) {
    started.resolve(signal); await done.promise;
  }}});
  const active = next.begin(render);
  await render.converge({samples: 1});
  const pending = active.push();
  const signal = await started.promise;
  next.dispose(); expect(signal.aborted).toBe(true);
  done.resolve(); await expect(pending).rejects.toThrow(/disposed/);
  render.dispose(); engine.dispose();
});

it('requires fresh inputs and advances variable sample ranges across cuts and explicit overrides', async () => {
  const {engine, model} = fixture();
  const render = new Render(engine, {width: 32, height: 16, maxSamples: 8});
  const temporal = new TemporalDenoiser(engine, {type: 'oidn', model: () => model});
  try {
    const sequence = temporal.begin(render);
    await expect(sequence.push()).rejects.toThrow(/new completed/);
    for (const [samples, base, expected] of [[2, undefined, 0], [4, undefined, 18], [1, undefined, 22],
      [3, 40, 40], [2, undefined, 43], [1, 0, 0]] as const) {
      await render.converge({samples, sampleSequenceOffset: base});
      expect(render._temporalMetadata.sampleSequenceOffset).toBe(expected);
      await sequence.push();
      await expect(sequence.push()).rejects.toThrow(/new completed/);
      if (expected === 18) sequence.reset();
    }
    sequence.dispose();
    const next = temporal.begin(render, {warmupFrames: 0});
    await render.converge({samples: 2});
    expect(render._temporalMetadata.sampleSequenceOffset).toBe(0);
    expect((await next.push()).index).toBe(0);
    next.dispose();
    await render.converge({samples: 1});
    expect(render._temporalMetadata.sampleSequenceOffset).toBe(0);
  } finally { temporal.dispose(); render.dispose(); engine.dispose(); }
});
