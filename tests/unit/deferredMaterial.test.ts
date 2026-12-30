import {expect, it, vi} from 'vitest';
import {makeShaderDataDefinitions} from 'webgpu-utils';
import {CONTINUATION_BINDING, graphBytes, graphCapacity, graphHeader, graphStride,
  continuationDispatch, materialWaves, WORKGROUP_SIZE} from '../../src/renderer/continuationLayout';
import {deferredTrace, deferGraph} from '../../src/renderer/materialGraph/deferred';
import {emptyGraphIR, graphCategories, graphTerminals} from '../../src/renderer/materialGraph/ir';
import {dispatchTrace} from '../../src/renderer/volumeContinuation';

it('matches the hit buffer to both indirect dispatch layouts', () => {
  vi.stubGlobal('GPUShaderStage', {COMPUTE: 4});
  try {
    const {structs, storages} = makeShaderDataDefinitions(deferredTrace);
    expect(storages.graphQ.binding).toBe(CONTINUATION_BINDING);
    expect(structs.GraphQueue.fields.paths.offset).toBe(graphHeader);
    expect(structs.GraphHit.size).toBe(graphStride);
    expect(graphBytes).toBe(graphHeader + graphCapacity * graphStride);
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
  const material = {label: 'material'} as GPUComputePipeline;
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
    ...Array.from({length: materialWaves}, () => ['prepare', 'material', 'trace']).flat()]);
});
