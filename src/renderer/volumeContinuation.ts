import {getTargetShaderCache} from './WGPUShaderCache.js';
import {researchTransport} from './researchTransport.js';
import {samplingPatternCode} from './sampling.js';

import {materialWaveLimit, supportsSurfaceDepth, graphBytes, graphBlock, graphHeader, graphMaxMiB, WORKGROUP_SIZE,
  graphSlotsForStride, compactHitGraphStride, argsBytes, bufferBytes, continuationCapacity, continuationDispatch, type VolumeContinuation} from './continuationLayout.js';
export {CONTINUATION_BINDING, CONTINUATION_HEADER_BYTES, CONTINUATION_BYTES, continuationCapacity, type VolumeContinuation} from './continuationLayout.js';

export type TraceContinuation = VolumeContinuation | 'surface';

export function requestedContinuation(mode: TraceContinuation | undefined, bounces: number) {
  return mode === 'surface' && !supportsSurfaceDepth(bounces) ? undefined : mode;
}

// The mode participates in the trace variant signature.
// The atlas trace binds four scene buffers, analytic lights and four outputs.
export function continuationMode(requested: TraceContinuation | undefined, limits: GPUSupportedLimits,
  constants: Record<string, boolean | number>, edge: number, incompatible: boolean) {
  if (!requested || incompatible || constants.SPECTRAL || constants.SAMPLING_PATTERN !== samplingPatternCode('sobol')) return;
  if (requested === 'surface' ? constants.HAS_VOLUMES : !constants.HAS_VOLUMES || !constants.SINGLE_VOLUME_BOX) return;
  if (limits.maxStorageBuffersPerShaderStage >= 10 &&
      limits.maxStorageBufferBindingSize >= bufferBytes && limits.maxBufferSize >= bufferBytes &&
      limits.maxComputeWorkgroupsPerDimension * edge * edge >= continuationCapacity) return requested;
}

export function fitsMaterialQueue(limits: GPUSupportedLimits, edge: number) {
  return limits.maxStorageBuffersPerShaderStage >= 10 && limits.maxStorageBufferBindingSize >= graphBytes &&
    limits.maxBufferSize >= graphBytes && limits.maxComputeWorkgroupsPerDimension * edge * edge >= graphSlotsForStride(compactHitGraphStride);
}

// One ticket per padded camera lane. Later waves reuse the same slots.
export function graphQueueBytes(limits: GPUSupportedLimits, stride: number, width: number, height: number) {
  const groups = Math.ceil(width / WORKGROUP_SIZE) * Math.ceil(height / WORKGROUP_SIZE);
  const bound = Math.min(graphMaxMiB * 1024 * 1024 - argsBytes, limits.maxBufferSize, limits.maxStorageBufferBindingSize);
  const slots = Math.min(graphSlotsForStride(stride, bound),
    Math.min(Math.max(1, groups), limits.maxComputeWorkgroupsPerDimension) * graphBlock);
  return graphHeader + slots * stride;
}

interface MaterialControls {index: number; layout: GPUPipelineLayout}

function createStages(device: GPUDevice, edge: number, buffer: GPUBuffer, args: GPUBuffer, controls?: MaterialControls) {
  const index = controls?.index ?? 0;
  const cache = getTargetShaderCache(device);
  const module = cache.createShaderModule({label: 'Volume continuation dispatch', code: continuationDispatch(edge, false, !!controls, index)});
  function stage(entryPoint: string, buffers: GPUBuffer[]) {
    const pipeline = cache.createComputePipeline({layout: controls?.layout ?? 'auto', compute: {module, entryPoint}});
    const group = device.createBindGroup({
      layout: pipeline.getBindGroupLayout(index),
      entries: buffers.map((buffer, binding) => ({binding, resource: {buffer}}))
    });
    return (pass: GPUComputePassEncoder) => {
      pass.setPipeline(pipeline);
      pass.setBindGroup(index, group);
      pass.dispatchWorkgroups(1);
    };
  }
  return {controls, reset: stage('reset', controls ? [buffer, args] : [buffer]), prepare: stage('prepare', [buffer, args])};
}

