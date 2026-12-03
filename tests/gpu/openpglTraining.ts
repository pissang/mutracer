import {getRecommendedDeviceDescriptor} from '../../src/main.js';
import {
  GUIDE_FIELD_BYTES, GUIDE_FIELD_STRIDE, GUIDE_LEAF, GUIDE_SAMPLE_BYTES, GUIDE_SAMPLE_HEADER_BYTES,
  GUIDE_PRIORITY_RANGE, guideField, guideNode, guidePoolCapacity, guidePoolQuotas, guideRegion,
  guideSampleHeader, guideSampleRecord, type GuideFieldSnapshot
} from '../../src/renderer/pathGuiding/layout.js';
import {guideQuerySource} from '../../src/renderer/pathGuiding/query.wgsl.js';
import {GuideRetention} from '../../src/renderer/pathGuiding/Retention.js';
import {GuideTrainer, guideSampleBufferBytes, type GuideTrainerOptions} from '../../src/renderer/pathGuiding/Trainer.js';

type TrainingSample = readonly number[];
interface TrainingFixture {
  batches: TrainingSample[][];
  references: {surface: GuideFieldSnapshot}[];
  maxSamplesPerLeaf: number;
  heldOut?: TrainingSample[];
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

const sphereGrid = Array.from({length: 8192}, (_, i) => {
  const z = 1 - 2 * (i + 0.5) / 8192;
  const angle = i * 2.399963229728653;
  const radius = Math.sqrt(1 - z * z);
  return [radius * Math.cos(angle), radius * Math.sin(angle), z];
});

function atPosition(field: GuideFieldSnapshot, position: readonly number[]) {
  let index = 0;
  while (index < field.nodes.length) {
    const node = field.nodes[index];
    if ('region' in node) {
      const region = field.regions[node.region];
      return region.components.map(c => {
        const shifted = c.direction.map((value, axis) => value * c.distance + region.pivot[axis] - position[axis]);
        const len = Math.hypot(...shifted);
        return {
          ...c, direction: c.distance > 0 && len > 1e-7 ? shifted.map(value => value / len) : c.direction,
          scale: c.weight * (c.kappa >= 0.001 ? c.kappa / (-2 * Math.PI * Math.expm1(-2 * c.kappa)) : 1 / (4 * Math.PI))
        };
      });
    }
    index = node.left + Number(position[node.axis] >= node.split);
  }
  throw new Error('Invalid tree path');
}

function mixturePdf(mix: ReturnType<typeof atPosition>, dir: readonly number[]) {
  return mix.reduce((sum, c) => sum + c.scale * Math.exp(-0.5 * c.kappa *
    c.direction.reduce((d2, value, axis) => d2 + (value - dir[axis]) ** 2, 0)), 0);
}

function distributionMetrics(gpu: GuideFieldSnapshot, cpu: GuideFieldSnapshot, heldOut: readonly TrainingSample[]) {
  const regions = cpu.regions.map(region => {
    const a = atPosition(gpu, region.pivot), b = atPosition(cpu, region.pivot);
    let difference = 0, mass = 0;
    for (const dir of sphereGrid) {
      const x = mixturePdf(a, dir), y = mixturePdf(b, dir);
      difference += Math.abs(x - y);
      mass += y;
    }
    return {gpuComponents: a.length, cpuComponents: b.length, pdfRelativeL1: difference / mass};
  });
  const scores = heldOut.map(sample => {
    const position = sample.slice(0, 3), dir = sample.slice(3, 6);
    const score = (field: GuideFieldSnapshot) => Math.log(Math.max(1e-16, mixturePdf(atPosition(field, position), dir)));
    return score(gpu) - score(cpu);
  });
  const heldOutMeanDeltaNat = scores.length ? scores.reduce((total, value) => total + value, 0) / scores.length : undefined;
  return {regions, heldOutSamples: scores.length, heldOutMeanDeltaNat,
    passed: regions.every(region => region.pdfRelativeL1 <= 0.15) &&
      (heldOutMeanDeltaNat === undefined || Math.abs(heldOutMeanDeltaNat) <= 0.1)};
}

async function trainInBothOrders<T>(batches: TrainingSample[][], options: GuideTrainerOptions,
  measure: (field: GuideFieldSnapshot, index: number) => T) {
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw new Error('WebGPU is unavailable');
  const device = await adapter.requestDevice(getRecommendedDeviceDescriptor(adapter));
  const errors: string[] = [];
  device.addEventListener('uncapturederror', event => errors.push((event as GPUUncapturedErrorEvent).error.message));
  const capacity = Math.max(...batches.map(batch => batch.length));
  const trainer = new GuideTrainer(device, {...options, capacity});
  const field = device.createBuffer({size: GUIDE_FIELD_BYTES,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST});
  const samples = device.createBuffer({size: guideSampleBufferBytes(capacity),
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST});
  const timing = device.features.has('timestamp-query');
  const querySet = timing ? device.createQuerySet({type: 'timestamp', count: 2}) : undefined;
  const queryBuffer = timing ? device.createBuffer({size: 16, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC}) : undefined;
  const readback = device.createBuffer({size: GUIDE_FIELD_BYTES + (timing ? 16 : 0),
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ});
  try {
    await trainer.ready;
    const group = trainer.bind({field: {buffer: field}, samples: {buffer: samples}});
    const results = [];
    for (const reversed of [false, true]) {
      const clear = device.createCommandEncoder();
      clear.clearBuffer(field);
      device.queue.submit([clear.finish()]);
      const rows = [];
      for (const [index, batch] of batches.entries()) {
        device.queue.writeBuffer(samples, 0, packSamples(batch, reversed));
        const encoder = device.createCommandEncoder();
        trainer.encode(encoder, group, querySet && {querySet, beginningOfPassWriteIndex: 0, endOfPassWriteIndex: 1});
        if (querySet && queryBuffer) {
          encoder.resolveQuerySet(querySet, 0, 2, queryBuffer, 0);
          encoder.copyBufferToBuffer(queryBuffer, 0, readback, GUIDE_FIELD_BYTES, 16);
        }
        encoder.copyBufferToBuffer(field, 0, readback, 0, GUIDE_FIELD_BYTES);
        device.queue.submit([encoder.finish()]);
        await readback.mapAsync(GPUMapMode.READ);
        const mapped = readback.getMappedRange();
        const data = mapped.slice(0, GUIDE_FIELD_BYTES);
        const stamps = timing ? new BigUint64Array(mapped, GUIDE_FIELD_BYTES, 2) : undefined;
        const fitMilliseconds = stamps ? Number(stamps[1] - stamps[0]) / 1e6 : undefined;
        readback.unmap();
        if (errors.length) throw new Error(errors.join('\n'));
        rows.push({data, result: {...measure(unpackField(data), index), fitMilliseconds}});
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

export function runOpenPGLTraining(fixture: TrainingFixture) {
  return trainInBothOrders(fixture.batches, {maxSamplesPerLeaf: fixture.maxSamplesPerLeaf}, (field, index) => {
    const reference = fixture.references[index].surface;
    return {...compareSpatial(field, reference), direction: distributionMetrics(field, reference, fixture.heldOut ?? [])};
  });
}

export function runOpenPGLLargeLeaf() {
  const counts = [20001, 23003, 65539];
  const points = [-2, -1, 1];
  const batch = counts.flatMap((count, cluster) => Array.from({length: count}, (_, i) => [
    points[cluster], 0, 0, 0, 0, 1, 1 + (i % 12), 0.5, 2, 0
  ]));
  const expected: GuideFieldSnapshot = {
    lower: [-5, 0, 0],
    upper: [4, 0, 0],
    nodes: [
      {axis: 0, left: 1, split: (counts[0] * -2 - counts[1] + counts[2]) / batch.length},
      {axis: 0, left: 3, split: (counts[0] * -2 - counts[1]) / (counts[0] + counts[1])},
      {region: 2}, {region: 0}, {region: 1}
    ],
    regions: counts.map((samples, i) => ({samples, pivot: [points[i], 0, 0], components: []}))
  };
  return trainInBothOrders([batch], {maxComponents: 4, emIterations: 3}, field => {
    const spatial = compareSpatial(field, expected);
    if (field.regions.some(region => !region.components.length ||
      !region.components.every(component => Number.isFinite(component.weight) && Number.isFinite(component.kappa)))) {
      throw new Error('Large leaf sorting did not produce a valid fitted field');
    }
    return spatial;
  });
}

export async function runOpenPGLFluence() {
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw new Error('WebGPU is unavailable');
  const device = await adapter.requestDevice();
  const capacity = 4;
  const trainer = new GuideTrainer(device, {capacity, maxSamplesPerLeaf: 2, maxComponents: 2});
  const field = device.createBuffer({size: GUIDE_FIELD_BYTES,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC});
  const samples = device.createBuffer({size: guideSampleBufferBytes(capacity),
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST});
  const readback = device.createBuffer({size: 2 * guideRegion.type[1],
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ});
  const sample = (x: number, weight: number) => [x, 0, 0, 0, 0, 1, weight, 0.5, 2, 0];
  const batches = [
    [sample(-1, 8), sample(1, 8), sample(-1, 0), sample(1, 0)],
    [sample(-1.2, 4), sample(1.2, 12), sample(-1.2, 0), sample(1.2, 0)],
    [sample(-1.2, 0)]
  ];
  const expected = [[4], [8 / 3, 16 / 3], [2, 16 / 3]];
  const rows = [];
  try {
    await trainer.ready;
    const group = trainer.bind({field: {buffer: field}, samples: {buffer: samples}});
    for (const [i, batch] of batches.entries()) {
      device.queue.writeBuffer(samples, 0, packSamples(batch, false));
      const encoder = device.createCommandEncoder();
      trainer.encode(encoder, group);
      encoder.copyBufferToBuffer(field, guideField.offsets.regions, readback, 0, readback.size);
      device.queue.submit([encoder.finish()]);
      await readback.mapAsync(GPUMapMode.READ);
      const data = readback.getMappedRange();
      const floats = new Float32Array(data), words = new Uint32Array(data);
      const regions = expected[i].map((value, region) => {
        const offset = region * guideRegion.type[1] / 4;
        const fluence = floats[offset + guideRegion.offsets.fluence / 4];
        const components = words[offset + guideRegion.offsets.componentCount / 4];
        if (Math.abs(fluence - value) > 1e-5 || !(components > 0 && components <= 2))
          throw new Error(JSON.stringify({i, region, fluence, value, components}));
        return {fluence, components};
      });
      readback.unmap();
      rows.push(regions);
    }
    return rows;
  } finally {
    trainer.dispose();
    device.destroy();
  }
}

export async function runOpenPGLRecording() {
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw new Error('WebGPU is unavailable');
  const device = await adapter.requestDevice();
  const bytes = guideSampleBufferBytes(4);
  const sampleOffset = 2 * GUIDE_FIELD_STRIDE;
  const trace = device.createBuffer({size: sampleOffset + bytes,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST});
  const output = device.createBuffer({size: bytes, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ});
  try {
    device.queue.writeBuffer(trace, sampleOffset + 4, new Uint32Array([1]));
    const module = device.createShaderModule({code: guideQuerySource(0, 0, 3, true) + /* wgsl */ `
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
  guideEmission(vec3f(8.0), 0.5);
  guideFinishPath();

  guideBeginVertex(vec3f(5.0, 0.0, 0.0), vec3f(1.0), false);
  guideScatter(vec3f(1.0, 0.0, 0.0), 0.005, 1.0, false, vec3f(1.0), 1.0);
  guideTerminal(vec3f(6.0, 0.0, 0.0), vec3f(0.0), 1.0);
  guideFinishPath();

  guideBeginVertex(vec3f(8.0, 0.0, 0.0), vec3f(1.0), false);
  guideScatter(vec3f(1.0, 0.0, 0.0), 0.5, 1.0, false, vec3f(1.0), 1.0);
  guideBeginVertex(vec3f(9.0, 0.0, 0.0), vec3f(0.0), false);
  guideNee(vec3f(2.0));
  guideEmission(vec3f(4.0), 0.3);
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
    encoder.copyBufferToBuffer(trace, sampleOffset, output, 0, bytes);
    device.queue.submit([encoder.finish()]);
    await output.mapAsync(GPUMapMode.READ);
    const range = output.getMappedRange();
    const u32 = new Uint32Array(range), f32 = new Float32Array(range);
    if (u32[0] !== 4 || u32[2] !== 0) throw new Error('Path did not record four samples');
    const rows = Array.from({length: 4}, (_, index) => {
      const start = (GUIDE_SAMPLE_HEADER_BYTES + index * GUIDE_SAMPLE_BYTES) / 4;
      return {x: f32[start], weight: f32[start + guideSampleRecord.offsets.weight / 4],
        distance: f32[start + guideSampleRecord.offsets.distanceToSource / 4],
        pdf: f32[start + guideSampleRecord.offsets.pdf / 4],
        flags: u32[start + guideSampleRecord.offsets.flags / 4]};
    });
    output.unmap();
    const expected = [
      {x: 1, weight: 4, distance: 2, pdf: 0.25, flags: 3},
      {x: 0, weight: 7.5, distance: 1, pdf: Math.fround(0.2), flags: 4},
      {x: 5, weight: 0, distance: 1, pdf: Math.fround(0.01), flags: 0},
      {x: 8, weight: 0, distance: 1, pdf: 0.5, flags: 2}
    ];
    if (JSON.stringify(rows) !== JSON.stringify(expected)) throw new Error(JSON.stringify({rows, expected}));
    return rows;
  } finally {
    device.destroy();
  }
}

export async function runOpenPGLOverflow() {
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw new Error('WebGPU is unavailable');
  const device = await adapter.requestDevice();
  const capacity = 12;
  const quotas = guidePoolQuotas(capacity, true);
  const bytes = guideSampleBufferBytes(capacity, true, true);
  const sampleOffset = 2 * GUIDE_FIELD_STRIDE;
  const trace = device.createBuffer({size: sampleOffset + bytes,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST});
  const output = device.createBuffer({size: GUIDE_FIELD_BYTES,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ});
  const fitField = device.createBuffer({size: GUIDE_FIELD_BYTES,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST});
  const retention = new GuideRetention(device, capacity, true);
  const trainer = new GuideTrainer(device, {capacity: guidePoolCapacity(capacity, true), maxSamplesPerLeaf: 12});
  const sampleBinding = {buffer: trace, offset: sampleOffset, size: bytes};
  const retained = retention.bind(sampleBinding);
  const training = trainer.bind({field: {buffer: fitField}, samples: sampleBinding});
  const draws = 80;
  const totalPools = Array.from({length: 4}, (_, pool) =>
    Array.from({length: draws / 4}, (_, i) => pool + 4 * i));
  const priority = (event: number) => (event * 13 % 97) * 2 ** 22 + (event * 65539) % 2 ** 22;
  const expected = totalPools.map((ids, pool) => ids.sort((a, b) => priority(a) - priority(b)).slice(0, quotas[pool]));
  try {
    await Promise.all([retention.ready, trainer.ready]);
    const code = guideQuerySource(0, 0, 3, true, {
      minGuideIterations: 0, minGuideSamplesPerLeaf: 0, cosineProduct: true, uniformOverflow: true
    }) + /* wgsl */ `
const RAY_MAX_DISTANCE = 9999.0;
const rtUniform = TestUniforms(vec2f(16.0, 1.0), 1, 102u);
const pixelSampleIndex = 3u;
struct TestUniforms { outputSize: vec2f, bounces: i32, sequenceSeed: u32 }
fn sampleHash(seed: u32) -> u32 { return seed * 0x9e3779b9u; }
override REVERSE: bool;
@compute @workgroup_size(20)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let index = id.x + guideTrace.header.traceChunk * 20u;
  let event = select(index, ${draws - 1}u - index, REVERSE);
  let pool = event % 4u;
  let weight = select(2.0, 0.0, pool >= 2u);
  let priority = (event * 13u % 97u) * 4194304u + (event * 65539u) % 4194304u;
  guideAppend(GuideSample(vec3f(f32(event), 0.0, 0.0), weight, 0u, 0.5, 2.0, pool & 1u), priority);
}
`;
    const module = device.createShaderModule({code});
    const errors = (await module.getCompilationInfo()).messages.filter(message => message.type === 'error');
    if (errors.length) throw new Error(errors.map(message => message.message).join('\n'));
    for (const reverse of [false, true]) {
      const pipeline = await device.createComputePipelineAsync({layout: 'auto',
        compute: {module, entryPoint: 'main', constants: {REVERSE: Number(reverse)}}});
      const group = device.createBindGroup({layout: pipeline.getBindGroupLayout(0),
        entries: [{binding: 0, resource: {buffer: trace}}]});
      device.queue.writeBuffer(trace, sampleOffset, new Uint32Array(GUIDE_SAMPLE_HEADER_BYTES / 4));
      const encoder = device.createCommandEncoder();
      for (let chunk = 0; chunk < 4; chunk++) {
        const pass = encoder.beginComputePass();
        pass.setPipeline(pipeline);
        pass.setBindGroup(0, group);
        pass.dispatchWorkgroups(1);
        pass.end();
        // Reverse arrival and change pruning boundaries.
        retention.encode(encoder, retained, reverse || chunk === 3);
      }
      const retainedBytes = GUIDE_SAMPLE_HEADER_BYTES + guidePoolCapacity(capacity, true) * GUIDE_SAMPLE_BYTES;
      encoder.copyBufferToBuffer(trace, sampleOffset, output, 0, retainedBytes);
      device.queue.submit([encoder.finish()]);
      await output.mapAsync(GPUMapMode.READ);
      const data = output.getMappedRange();
      const header = new Uint32Array(data, 0, GUIDE_SAMPLE_HEADER_BYTES / 4);
      const floats = new Float32Array(data, GUIDE_SAMPLE_HEADER_BYTES);
      const groups: number[][] = [[], [], [], []];
      for (let i = 0; i < header[0]; i++) {
        const id = floats[i * GUIDE_SAMPLE_BYTES / 4];
        groups[id % 4].push(id);
      }
      for (const [pool, ids] of groups.entries()) {
        const cutoff = GUIDE_PRIORITY_RANGE - header[guideSampleHeader.offsets.dropped / 4 + pool];
        if (cutoff !== priority(totalPools[pool][quotas[pool]]) ||
            String(ids.sort((a, b) => priority(a) - priority(b))) !== String(expected[pool])) {
          throw new Error(JSON.stringify({reverse, pool, cutoff, ids, expected: expected[pool]}));
        }
      }
      output.unmap();
    }
    const counts = [];
    for (let batch = 0; batch < 2; batch++) {
      const encoder = device.createCommandEncoder();
      trainer.encode(encoder, training);
      encoder.copyBufferToBuffer(fitField, 0, output, 0, output.size);
      device.queue.submit([encoder.finish()]);
      await output.mapAsync(GPUMapMode.READ);
      const data = output.getMappedRange();
      const field = unpackField(data);
      counts.push(field.regions.map(region => region.samples));
      if (batch === 0) {
        const positives = expected[0], min = Math.min(...positives), max = Math.max(...positives);
        const center = (min + max) / 2, radius = (max - min) * 1.5;
        const positiveEstimate = capacity / priority(totalPools[0][capacity]);
        const zeroEstimate = quotas[2] / priority(totalPools[2][quotas[2]]);
        const fluence = new Float32Array(data)[(guideField.offsets.regions + guideRegion.offsets.fluence) / 4];
        if (field.lower[0] !== center - radius || field.upper[0] !== center + radius ||
            Math.abs(fluence - 2 * positiveEstimate / (positiveEstimate + zeroEstimate)) > 1e-5) {
          throw new Error(JSON.stringify({lower: field.lower, upper: field.upper, fluence}));
        }
      }
      output.unmap();
    }
    if (String(counts[0]) !== String([capacity]) || counts[1].length !== 2 ||
        counts[1].reduce((sum, count) => sum + count) !== capacity) {
      throw new Error('Expected a split with only the retained surface positives: ' + JSON.stringify(counts));
    }
    return {eligible: draws, quotas, retained: expected, arrivalOrderIndependent: true, leafCounts: counts};
  } finally {
    retention.dispose();
    trainer.dispose();
    device.destroy();
  }
}
