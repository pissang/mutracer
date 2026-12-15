import { expect, it, vi } from 'vitest';
import { unzipSync } from 'fflate';
import type { Render } from '@meimu/mutracer';
import { renderSequence } from '../src/engine/animationExport';
import { DEFAULT_TEMPORAL_EXPORT, TEMPORAL_PRESETS, temporalPreset, temporalFrames, temporalUnavailable } from '../src/engine/temporalExport';

const calls = vi.hoisted(() => ({release: vi.fn(), init: vi.fn(), detach: vi.fn(), dispose: vi.fn()}));
vi.mock('@meimu/mutracer/oidn', () => ({
  createOIDNFilter: vi.fn(async () => ({dispose: calls.release}))
}));
vi.mock('../src/engine/NativeRenderHost', () => ({NativeRender: class {}}));
vi.mock('@meimu/mutracer/temporal', () => ({
  TemporalDenoiser: class {
    latency = 2;
    pending: number[] = [];
    count = 0;
    constructor(_: unknown, options: unknown) { calls.init(options); }
    attach() { return calls.detach; }
    push() { this.pending.push(this.count++); }
    async *drain() { if (this.pending.length > 2) yield {index: this.pending.shift()}; }
    async *flush() { while (this.pending.length) yield {index: this.pending.shift()}; }
    dispose = calls.dispose;
  }
}));

function shot(cancel = false) {
  const controller = new AbortController();
  const converge = vi.fn();
  const filtering = vi.fn(), encoded = vi.fn(), firstOutput = vi.fn();
  const render = {converge, engine: {display: {toBlob({index}: {index: number}) {
    if (cancel) controller.abort();
    return new Blob([String(index)]);
  }}}} as unknown as Render;
  const motion = {kind: 'turntable' as const, fps: 4, duration: 1};
  const zip = renderSequence(motion, 'png', controller.signal, count => temporalFrames(render, {
    count, signal: controller.signal, settings: DEFAULT_TEMPORAL_EXPORT,
    pose: () => ({samples: 5}), filtering, encoded, firstOutput
  }, '/weights/'));
  return {zip, converge, filtering, encoded, firstOutput};
}

it('uses separate sample sequences and appends the delayed tail in order', async () => {
  const {zip, converge, filtering, encoded, firstOutput} = shot();
  const frames = unzipSync(new Uint8Array(await (await zip).arrayBuffer()));
  expect(Object.values(frames).map(bytes => new TextDecoder().decode(bytes))).toEqual(['0','1','2','3']);
  expect(converge.mock.calls.map(([c]) => c.sampleSequenceOffset)).toEqual([0,5,10,15]);
  expect(firstOutput).toHaveBeenCalledWith(3);
  expect(filtering.mock.calls.flat()).toEqual([0,1,2,3]);
  expect(encoded.mock.calls.flat()).toEqual([1,2,3,4]);
  expect(calls.init).toHaveBeenCalledWith({...DEFAULT_TEMPORAL_EXPORT,
    denoiser: {type: 'oidn', model: 'cleanAuxLarge', weightsBaseUrl: '/weights/', signal: expect.any(AbortSignal)}});
});

it('releases the filter when cancelled while consuming a delayed output', async () => {
  vi.clearAllMocks();
  const {zip, converge} = shot(true);
  await expect(zip).rejects.toMatchObject({name: 'AbortError'});
  expect(converge).toHaveBeenCalledTimes(3);
  expect(calls.detach).toHaveBeenCalledOnce();
  expect(calls.dispose).toHaveBeenCalledOnce();
  expect(calls.release).toHaveBeenCalledOnce();
});

it('rejects incomplete sequences', async () => {
  const signal = new AbortController().signal;
  await expect(renderSequence({kind:'clip', fps:2, duration:1}, 'png', signal,
    async function* () { yield new Blob(); })).rejects.toThrow('Expected 2 frames');
});

it('requires opaque final output on supported backends', () => {
  expect(temporalUnavailable('WebGL 2', 'final', false)).toBeTruthy();
  expect(temporalUnavailable('Native', 'normal', false)).toBeTruthy();
  expect(temporalUnavailable('WebGPU', 'final', true)).toBeTruthy();
  for (const backend of ['Native', 'WebGPU']) expect(temporalUnavailable(backend, 'final', false)).toBeUndefined();
});

it('starts tracing while the network loads and releases its lease after export', async () => {
  const {createOIDNFilter} = await import('@meimu/mutracer/oidn');
  vi.clearAllMocks();
  let finish!: () => void;
  const release = vi.fn();
  vi.mocked(createOIDNFilter).mockImplementationOnce(() => new Promise(resolve => {
    finish = () => resolve({dispose: release, denoise: vi.fn()});
  }));
  const {zip, converge} = shot();
  expect(converge).toHaveBeenCalledOnce();
  expect(release).not.toHaveBeenCalled();
  finish();
  await zip;
  expect(release).toHaveBeenCalledOnce();
});

it('preserves the device budget when changing presets and recognizes manual edits', () => {
  expect(temporalPreset(DEFAULT_TEMPORAL_EXPORT)?.value).toBe('balanced');
  let settings = {...DEFAULT_TEMPORAL_EXPORT, memoryBudget: 2 ** 30};
  for (const preset of TEMPORAL_PRESETS) {
    settings = {...settings, ...preset.settings};
    expect(settings.memoryBudget).toBe(2 ** 30);
    expect(temporalPreset(settings)).toBe(preset);
    expect(temporalPreset({...settings, historyRadius: {...settings.historyRadius}})).toBe(preset);
  }
  expect(temporalPreset({...settings, stabilizeSparkle: false})).toBeUndefined();
});
