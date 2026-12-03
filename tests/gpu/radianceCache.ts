import {
  Camera, Engine, EnvironmentLight, Mesh, OpenPBRMaterial, Render, Texture, createPlaneGeometry,
  getRecommendedDeviceDescriptor
} from '../../src/main.js';
import { RADIANCE_CACHE_CELL_BYTES } from '../../src/renderer/wgsl/radianceCache.wgsl.js';

function requireResult(condition: unknown, detail: string): asserts condition {
  if (!condition) throw new Error(detail);
}

function createFurnace(intensity: number, scale = 1) {
  const camera = new Camera({projection: 'perspective', fov: 36});
  camera.position = [0, 1.25 * scale, 1.4 * scale];
  camera.lookAt([0, .7 * scale, -scale]);
  const material = new OpenPBRMaterial({baseColor: [1, 1, 1], baseDiffuseRoughness: 0, specularWeight: 0});
  const mesh = (position: [number, number, number], normalTarget: [number, number, number]) => {
    const surface = new Mesh(createPlaneGeometry(1, 1, 'vertical'), material);
    surface.position = [position[0] * scale, position[1] * scale, position[2] * scale];
    surface.lookAt([normalTarget[0] * scale, normalTarget[1] * scale, normalTarget[2] * scale]);
    for (let i = 0; i < 8; i++) surface.transform[i] *= 2 * scale;
    return surface;
  };
  const meshes = [
    mesh([0, 0, -1], [0, -1, -1]),
    mesh([0, 2, -2], [0, 2, -3]),
    mesh([-2, 2, -1], [-3, 2, -1]),
    mesh([2, 2, -1], [3, 2, -1])
  ];
  const map = new Texture({width: 16, height: 8, data: new Float32Array(16 * 8 * 4).fill(1)});
  const light = new EnvironmentLight({map, intensity});
  return {camera, scene: {meshes, lights: [light]}, light};
}

function rms(a: Float32Array, b: Float32Array | number) {
  let square = 0;
  for (let i = 0; i < a.length; i++) {
    if (i % 4 !== 3) square += (a[i] - (typeof b === 'number' ? b : b[i])) ** 2;
  }
  return Math.sqrt(square / (a.length * .75));
}

function mean(a: Float32Array) {
  let sum = 0;
  for (let i = 0; i < a.length; i++) if (i % 4 !== 3) sum += a[i];
  return sum / (a.length * .75);
}

function blockMeanNoise(a: Float32Array, b: Float32Array, width: number, side: number) {
  const height = a.length / (4 * width);
  const blockMeans: number[] = [];
  for (let y = 0; y < height; y += side) {
    for (let x = 0; x < width; x += side) {
      let sum = 0;
      for (let j = y; j < y + side; j++) for (let i = x; i < x + side; i++) {
        const index = (j * width + i) * 4;
        for (let channel = 0; channel < 3; channel++) sum += a[index + channel] - b[index + channel];
      }
      blockMeans.push(sum / (side * side * 3));
    }
  }
  const mean = blockMeans.reduce((sum, value) => sum + value, 0) / blockMeans.length;
  const variance = blockMeans.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (blockMeans.length - 1);
  return Math.sqrt(variance / blockMeans.length);
}

async function readReadyCells(device: GPUDevice, table: GPUBuffer) {
  const readback = device.createBuffer({size: table.size, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ});
  try {
    const encoder = device.createCommandEncoder();
    encoder.copyBufferToBuffer(table, 0, readback, 0, table.size);
    device.queue.submit([encoder.finish()]);
    await readback.mapAsync(GPUMapMode.READ);
    const words = new Uint32Array(readback.getMappedRange());
    const values = new Float32Array(words.buffer);
    let ready = 0, peak = 0;
    for (let i = 0; i < words.length; i += RADIANCE_CACHE_CELL_BYTES / 4) {
      if (words[i + 1] && words[i + 3] >= 16) {
        ready++;
        peak = Math.max(peak, values[i + 4], values[i + 5], values[i + 6]);
      }
    }
    return {ready, peak};
  } finally { readback.destroy(); }
}

