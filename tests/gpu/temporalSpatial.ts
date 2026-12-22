import {exerciseTemporalExchange} from './temporalExchange';
import type {Denoiser, Engine, Render} from '../../src/main';
import {TemporalDenoiser, type TemporalDenoiserOptions, type TemporalFrame} from '../../src/temporal';

function check(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

const copy: Denoiser['denoise'] = async ({device, color, output}) => {
  const encoder = device.createCommandEncoder();
  encoder.copyBufferToBuffer(color, 0, output, 0, output.size);
  device.queue.submit([encoder.finish()]);
};

export async function exerciseTemporalSpatial(engine: Engine, render: Render) {
  const scene = engine.scene!, background = scene.background;
  try {
    // Premultiplied scene radiance at the first pixel is [4, 2, .2, .5].
    scene.background = [8, 4, .4, .5];
    engine.update();
    const custom: Denoiser = {async denoise(input, context) {
      await copy(input, context);
      // Custom filters only write RGB. Coverage must come from the original frame.
      input.device.queue.writeBuffer(input.output, 0, Float32Array.of(4, 2, .2, 0));
    }};
    const cases: TemporalDenoiserOptions[] = [
      {denoiser: null},
      {mode: 'interactive', postRadius: 1, denoiser: null},
      {mode: 'interactive', postRadius: 1, denoiser: {type: 'atrous', specular: false}},
      {mode: 'interactive', postRadius: 1, denoiser: {type: 'custom', denoiser: custom}},
      {mode: 'interactive', postRadius: 0, denoiser: {type: 'custom', denoiser: custom}}
    ];
    for (const settings of cases) {
      const filter = new TemporalDenoiser(engine, settings);
      filter.attach(render);
      let count = 0;
      async function verify(frame: TemporalFrame) {
        const {data} = await frame.readPixels();
        const {data: source} = await frame.readPixels('accumulated');
        check(source[0] === 4 && source[1] === 2 && source[3] === .5, 'Expected a translucent HDR background');
        for (let c = 0; c < 4; c++) {
          check(Math.abs(data[c] - source[c]) < .01,
            `Temporal ${JSON.stringify(settings)} changed HDR or coverage at channel ${c}: ${data[c]} vs ${source[c]}`);
        }
        count++;
      }
      try {
        for (let i = 0; i < 2; ++i) {
          await render.converge({samples: 1, sampleSequenceOffset: i});
          await filter.push(render);
          for await (const frame of filter.drain()) await verify(frame);
        }
        for await (const frame of filter.flush()) await verify(frame);
        check(count === 2, 'Missing HDR frames');
      } finally { filter.dispose(); }
    }
    await exerciseCustomAbort(engine, render);
    await exerciseTemporalExchange(engine.device!);
  } finally {
    scene.background = background;
    engine.update();
  }
}

async function exerciseCustomAbort(engine: Engine, render: Render) {
  let aborted = false;
  const custom: Denoiser = {async denoise(input, context) {
    await copy(input, context);
    // A callback can finish despite cancellation. Its output must be discarded.
    filter.dispose();
    aborted = context.signal.aborted;
  }};
  const filter = new TemporalDenoiser(engine, {mode: 'interactive', denoiser: {type: 'custom', denoiser: custom}});
  filter.attach(render);
  try {
    await render.converge({samples: 1});
    const rejected = await filter.denoise(render).then(() => false, error => /disposed/.test(String(error)));
    check(rejected, 'Disposed temporal job published a frame');
    check(aborted, 'Disposal did not abort a running temporal callback');
  } finally { filter.dispose(); }
}
