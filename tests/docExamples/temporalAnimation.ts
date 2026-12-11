// A compiled copy of the docs/temporal-denoising.md animation example. Keep it identical to the guide.
import type { Engine } from '@meimu/mutracer';

declare const engine: Engine;
declare const shots: { width: number; height: number; frameCount: number; pose(frame: number): void }[];
declare function writeFrame(index: number, png: Blob): Promise<void>;

import { Render } from '@meimu/mutracer';
import { TemporalDenoiser, type TemporalFrame } from '@meimu/mutracer/temporal';

interface Shot {
  width: number;
  height: number;
  frameCount: number;
  /** Poses the scene and camera for one frame of the shot. */
  pose(frame: number): void;
}

const SAMPLES = 32;
const temporal = new TemporalDenoiser(engine);

async function save(frame: TemporalFrame) {
  await writeFrame(frame.index, await engine.display.toBlob(frame));
}

async function renderShot(shot: Shot) {
  const render = new Render(engine, { width: shot.width, height: shot.height, maxSamples: SAMPLES });
  const detach = temporal.attach(render);
  try {
    for (let i = 0; i < shot.frameCount; i++) {
      shot.pose(i);
      engine.update();
      await render.converge({ samples: SAMPLES, sampleSequenceOffset: i * SAMPLES });
      await temporal.push(render);
      for await (const frame of temporal.drain()) await save(frame);
    }
    for await (const frame of temporal.flush()) await save(frame);
  } finally {
    detach();
    render.dispose();
  }
}

try {
  for (const shot of shots) await renderShot(shot);
} finally {
  temporal.dispose();
}

export {};
