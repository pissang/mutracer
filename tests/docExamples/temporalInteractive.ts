// Compiled copy of the OIDN animation example; the pinned OIDN contract is checked in tests/temporalOptionTypes.ts.
import type { Engine } from '@meimu/mutracer';
import type { OIDNTemporalModel } from '@meimu/mutracer/temporal';
declare const engine: Engine;
declare const weightsURL: string;
declare const frameCount: number;
declare function loadTemporalDenoiser(source: string, options: {device: GPUDevice; priority: 'throughput'}): Promise<OIDNTemporalModel>;
declare function pose(index: number): void;
declare function writeFrame(index: number, png: Blob): Promise<void>;

import { Render } from '@meimu/mutracer';
import { TemporalDenoiser } from '@meimu/mutracer/temporal';

const render = new Render(engine, { width: 320, height: 192, maxSamples: 1 });
const temporal = new TemporalDenoiser(engine, {
  type: 'oidn',
  model: device => loadTemporalDenoiser(weightsURL, { device, priority: 'throughput' })
});

try {
  for await (const frame of temporal.denoiseFrames(render, {
    frameCount,
    upscale: { width: 640, height: 384 },
    async renderFrame(i, signal) {
      pose(i);
      engine.update();
      await render.converge({ samples: 1, sampleSequenceOffset: i, signal });
    }
  })) {
    engine.display.present(frame);
    await writeFrame(frame.index, await engine.display.toBlob(frame));
  }
} finally {
  temporal.dispose();
  render.dispose();
}

export {};
