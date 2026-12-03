import {
  Camera, Engine, EnvironmentLight, Mesh, OpenPBRMaterial, Render, SphereLight, Texture,
  createPlaneGeometry, createSphereGeometry, getRecommendedDeviceDescriptor
} from '../../src/main.js';
import {openPGLGpuClock} from './openpglTiming.js';
import {WebGLFullQuadPass} from '../../src/renderer/WebGLFullQuadPass.js';
import {WGPURayTraceOutputPass} from '../../src/renderer/WGPURayTraceOutput.js';
import {constants} from '../../src/renderer/webgl.js';
import fixture from '../fixtures/openpgl/surface.json';
import {internalPathGuiding, type PathGuidingOptions} from '../../src/renderer/WGPUPathGuiding.js';
import {
  GUIDE_SAMPLE_BYTES, GUIDE_SAMPLE_HEADER_BYTES, GUIDE_VOLUME_SAMPLE, guideSampleRecord
} from '../../src/renderer/pathGuiding/layout.js';

const SIZE = 64;
const SAMPLES = 512;
const REPEATS = 16;
const LUMA = [0.2126, 0.7152, 0.0722];

function setupScene(engine: Engine, mixed: boolean, medium = false, glossy = false) {
  const camera = new Camera({projection: 'orthographic', left: -0.9, right: 0.9, top: 0.9, bottom: -0.9});
  camera.position = [0, 0, 5];
  camera.lookAt([0, 0, 0]);
  const wall = new Mesh(createPlaneGeometry(1, 1, 'vertical'), new OpenPBRMaterial(mixed ? {
    baseColor: [0.85, 0.71, 0.46], specularWeight: 1, specularRoughness: 0.36
  } : {baseColor: [1, 1, 1], specularWeight: 0, baseDiffuseRoughness: 0}));
  wall.transform[0] = wall.transform[5] = 2.0;
  const width = 64, height = 32;
  const data = new Float32Array(width * height * 4).fill(1);
  if (mixed) for (let i = 0; i < width * height; i++) {
    const hot = i % width >= 9 && i % width < 25 && i / width > 8 && i / width < 17;
    data[i * 4] = hot ? 1.3 : 0.25;
    data[i * 4 + 1] = hot ? 0.8 : 0.30;
    data[i * 4 + 2] = hot ? 0.25 : 0.38;
  }
  const environment = new EnvironmentLight({map: new Texture({width, height, data})});
  const meshes = [wall];
  const lights = [environment] as (EnvironmentLight | SphereLight)[];
  if (mixed) {
    const emitter = new Mesh(createPlaneGeometry(1, 1, 'vertical'), new OpenPBRMaterial({
      emissionColor: [1, 0.41, 0.19], emissionLuminance: 5, baseColor: [0.2, 0.3, 0.4]
    }));
    emitter.transform[0] = -0.45;
    emitter.transform[5] = 0.55;
    emitter.transform[10] = -1;
    emitter.position = [1.65, 0.5, 1.1];
    const blocker = new Mesh(createSphereGeometry(24, 12), new OpenPBRMaterial({
      baseColor: [0.17, 0.35, 0.59], specularRoughness: glossy ? 0.18 : 0.65, baseMetalness: glossy ? 1 : 0
    }));
    blocker.transform[0] = blocker.transform[5] = blocker.transform[10] = 0.34;
    blocker.position = [1.05, -0.35, 0.5];
    meshes.push(emitter, blocker);
    const analytic = new SphereLight({color: [0.19, 0.5, 1], radius: 0.4, intensity: 4});
    analytic.position = [-1.62, 0.35, 1.0];
    lights.push(analytic);
  }
  if (medium) {
    const fog = new Mesh(createSphereGeometry(32, 16), new OpenPBRMaterial({
      transmissionWeight: 1, transmissionDepth: 0.8, transmissionColor: [0.45, 0.59, 0.8],
      transmissionScatter: [0.74, 0.74, 0.74], transmissionScatterAnisotropy: 0.55,
      specularIor: 1.05, specularRoughness: 0.06
    }));
    fog.position = [0, 0, 0.6];
    fog.transform[0] = fog.transform[5] = fog.transform[10] = 0.65;
    meshes.push(fog);
  }
  engine.camera = camera;
  engine.scene = {meshes, lights, background: [0, 0, 0, 1]};
  engine.update();
}

