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

export async function runOpenPGLTraining(fixture: TrainingFixture) {
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw new Error('WebGPU is unavailable');
  const device = await adapter.requestDevice(getRecommendedDeviceDescriptor(adapter));
  const errors: string[] = [];
  device.addEventListener('uncapturederror', event => errors.push((event as GPUUncapturedErrorEvent).error.message));
  const capacity = Math.max(...fixture.batches.map(batch => batch.length));
  const trainer = new GuideTrainer(device, {capacity, maxSamplesPerLeaf: fixture.maxSamplesPerLeaf});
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
      for (const [index, batch] of fixture.batches.entries()) {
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
        const fieldData = unpackField(data);
        const reference = fixture.references[index].surface;
        rows.push({data, result: {...compareSpatial(fieldData, reference), fitMilliseconds,
          direction: distributionMetrics(fieldData, reference, fixture.heldOut ?? [])}});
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
  const bytes = guideSampleBufferBytes(capacity, true);
  const trace = device.createBuffer({size: GUIDE_FIELD_STRIDE + bytes,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST});
  const output = device.createBuffer({size: bytes, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ});
  const fitField = device.createBuffer({size: GUIDE_FIELD_BYTES,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST});
  const trainer = new GuideTrainer(device, {capacity, maxSamplesPerLeaf: 2});
  try {
    await trainer.ready;
    const code = guideQuerySource(0, 0, 3, false, {
      minGuideIterations: 0, minGuideSamplesPerLeaf: 0, cosineProduct: true, uniformOverflow: true
    }) + /* wgsl */ `
const RAY_MAX_DISTANCE = 9999.0;
const rtUniform = TestUniforms(vec2f(16.0, 1.0), 1, 102u, 3.0);
struct TestUniforms { outputSize: vec2f, bounces: i32, sequenceSeed: u32, sampleCount: f32 }
fn sampleHash(seed: u32) -> u32 { return seed * 0x9e3779b9u; }
override REVERSE: bool;
@compute @workgroup_size(16)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let pixel = select(id.x, 15u - id.x, REVERSE);
  guideRecordPixel = vec2u(pixel, 0u);
  for (var event = 0u; event < 3u; event++) {
    let slot = pixel * 3u + event;
    let phase = slot % 4u;
    let weight = select(0.0, 1.0, phase == 1u || phase == 2u);
    let sample = GuideSample(vec3f(f32(slot), 0.0, 0.0), weight, 0u, 0.5, 2.0, 0u);
    let capacity = guideRecordCapacity();
    guideAppend(sample, capacity, guidePrimaryOpen(capacity), guideOverflowSelect(event, capacity));
  }
}
`;
    const module = device.createShaderModule({code});
    const runs = [];
    for (const reverse of [false, true]) {
      const pipeline = await device.createComputePipelineAsync({layout: 'auto',
        compute: {module, entryPoint: 'main', constants: {REVERSE: Number(reverse)}}});
      const group = device.createBindGroup({layout: pipeline.getBindGroupLayout(0),
        entries: [{binding: 0, resource: {buffer: trace}}]});
      device.queue.writeBuffer(trace, GUIDE_FIELD_STRIDE, new Uint32Array([0, 3, 0, 0]));
      const encoder = device.createCommandEncoder();
      const pass = encoder.beginComputePass();
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, group);
      pass.dispatchWorkgroups(1);
      pass.end();
      encoder.copyBufferToBuffer(trace, GUIDE_FIELD_STRIDE, output, 0, bytes);
      device.queue.submit([encoder.finish()]);
      await output.mapAsync(GPUMapMode.READ);
      const data = output.getMappedRange(), header = Array.from(new Uint32Array(data, 0, 4));
      const f32 = new Float32Array(data, GUIDE_SAMPLE_HEADER_BYTES);
      const position = (start: number, count: number) => Array.from({length: count},
        (_, index) => f32[(start + index) * GUIDE_SAMPLE_BYTES / 4]).sort((a, b) => a - b);
      runs.push({header, first: position(0, capacity), alternate: position(capacity, header[3])});
      output.unmap();
    }
    const [forward, reverse] = runs;
    if (runs.some(({header: [reservations, recording, , kept]}) =>
      reservations <= capacity || reservations > 48 || recording !== 3 || kept !== 4) ||
        String(forward.first) === String(reverse.first) || String(forward.alternate) !== String(reverse.alternate) ||
        new Set(forward.alternate).size !== 4) throw new Error(JSON.stringify(runs));
    const trainingGroup = trainer.bind({
      field: {buffer: fitField}, samples: {buffer: trace, offset: GUIDE_FIELD_STRIDE, size: bytes}
    });
    async function fit() {
      const encoder = device.createCommandEncoder();
      trainer.encode(encoder, trainingGroup);
      encoder.copyBufferToBuffer(fitField, 0, output, 0, 32);
      for (let region = 0; region < 2; region++) {
        const offset = guideField.offsets.regions + region * guideRegion.type[1] + guideRegion.offsets.sampleCount;
        encoder.copyBufferToBuffer(fitField, offset, output, 32 + 4 * region, 4);
      }
      device.queue.submit([encoder.finish()]);
      await output.mapAsync(GPUMapMode.READ);
      const mapped = output.getMappedRange();
      const bounds = new Float32Array(mapped);
      const words = new Uint32Array(mapped);
      const fittedBounds = [bounds[guideField.offsets.lower / 4], bounds[guideField.offsets.upper / 4]];
      const counts = Array.from(words.subarray(8, 8 + words[guideField.offsets.regionsUsed / 4]));
      output.unmap();
      return {fittedBounds, counts};
    }
    const first = await fit();
    const positive = forward.alternate.filter(slot => slot % 4 === 1 || slot % 4 === 2);
    const [lo, hi] = positive;
    const center = (lo + hi) / 2, radius = (hi - lo) * 1.5;
    if (positive.length !== 2 || first.fittedBounds[0] !== center - radius || first.fittedBounds[1] !== center + radius ||
        first.counts.length !== 1 || first.counts[0] !== 2)
      throw new Error('Expected only positive records from the alternate pool in the spatial count: ' + JSON.stringify(first));
    const second = await fit();
    if (second.counts.length !== 2 || second.counts.some(count => count !== 1))
      throw new Error('Expected a split with current positive records in the children: ' + JSON.stringify(second));
    return {eligible: 48, reservations: runs.map(run => run.header[0]), capacity, retained: forward.alternate,
      arrivalOrderIndependent: true, fittedBounds: first.fittedBounds, leafCounts: [first.counts, second.counts]};
  } finally {
    trainer.dispose();
    device.destroy();
  }
}
