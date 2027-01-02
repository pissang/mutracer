import {Camera, createPlaneGeometry, DirectionalLight, Engine, Mesh, OpenPBRMaterial, Render, SphereLight, SpotLight} from '../../src/main.js';
import {LightHitTree} from '../../src/renderer/lightHitTree.js';
import {AUTO_LIGHT_TREE_MIN_COUNT, TREE_TEXELS} from '../../src/renderer/lightConstants.js';
import {prepareSceneLightSampling} from '../../src/renderer/sceneAssembly.js';
import {lightTreeWgsl} from '../../src/renderer/wgsl/chunks/lightTree.wgsl.js';
import type {AnalyticLightState} from '../../src/renderer/analyticLightState.js';

const samples = 65536;

// Exercise the actual shader with evenly spaced variates. Compare every
// sampled density with an independent traversal forced to the same leaf.
export async function measureTree(device: GPUDevice, lights: AnalyticLightState[], point: number[]) {
  const scene = prepareSceneLightSampling(lights, [], 0, 4096, undefined, undefined, undefined, true, new LightHitTree('tree'));
  const {lightData, choiceOffset} = scene;
  const rank = new Int32Array(lights.length);
  for (let i = 0; i < 2 * lights.length - 1; i++) {
    const link = lightData[i * TREE_TEXELS * 4 + 5];
    if (link < 0) rank[-link - 1] = i;
  }
  const module = device.createShaderModule({code: /* wgsl */ `
    struct LightChoice { probability: f32, aliasIndex: i32, sourceType: i32, sourceIndex: i32 }
    @group(0) @binding(0) var<storage, read> data: array<vec4f>;
    @group(0) @binding(1) var<storage, read> ordinal: array<i32>;
    @group(0) @binding(2) var<storage, read_write> output: array<vec4f>;
    fn loadLightSamplingTexel(i: i32) -> vec4f { return data[i]; }
    ${lightTreeWgsl}
    @compute @workgroup_size(64)
    fn main(@builtin(global_invocation_id) id: vec3u) {
      let point = vec3f(${point.join(',')});
      let header = data[${choiceOffset - 1}];
      let pick = traverseLightTree(point, (f32(id.x) + 0.5) / ${samples}.0, -1, header);
      let replay = traverseLightTree(point, 0.0, ordinal[pick.sourceIndex], header);
      output[id.x] = vec4f(f32(pick.sourceIndex), pick.probability, f32(replay.sourceIndex), replay.probability);
    }`});
  const pipeline = await device.createComputePipelineAsync({layout: 'auto', compute: {module, entryPoint: 'main'}});
  function upload(values: Float32Array<ArrayBuffer> | Int32Array<ArrayBuffer>) {
    const buffer = device.createBuffer({size: values.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST});
    device.queue.writeBuffer(buffer, 0, values);
    return buffer;
  }
  const size = samples * 16;
  const out = device.createBuffer({size, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC});
  const read = device.createBuffer({size, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ});
  const buffers = [upload(lightData as Float32Array<ArrayBuffer>), upload(rank), out];
  try {
    const encoder = device.createCommandEncoder();
    const pass = encoder.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, device.createBindGroup({layout: pipeline.getBindGroupLayout(0),
      entries: buffers.map((buffer, binding) => ({binding, resource: {buffer}}))}));
    pass.dispatchWorkgroups(samples / 64);
    pass.end();
    encoder.copyBufferToBuffer(out, 0, read, 0, size);
    device.queue.submit([encoder.finish()]);
    await read.mapAsync(GPUMapMode.READ);
    const values = new Float32Array(read.getMappedRange());
    const frequency = lights.map(() => 0), pmf = lights.map(() => 0);
    for (let i = 0; i < values.length; i += 4) {
      const id = values[i];
      if (id !== values[i + 2] || values[i + 1] !== values[i + 3] || !(values[i + 1] > 0)) throw Error('MIS replay mismatch');
      frequency[id] += 1 / samples;
      pmf[id] = values[i + 1];
    }
    for (let i = 0; i < lights.length; i++) {
      if (Math.abs(frequency[i] - pmf[i]) > 2 / samples) throw Error('Tree frequency differs from PDF');
    }
    return {frequency, pmf, baseline: scene.analyticPmfs};
  } finally {
    read.destroy();
    for (const buffer of buffers) buffer.destroy();
  }
}

