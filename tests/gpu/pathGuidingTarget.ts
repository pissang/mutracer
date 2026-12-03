import {WGPUPathGuiding} from '../../src/renderer/WGPUPathGuiding.js';
import {pathGuidingWgsl} from '../../src/renderer/wgsl/pathGuiding.wgsl.js';

export async function runPathGuidingTargetTest() {
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw new Error('WebGPU is unavailable');
  const device = await adapter.requestDevice();
  device.pushErrorScope('validation');
  const guide = new WGPUPathGuiding(device, {target: true, capacity: 32, cellSize: 0.25});
  const size = 64;
  const output = device.createBuffer({size, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC});
  const staging = device.createBuffer({size, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ});
  try {
    const code = pathGuidingWgsl(6, 0, 0, guide.coarseCapacity, 26, true, 'vmf', true, 4) + /* wgsl */ `
@group(0) @binding(1) var<storage, read_write> results: array<vec4f>;
const START = vec3f(-0.125, 0.375, 0.125);
const HIT = vec3f(0.25, 0.375, 1.125);
const NORMAL = vec3f(0.0, 0.0, 1.0);
const SIZE = 0.25;
fn fineKey() -> u32 { return guideKey(START, guideAxis(NORMAL), 0u, SIZE); }
fn coarseKey() -> u32 { return guideKey(START, guideAxis(NORMAL), 2u, SIZE); }

@compute @workgroup_size(64)
fn train(@builtin(global_invocation_id) id: vec3u) {
  let slot = guideClaim(fineKey(), coarseKey(), false, guideParentOffsetCode(START, SIZE));
  let direction = guidePackDirection(normalize(HIT - START));
  let finite = vec4f((HIT - guideCellCenter(START, SIZE)) / (GUIDE_TARGET_RANGE * SIZE), 1.0);
  guideObserve(slot, direction, 2.0, select(vec4f(0.0), finite, id.x != 0u));
}

@compute @workgroup_size(1)
fn inspect() {
  let fine = guideFind(fineKey(), false);
  let coarse = guideFind(coarseKey(), true);
  let origin = START + vec3f(0.25, 0.0, 0.0);
  let fineFrame = GuideQueryFrame(origin, NORMAL, guideCellCenter(START, SIZE), SIZE);
  let coarseFrame = GuideQueryFrame(origin, NORMAL, guideCellCenter(START, 4.0 * SIZE), 4.0 * SIZE);
  let nearestFrame = GuideQueryFrame(HIT - vec3f(0.0, 0.0, 0.15), NORMAL, fineFrame.center, SIZE);
  let near = guideVmfProposal(fine, 1u, NORMAL, 0.8, nearestFrame);
  let far = guideVmfProposal(fine, 1u, NORMAL, 0.8, fineFrame);
  let parent = guideVmfProposal(coarse, 1u, NORMAL, 0.8, coarseFrame);
  let reverseFrame = GuideQueryFrame(origin, -NORMAL, fineFrame.center, SIZE);
  let reverse = guideVmfProposal(fine, 1u, NORMAL, 0.8, reverseFrame);
  results[0] = vec4f(f32(arrayLength(&guidingCells)), f32(fine), f32(coarse), guideStoredTarget(fine, 1u).w);
  results[1] = vec4f(far.mean, far.kappa);
  results[2] = vec4f(parent.mean, near.kappa);
  results[3] = vec4f(reverse.mean, reverse.kappa);
}
`;
    const module = device.createShaderModule({code});
    const compilation = await module.getCompilationInfo();
    const errors = compilation.messages.filter(message => message.type === 'error');
    if (errors.length) throw new Error(errors.map(message => message.message).join('\n'));
    const layout = device.createBindGroupLayout({entries: [0, 1].map(binding => ({
      binding, visibility: GPUShaderStage.COMPUTE, buffer: {type: 'storage'}
    }))});
    const pipelineLayout = device.createPipelineLayout({bindGroupLayouts: [layout]});
    const group = device.createBindGroup({layout, entries: [
      {binding: 0, resource: {buffer: guide.buffer}}, {binding: 1, resource: {buffer: output}}
    ]});
    const encoder = device.createCommandEncoder();
    function dispatch(entryPoint: string) {
      const pipeline = device.createComputePipeline({layout: pipelineLayout, compute: {module, entryPoint}});
      const pass = encoder.beginComputePass();
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, group);
      pass.dispatchWorkgroups(1);
      pass.end();
    }
    dispatch('train');
    guide.encodeUpdate(encoder);
    dispatch('inspect');
    encoder.copyBufferToBuffer(output, 0, staging, 0, size);
    device.queue.submit([encoder.finish()]);
    await staging.mapAsync(GPUMapMode.READ);
    const values = Array.from(new Float32Array(staging.getMappedRange()));
    const [cells, fine, coarse, finiteShare] = values;
    if (cells !== 32 || guide.buffer.size !== 32 * 128 || fine < guide.coarseCapacity || coarse >= guide.coarseCapacity ||
        Math.abs(finiteShare - 63 / 64) > 0.0001) throw new Error('Incorrect cell layout or finite mass: ' + values);
    if (Math.abs(values[4] / values[6] - 0.125) > 0.001 ||
        Math.abs(values[8] / values[10] - 0.125) > 0.001) throw new Error('Fine or coarse target reprojection failed: ' + values);
    if (!(values[11] < values[7] && values[7] < values[15]) ||
        Math.abs(values[12] / values[14] - 0.375) > 0.001) throw new Error('Distance prior or back-face fallback failed: ' + values);
    return {bytes: guide.buffer.size, cells, finiteShare, kappa: {near: values[11], far: values[7], fallback: values[15]}};
  } finally {
    guide.dispose();
    output.destroy();
    staging.destroy();
    const error = await device.popErrorScope();
    device.destroy();
    if (error) throw new Error(error.message);
  }
}
