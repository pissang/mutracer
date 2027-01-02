// Compiled copy of the OIDN animation example.
import type { Engine } from '@meimu/mutracer';
declare const engine: Engine;
declare const weightsURL: string;
declare const frameCount: number;
declare function pose(index: number): void;
declare function writeFrame(index: number, png: Blob): Promise<void>;

import { Render } from '@meimu/mutracer';
import { TemporalDenoiser } from '@meimu/mutracer/temporal';
import { loadTemporalDenoiser } from 'oidn-webgpu';

const render = new Render(engine, { width: 320, height: 192, maxSamples: 1 });
const temporal = new TemporalDenoiser(engine, {
  type: 'oidn',
  model: device => loadTemporalDenoiser(weightsURL, { device, priority: 'throughput' })
});

try {
  const sequence = temporal.begin(render, { upscale: { width: 640, height: 384 } });
  for (let i = 0; i < frameCount; i++) {
    pose(i);
    engine.update();
    await render.converge({ samples: 1 });
    const frame = await sequence.push();
    engine.display.present(frame);
    await writeFrame(frame.index, await engine.display.toBlob(frame));
  }
} finally {
  temporal.dispose();
  render.dispose();
}

export {};
