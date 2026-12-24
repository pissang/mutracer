import { expect, it, vi } from 'vitest';
import { Render } from '@meimu/mutracer';
import { TemporalDenoiser, type InteractiveTemporalFrame } from '@meimu/mutracer/temporal';
import schedule from '../../tests/fixtures/display-schedule.json';
import { renderFixture } from '../../tests/helpers/renderPipeline';
import { TemporalPreview, type TemporalPreviewConfig } from '../src/engine/temporalPreview';

it('replaces a resized history after preparation and disposes a pending history safely', async () => {
  const {engine} = renderFixture({backend: 'webgpu'});
  const preview = new TemporalPreview(engine);
  const config: TemporalPreviewConfig = {
    resolutionScale: .5, outputScale: 1, samples: 1, bounces: 2, samplingPattern: 'sobol',
    clamping: 0, caustics: undefined, radianceCache: false,
  };
  let finish!: () => void;
  const prepare = vi.spyOn(TemporalDenoiser.prototype, 'prepare').mockImplementation(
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
    resolutionScale: .5, outputScale: 1, samples: 1, bounces: 2, samplingPattern: 'sobol',
    clamping: 0, caustics: undefined, radianceCache: false,
  };
  let finish!: () => void;
  let begin!: () => void;
  const started = new Promise<void>(resolve => { begin = resolve; });
  const prepare = vi.spyOn(TemporalDenoiser.prototype, 'prepare').mockResolvedValue(undefined);
  const frame = preview.directPresentationRender as unknown as InteractiveTemporalFrame;
  const denoise = vi.spyOn(TemporalDenoiser.prototype, 'denoise').mockResolvedValue(frame)
    .mockImplementationOnce(() => new Promise<InteractiveTemporalFrame>(resolve => { finish = () => resolve(frame); begin(); }));
  const cut = vi.spyOn(TemporalDenoiser.prototype, 'reset');
  const present = vi.spyOn(engine.display, 'present').mockReturnValue(preview.directPresentationRender);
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
    for (const spy of [prepare, denoise, cut, present]) spy.mockRestore();
    preview.dispose();
    engine.dispose();
  }
});


it.each(['none', 'cut', 'reset', 'dispose'] as const)('reports a failed frame unless it was cancelled: %s', async invalidation => {
  const {engine} = renderFixture({backend: 'webgpu'});
  const preview = new TemporalPreview(engine);
  const config: TemporalPreviewConfig = {resolutionScale: .5, outputScale: 1, samples: 1, bounces: 2, samplingPattern: 'sobol',
    clamping: 0, caustics: undefined, radianceCache: false};
  const started = Promise.withResolvers<void>();
  const failure = Promise.withResolvers<InteractiveTemporalFrame>();
  const prepare = vi.spyOn(TemporalDenoiser.prototype, 'prepare').mockResolvedValue(undefined);
  const denoise = vi.spyOn(TemporalDenoiser.prototype, 'denoise').mockImplementation(() => {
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
    for (const spy of [prepare, denoise]) spy.mockRestore();
    preview.dispose();
    engine.dispose();
  }
});

it('keeps history when the preview bounce count changes and honors the next cut', async () => {
  const {engine} = renderFixture({backend: 'webgpu'});
  const preview = new TemporalPreview(engine);
  const config: TemporalPreviewConfig = {resolutionScale: .5, outputScale: 1, samples: 1, bounces: 3, samplingPattern: 'sobol',
    clamping: 0, caustics: undefined, radianceCache: false};
  const prepare = vi.spyOn(TemporalDenoiser.prototype, 'prepare').mockResolvedValue(undefined);
  const denoise = vi.spyOn(TemporalDenoiser.prototype, 'denoise').mockResolvedValue(preview.directPresentationRender as unknown as InteractiveTemporalFrame);
  const cut = vi.spyOn(TemporalDenoiser.prototype, 'reset');
  try {
    await preview.prepare(config);
    await preview.step(config);
    expect(cut).not.toHaveBeenCalled();

    const next = {...config, bounces: 4};
    expect(preview.prepare(next)).toBeUndefined();
    await preview.step(next);
    expect(cut).not.toHaveBeenCalled();
    expect(denoise.mock.calls[1][0].bounces).toBe(4);
    preview.cut();
    await preview.step(next);
    expect(cut).toHaveBeenCalledOnce();
    expect(cut.mock.invocationCallOrder[0]).toBeLessThan(denoise.mock.invocationCallOrder[2]);
    expect(prepare).toHaveBeenCalledOnce();
  } finally {
    for (const spy of [prepare, denoise, cut]) spy.mockRestore();
    preview.dispose();
    engine.dispose();
  }
});


it('keeps a second preview off the GPU while the previous presentation is queued', async () => {
  const {engine} = renderFixture({backend: 'webgpu'});
  const preview = new TemporalPreview(engine);
  const config: TemporalPreviewConfig = {resolutionScale: .5, outputScale: 1, samples: 1, bounces: 2, samplingPattern: 'sobol',
    clamping: 0, caustics: undefined, radianceCache: false};
  const prepare = vi.spyOn(TemporalDenoiser.prototype, 'prepare').mockResolvedValue(undefined);
  const denoise = vi.spyOn(TemporalDenoiser.prototype, 'denoise').mockResolvedValue(preview.directPresentationRender as unknown as InteractiveTemporalFrame);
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
    expect(denoise).toHaveBeenCalledOnce();
    gpuDone.resolve(undefined);
    await frame;
    expect(preview.state).toBe('ready');
  } finally {
    gpuDone.resolve(undefined);
    for (const spy of [prepare, denoise, fence]) spy.mockRestore();
    preview.dispose();
    engine.dispose();
  }
});

