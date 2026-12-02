import { expect, it, vi } from 'vitest';
import { TemporalDenoiser, type TemporalFrame } from '@meimu/mutracer/temporal';
import { renderFixture } from '../../tests/helpers/renderPipeline';
import { TemporalPreview, type TemporalPreviewConfig } from '../src/engine/temporalPreview';

it('replaces a resized history after preparation and disposes a pending history safely', async () => {
  const {engine} = renderFixture({backend: 'webgpu'});
  const preview = new TemporalPreview(engine);
  const config: TemporalPreviewConfig = {
    resolutionScale: .5, samples: 1, bounces: 2, samplingPattern: 'sobol',
    clamping: 0, caustics: undefined, denoiser: null,
  };
  let finish!: () => void;
  const prepare = vi.spyOn(TemporalDenoiser.prototype, '_prepareInteractive').mockImplementation(
    () => new Promise<void>(resolve => { finish = resolve; }),
  );
  try {
    const first = preview.prepare(config);
    expect(preview.preparing).toBe(true);
    engine.display.setSize(1024, 768);
    expect(preview.prepare(config)).toBeUndefined();
    expect(prepare).toHaveBeenCalledTimes(1);
    finish();
    await first;

    const second = preview.prepare(config);
    expect(prepare).toHaveBeenCalledTimes(2);
    preview.dispose();
    finish();
    await expect(second).resolves.toBeUndefined();
    expect(preview.preparing).toBe(false);
    expect(preview.prepare(config)).toBeUndefined();
  } finally {
    prepare.mockRestore();
    preview.dispose();
    engine.dispose();
  }
});

it('drops an in-flight frame when a known camera jump cuts the preview history', async () => {
  const {engine} = renderFixture({backend: 'webgpu'});
  const preview = new TemporalPreview(engine);
  const config: TemporalPreviewConfig = {
    resolutionScale: .5, samples: 1, bounces: 2, samplingPattern: 'sobol',
    clamping: 0, caustics: undefined, denoiser: null,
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
  const present = vi.spyOn(engine.display, 'present').mockReturnValue(undefined);
  try {
    await preview.prepare(config);
    const pending = preview.step(config);
    await started;
    preview.cut();
    finish();
    await expect(pending).resolves.toBe(false);
    expect(cut).not.toHaveBeenCalled();
    expect(present).not.toHaveBeenCalled();
    await preview.step(config);
    expect(cut).toHaveBeenCalledTimes(1);
    expect(present).toHaveBeenCalledTimes(1);
    expect(prepare).toHaveBeenCalledTimes(1);
  } finally {
    for (const spy of [prepare, push, drain, cut, present]) spy.mockRestore();
    preview.dispose();
    engine.dispose();
  }
});
