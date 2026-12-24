// Compiled copy of the builtin animation example.
import type { Engine } from '@meimu/mutracer';
declare const engine: Engine;
interface Shot { width: number; height: number; frameCount: number; pose(frame: number): void; }
declare const shots: Shot[];
declare function writeFrame(index: number, png: Blob): Promise<void>;

import { Render } from '@meimu/mutracer';
import { TemporalDenoiser } from '@meimu/mutracer/temporal';

const SAMPLES = 32;
const temporal = new TemporalDenoiser(engine, { type: 'builtin' });
let outputIndex = 0;

async function renderShot(shot: Shot) {
  const render = new Render(engine, { width: shot.width, height: shot.height, maxSamples: SAMPLES });
  try {
    for await (const frame of temporal.denoiseFrames(render, {
      frameCount: shot.frameCount,
      async renderFrame(i, signal) {
        shot.pose(i);
        engine.update();
        await render.converge({ samples: SAMPLES, sampleSequenceOffset: i * SAMPLES, signal });
      }
    })) {
      await writeFrame(outputIndex++, await engine.display.toBlob(frame));
    }
  } finally { render.dispose(); }
}

try {
  for (const shot of shots) await renderShot(shot);
} finally { temporal.dispose(); }

export {};