function mean(values: number[]) {
  return values.reduce((sum, x) => sum + x, 0) / values.length;
}

function scorePixels(data: Float32Array) {
  const image = [], region = [];
  for (let y = 0; y < SIZE; y++) for (let x = 0; x < SIZE; x++) {
    const i = 4 * (x + y * SIZE);
    const value = data[i] * LUMA[0] + data[i + 1] * LUMA[1] + data[i + 2] * LUMA[2];
    if (!Number.isFinite(value)) throw new Error('Nonfinite HDR sample');
    image.push(value);
    if (x >= 16 && x < 48 && y >= 16 && y < 48) region.push(value);
  }
  return {image: mean(image), roi: mean(region)};
}

function compare(pairs: number[][], critical: number) {
  const [baseline, guided] = [0, 1].map(index => mean(pairs.map(pair => pair[index])));
  const differences = pairs.map(([a, b]) => b - a);
  const difference = mean(differences);
  const standardError = Math.sqrt(differences.reduce((sum, d) => sum + (d - difference) ** 2, 0) /
    (pairs.length * (pairs.length - 1)));
  const relativeError = difference / baseline;
  const marginalStandardError = Math.sqrt(pairs.reduce((sum, [a, b]) => sum + (a - baseline) ** 2 + (b - guided) ** 2, 0) /
    (pairs.length * (pairs.length - 1)));
  // Paired 95% Student's t interval, with a separate marginal error diagnostic.
  const withinSamplingError = Math.abs(difference) <= critical * standardError;
  return {baseline, guided, difference, relativeError, standardError, marginalStandardError, z: difference / standardError,
    passed: withinSamplingError && Math.abs(relativeError) < 0.005, pairs};
}

// Resolve beauty to f32 for energy measurements. On some GPUs the half-float
// render attachment rounds towards zero, which shifts a unit mean by ~0.0004.
function useFullPrecisionResolve() {
  const wgpu = WGPURayTraceOutputPass.prototype;
  const webgl = WebGLFullQuadPass.prototype;
  const createPass = wgpu.createPass;
  const setOutputParams = webgl.setOutputParams;
  wgpu.createPass = function (encoder, buffers, catcher) {
    createPass.call(this, encoder, {...buffers, wideHdr: true}, catcher);
  };
  webgl.setOutputParams = function (params) {
    // The ray-trace resolve is the only pass that owns these four outputs.
    const rayTraceResolve = params.color?.type === constants.HALF_FLOAT &&
      params.albedo && params.normal && params.shadowCatcher;
    setOutputParams.call(this, rayTraceResolve ? {
      ...params, color: {...params.color, type: constants.FLOAT, minFilter: constants.NEAREST, magFilter: constants.NEAREST}
    } : params);
  };
  return () => {
    wgpu.createPass = createPass;
    webgl.setOutputParams = setOutputParams;
  };
}

