import {afterEach, expect, it, vi} from 'vitest';
import Render from '../../src/Render';
import {createOIDNFilter, type OIDNFilterInput, type OIDNFilterOptions} from '../../src/oidn';
import schedule from '../fixtures/display-schedule.json';
import {interactiveOIDNPriority} from '../../src/oidnOptions';
import {createBufferFilter} from '../../src/renderer/oidnBufferFilter';
import {loadOIDNNetwork, type OIDNDenoiser} from '../../src/renderer/oidnNetwork';
import {renderFixture} from '../helpers/renderPipeline';
import {runTemporalCustomDenoise} from '../../src/temporal/custom';

vi.mock('../../src/renderer/oidnNetwork', () => ({loadOIDNNetwork: vi.fn()}));
const usage = {STORAGE: 128, COPY_SRC: 4, COPY_DST: 8};
const image = () => ({size: 64, usage: 140, mapState: 'unmapped'}) as GPUBuffer;
const input = (): OIDNFilterInput => ({width: 2, height: 2, color: image(), output: image(), albedo: image(), normal: image()});
const tick = () => new Promise(resolve => setTimeout(resolve, 0));

function fixture() {
  vi.stubGlobal('GPUBufferUsage', usage);
  const {engine} = renderFixture();
  const submit = vi.fn(), copy = vi.fn();
  Object.assign(engine.device!, {
    limits: {maxStorageBufferBindingSize: 1024},
    createCommandEncoder: () => ({copyBufferToBuffer: copy, finish() {}}),
  });
  Object.assign(engine.device!.queue, {submit});
  let finish: () => void;
  const network = {
    prepareForImage: vi.fn(),
    dispose: vi.fn(),
    denoise: vi.fn((_inputs, options) => new Promise((resolve, reject) => {
      finish = () => resolve({output: {data: image(), width: 2, height: 2}});
      options.signal.addEventListener('abort', () => { cancel(); reject(options.signal.reason); }, {once: true});
    }))
  };
  const cancel = vi.fn();
  vi.mocked(loadOIDNNetwork).mockReset().mockResolvedValue(network as unknown as OIDNDenoiser);
  return {engine, network, cancel, copy, submit, finish: () => finish()};
}

afterEach(() => { vi.unstubAllGlobals(); });

it.each([true, false])('prepares temporal color once before inference with aux=%s', async aux => {
  const {engine, network, finish} = fixture();
  const filter = await createBufferFilter(engine, {weightsUrl: '/custom', aux});
  const frame = input();
  const prepare = vi.fn();
  try {
    const task = filter.denoise(frame, {}, prepare);
    await tick();
    expect(prepare.mock.calls[0][0]).toBe(frame.albedo);
    expect(prepare.mock.calls[0][1]).toBe(frame.normal);
    expect(prepare.mock.invocationCallOrder[0]).toBeLessThan(network.denoise.mock.invocationCallOrder[0]);
    const [inputs] = network.denoise.mock.calls[0];
    expect(inputs.color.data).toBe(frame.color);
    expect(inputs.albedo?.data).toBe(aux ? frame.albedo : undefined);
    expect(inputs.normal?.data).toBe(aux ? frame.normal : undefined);
    finish(); await task;
    const next = filter.denoise(input());
    await tick();
    expect(prepare).toHaveBeenCalledTimes(1);
    finish(); await next;
  } finally {
    filter.dispose();
    engine.dispose();
  }
});

it.each(schedule.interactiveTemporalOidn)('uses the expected tile policy for $name', async row => {
  const {engine, network, finish} = fixture();
  const size = row.width * row.height * 16;
  Object.assign(engine.device!.limits, {maxStorageBufferBindingSize: size});
  const buffer = {...image(), size};
  const settings = {model: row.model as 'small' | 'standard', maxTileSize: row.maxTileSize};
  const filter = await createOIDNFilter(engine, settings);
  try {
    const task = filter.denoise({width: row.width, height: row.height, color: buffer, albedo: buffer,
      normal: buffer, output: buffer}, row.preferWholeImage ? {priority: interactiveOIDNPriority(settings)} : undefined);
    await tick();
    expect(network.denoise.mock.calls[0][1].priority === 'throughput').toBe(row.wholeImage);
    finish();
    await task;
  } finally {
    filter.dispose();
    engine.dispose();
  }
});