// Keep the scene layout fixed. Only power changes so stale
// cached pipelines cannot pass by relying on a different light count or type.
async function checkAutomaticSelection() {
  const n = AUTO_LIGHT_TREE_MIN_COUNT;
  const sequence = [n - 1, n, n + 1, n - 1, n];
  async function capture(mode?: 'alias' | 'tree') {
    const engine = new Engine({backend: 'webgpu', lightSampling: mode});
    try {
      await engine.init();
      const lights = Array.from({length: n + 1}, (_, i) => {
        const light = new SphereLight({radius: 0});
        light.position = [Math.cos(i), Math.sin(i), .2 + i / n];
        return light;
      });
      const camera = new Camera({projection: 'orthographic'});
      camera.position = [0, 0, 3];
      camera.lookAt([0, 0, 0]);
      engine.camera = camera;
      engine.scene = {meshes: [new Mesh(createPlaneGeometry(1, 1, 'vertical'), new OpenPBRMaterial())], lights};
      const render = new Render(engine, {width: 32, height: 32, bounces: 2, directLightCandidates: 4});
      const frames = new Map<number, Float32Array>();
      try {
        for (const count of sequence) {
          const expected = count >= n ? 'tree' : 'alias';
          if (mode && (mode !== expected || frames.has(count))) continue;
          lights.forEach((light, i) => light.intensity = i < count ? 1 : 0);
          engine.update();
          await render.converge({samples: 4, sampleSequenceOffset: 170});
          const frame = await render.readPixels('hdr');
          if (engine.getDiagnostics()?.lightSampling?.strategy !== expected) throw Error('Wrong light strategy');
          if (!frame.data.some((v, i) => i % 4 !== 3 && v > 0)) throw Error('Black light test');
          const previous = frames.get(count);
          if (previous && frame.data.some((v, i) => v !== previous[i])) throw Error('Stale variant after switching');
          frames.set(count, frame.data);
        }
        return frames;
      } finally { render.dispose(); }
    } finally { engine.dispose(); }
  }
  const auto = await capture();
  for (const mode of ['alias', 'tree'] as const) {
    for (const [count, reference] of await capture(mode)) {
      const frame = auto.get(count)!;
      if (reference.some((v, i) => !Number.isFinite(v) || v !== frame[i])) throw Error('Unexpected HDR at ' + count);
    }
  }
  return sequence;
}

export async function runLightTreeChecks() {
  const adapter = await navigator.gpu?.requestAdapter();
  if (!adapter) throw Error('WebGPU required');
  const device = await adapter.requestDevice();
  try {
    const local = new SphereLight({radius: 0, intensity: 100});
    const sun = new DirectionalLight();
    const dark = new SphereLight({radius: 0, intensity: 0});
    const lights = [local, dark, sun];
    const near = await measureTree(device, lights, [0, 0, 1]);
    const far = await measureTree(device, lights, [0, 0, 100]);
    if (near.pmf[2] > .02 || far.pmf[2] < .98 || near.frequency[1] || far.frequency[1]) throw Error('Bad distant mass');
    const spot = new SpotLight({innerAngle: 10, outerAngle: 20, radius: 0});
    const front = await measureTree(device, [spot, sun], [0, 0, -1]);
    const back = await measureTree(device, [spot, sun], [0, 0, 1]);
    if (!(front.pmf[0] > back.pmf[0] * 10)) throw Error('Spot beam ignored');
    return {near, far, front, back, automatic: await checkAutomaticSelection()};
  } finally { device.destroy(); }
}

const summary = document.querySelector('#summary');
if (summary) runLightTreeChecks().then(value => summary.textContent = JSON.stringify(value))
  .catch(error => summary.textContent = String(error.stack ?? error));