export async function runPathGuidingBiasTests(online = false, extended = false, options: PathGuidingOptions = {}, medium = false) {
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw new Error('WebGPU is unavailable');
  const device = await adapter.requestDevice(getRecommendedDeviceDescriptor(adapter));
  const repeats = extended ? 64 : REPEATS;
  const critical = extended ? 1.99834054 : 2.13144955;
  const restoreResolve = useFullPrecisionResolve();
  const errors: string[] = [];
  device.addEventListener('uncapturederror', event => errors.push((event as GPUUncapturedErrorEvent).error.message));
  try {
    const results = [];
    const scenarios = medium ? [[true, 6, 4]] as const : [[false, 2, 1], [true, 2, 1], [true, 6, 4]] as const;
    for (const [mixed, bounces, directLightCandidates] of scenarios) {
      const tests = [false, true].map(guided => {
        const engine = new Engine({canvas: document.createElement('canvas'), device});
        if (medium) internalPathGuiding.set(engine, {...options, volume: guided});
        else if (guided) internalPathGuiding.set(engine, online ? options : {...options, fixedField: fixture.surface});
        setupScene(engine, mixed, medium);
        const render = new Render(engine, {width: SIZE, height: SIZE, bounces, directLightCandidates,
          bevel: false, samplingPattern: 'random', clamping: 0, maxTiles: 1});
        return {engine, render};
      });
      try {
        const image = [], roi = [];
        let fingerprints: (string | undefined)[] = [];
        for (let index = 0; index < repeats; index++) {
          const pair = [];
          for (const {engine, render} of tests) {
            const result = await render.converge({samples: SAMPLES, sampleSequenceOffset: 32768 * (index + 1),
              samplesPerBatch: 32, timeoutMs: 180_000});
            if (result.samples !== SAMPLES) throw new Error('Incomplete path guiding capture');
            if (engine.lastError) throw engine.lastError;
            pair.push(scorePixels((await render.readPixels('hdr')).data));
          }
          image.push(pair.map(score => score.image));
          roi.push(pair.map(score => score.roi));
          if (index === 0) {
            fingerprints = tests.map(({engine}) => engine.getDiagnostics()?.shaderCompilation?.modules[0]?.sourceFingerprint);
            if (!fingerprints[0] || !fingerprints[1] || fingerprints[0] === fingerprints[1]) {
              throw new Error('Fixed path guiding shader was not selected: ' + JSON.stringify(fingerprints));
            }
          }
        }
        const full = compare(image, critical);
        results.push({scene: medium ? 'scattering material' : mixed ? 'mixed' : 'white furnace', bounces, directLightCandidates, fingerprints,
          image: full, roi: compare(roi, critical), expectedUnitMean: mixed ? undefined : Math.abs(full.guided - 1) < 0.005});
      } finally {
        for (const {engine, render} of tests) { render.dispose(); engine.dispose(); }
      }
    }
    if (errors.length) throw new Error(errors.join('\n'));
    return {online, samples: SAMPLES, repeats, critical, results};
  } finally { restoreResolve(); device.destroy(); }
}

export async function runPathGuidingWhiteFurnace(backend: 'webgpu' | 'webgl', mode: 'off' | 'fixed' | 'online' = 'off', options: PathGuidingOptions = {}) {
  const restoreResolve = useFullPrecisionResolve();
  const engine = new Engine({canvas: document.createElement('canvas'), backend, pathGuiding: mode === 'online'});
  if (mode === 'online') internalPathGuiding.set(engine, options);
  if (mode === 'fixed') internalPathGuiding.set(engine, {...options, fixedField: fixture.surface});
  const render = new Render(engine, {width: SIZE, height: SIZE, bounces: 2, bevel: false,
    samplingPattern: 'random', clamping: 0, maxTiles: 1});
  try {
    setupScene(engine, false);
    const estimates: number[] = [];
    for (let index = 0; index < REPEATS; index++) {
      const result = await render.converge({samples: SAMPLES, sampleSequenceOffset: 32768 * (index + 1),
        samplesPerBatch: 32, timeoutMs: 180_000});
      if (result.samples !== SAMPLES || engine.backend !== backend) throw new Error('Incomplete furnace capture');
      if (engine.lastError) throw engine.lastError;
      estimates.push(scorePixels((await render.readPixels('hdr')).data).image);
    }
    const average = mean(estimates);
    const standardError = Math.sqrt(estimates.reduce((sum, x) => sum + (x - average) ** 2, 0) /
      (estimates.length * (estimates.length - 1)));
    const margin95 = 2.131 * standardError;
    return {backend, mode, format: 'rgba32float', samples: SAMPLES, repeats: REPEATS, mean: average, standardError,
      margin95, passed: Math.abs(average - 1) <= margin95, estimates};
  } finally { render.dispose(); engine.dispose(); restoreResolve(); }
}

