import { expect, it, vi } from 'vitest';
import { Render } from '@meimu/mutracer';
import { TemporalDenoiser, type TemporalFrame } from '@meimu/mutracer/temporal';
import schedule from '../../tests/fixtures/display-schedule.json';
import { renderFixture } from '../../tests/helpers/renderPipeline';
import { TEMPORAL_HISTORY_RADIUS, TemporalPreview, type TemporalPreviewConfig } from '../src/engine/temporalPreview';

it('matches the native interactive history radius of the display schedule contract', () => {
  expect(TEMPORAL_HISTORY_RADIUS).toBe(schedule.temporalContract.interactiveHistoryRadius);
});

it('replaces a resized history after preparation and disposes a pending history safely', async () => {
  const {engine} = renderFixture({backend: 'webgpu'});
  const preview = new TemporalPreview(engine);
  const config: TemporalPreviewConfig = {
    resolutionScale: .5, samples: 1, bounces: 2, samplingPattern: 'sobol',
    clamping: 0, caustics: undefined, radianceCache: false, denoiser: null,
  };
  let finish!: () => void;
  const prepare = vi.spyOn(TemporalDenoiser.prototype, '_prepareInteractive').mockImplementation(
    () => new Promise<void>(resolve => { finish = resolve; }),
  );
  try {
    const first = preview.prepare(config);
    expect(preview.state).toBe('preparing');
    engine.display.setSize(1024, 768);
    expect(preview.prepare(config)).toBeUndefined();
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(preview.state).toBe('preparing');
    finish();
    await first;
    expect(preview.state).toBe('idle');

    const second = preview.prepare(config);
    expect(prepare).toHaveBeenCalledTimes(2);
    preview.dispose();
    finish();
    await expect(second).resolves.toBeUndefined();
    expect(preview.state).toBe('idle');
    expect(preview.prepare(config)).toBeUndefined();
  } finally {
    prepare.mockRestore();
    preview.dispose();
    engine.dispose();
  }
});

it.each(schedule.interactiveTemporalPresentation)('drops an in-flight frame on $name', async row => {
  const {engine} = renderFixture({backend: 'webgpu'});
  const onPresented = vi.fn();
  const preview = new TemporalPreview(engine, onPresented);
  const config: TemporalPreviewConfig = {
    resolutionScale: .5, samples: 1, bounces: 2, samplingPattern: 'sobol',
    clamping: 0, caustics: undefined, radianceCache: false, denoiser: null,
  };
  let finish!: () => void;
  let begin!: () => void;
  const started = new Promise<void>(resolve => { begin = resolve; });
  const prepare = vi.spyOn(TemporalDenoiser.prototype, '_prepareInteractive').mockResolvedValue(undefined);
  const push = vi.spyOn(TemporalDenoiser.prototype, 'push').mockResolvedValue(undefined)
    .mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; begin(); }));
  const drain = vi.spyOn(TemporalDenoiser.prototype, 'drain').mockImplementation(async function* () {
    yield {index: 0} as TemporalFrame;
  });
  const cut = vi.spyOn(TemporalDenoiser.prototype, 'cut');
  const present = vi.spyOn(engine.display, 'present').mockReturnValue({index: 0} as TemporalFrame);
  try {
    await preview.prepare(config);
    const pending = preview.step(config);
    await started;
    if (row.invalidation === 'cut') preview.cut();
    else if (row.invalidation === 'reset') preview.reset();
    else {
      engine.display.setSize(1024, 768);
      expect(preview.prepare(config)).toBeUndefined();
    }
    finish();
    await expect(pending).resolves.toBe(false);
    expect(cut).not.toHaveBeenCalled();
    expect(present).not.toHaveBeenCalled();
    expect(onPresented).not.toHaveBeenCalled();
    await preview.prepare(config);
    await preview.step(config);
    expect(cut).toHaveBeenCalledTimes(row.retainHistory ? 1 : 0);
    expect(present).toHaveBeenCalledTimes(1);
    expect(onPresented).toHaveBeenCalledTimes(1);
    expect(prepare).toHaveBeenCalledTimes(row.retainHistory ? 1 : 2);
  } finally {
    for (const spy of [prepare, push, drain, cut, present]) spy.mockRestore();
    preview.dispose();
    engine.dispose();
  }
});


it.each(['none', 'cut', 'reset', 'dispose'] as const)('reports a failed frame unless it was cancelled: %s', async invalidation => {
  const {engine} = renderFixture({backend: 'webgpu'});
  const preview = new TemporalPreview(engine);
  const config: TemporalPreviewConfig = {resolutionScale: .5, samples: 1, bounces: 2, samplingPattern: 'sobol',
    clamping: 0, caustics: undefined, radianceCache: false, denoiser: null};
  const started = Promise.withResolvers<void>();
  const failure = Promise.withResolvers<void>();
  const prepare = vi.spyOn(TemporalDenoiser.prototype, '_prepareInteractive').mockResolvedValue(undefined);
  const push = vi.spyOn(TemporalDenoiser.prototype, 'push').mockImplementation(() => {
    started.resolve();
    return failure.promise;
  });
  try {
    await preview.prepare(config);
    const pending = preview.step(config);
    await started.promise;
    if (invalidation === 'cut') preview.cut();
    else if (invalidation === 'reset') preview.reset();
    else if (invalidation === 'dispose') preview.dispose();
    const error = new Error('GPU validation failed');
    failure.reject(error);
    if (invalidation === 'none' || invalidation === 'cut') await expect(pending).rejects.toBe(error);
    else await expect(pending).resolves.toBe(false);
    expect(preview.state).toBe(invalidation === 'reset' || invalidation === 'dispose' ? 'idle' : 'failed');
  } finally {
    for (const spy of [prepare, push]) spy.mockRestore();
    preview.dispose();
    engine.dispose();
  }
});

