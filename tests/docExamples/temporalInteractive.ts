// Compiled copy of the interactive example; the type contract against the pinned OIDN package is in tests/temporalOptionTypes.ts.
import type { Engine } from '@meimu/mutracer';
import type { InteractiveTemporalModel } from '@meimu/mutracer/temporal';
declare const engine: Engine;
declare const weightsURL: string;
declare const frameCount: number;
declare function loadTemporalDenoiser(source: string, options: {device: GPUDevice; priority: 'throughput'}): Promise<InteractiveTemporalModel>;
declare function pose(index: number): void;
declare function writeFrame(index: number, png: Blob): Promise<void>;

import { Render } from '@meimu/mutracer';
import { TemporalDenoiser } from '@meimu/mutracer/temporal';

const render = new Render(engine, { width: 320, height: 192, maxSamples: 1 });
const temporal = new TemporalDenoiser(engine, {
  mode: 'interactive',
  model: device => loadTemporalDenoiser(weightsURL, { device, priority: 'throughput' })
});
const detach = temporal.attach(render);
const upscale = { width: 640, height: 384 };

try {
  await temporal.prepare(render, { upscale }); // optional
  for (let i = 0; i < frameCount; i++) {
    pose(i);
    engine.update();
    await render.converge({ samples: 1, sampleSequenceOffset: i });
    const frame = await temporal.denoise(render, { upscale });
    engine.display.present(frame);
    await writeFrame(frame.index, await engine.display.toBlob(frame));
  }
} finally {
  detach();
  temporal.dispose();
  render.dispose();
}

export {};
