import {researchTransport} from './researchTransport.js';
import {samplingPatternCode} from './sampling.js';

export type VolumeContinuation = 'compact' | 'count';
export const CONTINUATION_BINDING = 15;
// The producer and both dispatch stages bind the same header. The runtime
// array starts on the next 16-byte boundary; reflection checks that offset.
export const queueHeaderFields = /* wgsl */ `
  count: atomic<u32>, resume: u32, attempted: u32,
  medium: atomic<u32>, other: atomic<u32>, resumed: atomic<u32>,`;
export const CONTINUATION_HEADER_BYTES = 32;
export const CONTINUATION_BYTES = 128;
const argsBytes = 3 * Uint32Array.BYTES_PER_ELEMENT;
const budget = 64 * 1024 * 1024;
export const continuationCapacity = Math.floor((budget - CONTINUATION_HEADER_BYTES - argsBytes) / CONTINUATION_BYTES);
const bufferBytes = CONTINUATION_HEADER_BYTES + CONTINUATION_BYTES * continuationCapacity;

// Fixed per pass. The other inputs are part of the trace variant signature.
// The atlas trace binds four scene buffers, analytic lights and four outputs.
export function continuationMode(requested: VolumeContinuation | undefined, limits: GPUSupportedLimits,
  constants: Record<string, boolean | number>, edge: number, incompatible: boolean) {
  if (!requested || incompatible || !constants.HAS_VOLUMES || !constants.SINGLE_VOLUME_BOX ||
      constants.SPECTRAL || constants.SAMPLING_PATTERN !== samplingPatternCode('sobol')) return;
  if (limits.maxStorageBuffersPerShaderStage >= 10 &&
      limits.maxStorageBufferBindingSize >= bufferBytes && limits.maxBufferSize >= bufferBytes &&
      limits.maxComputeWorkgroupsPerDimension * edge * edge >= continuationCapacity) return requested;
}

function createStages(device: GPUDevice, edge: number, buffer: GPUBuffer, args: GPUBuffer) {
  const lanes = edge * edge;
  const module = device.createShaderModule({label: 'Volume continuation dispatch', code: /* wgsl */ `
    struct Header { ${queueHeaderFields} }
    @group(0) @binding(0) var<storage, read_write> q: Header;
    @group(0) @binding(1) var<storage, read_write> args: array<u32>;
    @compute @workgroup_size(1) fn reset() {
      atomicStore(&q.count, 0u);
      q.resume = 0u;
      atomicStore(&q.medium, 0u);
      atomicStore(&q.other, 0u);
      atomicStore(&q.resumed, 0u);
    }
    @compute @workgroup_size(1) fn prepare() {
      q.attempted = atomicLoad(&q.count);
      let valid = min(q.attempted, ${continuationCapacity}u);
      atomicStore(&q.count, valid);
      q.resume = 1u;
      args[0] = (valid + ${lanes - 1}u) / ${lanes}u;
      args[1] = 1; args[2] = 1;
    }`});
  function stage(entryPoint: string, buffers: GPUBuffer[]) {
    const pipeline = device.createComputePipeline({layout: 'auto', compute: {module, entryPoint}});
    const group = device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: buffers.map((buffer, binding) => ({binding, resource: {buffer}}))
    });
    return (pass: GPUComputePassEncoder) => {
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, group);
      pass.dispatchWorkgroups(1);
    };
  }
  return {reset: stage('reset', [buffer]), prepare: stage('prepare', [buffer, args])};
}

function createContinuation(device: GPUDevice, edge: number, mode: VolumeContinuation) {
  const usage = GPUBufferUsage.STORAGE | (mode === 'count' ? GPUBufferUsage.COPY_SRC : 0);
  const buffer = device.createBuffer({label: 'Volume continuation', size: bufferBytes, usage});
  let indirect: GPUBuffer | undefined;
  try {
    const args = indirect = device.createBuffer({
      label: 'Volume continuation arguments', size: argsBytes, usage: usage | GPUBufferUsage.INDIRECT
    });
    return {
      ...createStages(device, edge, buffer, args), buffer, args, bytes: bufferBytes + argsBytes,
      dispose() { buffer.destroy(); args.destroy(); }
    };
  } catch (error) {
    indirect?.destroy();
    buffer.destroy();
    throw error;
  }
}

// One scratch queue per device pass, independent of target size. Dispatches are
// serialized on the same command queue. Never allocate in speculative compiles.
export class ContinuationResources {
  current?: ReturnType<typeof createContinuation>;

  use(device: GPUDevice, edge: number, mode?: VolumeContinuation) {
    if (mode) this.current ??= createContinuation(device, edge, mode);
    else this.dispose();
  }

  dispose() {
    this.current?.dispose();
    this.current = undefined;
  }
}

function bindTrace(pass: GPUComputePassEncoder, pipeline: GPUComputePipeline, groups: GPUBindGroup[]) {
  pass.setPipeline(pipeline);
  for (let i = 0; i < groups.length; i++) pass.setBindGroup(i, groups[i]);
}

export function dispatchTrace(pass: GPUComputePassEncoder, pipeline: GPUComputePipeline,
  groups: GPUBindGroup[], width: number, height: number, edge: number,
  queue?: ReturnType<typeof createContinuation>, owner?: object) {
  queue?.reset(pass);
  bindTrace(pass, pipeline, groups);
  if (owner) researchTransport()?.capture(owner);
  pass.dispatchWorkgroups(Math.ceil(width / edge), Math.ceil(height / edge), 1);
  if (queue) {
    queue.prepare(pass);
    bindTrace(pass, pipeline, groups);
    pass.dispatchWorkgroupsIndirect(queue.args, 0);
  }
}
