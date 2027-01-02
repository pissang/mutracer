import type {WGPUShaderCache} from './WGPUShaderCache.js';
import {CONTINUATION_BINDING, graphBlock, graphSlotsForStride, WORKGROUP_SIZE} from './continuationLayout.js';
import type {ContinuationResources, MaterialStages} from './volumeContinuation.js';
import type {WGPUAov} from './WGPUAov.js';
import {QUERY_LAYERS} from './wgsl/queuedQuery.wgsl.js';
import {setResourceTable, resourceTableLayout, type ResourceTable} from './wgpuBindless.js';

export async function compileTraceAovs(device: GPUDevice, cache: WGPUShaderCache, trace: GPUComputePipeline,
  stage: GPUProgrammableStage, options: {queued: boolean; bindless: boolean; reflectance: boolean; compact: boolean; primary: boolean}) {
  const {bindless, reflectance, compact, primary} = options;
  const groupIndex = bindless ? 2 : 3;
  const output = device.createBindGroupLayout({entries: [
    ...queryLayout(options.queued),
    {binding: 5, visibility: GPUShaderStage.COMPUTE, buffer: {type: 'storage'}},
    {binding: 6, visibility: GPUShaderStage.COMPUTE, buffer: {type: 'storage'}},
    {binding: 7, visibility: GPUShaderStage.COMPUTE, buffer: {type: 'read-only-storage'}},
    {binding: 8, visibility: GPUShaderStage.COMPUTE, buffer: {type: 'uniform'}},
    {binding: 9, visibility: GPUShaderStage.COMPUTE, buffer: {type: 'read-only-storage'}}
  ]});
  const descriptor = {bindGroupLayouts: Array.from({length: groupIndex}, (_, i) => trace.getBindGroupLayout(i)).concat(output)};
  const layout = device.createPipelineLayout(bindless ? resourceTableLayout(descriptor) : descriptor);
  const compute = {...stage, constants: {...stage.constants, DEPTH_QUERY_MODE: 1, AOV_REFLECTANCE: reflectance ? 1 : 0, AOV_COMPACT: compact ? 1 : 0, AOV_PRIMARY: primary ? 1 : 0}};
  // Keep the UI responsive during first use, and reuse both variants across
  // preview/final target changes rather than recreating synchronous pipelines.
  return Promise.all([
    cache.createComputePipelineAsync({label: 'AOV accumulation', layout, compute: {...compute, entryPoint: 'aovTrace'}}),
    cache.createComputePipelineAsync({label: 'AOV center', layout, compute: {...compute, entryPoint: 'aovTraceCenter'}})
  ]);
}

export interface QueryQueue {
  queue: NonNullable<ContinuationResources['current']>;
  material: MaterialStages;
  layered: boolean;
}

export function queryLayout(queued: boolean): GPUBindGroupLayoutEntry[] {
  return queued ? [{binding: CONTINUATION_BINDING, visibility: GPUShaderStage.COMPUTE, buffer: {type: 'storage'}}] : [];
}
export function queryBinding(queued?: QueryQueue): GPUBindGroupEntry[] {
  return queued ? [{binding: CONTINUATION_BINDING, resource: {buffer: queued.queue.buffer}}] : [];
}

export function dispatchQuery(pass: GPUComputePassEncoder, pipeline: GPUComputePipeline, groups: GPUBindGroup[],
  groupIndex: number, output: GPUBindGroup, x: number, y: number, queued?: QueryQueue) {
  queued?.queue.reset(pass);
  pass.setPipeline(pipeline);
  for (let i = 0; i < groupIndex; i++) pass.setBindGroup(i, groups[i]);
  pass.setBindGroup(groupIndex, output);
  pass.dispatchWorkgroups(x, y);
  if (!queued) return;
  const {queue, material, layered} = queued;
  // Beauty and queries run serially. Each uses its own output group but
  // evaluates the same hit records with the installed beauty graph pipelines.
  for (let wave = 0; wave < (layered ? QUERY_LAYERS : 1); wave++) {
    queue.prepare(pass);
    pass.setBindGroup(0, groups[0]);
    pass.setBindGroup(groupIndex, groups[groupIndex]);
    for (const evaluator of material.stages) {
      pass.setPipeline(evaluator);
      pass.dispatchWorkgroupsIndirect(queue.args, 0);
    }
    pass.setPipeline(pipeline);
    pass.setBindGroup(groupIndex, output);
    pass.dispatchWorkgroupsIndirect(queue.args, 0);
  }
}

// Display and trace resolution may differ. Never issue more primary lanes
// than there are slots, even when the device caps the shared scratch buffer.
export function queryTiles(width: number, height: number, slots?: number) {
  const edge = WORKGROUP_SIZE;
  const w = Math.ceil(width / edge), h = Math.ceil(height / edge);
  const capacity = slots === undefined ? w * h : Math.floor(slots / graphBlock);
  if (capacity < 1) throw new RangeError('AOV queue cannot hold one workgroup.');
  const columns = Math.min(w, capacity), rows = Math.floor(capacity / columns);
  const tiles = [];
  for (let y = 0; y < h; y += rows) for (let x = 0; x < w; x += columns) {
    tiles.push({offsetX: x * edge, offsetY: y * edge, x: Math.min(columns, w - x), y: Math.min(rows, h - y)});
  }
  return tiles;
}

export function runAov(device: GPUDevice, pipeline: GPUComputePipeline, groups: GPUBindGroup[], state: WGPUAov,
  sample: number, mask: number, history: GPUBufferBinding, textures?: {table?: ResourceTable}, queued?: QueryQueue) {
  const groupIndex = textures ? 2 : 3;
  const encoder = device.createCommandEncoder({label: 'AOV'}), pass = encoder.beginComputePass({label: 'AOV'});
  if (textures?.table) setResourceTable(pass, textures.table);
  const slots = queued && graphSlotsForStride(queued.material.stride, queued.queue.buffer.size);
  const uniforms = [];
  for (const {offsetX, offsetY, x, y} of queryTiles(state.width, state.height, slots)) {
    const data = [state.width, state.height, sample, mask];
    if (queued) data.push(offsetX, offsetY, 0, 0);
    const parameters = device.createBuffer({size: data.length * 4, usage: GPUBufferUsage.UNIFORM, mappedAtCreation: true});
    new Uint32Array(parameters.getMappedRange()).set(data);
    parameters.unmap();
    uniforms.push(parameters);
    const output = device.createBindGroup({layout: pipeline.getBindGroupLayout(groupIndex), entries: [
      {binding: 5, resource: state.accumulationBinding}, {binding: 6, resource: {buffer: state.center!}},
      {binding: 7, resource: {buffer: state.scene!}}, {binding: 8, resource: {buffer: parameters}}, {binding: 9, resource: history},
      ...queryBinding(queued)
    ]});
    dispatchQuery(pass, pipeline, groups, groupIndex, output, x, y, queued);
  }
  pass.end();
  device.queue.submit([encoder.finish()]);
  for (const buffer of uniforms) buffer.destroy();
}