export async function runPathGuidingWebGLFallback() {
  const images: Float32Array[] = [];
  const shaders: string[][] = [];
  const source = WebGL2RenderingContext.prototype.shaderSource;
  let current: string[] = [];
  WebGL2RenderingContext.prototype.shaderSource = function (shader, code) {
    current.push(code);
    source.call(this, shader, code);
  };
  try {
    for (const enabled of [false, false, true]) {
      current = [];
      const engine = new Engine({canvas: document.createElement('canvas'), backend: 'webgl', pathGuiding: enabled});
      setupScene(engine, true);
      const render = new Render(engine, {width: SIZE, height: SIZE, bounces: 2, bevel: false,
        samplingPattern: 'sobol', maxTiles: 1});
      try {
        await render.converge({samples: 16, sampleSequenceOffset: 237});
        if (engine.backend !== 'webgl' || engine.device || engine.lastError) throw new Error('WebGL fallback was not exercised');
        images.push((await render.readPixels('hdr')).data);
        shaders.push(current.sort());
      } finally { render.dispose(); engine.dispose(); }
    }
  } finally { WebGL2RenderingContext.prototype.shaderSource = source; }
  const difference = (a: Float32Array, b: Float32Array) => a.reduce((sum, value, index) =>
    sum + (value - b[index]) ** 2, 0) / a.length;
  const referenceMse = difference(images[0], images[1]);
  const guidedMse = Math.min(difference(images[0], images[2]), difference(images[1], images[2]));
  if (JSON.stringify(shaders[1]) !== JSON.stringify(shaders[2]) || !Number.isFinite(guidedMse) ||
      guidedMse > 2 * referenceMse) {
    throw new Error(`WebGL output changed with guiding requested (baseline repeat MSE ${referenceMse}, requested MSE ${guidedMse})`);
  }
  return {sameShaderSources: true, referenceMse, guidedMse, samples: 16};
}

export async function runPathGuidingStorageLimitTest() {
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw new Error('WebGPU is unavailable');
  const descriptor = getRecommendedDeviceDescriptor(adapter);
  const device = await adapter.requestDevice({...descriptor, requiredLimits: {
    ...descriptor.requiredLimits, maxStorageBuffersPerShaderStage: 9
  }});
  const fingerprints: (string | undefined)[] = [];
  const images: Float32Array[] = [];
  try {
    for (const requested of [false, true]) {
      const engine = new Engine({canvas: document.createElement('canvas'), device});
      if (requested) internalPathGuiding.set(engine, {fixedField: fixture.surface});
      setupScene(engine, false);
      const render = new Render(engine, {width: SIZE, height: SIZE, bounces: 2, bevel: false,
        samplingPattern: 'sobol', maxTiles: 1});
      try {
        await render.converge({samples: 16, sampleSequenceOffset: 372});
        images.push((await render.readPixels('hdr')).data);
        fingerprints.push(engine.getDiagnostics()?.shaderCompilation?.modules[0]?.sourceFingerprint);
        if (engine.lastError) throw engine.lastError;
      } finally { render.dispose(); engine.dispose(); }
    }
    if (!fingerprints[0] || fingerprints[0] !== fingerprints[1] ||
        !images[0].every((value, i) => Object.is(value, images[1][i]))) {
      throw new Error('The storage-limited device did not fall back to the baseline trace variant');
    }
    return {storageBufferLimit: device.limits.maxStorageBuffersPerShaderStage, bitwiseEqual: true, samples: 16};
  } finally { device.destroy(); }
}

