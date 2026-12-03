import {getRecommendedDeviceDescriptor} from '../../src/main.js';
import {packGuideField} from '../../src/renderer/pathGuiding/layout.js';
import {guideQuerySource} from '../../src/renderer/pathGuiding/query.wgsl.js';
import fixture from '../fixtures/openpgl/surface.json';
import probes from '../fixtures/openpgl/probes.json';
import {runOpenPGLOverflow, runOpenPGLRecording, runOpenPGLTraining} from './openpglTraining.js';
import * as gates from './pathGuidingBias.js';

async function runOpenPGLQuery() {
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw new Error('WebGPU is unavailable');
  const device = await adapter.requestDevice(getRecommendedDeviceDescriptor(adapter));
  const data = packGuideField(fixture.surface);
  const field = device.createBuffer({size: data.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST});
  device.queue.writeBuffer(field, 0, data);
  const samples = 65536;
  const count = 3 * samples;
  const bytes = count * 8;
  const output = device.createBuffer({size: bytes, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC});
  const readback = device.createBuffer({size: bytes, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ});
  try {
    const code = guideQuerySource(0, 0) + /* wgsl */ `
@group(0) @binding(1) var<storage, read_write> output: array<vec2f>;

@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let positions = array<vec3f, 3>(vec3f(-0.75, 0.0, 0.0), vec3f(0.75, 0.12, -0.08), vec3f(0.0));
  let normals = array<vec3f, 3>(vec3f(0.0, 0.0, 1.0), vec3f(0.0, 0.6, 0.8), vec3f(0.0, 1.0, 0.0));
  var proposal: GuideProposal;
  let group = id.x / ${samples}u;
  let sampleIndex = id.x % ${samples}u;
  guidePrepare(&proposal, positions[group], normals[group]);
  let length = select(f32(${samples - 256}), 256.0, sampleIndex < 256u);
  let i = f32(select(sampleIndex - 256u, sampleIndex, sampleIndex < 256u));
  let z = 1.0 - (i + 0.5) * 2.0 / length;
  let angle = i * 2.399963229728653;
  let radius = sqrt(1.0 - z*z);
  let direction = vec3f(radius * cos(angle), radius * sin(angle), z);
  let draw = guideSample(&proposal, vec2f((f32(sampleIndex) + 0.5) / f32(${samples}),
    f32(reverseBits(sampleIndex) >> 8u) / 16777216.0));
  output[id.x] = vec2f(guidePdf(&proposal, direction), draw.z);
}
`;
    const module = device.createShaderModule({code});
    const messages = (await module.getCompilationInfo()).messages.filter(message => message.type === 'error');
    if (messages.length) throw new Error(messages.map(message => message.message).join('\n'));
    const pipeline = await device.createComputePipelineAsync({layout: 'auto', compute: {module, entryPoint: 'main'}});
    const group = device.createBindGroup({layout: pipeline.getBindGroupLayout(0), entries: [
      {binding: 0, resource: {buffer: field}}, {binding: 1, resource: {buffer: output}}
    ]});
    const encoder = device.createCommandEncoder();
    const pass = encoder.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, group);
    pass.dispatchWorkgroups(count / 64);
    pass.end();
    encoder.copyBufferToBuffer(output, 0, readback, 0, bytes);
    device.queue.submit([encoder.finish()]);
    await readback.mapAsync(GPUMapMode.READ);
    const results = new Float32Array(readback.getMappedRange());
    const rows = probes.map((reference, group) => {
      let relativeL1 = 0;
      let integral = 0;
      const expected = new Float64Array(16);
      const measured = new Float64Array(16);
      for (let i = 0; i < samples; i++) {
        const [pdf, drawZ] = results.subarray(2 * (group * samples + i), 2 * (group * samples + i + 1));
        measured[Math.min(15, Math.max(0, Math.floor((drawZ + 1) * 8)))] += 1 / samples;
        if (i < 256) {
          relativeL1 += Math.abs(pdf - reference[i]);
        } else {
          const z = 1 - (i - 256 + 0.5) * 2 / (samples - 256);
          const mass = pdf * 4 * Math.PI / (samples - 256);
          expected[Math.floor((z + 1) * 8)] += mass;
          integral += mass;
        }
      }
      relativeL1 /= reference.reduce((a, b) => a + b, 0);
      const histogramL1 = expected.reduce((sum, mass, bin) => sum + Math.abs(mass - measured[bin]), 0);
      if (!(Math.abs(integral - 1) <= 0.01 && relativeL1 <= 0.02 && histogramL1 <= 0.02))
        throw new Error(JSON.stringify({group, relativeL1, integral, histogramL1}));
      return {relativeL1, integral, histogramL1};
    });
    readback.unmap();
    return {adapter: (adapter as GPUAdapter & {info?: GPUAdapterInfo}).info, rows};
  } finally {
    device.destroy();
  }
}

Object.assign(window, {...gates, runOpenPGLQuery, runOpenPGLOverflow, runOpenPGLRecording, runOpenPGLTraining});