export async function captureRadianceCache() {
  const adapter = await navigator.gpu.requestAdapter();
  requireResult(adapter && adapter.limits.maxStorageBuffersPerShaderStage >= 10, 'WebGPU cache bindings unavailable');
  const device = await adapter.requestDevice(getRecommendedDeviceDescriptor(adapter));
  const errors: string[] = [];
  device.addEventListener('uncapturederror', event => errors.push((event as GPUUncapturedErrorEvent).error.message));
  const tables: GPUBuffer[] = [];
  const createBuffer = device.createBuffer.bind(device);
  device.createBuffer = descriptor => {
    if (descriptor.label !== 'Radiance cache cells') return createBuffer(descriptor);
    const table = createBuffer({...descriptor, usage: descriptor.usage | GPUBufferUsage.COPY_SRC});
    tables.push(table);
    return table;
  };
  const clears: GPUBuffer[] = [];
  let updates = 0;
  const originalEncoder = device.createCommandEncoder.bind(device);
  device.createCommandEncoder = descriptor => {
    const encoder = originalEncoder(descriptor);
    const clear = encoder.clearBuffer.bind(encoder);
    encoder.clearBuffer = (buffer, offset, size) => {
      if (tables.includes(buffer)) clears.push(buffer);
      clear(buffer, offset, size);
    };
    const begin = encoder.beginComputePass.bind(encoder);
    encoder.beginComputePass = options => {
      if (options?.label === 'Radiance cache update') updates++;
      return begin(options);
    };
    return encoder;
  };
  const engine = new Engine({canvas: document.createElement('canvas'), device});
  const {camera, scene, light} = createFurnace(1);
  const preview = new Render(engine, {width: 48, height: 48, bounces: 2, bevel: false, maxTiles: 1, radianceCache: {maxCachedSamples: 64}});
  const final = new Render(engine, {width: 48, height: 48, bounces: 18, maxTiles: 1, radianceCache: {maxCachedSamples: 64}});
  const baseline = new Render(engine, {width: 48, height: 48, bounces: 18, maxTiles: 1, radianceCache: false});
  const draw = async (render: Render, samples: number, offset: number) => {
    await render.converge({samples, sampleSequenceOffset: offset, samplesPerBatch: 16, timeoutMs: 120_000});
    const {data} = await render.readPixels('hdr');
    requireResult(render.samples === samples && data.every(Number.isFinite), 'Incomplete or non-finite HDR capture');
    return data;
  };
  try {
    const info = await engine.init();
    engine.camera = camera; engine.scene = scene; engine.update();
    for (let frame = 0; frame < 64; frame++) await draw(preview, 1, frame);
    const previewTable = tables[0];
    const warm = await readReadyCells(device, previewTable);
    requireResult(tables.length === 1 && warm.ready > 0 && warm.peak > 0, 'Preview did not train a usable cache');
    const settled = mean(await draw(preview, 64, 4096));
    baseline.bounces = 2;
    const shortControl = mean(await draw(baseline, 1024, 8192));
    baseline.bounces = 18;
    const oldClears = clears.length;
    camera.position = [0.02, 1.25, 1.4]; camera.lookAt([0, .7, -1]); engine.update();
    const beforeFinal = updates;
    const warmedFinal = await draw(final, 1024, 1_000_000_000);
    const finalUpdates = updates - beforeFinal;
    requireResult(finalUpdates === 64, 'The cache must update only for the first 64 samples');
    requireResult(tables.length === 1 && clears.length === oldClears, 'Final did not keep the preview cache across a camera edit');
    final.radianceCache = true;
    const beforeDefault = updates;
    await draw(final, 9, 1_000_000_000);
    const defaultUpdates = updates - beforeDefault;
    requireResult(defaultUpdates === 8, 'Boolean true must use the cache only for the first eight samples');
    requireResult(tables.length === 1, 'A different cutoff allocated a separate cache');
    final.radianceCache = {maxCachedSamples: 64};
    const control = await draw(baseline, 1024, 1_000_000_000);
    const independent = await draw(baseline, 1024, 49152);
    const difference = rms(warmedFinal, control), noise = rms(independent, control);
    requireResult(difference <= noise, `1024-spp cache difference ${difference} exceeded baseline noise ${noise}`);
    requireResult(Math.abs(mean(control) - 1) < .015, `The white furnace control should return unit radiance (got ${mean(control)})`);

    const dynamicRange = [];
    for (const intensity of [1e-3, 256, 1e4]) {
      light.intensity = intensity;
      const previousClears = clears.length;
      engine.update();
      const cached = await draw(final, 64, 8192);
      const cells = await readReadyCells(device, previewTable);
      requireResult(cells.ready > 0 && cells.peak > 0, `Furnace at ${intensity} did not learn radiance`);
      requireResult(clears.length === previousClears + 1 && clears.at(-1) === previewTable,
        'An environment edit did not clear the shared cache');
      const controlA = await draw(baseline, 64, 8192);
      const controlB = await draw(baseline, 64, 49152);
      const normalizedMean = mean(cached) / intensity;
      const normalizedControl = mean(controlA) / intensity;
      const meanBias = Math.abs(normalizedMean - normalizedControl);
      // Compare image-wide means against the standard error of the control
      // difference, measured in spatial blocks to account for local correlation.
      const meanNoise = blockMeanNoise(controlA, controlB, 48, 8) / intensity;
      requireResult(meanBias <= meanNoise,
        `Furnace at ${intensity} has mean bias ${meanBias}, above control noise ${meanNoise}`);
      dynamicRange.push({intensity, normalizedMean, normalizedControl, meanBias, meanNoise, ...cells});
    }
    requireResult(settled >= shortControl - .02 && settled <= 1.03,
      `The recursive preview tail returned ${settled}, its short control was ${shortControl}`);

    // The compact furnace preserves transport while concentrating the observations
    // into fewer cells. It makes the recursive tail exercise ready cells densely.
    const compact = createFurnace(1, .125);
    engine.camera = compact.camera; engine.scene = compact.scene; engine.update();
    for (let frame = 0; frame < 128; frame++) await draw(preview, 1, frame);
    const compactMean = mean(await draw(preview, 64, 4096));
    const compactCells = await readReadyCells(device, previewTable);
    requireResult(Math.abs(compactMean - 1) < .03,
      `The densely trained recursive tail returned ${compactMean}, expected unit radiance`);
    requireResult(!errors.length, errors.join('\n'));
    return {
      adapter: info.adapterName, settled, shortControl, compactMean, compactCells, warm, dynamicRange,
      convergence: {difference, noise, mean: mean(warmedFinal), baselineMean: mean(control)},
      sharedBuffer: true, cacheUpdates: finalUpdates, defaultUpdates, clears: clears.length
    };
  } finally {
    preview.dispose(); final.dispose(); baseline.dispose(); engine.dispose(); device.destroy();
  }
}

