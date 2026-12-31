import {researchTransport} from './researchTransport.js';
import {samplingPatternCode} from './sampling.js';

import {PATH_EVENTS_PER_BOUNCE, supportsSurfaceDepth, materialWaves, graphBytes, graphCapacity, argsBytes, bufferBytes, continuationCapacity, continuationDispatch, type VolumeContinuation} from './continuationLayout.js';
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
    limits.maxBufferSize >= graphBytes && limits.maxComputeWorkgroupsPerDimension * edge * edge >= graphCapacity;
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

function createContinuation(device: GPUDevice, edge: number, mode: TraceContinuation | 'material') {
  const usage = GPUBufferUsage.STORAGE | (mode === 'count' || mode === 'material' ? GPUBufferUsage.COPY_SRC : 0);
  const size = mode === 'material' ? graphBytes : bufferBytes;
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

// One scratch queue per device pass, independent of target size. Dispatches are
// serialized on the same command queue. Never allocate in speculative compiles.
export class ContinuationResources {
  current?: ReturnType<typeof createContinuation>;

  use(device: GPUDevice, edge: number, mode?: TraceContinuation | 'material') {
    if (this.current?.mode !== mode) this.dispose();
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

interface MaterialDispatch {
  stages: readonly GPUComputePipeline[];
  bounces: number;
  volume: boolean;
  singleWave: boolean;
}

function materialWaveCount(material: MaterialDispatch) {
  const {stages, bounces, volume, singleWave} = material;
  if (singleWave) return 1;
  // Direct evaluation covers the primary, each scatter and the final query.
  // Sorted volume paths also suspend on transparent layers. The receipt
  // rejects any path still pending after the last dispatch.
  if (stages.length === 1) return Math.min(materialWaves, bounces + 2);
  return volume ? materialWaves : Math.min(materialWaves, bounces * PATH_EVENTS_PER_BOUNCE + 1);
}

export function dispatchTrace(pass: GPUComputePassEncoder, pipeline: GPUComputePipeline,
  groups: GPUBindGroup[], width: number, height: number, edge: number,
  queue?: ReturnType<typeof createContinuation>, owner?: object, material?: MaterialDispatch) {
  queue?.reset(pass);
  bindTrace(pass, pipeline, groups);
  if (owner) researchTransport()?.capture(owner);
  pass.dispatchWorkgroups(Math.ceil(width / edge), Math.ceil(height / edge), 1);
  if (!queue) return;
  const waves = material ? materialWaveCount(material) : 1;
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
  }
}
