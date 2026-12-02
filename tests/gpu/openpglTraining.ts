import {getRecommendedDeviceDescriptor} from '../../src/main.js';
import {
  GUIDE_FIELD_BYTES, GUIDE_FIELD_STRIDE, GUIDE_LEAF, GUIDE_SAMPLE_BYTES, GUIDE_SAMPLE_HEADER_BYTES,
  guideField, guideNode, guideRegion, guideSampleRecord, type GuideFieldSnapshot
} from '../../src/renderer/pathGuiding/layout.js';
import {guideQuerySource} from '../../src/renderer/pathGuiding/query.wgsl.js';
import {GuideTrainer, guideSampleBufferBytes} from '../../src/renderer/pathGuiding/Trainer.js';

type TrainingSample = readonly number[];
interface TrainingFixture {
  batches: TrainingSample[][];
  references: {surface: GuideFieldSnapshot}[];
  maxSamplesPerLeaf: number;
}

function packSamples(batch: readonly TrainingSample[], reversed: boolean) {
  const bytes = new ArrayBuffer(guideSampleBufferBytes(batch.length));
  const floats = new Float32Array(bytes);
  const words = new Uint32Array(bytes);
  words[0] = batch.length;
  for (let i = 0; i < batch.length; i++) {
    const [x, y, z, dx, dy, dz, weight, pdf, distance, flags] = batch[reversed ? batch.length - 1 - i : i];
    const offset = (GUIDE_SAMPLE_HEADER_BYTES + i * GUIDE_SAMPLE_BYTES) / 4;
    const layout = guideSampleRecord.offsets;
    const l1 = Math.abs(dx) + Math.abs(dy) + Math.abs(dz);
    const a = dz < 0 ? Math.sign(dx || 1) * (1 - Math.abs(dy) / l1) : dx / l1;
    const b = dz < 0 ? Math.sign(dy || 1) * (1 - Math.abs(dx) / l1) : dy / l1;
    floats.set([x, y, z], offset);
    floats[offset + layout.weight / 4] = weight;
    words[offset + layout.direction / 4] = (Math.round(a * 32767) & 0xffff) | (Math.round(b * 32767) << 16);
    floats[offset + layout.pdf / 4] = pdf;
    floats[offset + layout.distanceToSource / 4] = distance;
    words[offset + layout.flags / 4] = flags;
  }
  return bytes;
}

function unpackField(data: ArrayBuffer): GuideFieldSnapshot {
  const u32 = new Uint32Array(data), f32 = new Float32Array(data);
  const h = guideField.offsets, n = guideNode.offsets, r = guideRegion.offsets;
  const vec = (offset: number) => Array.from(f32.subarray(offset / 4, offset / 4 + 3));
  const nodes = Array.from({length: u32[h.nodesUsed / 4]}, (_, index) => {
    const offset = (h.nodes + index * guideNode.type[1]) / 4;
    const axis = u32[offset + n.axis / 4], child = u32[offset + n.index / 4];
    return axis === GUIDE_LEAF ? {region: child} : {axis, split: f32[offset + n.split / 4], left: child};
  });
  const regions = Array.from({length: u32[h.regionsUsed / 4]}, (_, index) => {
    const offset = (h.regions + index * guideRegion.type[1]) / 4;
    return {
      pivot: vec(4 * offset + r.pivot), samples: u32[offset + r.sampleCount / 4],
      components: Array.from({length: u32[offset + r.componentCount / 4]}, (_, k) => ({
        weight: f32[offset + r.weights / 4 + k], kappa: f32[offset + r.kappas / 4 + k],
        distance: f32[offset + r.distances / 4 + k], direction: vec(4 * offset + r.means + k * 16)
      }))
    };
  });
  return {lower: vec(h.lower), upper: vec(h.upper), nodes, regions};
}

function compareSpatial(gpu: GuideFieldSnapshot, cpu: GuideFieldSnapshot) {
  const tolerance = Math.hypot(...cpu.upper.map((value, i) => value - cpu.lower[i])) * 1e-4;
  let maxSplitError = 0, maxBoundsError = 0;
  for (const key of ['lower', 'upper'] as const) {
    for (let i = 0; i < 3; i++) maxBoundsError = Math.max(maxBoundsError, Math.abs(gpu[key][i] - cpu[key][i]));
  }
  if (maxBoundsError > tolerance) throw new Error('Root bounds differ: ' + JSON.stringify({gpu, cpu}));
  const compare = (gpuIndex: number, cpuIndex: number, path: string) => {
    const a = gpu.nodes[gpuIndex], b = cpu.nodes[cpuIndex];
    if ('axis' in a && 'axis' in b && a.axis === b.axis) {
      maxSplitError = Math.max(maxSplitError, Math.abs(a.split - b.split));
      compare(a.left, b.left, path + 'L');
      compare(a.left + 1, b.left + 1, path + 'R');
    } else if (!('region' in a && 'region' in b && gpu.regions[a.region].samples === cpu.regions[b.region].samples)) {
      throw new Error('Branch axis or leaf count differs at ' + path + ': ' + JSON.stringify({a, b,
        gpuCount: 'region' in a && gpu.regions[a.region].samples, cpuCount: 'region' in b && cpu.regions[b.region].samples}));
    }
  };
  compare(0, 0, '');
  if (maxSplitError > tolerance) throw new Error('Split error exceeds tolerance: ' + maxSplitError);
  return {nodes: gpu.nodes.length, regions: gpu.regions.length, maxSplitError, maxBoundsError, tolerance};
}