it('cuts history when the preview bounce count changes without preparing a new filter', async () => {
  const {engine} = renderFixture({backend: 'webgpu'});
  const preview = new TemporalPreview(engine);
  const config: TemporalPreviewConfig = {resolutionScale: .5, samples: 1, bounces: 3, samplingPattern: 'sobol',
    clamping: 0, caustics: undefined, radianceCache: false, denoiser: null};
  const prepare = vi.spyOn(TemporalDenoiser.prototype, '_prepareInteractive').mockResolvedValue(undefined);
  const push = vi.spyOn(TemporalDenoiser.prototype, 'push').mockResolvedValue(undefined);
  const cut = vi.spyOn(TemporalDenoiser.prototype, 'cut');
  try {
    await preview.prepare(config);
    await preview.step(config);
    expect(cut).not.toHaveBeenCalled();

    const next = {...config, bounces: 4};
    expect(preview.prepare(next)).toBeUndefined();
    await preview.step(next);
    expect(cut).toHaveBeenCalledOnce();
    expect(push.mock.calls[1][0].bounces).toBe(4);
    expect(cut.mock.invocationCallOrder[0]).toBeLessThan(push.mock.invocationCallOrder[1]);
    expect(prepare).toHaveBeenCalledOnce();
  } finally {
    for (const spy of [prepare, push, cut]) spy.mockRestore();
    preview.dispose();
    engine.dispose();
  }
});


it('keeps a second preview off the GPU while the previous presentation is queued', async () => {
  const {engine} = renderFixture({backend: 'webgpu'});
  const preview = new TemporalPreview(engine);
  const config: TemporalPreviewConfig = {resolutionScale: .5, samples: 1, bounces: 2, samplingPattern: 'sobol',
    clamping: 0, caustics: undefined, radianceCache: false, denoiser: null};
  const prepare = vi.spyOn(TemporalDenoiser.prototype, '_prepareInteractive').mockResolvedValue(undefined);
  const push = vi.spyOn(TemporalDenoiser.prototype, 'push').mockResolvedValue(undefined);
  const fenceReached = Promise.withResolvers<void>();
  const gpuDone = Promise.withResolvers<undefined>();
  const fence = vi.spyOn(engine.device!.queue, 'onSubmittedWorkDone').mockImplementation(() => {
    fenceReached.resolve();
    return gpuDone.promise;
  });
  try {
    await preview.prepare(config);
    const frame = preview.step(config);
    await fenceReached.promise;
    expect(preview.state).toBe('running');
    await expect(preview.step(config)).resolves.toBe(false);
    expect(push).toHaveBeenCalledOnce();
    gpuDone.resolve(undefined);
    await frame;
    expect(preview.state).toBe('ready');
  } finally {
    gpuDone.resolve(undefined);
    for (const spy of [prepare, push, fence]) spy.mockRestore();
    preview.dispose();
    engine.dispose();
  }
});

it('restarts temporal history when the radiance cache is toggled', async () => {
  const {engine} = renderFixture({backend: 'webgpu'});
  const preview = new TemporalPreview(engine);
  const config: TemporalPreviewConfig = {resolutionScale: .5, samples: 1, bounces: 2, samplingPattern: 'sobol',
    clamping: 0, caustics: undefined, denoiser: null, radianceCache: true};
  const prepare = vi.spyOn(TemporalDenoiser.prototype, '_prepareInteractive').mockResolvedValue(undefined);
  const dispose = vi.spyOn(TemporalDenoiser.prototype, 'dispose');
  try {
    await preview.prepare(config);
    expect(prepare.mock.calls[0][0].radianceCache).toBe(true);
    expect(preview.prepare(config)).toBeUndefined();
    await preview.prepare({...config, radianceCache: false});
    expect(prepare.mock.calls[1][0].radianceCache).toBe(false);
    expect(dispose).toHaveBeenCalledOnce();
  } finally {
    prepare.mockRestore();
    dispose.mockRestore();
    preview.dispose();
    engine.dispose();
  }
});