it('uses the per-call priority for one image and restores the filter default on the next', async () => {
  const {engine, network, finish} = fixture();
  const filter = await createOIDNFilter(engine, {priority: 'responsive'});
  const first = filter.denoise(input(), {priority: 'throughput'});
  await tick();
  expect(network.denoise.mock.lastCall![1].priority).toBe('throughput');
  finish(); await first;
  const second = filter.denoise(input());
  await tick();
  expect(network.denoise.mock.lastCall![1].priority).toBe('responsive');
  finish(); await second;
  filter.dispose(); engine.dispose();
});

it('validates options before opening the engine or downloading a network', async () => {
  const {engine} = fixture();
  for (const options of [{model: 'unknown'}, {model: 'small', weightsUrl: '/custom'}, {dynamicTile: {minTileSize: 0}},
    {type: 'oidn'}, {schedule: 'converged'}, {maxTileSize: 1.5}]) {
    await expect(createOIDNFilter(engine, options as OIDNFilterOptions)).rejects.toThrow();
  }
  expect(loadOIDNNetwork).not.toHaveBeenCalled();
  engine.dispose();
});

it('validates dimensions, usage and required guides before running inference', async () => {
  const {engine, network} = fixture();
  const filter = await createOIDNFilter(engine);
  await expect(filter.denoise({...input(), width: 0})).rejects.toThrow(/dimensions/);
  await expect(filter.denoise({...input(), normal: undefined})).rejects.toThrow(/normal/);
  await expect(filter.denoise({...input(), output: {...image(), usage: usage.STORAGE}})).rejects.toThrow(/output/);
  expect(network.denoise).not.toHaveBeenCalled();
  filter.dispose();
  engine.dispose();
});

it('shares the loaded network with a Render and releases it after the last owner', async () => {
  const {engine, network} = fixture();
  const render = new Render(engine);
  await render.setDenoiser({type: 'oidn', model: 'standard', dynamicTile: false});
  const filter = await createOIDNFilter(engine, {dynamicTile: false});
  expect(loadOIDNNetwork).toHaveBeenCalledOnce();
  filter.dispose();
  expect(network.dispose).not.toHaveBeenCalled();
  render.dispose();
  expect(network.dispose).toHaveBeenCalledOnce();
  engine.dispose();
});

it('cancels an active call, discards its output and permits another call', async () => {
  const {engine, network, cancel, copy, finish} = fixture();
  const filter = await createOIDNFilter(engine, {weightsUrl: '/color-only', aux: false});
  const data = {...input(), albedo: undefined, normal: undefined};
  const controller = new AbortController();
  const task = filter.denoise(data, {signal: controller.signal});
  const result = expect(task).rejects.toThrow();
  await tick();
  expect(network.denoise).toHaveBeenCalledOnce();
  controller.abort();
  await result;
  finish();
  expect(cancel).toHaveBeenCalledOnce();
  expect(copy).not.toHaveBeenCalled();

  const next = filter.denoise(data);
  await tick();
  finish();
  await next;
  expect(copy).toHaveBeenCalledWith(expect.anything(), 0, data.output, 0, 64);
  filter.dispose();
  filter.dispose();
  await expect(filter.denoise(data)).rejects.toThrow(/disposed/);
  expect(network.dispose).toHaveBeenCalledOnce();
  engine.dispose();
});

it('rejects clearly on WebGL before loading weights', async () => {
  const {engine} = renderFixture({backend: 'webgl'});
  vi.mocked(loadOIDNNetwork).mockClear();
  await expect(createOIDNFilter(engine)).rejects.toThrow(/requires a WebGPU engine/);
  expect(loadOIDNNetwork).not.toHaveBeenCalled();
  engine.dispose();
});

it('releases its network after an active call is cancelled by disposal', async () => {
  const {engine, network, cancel, copy, finish} = fixture();
  const filter = await createOIDNFilter(engine);
  const task = expect(filter.denoise(input())).rejects.toThrow(/disposed/);
  await tick();
  filter.dispose();
  await task;
  finish();
  expect(cancel).toHaveBeenCalledOnce();
  expect(copy).not.toHaveBeenCalled();
  expect(network.dispose).toHaveBeenCalledOnce();
  engine.dispose();
});