export async function runOpenPGLOnlineSmoke(trainingSamples = 0) {
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw new Error('WebGPU is unavailable');
  const device = await adapter.requestDevice(getRecommendedDeviceDescriptor(adapter));
  const engine = new Engine({canvas: document.createElement('canvas'), device});
  const staged: GPUBuffer[] = [];
  const errors: string[] = [];
  device.addEventListener('uncapturederror', event => errors.push((event as GPUUncapturedErrorEvent).error.message));
  const draws = {training: 0, frozen: 0};
  const setPipeline = GPUComputePassEncoder.prototype.setPipeline;
  GPUComputePassEncoder.prototype.setPipeline = function (pipeline) {
    if (pipeline.label === 'Ray Trace') draws.training++;
    if (pipeline.label === 'Ray Trace Frozen Guide') draws.frozen++;
    return setPipeline.call(this, pipeline);
  };
  internalPathGuiding.set(engine, {
    capacity: 8192, trainingSamples,
    captureBatch(encoder, source, offset) {
      const target = device.createBuffer({size: 16, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ});
      encoder.copyBufferToBuffer(source, offset, target, 0, 16);
      staged.push(target);
    }
  });
  const render = new Render(engine, {width: 32, height: 32, bounces: 3, bevel: false,
    samplingPattern: 'random', clamping: 0, maxTiles: 1});
  const frames: {count: number; dropped: number}[] = [];
  const draw = async (samples: number, sampleSequenceOffset: number) => {
    const result = await render.converge({samples, sampleSequenceOffset, samplesPerBatch: 4, timeoutMs: 30000});
    if (engine.lastError) throw engine.lastError;
    if (result.samples !== samples) throw new Error('Online smoke capture incomplete');
    const hdr = (await render.readPixels('hdr')).data;
    if (!hdr.every(Number.isFinite)) throw new Error('Nonfinite online HDR');
    for (const target of staged.splice(0)) {
      await target.mapAsync(GPUMapMode.READ);
      const data = new Uint32Array(target.getMappedRange());
      frames.push({count: data[0], dropped: data[2]});
      target.unmap();
      target.destroy();
    }
  };
  try {
    setupScene(engine, true);
    await draw(4, 6144);
    if (frames.length !== 2) throw new Error('Expected publications at pass 1 and pass 3: ' + JSON.stringify(frames));
    await draw(4, 8192);
    if (Number(frames.length) !== 3) throw new Error('Guide should survive an accumulation reset');
    if (trainingSamples > 0) {
      const frozenDraws = draws.frozen;
      if (frozenDraws !== 2) throw new Error('Expected two sample-only dispatches: ' + JSON.stringify(draws));
      await draw(3, 9216);
      if (draws.frozen !== frozenDraws + 3 || Number(frames.length) !== 3)
        throw new Error('Accumulation reset changed the frozen guide: ' + JSON.stringify({draws, frames}));
    }
    setupScene(engine, false);
    await draw(3, 10240);
    if (Number(frames.length) !== 5) throw new Error('Scene change did not restart training');
    if (frames.some(frame => frame.count === 0 || frame.dropped > 0) || errors.length) {
      throw new Error(JSON.stringify({frames, errors}));
    }
    if (trainingSamples > 0 && (draws.training !== 9 || draws.frozen !== 5)) {
      throw new Error('Scene edit did not restore the recording pipeline: ' + JSON.stringify(draws));
    }
    return {frames, draws};
  } finally {
    GPUComputePassEncoder.prototype.setPipeline = setPipeline;
    for (const target of staged) target.destroy();
    render.dispose();
    engine.dispose();
    device.destroy();
  }
}

