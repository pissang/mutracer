import {expect, it, vi} from 'vitest';
import {traceQueryStage} from '../../src/renderer/traceCompilation';
import {makeShaderDataDefinitions} from 'webgpu-utils';
import {CONTINUATION_BINDING, argsBytes, graphMiB, graphBytes, graphCapacity, graphHeader, graphReceiptBytes, graphBins, graphStride,
  continuationDispatch, materialWaves, WORKGROUP_SIZE} from '../../src/renderer/continuationLayout';
import {deferredTrace, deferGraph, supportsDeferredResults} from '../../src/renderer/materialGraph/deferred';
import {emptyGraphIR, graphCategories, graphTerminals} from '../../src/renderer/materialGraph/ir';
import {captureMaterialQueue, completeMaterialQueue, pendingMaterialChecks} from '../../src/renderer/materialReceipt';
import {dispatchTrace} from '../../src/renderer/volumeContinuation';

it('matches the hit buffer to both indirect dispatch layouts', () => {
  vi.stubGlobal('GPUShaderStage', {COMPUTE: 4});
  try {
    const {structs, storages} = makeShaderDataDefinitions(deferredTrace(true, true, true));
    expect(storages.graphQ.binding).toBe(CONTINUATION_BINDING);
    expect(structs.GraphQueue.fields.paths.offset).toBe(graphHeader);
    expect(structs.GraphQueue.fields.bins.offset).toBe(graphReceiptBytes);
    expect(graphHeader - graphReceiptBytes).toBe(graphBins * Uint32Array.BYTES_PER_ELEMENT);
    expect(structs.GraphHit.size).toBe(graphStride);
    expect(graphBytes).toBe(graphHeader + graphCapacity * graphStride);
    expect(graphBytes + argsBytes).toBeLessThanOrEqual(graphMiB * 1024 * 1024);
    expect(graphBytes + argsBytes + graphStride).toBeGreaterThan(graphMiB * 1024 * 1024);
    const {firstIndex, secondIndex, shading, extra} = structs.GraphHit.fields;
    expect(firstIndex.offset).toBe(shading.offset + 12);
    expect(secondIndex.offset).toBe(extra.offset + 12);
    for (const draw of [false, true]) {
      const {structs} = makeShaderDataDefinitions(continuationDispatch(WORKGROUP_SIZE, draw, true));
      expect(structs.Header.fields.records.offset).toBe(graphHeader);
    }
  } finally {
    vi.unstubAllGlobals();
  }
});

it('only coalesces normal outputs that refer to exactly the same edge', () => {
  const graph = emptyGraphIR();
  graph.terminal.push(graphTerminals.indexOf('normal'), 0, 0, graphTerminals.indexOf('coatNormal'), 0, 0);
  graph.nodes.push(graphCategories.indexOf('constant'), 0, 0, 0, 0);
  expect(deferGraph(graph)).toBe(false);
  const node = graph.nodes.slice();
  for (let i = 1; i < 600; i++) graph.nodes.push(...node);
  expect(deferGraph(graph)).toBe(true);
  graph.terminal[5] = 1;
  expect(deferGraph(graph)).toBe(false);
  graph.terminal[5] = 0;
  graph.terminal[4] = 1;
  expect(deferGraph(graph)).toBe(false);
  graph.terminal[4] = 0;
  graph.terminal.push(graphTerminals.indexOf('opacity'), 0, 0);
  expect(deferGraph(graph)).toBe(false);
});

it('uses the same compact range for each material evaluation and its resume', () => {
  const calls: string[] = [];
  const trace = {label: 'trace'} as GPUComputePipeline;
  const material = ['count', 'order', 'evaluate'].map(label => ({label} as GPUComputePipeline));
  const queue = {
    reset: () => calls.push('reset'), prepare: () => calls.push('prepare'), args: {}
  } as unknown as NonNullable<Parameters<typeof dispatchTrace>[6]>;
  const pass = {
    setPipeline: (pipeline: GPUComputePipeline) => calls.push(pipeline.label),
    dispatchWorkgroups: () => calls.push('direct'),
    dispatchWorkgroupsIndirect: (args: GPUBuffer, offset: number) => {
      expect(args).toBe(queue.args);
      expect(offset).toBe(0);
    }
  } as unknown as GPUComputePassEncoder;
  dispatchTrace(pass, trace, [], 16, 16, WORKGROUP_SIZE, queue, undefined, material);
  expect(calls).toEqual(['reset', 'trace', 'direct',
    ...Array.from({length: materialWaves}, () => ['prepare', 'count', 'order', 'evaluate', 'trace']).flat()]);
  calls.length = 0;
  dispatchTrace(pass, trace, [], 16, 16, WORKGROUP_SIZE, queue, undefined, material.slice(2), 4);
  expect(calls).toEqual(['reset', 'trace', 'direct',
    ...Array.from({length: 6}, () => ['prepare', 'evaluate', 'trace']).flat()]);
});

