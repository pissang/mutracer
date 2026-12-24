import { expect, it, vi } from 'vitest';
import { Render } from '@meimu/mutracer';
import { TemporalDenoiser, type InteractiveTemporalFrame } from '@meimu/mutracer/temporal';
import { renderFixture } from '../../tests/helpers/renderPipeline';
import { FrameTiming, type ViewerFrame } from '../src/engine/frameTiming';
import { TemporalPreview, type TemporalPreviewConfig } from '../src/engine/temporalPreview';

it('reports the successful temporal presentation and resets cadence after returning to progressive rendering', async () => {
  const {engine} = renderFixture({backend: 'webgpu'});
  const preview = new Render(engine, {maxSamples: 1});
  const final = new Render(engine, {maxSamples: 1, fallback: preview});
  const temporal = new TemporalPreview(engine);
  const timing = new FrameTiming(engine.display, preview, final);
  const events: ViewerFrame[] = [];
  timing.listeners.add(frame => events.push(frame));
  const clock = vi.spyOn(performance, 'now');
  const preparation = vi.spyOn(TemporalDenoiser.prototype, 'prepare').mockResolvedValue(undefined);
  const frame = temporal.directPresentationRender as unknown as InteractiveTemporalFrame;
  const denoise = vi.spyOn(TemporalDenoiser.prototype, 'denoise')
    .mockResolvedValue(frame);
  const config: TemporalPreviewConfig = {resolutionScale: .5, outputScale: 1, samples: 1, bounces: 2, samplingPattern: 'sobol',
    clamping: 0, caustics: undefined, radianceCache: false};
  try {
    await preview.converge({samples: 1});
    await temporal.prepare(config);

    timing.beginProgressive();
    clock.mockReturnValue(20);
    expect(engine.display.present(final)).toBe(preview);
    timing.endProgressive(true);

    timing.beginTemporal(temporal.directPresentationRender);
    clock.mockReturnValue(5000);
    await expect(temporal.step(config, undefined, () => false)).resolves.toBe(false);
    expect(events).toHaveLength(1);
    expect(timing.temporalIntervalMs).toBeUndefined();

    timing.beginTemporal(temporal.directPresentationRender);
    clock.mockReturnValue(5040);
    await expect(temporal.step(config)).resolves.toBe(true);
    timing.beginTemporal(temporal.directPresentationRender);
    clock.mockReturnValue(5072);
    await expect(temporal.step(config)).resolves.toBe(true);
    expect(timing.temporalIntervalMs).toBe(32);

    await final.converge({samples: 1});
    clock.mockReturnValue(5500);
    timing.beginProgressive();
    expect(engine.display.present(final)).toBe(final);
    timing.endProgressive(true);

    timing.beginTemporal(temporal.directPresentationRender);
    clock.mockReturnValue(12000);
    await expect(temporal.step(config)).resolves.toBe(true);
    expect(timing.temporalIntervalMs).toBeUndefined();
    expect(events).toEqual([
      {source: 'preview', intervalMs: undefined},
      {source: 'temporal', intervalMs: undefined},
      {source: 'temporal', intervalMs: 32},
      {source: 'final', intervalMs: undefined},
      {source: 'temporal', intervalMs: undefined},
    ]);
  } finally {
    for (const spy of [clock, preparation, denoise]) spy.mockRestore();
    timing.dispose();
    temporal.dispose();
    engine.dispose();
  }
});

it('uses the displayed render for trace diagnostics and coalesces presentations within a progressive tick', async () => {
  const {engine, targets} = renderFixture({backend: 'webgpu'});
  const preview = new Render(engine, {maxSamples: 1});
  const final = new Render(engine, {maxSamples: 1});
  const timing = new FrameTiming(engine.display, preview, final);
  const listener = vi.fn();
  timing.listeners.add(listener);
  const clock = vi.spyOn(performance, 'now');
  try {
    await preview.converge({samples: 1});
    await final.converge({samples: 1});
    targets[0].getRealtimeSampleTime = () => 4;
    targets[1].getRealtimeSampleTime = () => 14;

    timing.beginProgressive();
    clock.mockReturnValue(100);
    engine.display.present(preview);
    timing.endProgressive(false);
    targets[1].activate();
    expect(timing.timing).toMatchObject({source: 'preview', traceSampleMs: 4});

    timing.beginProgressive();
    clock.mockReturnValue(150);
    engine.display.present(preview);
    clock.mockReturnValue(151);
    engine.display.present(final);
    timing.endProgressive(false);
    expect(listener.mock.calls).toEqual([[{source: 'preview', intervalMs: undefined}], [{source: 'final', intervalMs: undefined}]]);
    expect(timing.timing).toMatchObject({source: 'final', traceSampleMs: 14});
  } finally {
    clock.mockRestore();
    timing.dispose();
    engine.dispose();
  }
});