it('keeps a prepared history for an equal filter and restarts it for another', async () => {
  const {engine} = renderFixture({backend: 'webgpu'});
  const preview = new TemporalPreview(engine);
  const config: TemporalPreviewConfig = {resolutionScale: .5, samples: 1, bounces: 2, samplingPattern: 'sobol',
    clamping: 0, caustics: undefined, radianceCache: false, denoiser: {type: 'atrous', iterations: 3}, taa: true};
  const prepare = vi.spyOn(TemporalDenoiser.prototype, '_prepareInteractive').mockResolvedValue(undefined);
  try {
    expect(preview.state).toBe('idle');
    await preview.prepare(config);
    expect(preview.state).toBe('ready');
    expect(preview.prepare({...config, denoiser: {iterations: 3, type: 'atrous'}})).toBeUndefined();
    expect(prepare).toHaveBeenCalledOnce();
    for (const next of [{...config, denoiser: {type: 'atrous', iterations: 4}}, {...config, taa: false},
      {...config, taa: false, resolutionScale: .25}] satisfies TemporalPreviewConfig[]) {
      await preview.prepare(next);
    }
    expect(prepare).toHaveBeenCalledTimes(4);
    expect(preview.state).toBe('ready');
  } finally {
    prepare.mockRestore();
    preview.dispose();
    engine.dispose();
  }
});

it.each(['prepare', 'step'] as const)('keeps a shot that failed in %s off until the shot changes or preview restarts', async stage => {
  const {engine} = renderFixture({backend: 'webgpu'});
  const preview = new TemporalPreview(engine);
  const config: TemporalPreviewConfig = {resolutionScale: .5, samples: 1, bounces: 2, samplingPattern: 'sobol',
    clamping: 0, caustics: undefined, radianceCache: false, denoiser: null};
  const lost = new Error('The WebGPU device was lost; create a new temporal denoiser.');
  const prepare = vi.spyOn(TemporalDenoiser.prototype, '_prepareInteractive').mockResolvedValue(undefined);
  const push = vi.spyOn(TemporalDenoiser.prototype, 'push').mockResolvedValue(undefined);
  if (stage === 'prepare') prepare.mockRejectedValueOnce(lost);
  else push.mockRejectedValueOnce(lost);
  try {
    if (stage === 'prepare') await expect(preview.prepare(config)).rejects.toBe(lost);
    else {
      await preview.prepare(config);
      await expect(preview.step(config)).rejects.toBe(lost);
    }
    expect(preview.state).toBe('failed');
    expect(preview.prepare(config)).toBeUndefined();
    await expect(preview.step(config)).resolves.toBe(false);
    expect(preview.state).toBe('failed');
    expect(prepare).toHaveBeenCalledOnce();

    await preview.prepare({...config, resolutionScale: .25});
    expect(preview.state).toBe('ready');
    await expect(preview.step({...config, resolutionScale: .25})).resolves.toBe(false);
    expect(preview.state).toBe('ready');

    preview.reset();
    expect(preview.prepare({...config, resolutionScale: .25})).toBeDefined();
  } finally {
    for (const spy of [prepare, push]) spy.mockRestore();
    preview.dispose();
    engine.dispose();
  }
});

it('prepares a failed shot again after temporal preview is turned off and on', async () => {
  const {engine} = renderFixture({backend: 'webgpu'});
  const preview = new TemporalPreview(engine);
  const config: TemporalPreviewConfig = {resolutionScale: .5, samples: 1, bounces: 2, samplingPattern: 'sobol',
    clamping: 0, caustics: undefined, radianceCache: false, denoiser: null};
  const failure = new Error('GPU validation failed');
  const prepare = vi.spyOn(TemporalDenoiser.prototype, '_prepareInteractive').mockRejectedValueOnce(failure)
    .mockResolvedValue(undefined);
  const dispose = vi.spyOn(TemporalDenoiser.prototype, 'dispose');
  try {
    await expect(preview.prepare(config)).rejects.toBe(failure);
    preview.reset();
    expect(preview.state).toBe('failed');
    preview.stop();
    expect(preview.state).toBe('idle');
    await preview.prepare(config);
    expect(preview.state).toBe('ready');
    expect(prepare).toHaveBeenCalledTimes(2);
    expect(dispose).toHaveBeenCalledOnce();
  } finally {
    for (const spy of [prepare, dispose]) spy.mockRestore();
    preview.dispose();
    engine.dispose();
  }
});

it('retries compilation on the next tick while the render cannot compile yet', async () => {
  const {engine} = renderFixture({backend: 'webgpu'});
  const preview = new TemporalPreview(engine);
  const config: TemporalPreviewConfig = {resolutionScale: .5, samples: 1, bounces: 2, samplingPattern: 'sobol',
    clamping: 0, caustics: undefined, radianceCache: false, denoiser: null};
  const prepare = vi.spyOn(TemporalDenoiser.prototype, '_prepareInteractive').mockResolvedValue(undefined);
  try {
    await preview.prepare(config);
    expect(preview.state).toBe('ready');
    const compile = vi.spyOn(Render.prototype, '_compileSampling')
      .mockReturnValueOnce('unavailable').mockReturnValueOnce('compiling').mockReturnValue('ready');
    preview.compile(config, 0);
    preview.compile(config, 1);
    preview.compile(config, 2);
    preview.compile(config, 3);
    expect(compile).toHaveBeenCalledTimes(3);
  } finally {
    vi.restoreAllMocks();
    prepare.mockRestore();
    preview.dispose();
    engine.dispose();
  }
});