export async function runOpenPGLExtensions() {
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw new Error('WebGPU is unavailable');
  const device = await adapter.requestDevice(getRecommendedDeviceDescriptor(adapter));
  const errors: string[] = [];
  device.addEventListener('uncapturederror', event => errors.push((event as GPUUncapturedErrorEvent).error.message));
  const clock = openPGLGpuClock(device);
  const capacity = 16384;
  const captureMaximum = 4;
  async function capture(options: Partial<PathGuidingOptions>, medium: boolean, samples = 16) {
    const engine = new Engine({canvas: document.createElement('canvas'), device});
    const captures: GPUBuffer[] = [];
    internalPathGuiding.set(engine, {
      capacity, glossy: false, volume: false, ...options,
      captureBatch(encoder, source, offset, bytes) {
        if (captures.length >= captureMaximum) return;
        const target = device.createBuffer({size: bytes, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ});
        encoder.copyBufferToBuffer(source, offset, target, 0, bytes);
        captures.push(target);
      }
    });
    setupScene(engine, true, medium, true);
    const render = new Render(engine, {width: SIZE, height: SIZE, bounces: 6, maxTiles: 1,
      directLightCandidates: 4, bevel: false, clamping: 0, samplingPattern: 'random'});
    try {
      // Warm compilation. Recommit the scene to start each capture with an empty field.
      const warm = await render.converge({samples: 1, sampleSequenceOffset: 4096, timeoutMs: 30000});
      if (engine.lastError) throw engine.lastError;
      if (warm.samples !== 1) throw new Error('Warm capture failed');
      for (const buffer of captures.splice(0)) buffer.destroy();
      setupScene(engine, true, medium, true);
      const started = performance.now();
      clock.start();
      const result = await render.converge({samples, sampleSequenceOffset: 8192, samplesPerBatch: 8, timeoutMs: 30000});
      await device.queue.onSubmittedWorkDone();
      const elapsedMs = performance.now() - started;
      const timing = await clock.finish();
      if (engine.lastError) throw engine.lastError;
      if (result.samples !== samples) throw new Error('Extension capture incomplete');
      const raw = (await render.readPixels('hdr')).data;
      const image = scorePixels(raw);
      let volumeSamples = 0;
      for (const buffer of captures) {
        await buffer.mapAsync(GPUMapMode.READ);
        const data = new Uint32Array(buffer.getMappedRange());
        const poolBytes = GUIDE_SAMPLE_HEADER_BYTES + capacity * GUIDE_SAMPLE_BYTES;
        const overflowed = buffer.size > poolBytes && data[0] > capacity;
        const length = overflowed ? (data[3] <= capacity ? data[3] : 0) : Math.min(data[0], capacity);
        const start = (GUIDE_SAMPLE_HEADER_BYTES + guideSampleRecord.offsets.flags +
          (overflowed ? capacity * GUIDE_SAMPLE_BYTES : 0)) / 4;
        for (let i = 0; i < length; i++) {
          if (data[start + i * (GUIDE_SAMPLE_BYTES / 4)] & GUIDE_VOLUME_SAMPLE) volumeSamples++;
        }
        buffer.unmap();
      }
      return {samples, image, elapsedMs, volumeSamples, raw, ...timing};
    } finally {
      for (const buffer of captures) buffer.destroy();
      render.dispose();
      engine.dispose();
    }
  }
  try {
    const expected = await capture({}, false, 64);
    const expectedMedium = await capture({}, true, 64);
    const score = (image: Float32Array, reference: Float32Array) => {
      let sum = 0;
      for (let i = 0; i < image.length; i++) if (i % 4 !== 3) sum += (image[i] - reference[i]) ** 2;
      return Math.sqrt(sum / (image.length * 0.75));
    };
    const controls = [await capture({}, false), await capture({}, true)];
    const options = {
      glossy: {glossy: true},
      roughness: {glossy: true, roughnessThreshold: 0.3},
      volume: {volume: true},
      guidedRR: {guidedRR: true},
      incomingRadianceRIS: {incomingRadianceRIS: true},
      adaptiveAlpha: {adaptiveAlpha: true}
    };
    const rows = [];
    for (const [mode, settings] of Object.entries(options)) {
      const medium = mode === 'volume';
      const baseline = controls[Number(medium)];
      const reference = medium ? expectedMedium : expected;
      const candidate = await capture(settings, medium);
      if (medium && !(candidate.volumeSamples > 0 && baseline.volumeSamples === 0)) {
        throw new Error('Volume guiding was not exercised: ' + JSON.stringify({
          guided: candidate.volumeSamples, control: baseline.volumeSamples
        }));
      }
      const {raw, ...summary} = candidate;
      const budgetSamples = Math.max(1, Math.round(baseline.samples * baseline.gpuMs / candidate.gpuMs));
      const budget = budgetSamples === candidate.samples ? candidate : await capture(settings, medium, budgetSamples);
      rows.push({mode, ...summary, baselineMs: baseline.elapsedMs, baselineGpuMs: baseline.gpuMs,
        baselineRmse: score(baseline.raw, reference.raw), candidateRmse: score(raw, reference.raw),
        equalTime: {samples: budget.samples, gpuMs: budget.gpuMs, rmse: score(budget.raw, reference.raw),
          ratio: budget.gpuMs / baseline.gpuMs}});
    }
    if (errors.length) throw new Error(errors.join('\n'));
    return rows;
  } finally { clock.dispose(); device.destroy(); }
}