it('rejects truncated, pending or unsupported material receipts before publication', () => {
  const good = new Uint32Array([3, 1, 3, 3, 0, 3, 2, 1, 3, 0, 0, 0]);
  expect(completeMaterialQueue(good)).toBe(true);
  expect(completeMaterialQueue(good.subarray(0, 11))).toBe(false);
  const wrapped = 3 * graphCapacity;
  const repeated = new Uint32Array([wrapped, 1, wrapped, wrapped, 0, wrapped, wrapped, wrapped - graphCapacity, wrapped, 0, 0, 0]);
  expect(completeMaterialQueue(repeated)).toBe(true);
  repeated[0]++;
  expect(completeMaterialQueue(repeated)).toBe(false);
  for (const i of [0, 2, 3, 4, 5, 8, 9, 10, 11]) {
    const bad = good.slice();
    bad[i]++;
    expect(completeMaterialQueue(bad)).toBe(false);
  }
  good.fill(0);
  expect(completeMaterialQueue(good)).toBe(false);
  good[1] = 1;
  expect(completeMaterialQueue(good)).toBe(true);
});

it('keeps unsupported result shapes on the inline path', () => {
  const fields = ['normal', 'baseColor', 'coatNormal', 'coatWeight', 'specularRoughness',
    'opacity', 'shadowOpacity', 'emissionColor', 'emissionLuminance', 'coatColor'];
  expect(supportsDeferredResults(fields)).toBe(true);
  expect(supportsDeferredResults(fields.slice(1))).toBe(false);
  expect(supportsDeferredResults([...fields.slice(1), 'transmissionColor'])).toBe(false);
});

it('waits for submission and rejects unverified samples when the header cannot be read', async () => {
  vi.stubGlobal('GPUBufferUsage', {COPY_DST: 1, MAP_READ: 2});
  vi.stubGlobal('GPUMapMode', {READ: 1});
  try {
    const copy = {mapAsync: vi.fn().mockRejectedValue(new Error('lost')), destroy: vi.fn()};
    const device = {createBuffer: () => copy} as unknown as GPUDevice;
    const encoder = {copyBufferToBuffer: vi.fn()} as unknown as GPUCommandEncoder;
    const queue = {} as GPUBuffer;
    const submitted = captureMaterialQueue(device, encoder, queue, false);
    expect(encoder.copyBufferToBuffer).toHaveBeenCalledWith(queue, 0, copy, 0, graphReceiptBytes);
    expect(copy.mapAsync).not.toHaveBeenCalled();
    const receipt = submitted();
    expect(receipt.valid).toBeUndefined();
    await receipt.ready;
    expect(copy.destroy).toHaveBeenCalledOnce();
    expect(receipt).toMatchObject({last: false, valid: false});
    expect(pendingMaterialChecks([receipt])).toBeUndefined();
  } finally {
    vi.unstubAllGlobals();
  }
});

it('creates a single inline module only when an independent query needs it', () => {
  const module = {} as GPUShaderModule;
  const createShaderModule = vi.fn(() => module);
  const generate = vi.fn(() => 'queries');
  const stage = traceQueryStage({createShaderModule}, generate);
  expect(generate).not.toHaveBeenCalled();
  expect(stage.module).toBe(module);
  expect(stage.module).toBe(module);
  expect(generate).toHaveBeenCalledTimes(1);
  expect(createShaderModule).toHaveBeenCalledTimes(1);
});

it('waits for every submitted tile even when the last map resolves first', async () => {
  const first = Promise.withResolvers<void>(), last = Promise.withResolvers<void>();
  const checks = [{last: false, ready: first.promise}, {last: true, ready: last.promise}];
  const done = vi.fn();
  const batch = pendingMaterialChecks(checks)!.then(done);
  last.resolve();
  await last.promise;
  expect(done).not.toHaveBeenCalled();
  first.resolve();
  await batch;
  expect(done).toHaveBeenCalledOnce();
  expect(pendingMaterialChecks([])).toBeUndefined();
});
