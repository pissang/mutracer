import { afterEach, expect, it, vi } from 'vitest';
import { Render } from '@meimu/mutracer';
import { TemporalDenoiser } from '@meimu/mutracer/temporal';
import { renderFixture } from '../../tests/helpers/renderPipeline';

vi.hoisted(() => {
  vi.stubGlobal('location', {href: 'https://viewer.example.com/', search: '', hash: '', pathname: '/'});
  vi.stubGlobal('document', {baseURI: 'https://viewer.example.com/'});
  vi.stubGlobal('window', {});
  vi.stubEnv('MUTRACER_OIDN3_AVAILABLE', 'true');
});

import { WebEngine } from '../src/engine/WebEngine';
import { TemporalPreview, type TemporalPreviewConfig } from '../src/engine/temporalPreview';
import { DEFAULT_SETTINGS } from '../src/store';

afterEach(() => { vi.restoreAllMocks(); });

it.each([true, false])('keeps GPU frame timing only while temporal preview can render (failed: %s)', async failed => {
  const {engine} = renderFixture({backend: 'webgpu'});
  const preview = new Render(engine, {maxSamples: 1});
  const final = new Render(engine, {maxSamples: 1});
  const temporal = new TemporalPreview(engine);
  const config: TemporalPreviewConfig = {resolutionScale: .5, outputScale: 1, samples: 1, bounces: 2, samplingPattern: 'sobol',
    clamping: 0, caustics: undefined, radianceCache: false};
  const prepare = vi.spyOn(TemporalDenoiser.prototype, 'prepare');
  if (failed) prepare.mockRejectedValueOnce(new Error('GPU validation failed'));
  else prepare.mockResolvedValue(undefined);
  const viewer = Object.assign(Object.create(WebEngine.prototype), {
    engine, preview, final, temporal, settings: {...DEFAULT_SETTINGS, temporalPreview: true, previewEnabled: true, denoise: true, denoiseWhileConverging: true},
  }) as WebEngine;
  try {
    await temporal.prepare(config).catch(() => {});
    expect(temporal.state).toBe(failed ? 'failed' : 'ready');
    const off = viewer.on('frame', () => {});
    off();
    expect((viewer as unknown as {frameTiming?: unknown}).frameTiming === undefined).toBe(failed);
  } finally {
    temporal.dispose();
    engine.dispose();
  }
});
