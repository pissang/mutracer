import {ACTIVE_TRANSMISSION_BIT, wgpuSceneFeatureFlags} from './WGPUSceneFeatures.js';
import {MATERIAL_SHADER_CAPABILITIES} from './shaderCapabilities.js';
import {researchTransport} from './researchTransport.js';
import {samplingPatternCode} from './sampling.js';

import {materialWaveLimit, supportsSurfaceDepth, graphBytes, graphBlock, graphHeader, graphMaxMiB, WORKGROUP_SIZE,
  graphSlotsForStride, compactGraphStride, argsBytes, bufferBytes, continuationCapacity, continuationDispatch, type VolumeContinuation} from './continuationLayout.js';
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
    limits.maxBufferSize >= graphBytes && limits.maxComputeWorkgroupsPerDimension * edge * edge >= graphSlotsForStride(compactGraphStride);
}

// One ticket per padded camera lane. Later waves reuse the same slots.
export function graphQueueBytes(limits: GPUSupportedLimits, stride: number, width: number, height: number) {
  const groups = Math.ceil(width / WORKGROUP_SIZE) * Math.ceil(height / WORKGROUP_SIZE);
  const bound = Math.min(graphMaxMiB * 1024 * 1024 - argsBytes, limits.maxBufferSize, limits.maxStorageBufferBindingSize);
  const slots = Math.min(graphSlotsForStride(stride, bound),
    Math.min(Math.max(1, groups), limits.maxComputeWorkgroupsPerDimension) * graphBlock);
  return graphHeader + slots * stride;
}

function createStages(device: GPUDevice, edge: number, buffer: GPUBuffer, args: GPUBuffer, graph: boolean) {
  const module = device.createShaderModule({label: 'Volume continuation dispatch', code: continuationDispatch(edge, false, graph)});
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

function createContinuation(device: GPUDevice, edge: number, mode: TraceContinuation | 'material', size: number) {
  const usage = GPUBufferUsage.STORAGE | (mode === 'count' || mode === 'material' ? GPUBufferUsage.COPY_SRC : 0);
  const buffer = device.createBuffer({label: 'Volume continuation', size, usage});
  let indirect: GPUBuffer | undefined;
  try {
    const args = indirect = device.createBuffer({
      label: 'Volume continuation arguments', size: argsBytes, usage: usage | GPUBufferUsage.INDIRECT
    });
    return {
      ...createStages(device, edge, buffer, args, mode === 'material'), mode, buffer, args, bytes: size + argsBytes,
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
    if (this.current?.mode === mode && this.current.buffer.size === size) return;
    this.dispose();
    this.current = createContinuation(device, edge, mode, size);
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

// Use the current graph and materials for the wave budget and guide work.
// Compiled capabilities may also cover lobes that are inactive this frame.
export function materialDispatchState(constants: Record<string, boolean | number>) {
  const mask = Number(constants.MATERIAL_CAPABILITIES);
  const transmission = !!(mask & MATERIAL_SHADER_CAPABILITIES.transmission);
  const flags = wgpuSceneFeatureFlags(constants) | (transmission ? ACTIVE_TRANSMISSION_BIT : 0);
  const opaque = !constants.HAS_ALPHA && !constants.HAS_SUBSURFACE && !transmission;
  const replay = !!constants.HAS_VOLUMES && (!!constants.HAS_ALPHA || !!(mask & MATERIAL_SHADER_CAPABILITIES.metal));
  return {flags, opaque, replay, transmission};
}

export interface MaterialStages {
  stages: readonly GPUComputePipeline[];
  stride: number;
  paired: boolean;
  guide?: GPUComputePipeline;
  alpha: boolean;
}

export function materialStages(stages: GPUComputePipeline[], constants: Record<string, boolean | number>,
  hooks: import('./wgsl/materialShaderHooks.js').MaterialShaderHooks, guide?: GPUComputePipeline): MaterialStages {
  const stride = hooks.graphStride;
  if (!stride) throw new Error('Deferred materials require a queue record size.');
  const alpha = !!constants.HAS_ALPHA;
  return {stages, stride, guide, paired: !!hooks.queuedPair, alpha};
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
  queue?.reset(pass);
  bindTrace(pass, pipeline, groups);
  if (owner) researchTransport()?.capture(owner);
  pass.dispatchWorkgroups(Math.ceil(width / edge), Math.ceil(height / edge), 1);
  if (!queue) return;
  const guide = material?.guides && material.guide;
  const limit = material
    ? materialWaveLimit(material.bounces, material.volume, material.opaque, material.replay || (material.guides && material.paired), material.alpha) : 1;
  const waves = Math.min(limit, material?.waveBudget || limit);
  for (let i = 0; i < waves; i++) {
    queue.prepare(pass);
    // Prepare replaces only group zero. All trace and material pipelines
    // share the remaining groups for the lifetime of this compute pass.
    pass.setBindGroup(0, groups[0]);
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