export async function runOpenPGLPublicToggle() {
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw new Error('WebGPU is unavailable');
  const device = await adapter.requestDevice(getRecommendedDeviceDescriptor(adapter));
  const engine = new Engine({canvas: document.createElement('canvas'), device});
  const render = new Render(engine, {width: 24, height: 24, bounces: 4,
    bevel: false, clamping: 0, samplingPattern: 'sobol', maxTiles: 1});
  try {
    setupScene(engine, true);
    const fingerprints: string[] = [];
    const images: Uint32Array[] = [];
    for (const options of [false, {capacity: 8192, volume: false}, false] as const) {
      engine.pathGuiding = options;
      const result = await render.converge({samples: 4, sampleSequenceOffset: 231, timeoutMs: 30000});
      const fp = engine.getDiagnostics()?.shaderCompilation?.modules[0]?.sourceFingerprint;
      if (result.samples !== 4 || !fp || engine.lastError) throw engine.lastError ?? new Error('Path guiding toggle failed');
      fingerprints.push(fp);
      const {data} = await render.readPixels('hdr');
      images.push(new Uint32Array(data.buffer, data.byteOffset, data.length));
    }
    if (fingerprints[0] === fingerprints[1] || fingerprints[0] !== fingerprints[2] ||
        images[0].some((value, i) => value !== images[2][i])) {
      throw new Error('Path guiding did not switch back to the baseline');
    }
    return {fingerprints, disabledImagesBitwiseEqual: true};
  } finally {
    render.dispose();
    engine.dispose();
    device.destroy();
  }
}

export async function runOpenPGLVariantFallbacks() {
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw new Error('WebGPU is unavailable');
  const device = await adapter.requestDevice(getRecommendedDeviceDescriptor(adapter));
  const beginComputePass = GPUCommandEncoder.prototype.beginComputePass;
  let photonPasses = 0;
  GPUCommandEncoder.prototype.beginComputePass = function (descriptor) {
    if (descriptor?.label === 'Photon grid' || descriptor?.label === 'Photon count') photonPasses++;
    return beginComputePass.call(this, descriptor);
  };
  try {
    const variants = [];
    for (const mode of ['spectral', 'photonMapping'] as const) {
      const fingerprints: string[] = [];
      const images: Float32Array[] = [];
      let batches = 0;
      const errors: string[] = [];
      const onError: EventListener = event => { errors.push((event as GPUUncapturedErrorEvent).error.message); };
      device.addEventListener('uncapturederror', onError);
      try {
        for (const requested of [false, true]) {
          const engine = new Engine({canvas: document.createElement('canvas'), device});
          if (requested) internalPathGuiding.set(engine, {capacity: 8192, captureBatch() { batches++; }});
          setupScene(engine, true);
          const glass = new Mesh(createSphereGeometry(16, 8), new OpenPBRMaterial({
            transmissionWeight: 1, specularIor: 1.5, specularRoughness: 0,
            transmissionDispersionScale: mode === 'spectral' ? 1 : 0
          }));
          glass.position = [0, 0, 0.55];
          glass.transform[0] = glass.transform[5] = glass.transform[10] = 0.4;
          const scene = engine.scene!;
          engine.scene = {...scene, meshes: [...scene.meshes, glass]};
          engine.update();
          const render = new Render(engine, {width: 24, height: 24, bounces: 4, bevel: false,
            clamping: 0, samplingPattern: 'sobol', maxTiles: 1,
            caustics: mode === 'photonMapping' ? {photonMapping: {photonsPerSample: 2048}} : {}});
          try {
            await render.converge({samples: 8, sampleSequenceOffset: 16384, timeoutMs: 30000});
            const diagnostics = engine.getDiagnostics()?.shaderCompilation;
            const source = diagnostics?.modules[0]?.sourceFingerprint;
            if (engine.lastError || !source) throw engine.lastError ?? new Error('Missing trace fingerprint');
            fingerprints.push(source);
            images.push((await render.readPixels('hdr')).data);
          } finally { render.dispose(); engine.dispose(); }
        }
      } finally { device.removeEventListener('uncapturederror', onError); }
      const equal = images[0].every((value, i) => Number.isFinite(value) && Object.is(value, images[1][i]));
      if (batches !== 0 || fingerprints[0] !== fingerprints[1] || !equal || errors.length ||
          (mode === 'photonMapping' && photonPasses === 0)) {
        throw new Error(JSON.stringify({mode, batches, fingerprints, equal, errors, photonPasses}));
      }
      variants.push({mode, batches, bitwiseEqual: equal, fingerprint: fingerprints[0], photonPasses});
    }
    return variants;
  } finally {
    GPUCommandEncoder.prototype.beginComputePass = beginComputePass;
    device.destroy();
  }
}
