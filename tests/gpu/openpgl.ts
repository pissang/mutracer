import {getRecommendedDeviceDescriptor} from '../../src/main.js';
import {packGuideField} from '../../src/renderer/pathGuiding/layout.js';
import {guideQuerySource} from '../../src/renderer/pathGuiding/query.wgsl.js';
import fixture from '../fixtures/openpgl/surface.json';
import probes from '../fixtures/openpgl/probes.json';
import {runOpenPGLFluence, runOpenPGLLargeLeaf, runOpenPGLOverflow, runOpenPGLRecording, runOpenPGLTraining} from './openpglTraining.js';
import * as gates from './pathGuidingBias.js';

const queryPositions = [[-0.75, 0, 0], [0.75, 0.12, -0.08], [0, 0, 0]];
const queryNormals = [[0, 0, 1], [0, 0.6, 0.8], [0, 1, 0]];
const probeCount = 256;
const normalization = (k: number) => k < 0.001 ? 1 / (4 * Math.PI) : k / (-2 * Math.PI * Math.expm1(-2 * k));

function truncatedReference(group: number, cutoff: number) {
  const position = queryPositions[group], normal = queryNormals[group];
  const {nodes, regions} = fixture.surface;
  let node = nodes[0];
  while (node.region === undefined) {
    node = nodes[node.left! + Number(position[node.axis!] >= node.split!)];
  }
  const region = regions[node.region];
  const cosineKappa = 2.18853;
  const products = region.components.map(component => {
    const shifted = component.direction.map((value, i) => value * component.distance + region.pivot[i] - position[i]);
    const length = Math.hypot(...shifted);
    const mean = component.distance > 0 && length > 1.1920929e-7 ? shifted.map(value => value / length) : component.direction;
    const natural = mean.map((value, i) => value * component.kappa + normal[i] * cosineKappa);
    const kappa = Math.hypot(...natural);
    const direction = kappa < 0.001 ? mean : natural.map(value => value / kappa);
    const scale = normalization(kappa);
    const mass = component.weight * normalization(component.kappa) * normalization(cosineKappa) *
      Math.exp(kappa - component.kappa - cosineKappa) / scale;
    return {direction, kappa, mass, scale};
  });
  const threshold = cutoff * Math.max(...products.map(component => component.mass));
  const retained = products.filter(component => component.mass >= threshold);
  const total = retained.reduce((sum, component) => sum + component.mass, 0);
  const pdfs = Array.from({length: probeCount}, (_, i) => {
    const z = 1 - (i + 0.5) * 2 / probeCount;
    const angle = i * 2.399963229728653;
    const radius = Math.sqrt(1 - z * z);
    const direction = [radius * Math.cos(angle), radius * Math.sin(angle), z];
    return retained.reduce((sum, component) => {
      const distance = component.direction.reduce((squared, value, j) => squared + (value - direction[j]) ** 2, 0);
      return sum + component.mass * component.scale * Math.exp(-0.5 * component.kappa * distance);
    }, 0) / total;
  });
  return {pdfs, components: retained.length};
}

async function runOpenPGLQuery(minSurfaceComponentWeight = 0) {
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw new Error('WebGPU is unavailable');
  const device = await adapter.requestDevice(getRecommendedDeviceDescriptor(adapter));
  const data = packGuideField(fixture.surface);
  const field = device.createBuffer({size: data.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST});
  device.queue.writeBuffer(field, 0, data);
  const samples = 65536;
  const count = 3 * samples;
  const bytes = count * 16;
  const output = device.createBuffer({size: bytes, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC});
  const readback = device.createBuffer({size: bytes, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ});
  try {
    const code = guideQuerySource(0, 0, undefined, false, {
      minGuideIterations: 0, minGuideSamplesPerLeaf: 0, cosineProduct: true, uniformOverflow: false, minSurfaceComponentWeight, surfaceSampling: 'ris'
    }) + /* wgsl */ `
@group(0) @binding(1) var<storage, read_write> output: array<vec4f>;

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
  let pdf = guidePdf(&proposal, direction);
  let incoming = guideIncomingRadiance(positions[group], direction).x;
  let densities = guideSurfacePdfs(&proposal, direction);
  output[id.x] = vec4f(pdf, draw.z, abs(pdf - densities.x), abs(incoming - densities.y));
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
    const rows = probes.map((fullReference, group) => {
      const truncated = minSurfaceComponentWeight > 0 ? truncatedReference(group, minSurfaceComponentWeight) : undefined;
      const reference = truncated?.pdfs ?? fullReference;
      let relativeL1 = 0;
      let integral = 0;
      let maxProposalPdfError = 0;
      let maxIncomingPdfError = 0;
      const expected = new Float64Array(16);
      const measured = new Float64Array(16);
      for (let i = 0; i < samples; i++) {
        const start = 4 * (group * samples + i);
        const [pdf, drawZ, proposalError, incomingError] = results.subarray(start, start + 4);
        maxProposalPdfError = Math.max(maxProposalPdfError, proposalError);
        maxIncomingPdfError = Math.max(maxIncomingPdfError, incomingError);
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
      const stats = {relativeL1, integral, histogramL1, maxProposalPdfError, maxIncomingPdfError};
      if (!(Math.abs(integral - 1) <= 0.01 && relativeL1 <= 0.02 && histogramL1 <= 0.02 &&
        maxProposalPdfError <= 1e-5 && maxIncomingPdfError <= 1e-5)) throw new Error(JSON.stringify({group, ...stats}));
      return {...stats, retainedComponents: truncated?.components};
    });
    readback.unmap();
    return {adapter: (adapter as GPUAdapter & {info?: GPUAdapterInfo}).info, rows};
  } finally {
    device.destroy();
  }
}

Object.assign(window, {...gates, runOpenPGLQuery, runOpenPGLFluence, runOpenPGLLargeLeaf,
  runOpenPGLOverflow, runOpenPGLRecording, runOpenPGLTraining});
