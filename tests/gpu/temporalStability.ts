import {checkReflectionStability} from './temporalReflectionStability';
import {AmbientLight, type Engine, type Render} from '../../src/main';
import {createTemporal} from '../temporalWindows';
import {type TemporalFrame} from '../../src/temporal';
import {stabilityEdgeWeight} from '../../src/renderer/temporalStabilityShader';
import schedule from '../fixtures/display-schedule.json';

function check(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

async function checkEdgeWeights(device: GPUDevice) {
  const samples = new Float32Array([1, 4, 8, 12, 16, 32, 48, 64, 96, 128, 256]);
  const size = samples.byteLength;
  const values = device.createBuffer({size, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC});
  const readback = device.createBuffer({size, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST});
  try {
    const module = device.createShaderModule({code: `${stabilityEdgeWeight}
      @group(0) @binding(0) var<storage, read_write> values: array<f32>;
      @compute @workgroup_size(1) fn main(@builtin(global_invocation_id) g: vec3u) {
        values[g.x] = edgeHistoryWeight(values[g.x]);
      }`});
    const pipeline = await device.createComputePipelineAsync({layout: 'auto', compute: {module, entryPoint: 'main'}});
    device.queue.writeBuffer(values, 0, samples);
    const encoder = device.createCommandEncoder();
    const pass = encoder.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, device.createBindGroup({layout: pipeline.getBindGroupLayout(0), entries: [{binding: 0, resource: {buffer: values}}]}));
    pass.dispatchWorkgroups(samples.length);
    pass.end();
    encoder.copyBufferToBuffer(values, 0, readback, 0, size);
    device.queue.submit([encoder.finish()]);
    await readback.mapAsync(GPUMapMode.READ);
    const weights = new Float32Array(readback.getMappedRange());
    [1, 1, .75, .60376, .5, .25, .25, .25, .10376, 0, 0].forEach((expected, i) =>
      check(Math.abs(weights[i] - expected) < .0001, `Wrong edge weight for ${samples[i]} spp`));
  } finally { readback.destroy(); values.destroy(); }
}

// Compare the flash with an isolated push of the very same sample sequence.
// The first and last frames also exercise truncated windows and slot wrap.
export async function exerciseStability(engine: Engine, render: Render) {
  await checkEdgeWeights(engine.device!);
  await checkReflectionStability(engine.device!);
  const {options, intensities, cut, flash, afterPush, tail} = schedule.offlineStability;
  const scene = engine.scene!;
  const previous = scene.lights;
  const light = new AmbientLight();
  scene.lights = [light];
  const spatial = {type: 'oidn', model: 'standard', weightsBaseUrl: '/oidn/weights/'};
  const temporal = createTemporal(engine, {...options, spatial});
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
      if (i === cut) temporal.reset();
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

  const exposure = engine.display.toneMappingExposure;
  const sequence = createTemporal(engine, {...options, historyRadius: 1, spatial});
  sequence.attach(render);
  const [base, tiny, jump] = schedule.offlineStability.exposures;
  async function pair(second: number, cut = false, start = base) {
    for (const [i, value] of [start, second].entries()) {
      if (i && cut) sequence.reset();
      engine.display.toneMappingExposure = value;
      await render.converge({samples: 1, sampleSequenceOffset: 500 + i});
      await sequence.push(render);
    }
    const result = [];
    for await (const frame of sequence.flush()) result.push({
      ev: frame.exposureEV, hdr: (await frame.readPixels('accumulated')).data, display: (await frame.readPixels()).data
    });
    return result;
  }
  try {
    const [, fixed] = await pair(base), [first, varied] = await pair(jump);
    const [other, gradual] = await pair(tiny), [, isolated] = await pair(jump, true);
    const [, constant] = await pair(jump, false, jump);
    check(varied.display.every((v, i) => v === constant.display[i]), 'Previous exposure changed stabilization');
    const error = gradual.display.reduce((sum, v, i) => sum + Math.abs(v - fixed.display[i]), 0) / fixed.display.length;
    check(error > 0 && error < .0002, 'Tiny exposure change lost post stabilization: ' + error);
    check(first.display.every((v, i) => v === other.display[i]), 'Future exposure leaked into post history');
    check(fixed.hdr.every((v, i) => v === varied.hdr[i]), 'Exposure reset HDR history');
    check(isolated.hdr.some((v, i) => v !== varied.hdr[i]), 'Cut retained HDR history');
    check(varied.display.some((v, i) => v > fixed.display[i]), 'Exposure did not brighten output');
    engine.display.autoExposure = {minEV: 1, maxEV: 1};
    const [, auto] = await pair(base);
    check(auto.ev === 1 && auto.hdr.every((v, i) => v === fixed.hdr[i]), 'Automatic exposure changed HDR history');
    check(auto.display.some((v, i) => v > fixed.display[i]), 'Automatic offset missed delayed composition');
  } finally {
    engine.display.autoExposure = undefined;
    sequence.dispose();
    engine.display.toneMappingExposure = exposure;
  }
}
