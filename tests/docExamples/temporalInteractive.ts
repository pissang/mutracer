// A compiled copy of the docs/temporal-denoising.md interactive example. Keep it identical to the guide.
import { Render, type Engine } from '@meimu/mutracer';
import { TemporalDenoiser } from '@meimu/mutracer/temporal';

declare const engine: Engine;

const render = new Render(engine, { resolutionScale: 0.5, maxSamples: 1 });
const temporal = new TemporalDenoiser(engine, { mode: 'interactive', denoiser: { type: 'atrous' }, taa: true });
temporal.attach(render);
await temporal.prepare(render);

async function frame(index: number) {
  await render.converge({ samples: 1, sampleSequenceOffset: index });
  engine.display.present(await temporal.denoise(render));
}

export { frame };
