import {AmbientLight, type Engine, type Render} from '../../src/main';
import {createTemporal} from '../temporalWindows';
import {type TemporalFrame} from '../../src/temporal';
import schedule from '../fixtures/display-schedule.json';

function check(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

// Compare the flash with an isolated push of the very same sample sequence.
// The first and last frames also exercise truncated windows and slot wrap.
export async function exerciseStability(engine: Engine, render: Render) {
  const {options, intensities, cut, flash, afterPush, tail} = schedule.offlineStability;
  const scene = engine.scene!;
  const previous = scene.lights;
  const light = new AmbientLight();
  scene.lights = [light];
  const temporal = createTemporal(engine, {...options, denoiser: {type: 'oidn', model: 'standard', weightsBaseUrl: '/oidn/weights/'}});
  temporal.attach(render);
  const frames: number[] = [];
  let isolated: Float32Array | undefined;
  async function record(frame: TemporalFrame) {
    frames.push(frame.index);
    const {data} = await frame.readPixels();
    check(data.every(Number.isFinite) && data.some((x, i) => i % 4 !== 3 && x > 0), 'Invalid stabilized image');
    if (frame.index === flash) isolated = data;
  }
  async function push(i: number) {
    light.intensity = intensities[i];
    engine.update();
    await render.converge({samples: 1, sampleSequenceOffset: 400 + i});
    await temporal.push(render);
  }
  try {
    for (let i = 0; i < intensities.length; i++) {
      if (i === cut) temporal.cut();
      await push(i);
      for await (const frame of temporal.drain()) await record(frame);
      check(frames.length === afterPush[i], 'Incorrect stabilization latency at ' + i);
    }
    const before = frames.length;
    for await (const frame of temporal.flush()) await record(frame);
    check(frames.every((n, i) => n === i) && frames.length === intensities.length &&
      frames.length - before === tail, 'Incorrect stabilized flush order or length');
    await push(flash);
    for await (const frame of temporal.flush()) {
      const {data} = await frame.readPixels();
      check(isolated && data.every((x, i) => x === isolated![i]), 'Light flash borrowed unrelated history');
      check(frame.index === frames.length, 'Stabilization did not reset the shot');
    }
  } finally {
    temporal.dispose();
    scene.lights = previous;
    engine.update();
  }
}
