import { expect, it, vi } from 'vitest';
import { TemporalDenoiser } from '@meimu/mutracer/temporal';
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
