import wgsl from '../../src/renderer/wgsl/chunks/envMap.wgsl.js';
import { envMapDistribution } from '../../src/renderer/envMapDistribution.js';

// Exact poles, their nearest useful f32 neighbours, and both sides of the seam.
const cases = new Float32Array([
  .5, 0, 0, .5, .5, 1, 1 - 2 ** -24, .5,
  .5, 2 ** -24, 2 ** -24, .5, .5, 1 - 2 ** -24, 1 - 2 ** -24, .5,
  0, .5, .5, 0, 1, .5, .5, 1 - 2 ** -24, .5, .5, .5, .5
]);
const count = cases.length / 4;

async function webgpu(distribution: Float32Array, width: number, height: number) {
  const adapter = await navigator.gpu?.requestAdapter();
  if (!adapter) throw new Error('WebGPU is required');
  const device = await adapter.requestDevice();
  const texture = (w: number, h: number) => device.createTexture({size: [w, h], format: 'rg32float', usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING});
  const map = texture(width - 2, height - 1), cdf = texture(width, height);
  device.queue.writeTexture({texture: cdf}, distribution, {bytesPerRow: width * 8}, [width, height]);
  const input = device.createBuffer({size: cases.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST});
  device.queue.writeBuffer(input, 0, cases);
  const output = device.createBuffer({size: cases.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC});
  const readback = device.createBuffer({size: cases.byteLength, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST});
  try {
    const module = device.createShaderModule({code: `
const PI=3.141592653589793; const TWOPI=6.283185307179586; const INVPI=0.3183098861837907; const INVPI2=0.10132118364233778;
struct Rotation { environmentRotation: mat3x3f }
const rtUniform=Rotation(mat3x3f(vec3f(1,0,0),vec3f(0,1,0),vec3f(0,0,1)));
@group(0) @binding(0) var envMap:texture_2d<f32>;
@group(0) @binding(1) var envMapDistribution:texture_2d<f32>;
@group(0) @binding(2) var<storage,read> cases:array<vec4f>;
@group(0) @binding(3) var<storage,read_write> result:array<vec4f>;
${wgsl}
@compute @workgroup_size(1) fn main(@builtin(global_invocation_id) id:vec3u) {
  let c=cases[id.x]; var uv:vec2f; var pdf:f32;
  let direction=sampleEnvmap(c.zw,&uv,&pdf);
  result[id.x]=vec4f(envMapPdf(c.xy),pdf,envMapPdf(uv),length(direction));
}`});
    const pipeline = await device.createComputePipelineAsync({layout: 'auto', compute: {module, entryPoint: 'main'}});
    const group = device.createBindGroup({layout: pipeline.getBindGroupLayout(0), entries: [
      {binding: 0, resource: map.createView()}, {binding: 1, resource: cdf.createView()},
      {binding: 2, resource: {buffer: input}}, {binding: 3, resource: {buffer: output}}
    ]});
    const encoder = device.createCommandEncoder(), pass = encoder.beginComputePass();
    pass.setPipeline(pipeline); pass.setBindGroup(0, group); pass.dispatchWorkgroups(count); pass.end();
    encoder.copyBufferToBuffer(output, 0, readback, 0, cases.byteLength); device.queue.submit([encoder.finish()]);
    await readback.mapAsync(GPUMapMode.READ);
    return new Float32Array(readback.getMappedRange().slice(0));
  } finally { device.destroy(); }
}

export async function runEnvironmentPdfChecks(backend: 'webgpu') {
  const results = [];
  for (const [width, height] of [[1, 1], [4, 8]]) {
    const distribution = envMapDistribution({width, height, data: new Float32Array(width * height * 3).fill(1)});
    const data = distribution.data as Float32Array;
    const actual = await webgpu(data, distribution.width, distribution.height);
    const rowWeights = Array.from({length: height}, (_, y) => Math.sin(Math.PI * (y + .5) / height));
    const equatorPdf = rowWeights[Math.floor(height / 2)] * height / rowWeights.reduce((a, b) => a + b) / (2 * Math.PI * Math.PI);
    for (let i = 0; i < count; i++) {
      const [evaluated, sampled, reevaluated, length] = actual.slice(i * 4, i * 4 + 4);
      if (![evaluated, sampled, reevaluated].every(v => Number.isFinite(v) && v >= 0)) throw new Error(`Invalid PDF in case ${i}: ${actual.slice(i * 4, i * 4 + 4)}`);
      if (Math.abs(sampled - reevaluated) > Math.max(1, sampled) * 1e-4 || Math.abs(length - 1) > 1e-5) throw new Error(`Sampling/evaluation mismatch in case ${i}`);
      if (i < 2 && evaluated !== 0) throw new Error(`Nonzero pole PDF in case ${i}`);
      if (i >= 4 && Math.abs(evaluated - equatorPdf) > 1e-6) throw new Error(`Incorrect equator/seam PDF in case ${i}`);
    }
    results.push({width, height, cases: count, values: Array.from(actual)});
  }
  return {passed: true, backend, results};
}

if (document.querySelector('#summary')) {
  const backend = 'webgpu';
  runEnvironmentPdfChecks(backend).then(result => {
    document.querySelector('#summary')!.textContent = JSON.stringify(result);
  }).catch(error => { document.querySelector('#summary')!.textContent = String(error.stack ?? error); });
}