export async function runOpenPGLTraining(fixture: TrainingFixture) {
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw new Error('WebGPU is unavailable');
  const device = await adapter.requestDevice(getRecommendedDeviceDescriptor(adapter));
  const errors: string[] = [];
  device.addEventListener('uncapturederror', event => errors.push(event.error.message));
  const capacity = Math.max(...fixture.batches.map(batch => batch.length));
  const trainer = new GuideTrainer(device, {capacity, maxSamplesPerLeaf: fixture.maxSamplesPerLeaf});
  const field = device.createBuffer({size: GUIDE_FIELD_BYTES,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST});
  const samples = device.createBuffer({size: guideSampleBufferBytes(capacity),
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST});
  const readback = device.createBuffer({size: GUIDE_FIELD_BYTES, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ});
  try {
    await trainer.ready;
    const group = trainer.bind({field: {buffer: field}, samples: {buffer: samples}});
    const results = [];
    for (const reversed of [false, true]) {
      const clear = device.createCommandEncoder();
      clear.clearBuffer(field);
      device.queue.submit([clear.finish()]);
      const rows = [];
      for (const [index, batch] of fixture.batches.entries()) {
        device.queue.writeBuffer(samples, 0, packSamples(batch, reversed));
        const encoder = device.createCommandEncoder();
        trainer.encode(encoder, group);
        encoder.copyBufferToBuffer(field, 0, readback, 0, GUIDE_FIELD_BYTES);
        device.queue.submit([encoder.finish()]);
        await readback.mapAsync(GPUMapMode.READ);
        const data = readback.getMappedRange().slice(0);
        readback.unmap();
        if (errors.length) throw new Error(errors.join('\n'));
        const fieldData = unpackField(data);
        rows.push({data, result: compareSpatial(fieldData, fixture.references[index].surface)});
      }
      results.push(rows);
    }
    const [forward, reversed] = results;
    for (const [i, row] of forward.entries()) {
      const first = new Uint32Array(row.data), second = new Uint32Array(reversed[i].data);
      if (first.some((word, at) => word !== second[at])) throw new Error('Field depends on sample input order');
    }
    return {bitwiseEqual: true, batches: forward.map(row => row.result)};
  } finally {
    trainer.dispose();
    device.destroy();
  }
}

export async function runOpenPGLRecording() {
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw new Error('WebGPU is unavailable');
  const device = await adapter.requestDevice();
  const bytes = guideSampleBufferBytes(2);
  const trace = device.createBuffer({size: GUIDE_FIELD_STRIDE + bytes,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST});
  const output = device.createBuffer({size: bytes, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ});
  try {
    device.queue.writeBuffer(trace, GUIDE_FIELD_STRIDE + 4, new Uint32Array([1]));
    const module = device.createShaderModule({code: guideQuerySource(0, 0, 3) + /* wgsl */ `
const RAY_MAX_DISTANCE = 9999.0;
@compute @workgroup_size(1)
fn main() {
  guideBeginVertex(vec3f(0.0), vec3f(1.0), false);
  guideScatter(vec3f(1.0, 0.0, 0.0), 0.2, 1.0, false, vec3f(0.08), 1.0);
  guideBeginVertex(vec3f(1.0, 0.0, 0.0), vec3f(0.5), true);
  guideNee(vec3f(2.0));
  guideScatter(vec3f(1.0, 0.0, 0.0), 0.25, 1.0, false, vec3f(0.5), 1.0);
  guideRoulette(0.5);
  guideBeginVertex(vec3f(3.0, 0.0, 0.0), vec3f(0.25), false);
  guideEmission(vec3f(4.0));
  guideFinishPath();
  guideFinishPath();
}
`});
    const messages = (await module.getCompilationInfo()).messages.filter(message => message.type === 'error');
    if (messages.length) throw new Error(messages.map(message => message.message).join('\n'));
    const pipeline = await device.createComputePipelineAsync({layout: 'auto', compute: {module, entryPoint: 'main'}});
    const group = device.createBindGroup({layout: pipeline.getBindGroupLayout(0),
      entries: [{binding: 0, resource: {buffer: trace}}]});
    const encoder = device.createCommandEncoder();
    const pass = encoder.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, group);
    pass.dispatchWorkgroups(1);
    pass.end();
    encoder.copyBufferToBuffer(trace, GUIDE_FIELD_STRIDE, output, 0, bytes);
    device.queue.submit([encoder.finish()]);
    await output.mapAsync(GPUMapMode.READ);
    const range = output.getMappedRange();
    const u32 = new Uint32Array(range), f32 = new Float32Array(range);
    if (u32[0] !== 2 || u32[2] !== 0) throw new Error('Path did not record two samples');
    const rows = Array.from({length: 2}, (_, index) => {
      const start = (GUIDE_SAMPLE_HEADER_BYTES + index * GUIDE_SAMPLE_BYTES) / 4;
      return {x: f32[start], weight: f32[start + guideSampleRecord.offsets.weight / 4],
        distance: f32[start + guideSampleRecord.offsets.distanceToSource / 4],
        flags: u32[start + guideSampleRecord.offsets.flags / 4]};
    });
    output.unmap();
    const expected = [{x: 1, weight: 4, distance: 2, flags: 3}, {x: 0, weight: 7.5, distance: 1, flags: 4}];
    if (JSON.stringify(rows) !== JSON.stringify(expected)) throw new Error(JSON.stringify({rows, expected}));
    return rows;
  } finally {
    device.destroy();
  }
}