it('loads a fresh network after device recovery even when the first reload fails', async () => {
  const {engine, network} = fixture();
  const filter = await createOIDNFilter(engine, {weightsUrl: '/color-only', aux: false});
  const data = {...input(), albedo: undefined, normal: undefined};
  const state = engine as unknown as {_invalidateDevice(error: Error, recovering: boolean): void; _pipeline: unknown; _info: unknown; _gpuDevice: unknown};
  const {_pipeline: pipeline, _info: info, _gpuDevice: device} = state;
  state._invalidateDevice(new Error('device lost'), true);
  expect(network.dispose).toHaveBeenCalledOnce();
  Object.assign(state, {_pipeline: pipeline, _info: info, _gpuDevice: device});

  vi.mocked(loadOIDNNetwork).mockRejectedValueOnce(new Error('weights unavailable'));
  await expect(filter.denoise(data)).rejects.toThrow(/weights unavailable/);

  const recovered = {dispose: vi.fn(), denoise: vi.fn(async () => ({output: {data: image(), width: 2, height: 2}}))};
  vi.mocked(loadOIDNNetwork).mockResolvedValueOnce(recovered as unknown as OIDNDenoiser);
  const task = filter.denoise(data);
  await task;
  expect(network.denoise).not.toHaveBeenCalled();
  expect(recovered.denoise).toHaveBeenCalledOnce();
  filter.dispose();
  expect(recovered.dispose).toHaveBeenCalledOnce();
  engine.dispose();
});

it('nests OIDN in a temporal callback and serializes the next prepare and callback', async () => {
  const {engine, network, finish} = fixture();
  const oidn = await createOIDNFilter(engine);
  const signal = new AbortController().signal;
  const data = {...input(), device: engine.device!, albedo: image(), normal: image()};
  const prepare = vi.fn(async () => {});
  const denoise = vi.fn(async () => {});
  try {
    const first = runTemporalCustomDenoise(engine, {
      denoise: (buffers, context) => oidn.denoise(buffers, {signal: context.signal})
    }, data, signal);
    const second = runTemporalCustomDenoise(engine, {prepare, denoise}, data, signal);
    await tick();
    expect(network.denoise).toHaveBeenCalledOnce();
    expect(prepare).not.toHaveBeenCalled();
    expect(denoise).not.toHaveBeenCalled();
    finish();
    await Promise.all([first, second]);
    expect(prepare).toHaveBeenCalledOnce();
    expect(denoise).toHaveBeenCalledOnce();
  } finally {
    oidn.dispose();
    engine.dispose();
  }
});

it('warns when a call inside a custom denoiser waits without that callback signal', async () => {
  const {engine, finish} = fixture();
  const filter = await createOIDNFilter(engine, {weightsUrl: '/color-only', aux: false});
  const data = {...input(), albedo: undefined, normal: undefined};
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.useFakeTimers();
  try {
    const context = new AbortController();
    let nested: Promise<void> | undefined;
    let release = () => {};
    const outer = engine._enqueueDenoise(() => engine._withCustomDenoiseLease(context.signal, async () => {
      // Joins the active lease: runs immediately and never warns.
      const joined = filter.denoise(data, {signal: context.signal});
      await vi.advanceTimersByTimeAsync(0);
      finish();
      await joined;
      // Derived signal: queued behind this callback, so it warns.
      nested = filter.denoise(data, {signal: AbortSignal.any([context.signal])});
      await new Promise<void>(resolve => { release = resolve; });
    }));
    await vi.advanceTimersByTimeAsync(0);
    expect(warn).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(5000);
    expect(warn).toHaveBeenCalledOnce();
    expect(warn.mock.calls[0][0]).toMatch(/context\.signal/);
    release();
    await outer;
    await vi.advanceTimersByTimeAsync(0);
    finish();
    await nested;
  } finally {
    vi.useRealTimers();
    warn.mockRestore();
  }
  filter.dispose();
  engine.dispose();
});