export async function captureRadianceCacheFallback() {
  const webgl = location.search.includes('webgl');
  let device: GPUDevice | undefined;
  let allocated = 0;
  if (!webgl) {
    const adapter = await navigator.gpu.requestAdapter();
    requireResult(adapter && adapter.limits.maxStorageBuffersPerShaderStage >= 9, 'WebGPU atlas bindings unavailable');
    const descriptor = getRecommendedDeviceDescriptor(adapter);
    device = await adapter.requestDevice({...descriptor, requiredLimits: {...descriptor.requiredLimits, maxStorageBuffersPerShaderStage: 9}});
    const create = device.createBuffer.bind(device);
    device.createBuffer = value => { if (value.label === 'Radiance cache cells') allocated++; return create(value); };
  }
  const backend = webgl ? 'webgl' : 'webgpu';
  const {camera, scene} = createFurnace(1);
  const engine = new Engine({canvas: document.createElement('canvas'), device, backend});
  const render = new Render(engine, {width: 16, height: 16, bounces: 4, radianceCache: false, maxTiles: 1});
  try {
    await engine.init(); engine.camera = camera; engine.scene = scene; engine.update();
    const draw = async (radianceCache: boolean) => {
      render.radianceCache = radianceCache;
      await render.converge({samples: 8, sampleSequenceOffset: 525});
      return new Uint32Array((await render.readPixels('hdr')).data.buffer);
    };
    const off = await draw(false), on = await draw(true);
    requireResult(engine.backend === backend && !allocated && off.every((word, i) => word === on[i]), 'Cache fallback changed the HDR output');
    return {backend, allocated, identicalWords: off.length};
  } finally { render.dispose(); engine.dispose(); device?.destroy(); }
}

Object.assign(window, {captureRadianceCache, captureRadianceCacheFallback});
