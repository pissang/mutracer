// Compiled copy of the builtin animation example.
import type { Engine } from '@meimu/mutracer';
declare const engine: Engine;
interface Shot { width: number; height: number; frameCount: number; pose(frame: number): void; }
declare const shots: Shot[];
declare function writeFrame(index: number, png: Blob): Promise<void>;

import { Render } from '@meimu/mutracer';
import { TemporalDenoiser } from '@meimu/mutracer/temporal';

await engine.init();
const SAMPLES = 32;
const temporal = new TemporalDenoiser(engine, { type: 'builtin' });
let outputIndex = 0;

async function renderShot(shot: Shot) {
  if (!shot.frameCount) return;
  shot.pose(0);
  engine.update();
  const render = new Render(engine, { width: shot.width, height: shot.height, maxSamples: SAMPLES });
  const sequence = temporal.begin(render, { frameCount: shot.frameCount });
  try {
    for (let i = 0; i < shot.frameCount; i++) {
      if (i > 0) {
        shot.pose(i);
        engine.update();
      }
      await render.converge({ samples: SAMPLES });
      const frame = await sequence.push();
      if (frame) await writeFrame(outputIndex++, await engine.display.toBlob(frame));
    }
    for await (const frame of sequence.flush()) {
      await writeFrame(outputIndex++, await engine.display.toBlob(frame));
    }
  } finally {
    sequence.dispose();
    render.dispose();
  }
}

try {
  for (const shot of shots) await renderShot(shot);
} finally { temporal.dispose(); }

export {};
