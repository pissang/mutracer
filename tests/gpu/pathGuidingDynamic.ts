import {DataUtils} from 'three';
import {
  Camera, Engine, Mesh, OpenPBRMaterial, Render, SphereLight,
  createPlaneGeometry, getRecommendedDeviceDescriptor
} from '../../src/main.js';
import {WGPUPathGuiding, internalPathGuiding} from '../../src/renderer/WGPUPathGuiding.js';
import {pathGuidingCellBytes} from '../../src/renderer/wgsl/pathGuiding.wgsl.js';

function check(condition: boolean, message: string) {
  if (!condition) throw new Error(message);
}

async function readGuide(device: GPUDevice, guide: WGPUPathGuiding) {
  const read = device.createBuffer({size: guide.buffer.size, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ});
  try {
    const encoder = device.createCommandEncoder();
    encoder.copyBufferToBuffer(guide.buffer, 0, read, 0, read.size);
    device.queue.submit([encoder.finish()]);
    await read.mapAsync(GPUMapMode.READ);
    const words = new Uint32Array(read.getMappedRange());
    const stride = pathGuidingCellBytes(guide.grid, guide.distribution) / 4;
    let ready = 0;
    let largestMean = 0;
    for (let slot = 0; slot < guide.capacity; slot++) {
      const start = slot * stride;
      if (words[start + 2] !== 0 && words[start + 4] >= 16) ready++;
      if (guide.distribution === 'vmf') {
        largestMean = Math.max(largestMean, DataUtils.fromHalfFloat(words[start + 8] >>> 16),
          DataUtils.fromHalfFloat(words[start + 10] >>> 16));
      } else {
        for (let bin = 0; bin < guide.grid * guide.grid; bin++) {
          largestMean = Math.max(largestMean, DataUtils.fromHalfFloat(words[start + 10 + bin] & 0xffff));
        }
      }
    }
    return {ready, largestMean};
  } finally { read.destroy(); }
}

export async function runPathGuidingDynamicTests(distribution: 'histogram' | 'vmf' = 'histogram') {
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw new Error('WebGPU is unavailable');
  const device = await adapter.requestDevice(getRecommendedDeviceDescriptor(adapter));
  const errors: string[] = [];
  device.addEventListener('uncapturederror', event => errors.push((event as GPUUncapturedErrorEvent).error.message));
  const camera = new Camera({projection: 'orthographic', left: -0.55, right: 0.55, top: 0.55, bottom: -0.55});
  camera.position = [0, 0, 5]; camera.lookAt([0, 0, 0]);
  const wall = new Mesh(createPlaneGeometry(1, 1, 'vertical'), new OpenPBRMaterial({specularWeight: 0, baseColor: [1, 1, 1]}));
  const lamp = new SphereLight({radius: 0.35, intensity: 4, color: [1, 0, 0]});
  lamp.position = [0.95, 0.35, 1];
  const scene = {meshes: [wall], lights: [lamp]};
  const engines = [new Engine({canvas: document.createElement('canvas'), device}),
    new Engine({canvas: document.createElement('canvas'), device})];
  internalPathGuiding.set(engines[1], {capacity: 256, bounces: 1, distribution});
  const renders = engines.map(engine => {
    engine.scene = scene; engine.camera = camera; engine.update();
    return new Render(engine, {width: 48, height: 48, bounces: 2, bevel: false, directLightCandidates: 1, maxTiles: 1,
      clamping: 0, samplingPattern: 'sobol'});
  });
  let guide: WGPUPathGuiding | undefined;
  let resets = 0;
  const update = WGPUPathGuiding.prototype.encodeUpdate;
  const reset = WGPUPathGuiding.prototype.encodeReset;
  WGPUPathGuiding.prototype.encodeUpdate = function (encoder) { guide = this; update.call(this, encoder); };
  WGPUPathGuiding.prototype.encodeReset = function (encoder) { resets++; reset.call(this, encoder); };
  const converge = async (render: Render, offset: number) => {
    await render.converge({samples: 1, sampleSequenceOffset: offset, timeoutMs: 60_000});
    return (await render.readPixels('hdr')).data;
  };
  try {
    for (let frame = 0; frame < 20; frame++) await converge(renders[1], 4000 + frame);
    check(guide !== undefined, 'Training did not run');
    const table = guide!;
    const warm = await readGuide(device, table);
    check(warm.ready > 0 && warm.largestMean > 0, 'Training did not freeze a light-dependent distribution');
    const editResetCount = resets;
    camera.position = [0.02, 0, 5];
    for (const engine of engines) engine.update();
    await converge(renders[1], 4020);
    check(resets === editResetCount, 'Camera-only motion cleared world-space history');

    lamp.position = [-0.95, -0.35, 1];
    lamp.color = [0, 1, 0];
    lamp.radius = 0;
    for (const engine of engines) engine.update();
    const baseline = await converge(renders[0], 5497);
    const first = await converge(renders[1], 5497);
    const point = await readGuide(device, table);
    let difference = 0, residual = 0, green = 0;
    for (let i = 0; i < first.length; i += 4) {
      difference = Math.max(difference, Math.abs(first[i + 1] - baseline[i + 1]));
      residual = Math.max(residual, first[i], first[i + 2]);
      green += first[i + 1];
    }
    check(resets === editResetCount + 1, 'Moving and recoloring the light did not clear guiding');
    check(green > 0 && difference < 1e-5 && residual === 0, 'First edited frame disagreed with the new-light baseline');
    check((distribution === 'vmf' ? point.ready === 0 : point.ready > 0) && point.largestMean === 0, 'Primary NEE was incorrectly counted as suffix radiance');

    lamp.intensity = 0;
    for (const engine of engines) engine.update();
    const dark = await converge(renders[1], 5498);
    const off = await readGuide(device, table);
    check(dark.every((value, i) => i % 4 === 3 || value === 0) && off.largestMean === 0 &&
      resets === editResetCount + 2, 'Light switch-off left radiance or training observations');
    check(!errors.length && engines.every(engine => !engine.lastError), errors.join('\n') || 'Engine failed');
    return {distribution, trainedFrames: 20, warm, point, off, cameraPreservedGrid: true,
      firstEditedFrameMaxDifference: difference, staleColor: residual, resetsOnLightEdits: resets - editResetCount};
  } finally {
    WGPUPathGuiding.prototype.encodeUpdate = update;
    WGPUPathGuiding.prototype.encodeReset = reset;
    for (const render of renders) render.dispose();
    for (const engine of engines) engine.dispose();
    device.destroy();
  }
}
