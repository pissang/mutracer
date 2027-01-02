import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {TemporalExportProgress} from '../src/components/TemporalExportProgress';
import {TemporalExportControls} from '../src/components/TemporalExportControls';
import { expect, it, vi } from 'vitest';
import { unzipSync } from 'fflate';
import type { Render } from '@meimu/mutracer';
import { NativeRender } from '../src/engine/NativeRenderHost';
import { renderSequence } from '../src/engine/animationExport';
import { DEFAULT_TEMPORAL_EXPORT, temporalFrames, temporalUnavailable } from '../src/engine/temporalExport';

const plan = {historyRadius: {min: 1, max: 1}, postRadius: 0, reflectionMotion: false, bytes: 4000000000, reduced: true};
const calls = vi.hoisted(() => ({release: vi.fn(), init: vi.fn(), begin: vi.fn(), detach: vi.fn(), dispose: vi.fn()}));
vi.mock('@meimu/mutracer/oidn', () => ({
  createOIDNFilter: vi.fn(async () => ({dispose: calls.release}))
}));
vi.mock('../src/engine/NativeRenderHost', () => ({NativeRender: class {}}));
vi.mock('@meimu/mutracer/temporal', () => ({
  TemporalDenoiser: class {
    latency = 2;
    plan = plan;
    constructor(_: unknown, options: unknown) { calls.init(options); }
    begin() {
      calls.begin();
      let next = 0, count = 0;
      return {
        latency: this.latency, plan,
        push: async () => count++ >= this.latency ? {index: next++} : undefined,
        async *flush() { while (next < count) yield {index: next++}; }
      };
    }
    dispose() { calls.detach(); calls.dispose(); }
  }
}));

function shot(cancel = false) {
  const controller = new AbortController();
  const converge = vi.fn(), pose = vi.fn((_index: number) => ({samples: 5}));
  const filtering = vi.fn(), encoded = vi.fn(), firstOutput = vi.fn();
  const render = {converge, engine: {display: {toBlob({index}: {index: number}) {
    if (cancel) controller.abort();
    return new Blob([String(index)]);
  }}}} as unknown as Render;
  const motion = {kind: 'turntable' as const, fps: 4, duration: 1};
  const zip = renderSequence(motion, 'png', controller.signal, count => temporalFrames(render, {
    count, signal: controller.signal, settings: DEFAULT_TEMPORAL_EXPORT,
    pose, filtering, encoded, firstOutput
  }, '/weights/'));
  return {zip, converge, pose, filtering, encoded, firstOutput};
}

it('lets the sequence assign sample ranges and appends the delayed tail in order', async () => {
  const {zip, converge, pose, filtering, encoded, firstOutput} = shot();
  const frames = unzipSync(new Uint8Array(await (await zip).arrayBuffer()));
  expect(Object.values(frames).map(bytes => new TextDecoder().decode(bytes))).toEqual(['0','1','2','3']);
  expect(converge.mock.calls.map(([c]) => c.sampleSequenceOffset)).toEqual(Array(4).fill(undefined));
  expect(pose.mock.calls.flat()).toEqual([0, 1, 2, 3]);
  expect(pose.mock.invocationCallOrder[0]).toBeLessThan(calls.begin.mock.invocationCallOrder[0]);
  expect(calls.begin.mock.invocationCallOrder[0]).toBeLessThan(converge.mock.invocationCallOrder[0]);
  expect(firstOutput).toHaveBeenCalledWith(3, plan);
  expect(filtering.mock.calls.flat()).toEqual([0,1,2,3]);
  expect(encoded.mock.calls.flat()).toEqual([1,2,3,4]);
  expect(calls.init).toHaveBeenCalledWith({...DEFAULT_TEMPORAL_EXPORT,
    spatial: {type: 'oidn', model: 'cleanAuxLarge', weightsBaseUrl: '/weights/', signal: expect.any(AbortSignal)}});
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

it('sends the chosen budget to Native and reports the actual plan before flushing', async () => {
  const firstOutput = vi.fn();
  const request = vi.fn().mockResolvedValueOnce({outputs: [], latency: 1, plan})
    .mockResolvedValueOnce({outputs: [{index: 0, blob: 'frame'}], latency: 1});
  const host = {flush: vi.fn(), command: vi.fn(), transport: {request}, download: async () => new Uint8Array()};
  const render = Object.assign(Object.create(NativeRender.prototype), {id: 1, host});
  const settings = {...DEFAULT_TEMPORAL_EXPORT, memoryBudget: 8 * 2 ** 30};
  const frames = temporalFrames(render, {
    count: 1, signal: new AbortController().signal, settings,
    pose: () => ({samples: 2}), filtering: vi.fn(), encoded: vi.fn(), firstOutput
  }, '');
  expect((await frames.next()).value).toBeInstanceOf(Blob);
  expect(firstOutput).toHaveBeenCalledOnce();
  expect(firstOutput).toHaveBeenCalledWith(1, plan);
  expect(request.mock.calls[0][1].settings.memoryBudget).toBe(8589934592);
  expect(request.mock.calls[1][1].settings).toBeUndefined();
  await frames.next();
});

it('shows the budget and warns only when the selected windows were reduced', () => {
  const controls = renderToStaticMarkup(createElement(TemporalExportControls, {
    settings: DEFAULT_TEMPORAL_EXPORT, disabled: false, onChange: vi.fn()
  }));
  expect(controls).toContain('History budget');
  expect(controls).toContain('4 GiB');
  const progress = (reduced: boolean) => renderToStaticMarkup(createElement(TemporalExportProgress, {
    progress: {stage: 'final', frame: 2, frames: 3, samples: 1, target: 2, temporalPlan: {...plan, reduced}},
    fraction: 0.5, cancel: vi.fn()
  }));
  expect(progress(true)).toContain('History 1 · Post 0 · Stabilization 0');
  expect(progress(true)).toContain('raise the history budget');
  expect(progress(false)).not.toContain('role="alert"');
});