it('applies a radiance cache toggle on the next step without preparing a new history', async () => {
  const {engine} = renderFixture({backend: 'webgpu'});
  const preview = new TemporalPreview(engine);
  const config: TemporalPreviewConfig = {resolutionScale: .5, outputScale: 1, samples: 1, bounces: 2, samplingPattern: 'sobol',
    clamping: 0, caustics: undefined, radianceCache: true};
  const prepare = vi.spyOn(TemporalDenoiser.prototype, 'prepare').mockResolvedValue(undefined);
  const denoise = vi.spyOn(TemporalDenoiser.prototype, 'denoise').mockResolvedValue(preview.directPresentationRender as unknown as InteractiveTemporalFrame);
  try {
    await preview.prepare(config);
    expect(preview.directPresentationRender.radianceCache).toBe(true);
    const next = {...config, radianceCache: false};
    expect(preview.prepare(next)).toBeUndefined();
    await preview.step(next);
    expect(preview.directPresentationRender.radianceCache).toBe(false);
    expect(prepare).toHaveBeenCalledOnce();
    expect(denoise).toHaveBeenCalledOnce();
  } finally {
    prepare.mockRestore();
    denoise.mockRestore();
    preview.dispose();
    engine.dispose();
  }
});

it.each(['prepare', 'step'] as const)('keeps a shot that failed in %s off until the shot changes or preview restarts', async stage => {
  const {engine} = renderFixture({backend: 'webgpu'});
  const preview = new TemporalPreview(engine);
  const config: TemporalPreviewConfig = {resolutionScale: .5, outputScale: 1, samples: 1, bounces: 2, samplingPattern: 'sobol',
    clamping: 0, caustics: undefined, radianceCache: false};
  const present = vi.spyOn(engine.display, 'present').mockReturnValue(undefined);
  const lost = new Error('The WebGPU device was lost; create a new temporal denoiser.');
  const prepare = vi.spyOn(TemporalDenoiser.prototype, 'prepare').mockResolvedValue(undefined);
  const denoise = vi.spyOn(TemporalDenoiser.prototype, 'denoise').mockResolvedValue(preview.directPresentationRender as unknown as InteractiveTemporalFrame);
  if (stage === 'prepare') prepare.mockRejectedValueOnce(lost);
  else denoise.mockRejectedValueOnce(lost);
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

    await preview.prepare({...config, resolutionScale: .25, outputScale: .5});
    expect(preview.state).toBe('ready');
    await expect(preview.step({...config, resolutionScale: .25, outputScale: .5})).resolves.toBe(false);
    expect(preview.state).toBe('ready');

    preview.reset();
    expect(preview.prepare({...config, resolutionScale: .25, outputScale: .5})).toBeDefined();
  } finally {
    for (const spy of [prepare, denoise, present]) spy.mockRestore();
    preview.dispose();
    engine.dispose();
  }
});

it('prepares a failed shot again after temporal preview is turned off and on', async () => {
  const {engine} = renderFixture({backend: 'webgpu'});
  const preview = new TemporalPreview(engine);
  const config: TemporalPreviewConfig = {resolutionScale: .5, outputScale: 1, samples: 1, bounces: 2, samplingPattern: 'sobol',
    clamping: 0, caustics: undefined, radianceCache: false};
  const failure = new Error('GPU validation failed');
  const prepare = vi.spyOn(TemporalDenoiser.prototype, 'prepare').mockRejectedValueOnce(failure)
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
  const config: TemporalPreviewConfig = {resolutionScale: .5, outputScale: 1, samples: 1, bounces: 2, samplingPattern: 'sobol',
    clamping: 0, caustics: undefined, radianceCache: false};
  const prepare = vi.spyOn(TemporalDenoiser.prototype, 'prepare').mockResolvedValue(undefined);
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
