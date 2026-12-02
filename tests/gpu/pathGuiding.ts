import {WGPUPathGuiding} from '../../src/renderer/WGPUPathGuiding.js';
import {pathGuidingWgsl, type PathGuidingGrid, type PathGuidingNormalBuckets} from '../../src/renderer/wgsl/pathGuiding.wgsl.js';

const SAMPLE_COUNT = 65536;

function check(condition: boolean, message: string) {
  if (!condition) throw new Error(message);
}

async function testGrid(device: GPUDevice, grid: PathGuidingGrid, normalBuckets: PathGuidingNormalBuckets) {
  const guide = new WGPUPathGuiding(device, {distribution: 'histogram', grid, normalBuckets, capacity: 32, retention: 0.875});
  const bytes = (SAMPLE_COUNT + 70) * 16;
  const data = device.createBuffer({size: bytes, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC});
  const staging = device.createBuffer({size: bytes, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST});
  const code = pathGuidingWgsl(grid, 0, 0, guide.coarseCapacity, normalBuckets) + /* wgsl */ `
@group(0) @binding(1) var<storage, read_write> results: array<vec4f>;
const TEST_POINT = vec3f(-0.01, 2.01, 0.0);
const SIBLING_POINT = vec3f(-0.31, 2.01, 0.0);
fn front() -> u32 { return guideKey(TEST_POINT, guideAxis(vec3f(0.0, 0.0, 1.0)), 0u, 0.25); }
fn back() -> u32 { return guideKey(TEST_POINT, guideAxis(vec3f(0.0, 0.0, -1.0)), 0u, 0.25); }
fn frontParent() -> u32 { return guideKey(TEST_POINT, guideAxis(vec3f(0.0, 0.0, 1.0)), 2u, 0.25); }
fn backParent() -> u32 { return guideKey(TEST_POINT, guideAxis(vec3f(0.0, 0.0, -1.0)), 2u, 0.25); }
fn sibling() -> u32 { return guideKey(SIBLING_POINT, guideAxis(vec3f(0.0, 0.0, 1.0)), 0u, 0.25); }

@compute @workgroup_size(64)
fn seed(@builtin(global_invocation_id) id: vec3u) {
  let slot = guideClaim(front(), frontParent(), false);
  guideObserve(slot, 0u, 10.0);
  guideObserve(slot, 1u, 1.0);
  guideObserve(slot, 2u, 0.0005);
  let other = guideClaim(back(), backParent(), false);
  guideObserve(other, 1u, 3.0);
  if (id.x < 8u) {
    let p = guideKey(SIBLING_POINT, guideAxis(vec3f(0.0, 0.0, 1.0)), 2u, 0.25);
    guideObserve(guideClaim(sibling(), p, false), 0u, 6.0);
  }
}

@compute @workgroup_size(64)
fn train(@builtin(global_invocation_id) id: vec3u) {
  guideObserve(guideFind(front(), false), 0u, 2.0);
}

fn randomUnit(i: u32) -> f32 { return (f32(guideHash(i) >> 9u) + 0.5) / 8388608.0; }

@compute @workgroup_size(64)
fn sample(@builtin(global_invocation_id) id: vec3u) {
  let rng = vec2f(randomUnit(id.x), randomUnit(id.x + 246185u));
  let slot = guideFind(front(), false);
  let direction = guideSample(slot, rng);
  let axis = vec3f(0.0, 0.0, 1.0);
  let bin = guideBin(axis, direction);
  let square = vec2f(randomUnit(id.x + 679853u), randomUnit(id.x + 469369u));
  let mapped = sampling_cosine_hemisphere(square);
  let error = length(guideDirectionToSquare(mapped) - square);
  let cosineBin = guideBin(axis, mapped);
  let z = rng.x;
  let radius = sqrt(1.0 - z*z);
  let phi = 2.0 * GUIDE_PI * rng.y;
  let uniform = vec3f(radius * cos(phi), radius * sin(phi), z);
  results[id.x] = vec4f(f32(bin), guidePdf(slot, uniform), error, f32(cosineBin));
}

@compute @workgroup_size(1)
fn state(@builtin(global_invocation_id) id: vec3u) {
  let slot = guideFind(front(), false);
  let backSlot = guideFind(back(), false);
  results[${SAMPLE_COUNT}u] = vec4f(f32(slot), f32(backSlot), 0.0, 0.0);
  if (slot != GUIDE_INVALID) {
    results[${SAMPLE_COUNT}u].z = guideMean(slot, 0u);
    results[${SAMPLE_COUNT}u].w = f32(guidingCells[slot].samples);
    for (var bin = 0u; bin < GUIDE_BINS; bin++) {
      results[${SAMPLE_COUNT + 1}u + bin] = vec4f(guideBinProbability(slot, bin), guideMean(slot, bin), 0.0, 0.0);
    }
  }
  if (backSlot != GUIDE_INVALID) {
    results[${SAMPLE_COUNT + 65}u] = vec4f(guideMean(backSlot, 0u), guideMean(backSlot, 1u), guidingCells[backSlot].distribution.concentration,
      guidePdf(backSlot, vec3f(0.0, 0.0, 1.0)));
  }
  let parent = guideFind(frontParent(), true);
  let coarseBack = guideFind(backParent(), true);
  results[${SAMPLE_COUNT + 66}u] = vec4f(f32(parent), f32(coarseBack), 0.0, 0.0);
  if (parent != GUIDE_INVALID && coarseBack != GUIDE_INVALID) {
    let siblingSlot = guideFind(sibling(), false);
    results[${SAMPLE_COUNT + 66}u].z = guideMean(parent, 0u);
    results[${SAMPLE_COUNT + 66}u].w = guideMean(coarseBack, 0u);
    results[${SAMPLE_COUNT + 67}u] = vec4f(f32(guideSelectSlot(slot, frontParent())),
      f32(guideSelectSlot(siblingSlot, frontParent())), f32(siblingSlot), f32(guidingCells[siblingSlot].samples));
  }
  let diagonal = normalize(vec3f(1.0));
  let edge = normalize(vec3f(0.0, 1.0, -1.0));
  let frontAxis = guideAxisDirection(guideAxis(diagonal));
  let edgeAxis = guideAxisDirection(guideAxis(edge));
  results[${SAMPLE_COUNT + 68}u] = vec4f(dot(diagonal, frontAxis), dot(edge, edgeAxis), 0.0, 0.0);

}
`;
  const module = device.createShaderModule({code});
  const info = await module.getCompilationInfo();
  check(!info.messages.some(m => m.type === 'error'), info.messages.map(m => m.message).join('\n'));
  const layout = device.createBindGroupLayout({entries: [0, 1].map(binding => ({
    binding, visibility: GPUShaderStage.COMPUTE, buffer: {type: 'storage'}
  }))});
  // train only uses the first binding, but it shares the explicit layout.
  const pipelineLayout = device.createPipelineLayout({bindGroupLayouts: [layout]});
  const pipelines = Object.fromEntries(await Promise.all(['seed', 'train', 'sample', 'state'].map(async entryPoint =>
    [entryPoint, await device.createComputePipelineAsync({layout: pipelineLayout, compute: {module, entryPoint}})])));
  const group = device.createBindGroup({layout, entries: [
    {binding: 0, resource: {buffer: guide.buffer}}, {binding: 1, resource: {buffer: data}}
  ]});
  function dispatch(encoder: GPUCommandEncoder, name: string, groups = 1) {
    const pass = encoder.beginComputePass();
    pass.setPipeline(pipelines[name]);
    pass.setBindGroup(0, group);
    pass.dispatchWorkgroups(groups);
    pass.end();
  }
  async function read(encoder: GPUCommandEncoder) {
    encoder.copyBufferToBuffer(data, 0, staging, 0, bytes);
    device.queue.submit([encoder.finish()]);
    await staging.mapAsync(GPUMapMode.READ);
    const values = new Float32Array(staging.getMappedRange()).slice();
    staging.unmap();
    return values;
  }
  try {
    let encoder = device.createCommandEncoder();
    dispatch(encoder, 'seed', 4);
    guide.encodeUpdate(encoder);
    dispatch(encoder, 'sample', SAMPLE_COUNT / 64);
    dispatch(encoder, 'state');
    const frozen = await read(encoder);
    const bins = grid * grid;
    const header = SAMPLE_COUNT * 4;
    check(frozen[header] !== frozen[header + 1], 'Thin wall faces shared a cell');
    check(frozen[header + 2] === 10 && frozen[header + 3] === 96, 'Unexpected front-cell mean or count');
    const coarse = header + 66 * 4;
    const fallback = header + 67 * 4;
    check(frozen[coarse] < guide.coarseCapacity && frozen[coarse + 1] < guide.coarseCapacity &&
      frozen[coarse] !== frozen[coarse + 1], 'Coarse face buckets share a slot or overlap the fine segment');
    check(Math.abs(frozen[coarse + 2] - (256 * 10 + 8 * 6) / 264) < 0.005 &&
      frozen[coarse + 3] === 0, 'Fine batches did not aggregate into their own coarse faces');
    check(frozen[fallback] === frozen[header] && frozen[fallback + 1] === frozen[coarse] &&
      frozen[fallback + 2] >= guide.coarseCapacity && frozen[fallback + 3] === 8,
      'A cold fine cell did not fall back to the ready parent, or a ready fine cell lost priority');
    check(frozen[header + 65 * 4] === 0 && frozen[header + 65 * 4 + 1] === 3, 'Back-cell data was contaminated');
    check(frozen[header + 3 * 4 + 1] === 2 / 4096, 'Dark observations were quantized away');
    check(Math.abs(frozen[header + 65 * 4 + 2]) < 1e-6 &&
      frozen[header + 65 * 4 + 3] === 0, 'Uniform or back-hemisphere density is incorrect');
    check(Math.abs(frozen[header + 68 * 4] - (normalBuckets >= 14 ? 1 : 1 / Math.sqrt(3))) < 1e-6 &&
      Math.abs(frozen[header + 68 * 4 + 1] - (normalBuckets === 26 ? 1 : normalBuckets === 14 ? Math.sqrt(2 / 3) : 1 / Math.sqrt(2))) < 1e-6,
      'The selected normal bucket is not the nearest allowed direction');
    const counts = new Uint32Array(bins), uniformCounts = new Uint32Array(bins);
    let maxError = 0, solidAngleIntegral = 0;
    for (let i = 0; i < SAMPLE_COUNT * 4; i += 4) {
      const bin = frozen[i];
      counts[bin]++;
      uniformCounts[frozen[i + 3]]++;
      maxError = Math.max(maxError, frozen[i + 2]);
      solidAngleIntegral += frozen[i + 1] * (2 * Math.PI / SAMPLE_COUNT);
    }
    check(maxError < 2e-5, 'Concentric disk mapping failed to round-trip');
    let integral = 0;
    let maxFrequencyZ = 0;
    let maxUniformZ = 0;
    for (let i = 0; i < bins; i++) {
      const p = frozen[header + (i + 1) * 4];
      integral += p;
      maxFrequencyZ = Math.max(maxFrequencyZ, Math.abs(counts[i] - SAMPLE_COUNT * p) / Math.sqrt(SAMPLE_COUNT * p * (1 - p)));
      const uniform = 1 / bins;
      maxUniformZ = Math.max(maxUniformZ, Math.abs(uniformCounts[i] - SAMPLE_COUNT * uniform) /
        Math.sqrt(SAMPLE_COUNT * uniform * (1 - uniform)));
    }
    check(Math.abs(integral - 1) < 1e-6, 'Guide PDF does not integrate to one');
    check(Math.abs(solidAngleIntegral - 1) < 0.02, 'Solid-angle PDF does not integrate to one');
    check(maxFrequencyZ < 5 && maxUniformZ < 5, 'Unexpected sample frequencies');
    encoder = device.createCommandEncoder();
    dispatch(encoder, 'train');
    dispatch(encoder, 'state');
    const preUpdate = await read(encoder);
    check(preUpdate[header + 2] === 10, 'Observations changed the frozen distribution');
    encoder = device.createCommandEncoder();
    guide.encodeUpdate(encoder);
    dispatch(encoder, 'state');
    const expectedMean = (256 * 0.875 * 10 + 64 * 2) / (256 * 0.875 + 64);
    check(Math.abs((await read(encoder))[header + 2] - expectedMean) < 0.005,
      'The update did not weight the new batch by its observation count');
    encoder = device.createCommandEncoder();
    for (let i = 0; i < 96; i++) guide.encodeUpdate(encoder);
    dispatch(encoder, 'state');
    const retired = await read(encoder);
    check(retired[coarse] >= 0xffffffff && retired[coarse + 1] >= 0xffffffff, 'Coarse slots were not reclaimed');
    check(retired[header] >= 0xffffffff && retired[header + 1] >= 0xffffffff, 'Inactive cells were not reclaimed');
    encoder = device.createCommandEncoder();
    dispatch(encoder, 'seed');
    guide.encodeUpdate(encoder);
    dispatch(encoder, 'state');
    check((await read(encoder))[header + 2] === 10, 'Reused slot inherited a stale mean');
    encoder = device.createCommandEncoder();
    guide.encodeReset(encoder);
    dispatch(encoder, 'state');
    const reset = await read(encoder);
    check(reset[header] >= 0xffffffff && reset[coarse] >= 0xffffffff, 'Reset left a readable cell');
    return {grid, normalBuckets, integral, solidAngleIntegral, maxError, maxFrequencyZ, maxUniformZ};
  } finally {
    data.destroy();
    staging.destroy();
    guide.dispose();
  }
}

export async function runPathGuidingGridTests() {
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw new Error('WebGPU is unavailable');
  const device = await adapter.requestDevice();
  device.pushErrorScope('validation');
  try {
    const grids = [];
    for (const grid of [4, 6, 8] as const) {
      for (const normalBuckets of [6, 14, 26] as const) grids.push(await testGrid(device, grid, normalBuckets));
    }
    return {grids};
  } finally {
    const error = await device.popErrorScope();
    device.destroy();
    if (error) throw new Error(error.message);
  }
}