function createContinuation(device: GPUDevice, edge: number, mode: TraceContinuation | 'material', size: number, controls?: MaterialControls) {
  const usage = GPUBufferUsage.STORAGE | (mode === 'count' || mode === 'material' ? GPUBufferUsage.COPY_SRC : 0);
  const buffer = device.createBuffer({label: 'Volume continuation', size, usage});
  let indirect: GPUBuffer | undefined;
  try {
    const args = indirect = device.createBuffer({
      label: 'Volume continuation arguments', size: argsBytes, usage: usage | GPUBufferUsage.INDIRECT
    });
    return {
      ...createStages(device, edge, buffer, args, controls), mode, buffer, args, bytes: size + argsBytes,
      dispose() { buffer.destroy(); args.destroy(); }
    };
  } catch (error) {
    indirect?.destroy();
    buffer.destroy();
    throw error;
  }
}

// One scratch queue per device pass. Dispatches on different targets are
// serialized on the same command queue. Never allocate in speculative compiles.
export class ContinuationResources {
  current?: ReturnType<typeof createContinuation>;

  use(device: GPUDevice, edge: number, request?: TraceContinuation | MaterialStages, width = 1, height = 1) {
    if (!request) return this.dispose();
    const mode = typeof request === 'string' ? request : 'material';
    const size = typeof request === 'string' ? bufferBytes : graphQueueBytes(device.limits, request.stride, width, height);
    const controls = typeof request === 'string' ? undefined : request.controls;
    const current = this.current;
    if (current?.mode === mode && current.buffer.size === size) {
      if (current.controls?.layout !== controls?.layout) {
        this.current = {...current, ...createStages(device, edge, current.buffer, current.args, controls)};
      }
      return;
    }
    this.dispose();
    this.current = createContinuation(device, edge, mode, size, controls);
  }

  dispose() {
    this.current?.dispose();
    this.current = undefined;
  }
}

export interface MaterialStages {
  controls: MaterialControls;
  stages: readonly GPUComputePipeline[];
  stride: number;
  paired: boolean;
  guide?: GPUComputePipeline;
}

export function materialStages(stages: GPUComputePipeline[],
  hooks: import('./wgsl/materialShaderHooks.js').MaterialShaderHooks, controls: MaterialControls, guide?: GPUComputePipeline): MaterialStages {
  const stride = hooks.graphStride;
  if (!stride) throw new Error('Deferred materials require a queue record size.');
  return {stages, controls, stride, guide, paired: !!hooks.queuedPair};
}

interface MaterialDispatch {
  stages: readonly GPUComputePipeline[];
  bounces: number;
  volume: boolean;
  waveBudget: number;
  paired?: boolean;
  guide?: GPUComputePipeline;
  replay?: boolean;
  alpha?: boolean;
  guides?: boolean;
  opaque: boolean;
}

export function dispatchTrace(pass: GPUComputePassEncoder, pipeline: GPUComputePipeline,
  groups: GPUBindGroup[], width: number, height: number, edge: number,
  queue?: ReturnType<typeof createContinuation>, owner?: object, material?: MaterialDispatch) {
  const slot = queue?.controls?.index ?? 0;
  for (let i = 0; i < slot; i++) pass.setBindGroup(i, groups[i]);
  queue?.reset(pass);
  pass.setPipeline(pipeline);
  for (let i = slot; i < groups.length; i++) pass.setBindGroup(i, groups[i]);
  if (owner) researchTransport()?.capture(owner);
  pass.dispatchWorkgroups(Math.ceil(width / edge), Math.ceil(height / edge), 1);
  if (!queue) return;
  const guide = material?.guides && material.guide;
  const limit = material
    ? materialWaveLimit(material.bounces, material.volume, material.opaque, material.replay || (material.guides && material.paired), material.alpha) : 1;
  const waves = Math.min(limit, material?.waveBudget || limit);
  for (let i = 0; i < waves; i++) {
    queue.prepare(pass);
    pass.setBindGroup(slot, groups[slot]);
    if (material) for (const graph of material.stages) {
      pass.setPipeline(graph);
      pass.dispatchWorkgroupsIndirect(queue.args, 0);
    }
    pass.setPipeline(pipeline);
    pass.dispatchWorkgroupsIndirect(queue.args, 0);
    // Beauty hands its finished slot directly to the guide. A path that
    // never hit a graph uses its first ticket to start the walk.
    if (guide) {
      pass.setPipeline(guide);
      pass.dispatchWorkgroupsIndirect(queue.args, 0);
    }
  }
}
