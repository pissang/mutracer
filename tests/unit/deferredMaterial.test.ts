import {expect, it, vi} from 'vitest';
import {sameTraceInputs, traceQueryStage} from '../../src/renderer/traceCompilation';
import {makeShaderDataDefinitions} from 'webgpu-utils';
import {CONTINUATION_BINDING, argsBytes, graphMiB, graphBlock, graphBytes, graphCapacity, graphHeader, graphReceiptBytes, graphBins, graphStride, framedGraphStride, compactGraphStride,
  continuationDispatch, materialWaves, PATH_EVENTS_PER_BOUNCE, WORKGROUP_SIZE} from '../../src/renderer/continuationLayout';
import {deferredModule, deferredTrace} from '../../src/renderer/materialGraph/deferred';
import {graphTerminals} from '../../src/renderer/materialGraph/ir';
import {GPUReadbackPool} from '../../src/renderer/GPUReadbackPool.js';
import {materialTileParts, materialReadbackBytes, MaterialReadbacks, MaterialStatus, completeMaterialQueue, pendingMaterialChecks} from '../../src/renderer/materialReceipt';
import {dispatchTrace} from '../../src/renderer/volumeContinuation';

it('matches the hit buffer to both indirect dispatch layouts', () => {
  vi.stubGlobal('GPUShaderStage', {COMPUTE: 4});
  try {
    const {structs, storages} = makeShaderDataDefinitions(deferredTrace({volume: false, frames: true, fields: []}, true));
    expect(storages.graphQ.binding).toBe(CONTINUATION_BINDING);
    expect(structs.GraphQueue.fields.blocks.offset).toBe(graphHeader);
    expect(structs.GraphQueue.fields.bins.offset).toBe(graphReceiptBytes);
    expect(graphHeader - graphReceiptBytes).toBe(graphBins * Uint32Array.BYTES_PER_ELEMENT);
    for (const [frames, fields, stride] of [
      [false, [], compactGraphStride], [true, [], framedGraphStride], [true, graphTerminals, graphStride]
    ] as const) {
      for (const volume of [false, true]) {
        const options = {volume, frames, fields: [...fields]};
        const layout = makeShaderDataDefinitions(deferredTrace(options, frames)).structs;
        const evaluation = makeShaderDataDefinitions(deferredModule('', '', [], options, true)).structs;
        expect(evaluation.GraphBlock).toEqual(layout.GraphBlock);
        expect(layout.GraphQueue.fields.blocks.offset).toBe(graphHeader);
        expect(layout.GraphBlock.fields.hits.offset).toBe(0);
        expect(layout.GraphBlock.fields.tails.offset).toBe(graphBlock * layout.GraphHit.size);
        const rngBytes = structs.GraphHit.fields.rng.type.size;
        expect(layout.GraphBlock.size).toBe(graphBlock * (volume ? stride - rngBytes : stride));
        expect(layout.GraphTail.fields.path.offset + layout.GraphPath.size).toBe(layout.GraphTail.size);
      }
    }
    const full = makeShaderDataDefinitions(deferredTrace({volume: false, frames: true, fields: graphTerminals}, true)).structs;
    const fields = full.GraphHit.fields;
    const offsets = graphTerminals.map(name => fields[name === 'baseColor' ? 'color' : name === 'specularRoughness' ? 'roughness' : 'out_' + name].offset);
    expect(new Set(offsets).size).toBe(graphTerminals.length);
    expect(graphCapacity % graphBlock).toBe(0);
    expect(graphBytes).toBe(graphHeader + graphCapacity * graphStride);
    expect(graphBytes + argsBytes).toBeLessThanOrEqual(graphMiB * 1024 * 1024);
    expect(graphBytes + argsBytes + full.GraphBlock.size).toBeGreaterThan(graphMiB * 1024 * 1024);
    const {firstIndex, secondIndex, shading, extra} = structs.GraphTail.fields;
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

it('uses the same compact range for each material evaluation and its resume', () => {
  const calls: string[] = [];
  const groups = Array.from({length: 4}, () => ({} as GPUBindGroup));
  const binds: number[] = [];
  const trace = {label: 'trace'} as GPUComputePipeline;
  const material = ['count', 'order', 'evaluate'].map(label => ({label} as GPUComputePipeline));
  const queue = {
    reset: () => calls.push('reset'), prepare: () => calls.push('prepare'), args: {}
  } as unknown as NonNullable<Parameters<typeof dispatchTrace>[6]>;
  const pass = {
    setBindGroup: (slot: number, group: GPUBindGroup) => {
      expect(group).toBe(groups[slot]);
      binds.push(slot);
    },
    setPipeline: (pipeline: GPUComputePipeline) => calls.push(pipeline.label),
    dispatchWorkgroups: () => calls.push('direct'),
    dispatchWorkgroupsIndirect: (args: GPUBuffer, offset: number) => {
      expect(args).toBe(queue.args);
      expect(offset).toBe(0);
    }
  } as unknown as GPUComputePassEncoder;
  const dispatch = (stages: GPUComputePipeline[], bounces: number, volume = false, singleWave = false) =>
    dispatchTrace(pass, trace, groups, 16, 16, WORKGROUP_SIZE, queue, undefined, {stages, bounces, volume, singleWave});
  dispatch(material, materialWaves);
  expect(binds).toEqual([0, 1, 2, 3, ...Array(materialWaves).fill(0)]);
  expect(calls).toEqual(['reset', 'trace', 'direct',
    ...Array.from({length: materialWaves}, () => ['prepare', 'count', 'order', 'evaluate', 'trace']).flat()]);
  calls.length = 0;
  dispatch(material, 4);
  expect(calls.filter(c => c === 'prepare')).toHaveLength(4 * PATH_EVENTS_PER_BOUNCE + 1);
  calls.length = 0;
  dispatch(material, 4, true);
  expect(calls.filter(c => c === 'prepare')).toHaveLength(materialWaves);
  calls.length = 0;
  dispatch(material.slice(2), 4);
  expect(calls).toEqual(['reset', 'trace', 'direct',
    ...Array.from({length: 6}, () => ['prepare', 'evaluate', 'trace']).flat()]);
  calls.length = 0;
  dispatch(material, 4, true, true);
  expect(calls).toEqual(['reset', 'trace', 'direct', 'prepare', 'count', 'order', 'evaluate', 'trace']);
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

it('limits fully covered and adaptive material tiles without splitting small renders', () => {
  expect(materialTileParts(640, 360, 1, 1)).toBe(1);
  for (const [w, h, columns, rows] of [[1280, 720, 1, 1], [1921, 1081, 2, 1], [3840, 2160, 2, 3]]) {
    const parts = materialTileParts(w, h, columns, rows);
    expect(Math.ceil(w / columns) * Math.ceil(h / (rows * parts))).toBeLessThanOrEqual(graphCapacity);
    const groups = Math.ceil(w / WORKGROUP_SIZE) * Math.ceil(h / WORKGROUP_SIZE);
    expect(Math.ceil(groups / (columns * rows * parts)) * WORKGROUP_SIZE ** 2).toBeLessThanOrEqual(graphCapacity);
  }
});

it('returns completed receipts to the pool and destroys late returns after disposal', () => {
  vi.stubGlobal('GPUBufferUsage', {COPY_DST: 1, MAP_READ: 2});
  try {
    const copy = {destroy: vi.fn(), unmap: vi.fn(), mapState: 'mapped'} as unknown as GPUBuffer;
    const pool = new GPUReadbackPool({createBuffer: () => copy} as unknown as GPUDevice, graphReceiptBytes);
    expect(pool.acquire()).toBe(copy);
    expect(pool.acquire(1)).toBeUndefined();
    pool.release(copy);
    expect(copy.unmap).toHaveBeenCalledOnce();
    expect(pool.acquire()).toBe(copy);
    pool.dispose();
    pool.release(copy);
    expect(copy.destroy).toHaveBeenCalledOnce();
    expect(pool.getMemoryBytes()).toBe(0);
  } finally {
    vi.unstubAllGlobals();
  }
});

it('waits for submission and rejects unverified samples when the header cannot be read', async () => {
  vi.stubGlobal('GPUBufferUsage', {COPY_DST: 1, MAP_READ: 2});
  vi.stubGlobal('GPUMapMode', {READ: 1});
  try {
    const copy = {mapAsync: vi.fn().mockRejectedValue(new Error('lost')), destroy: vi.fn()};
    const device = {createBuffer: () => copy} as unknown as GPUDevice;
    const encoder = {copyBufferToBuffer: vi.fn()} as unknown as GPUCommandEncoder;
    const queue = {} as GPUBuffer;
    const batch = new MaterialReadbacks(new GPUReadbackPool(device, materialReadbackBytes));
    batch.capture(encoder, queue, false);
    expect(encoder.copyBufferToBuffer).toHaveBeenCalledWith(queue, 0, copy, 0, graphReceiptBytes);
    expect(copy.mapAsync).not.toHaveBeenCalled();
    batch.submitted();
    const [receipt] = batch.receipts;
    expect(receipt.status).toBeUndefined();
    await receipt.ready;
    expect(copy.destroy).toHaveBeenCalledOnce();
    expect(receipt).toMatchObject({completed: 0, status: MaterialStatus.Invalid});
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
  const checks = [{completed: 0, ready: first.promise}, {completed: 1, ready: last.promise}];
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

it('maps once per buffer, checks intermediate tiles and isolates targets sharing the pool', async () => {
  vi.stubGlobal('GPUBufferUsage', {COPY_DST: 1, MAP_READ: 2});
  vi.stubGlobal('GPUMapMode', {READ: 1});
  try {
    const mapAsync = vi.fn().mockResolvedValue(undefined);
    const good = new Uint32Array([3, 1, 3, 3, 0, 3, 2, 1, 3, 0, 0, 0]);
    const getMappedRange = vi.fn((_offset: number, size: number) => {
      const data = new Uint32Array(size / Uint32Array.BYTES_PER_ELEMENT);
      for (let i = 0; i < data.length; i += good.length) if (i !== good.length) data.set(good, i);
      return data.buffer;
    });
    const device = {createBuffer: () => ({mapAsync, getMappedRange})} as unknown as GPUDevice;
    const encoder = {copyBufferToBuffer: vi.fn()} as unknown as GPUCommandEncoder;
    const pool = new GPUReadbackPool(device, materialReadbackBytes);
    const first = new MaterialReadbacks(pool), second = new MaterialReadbacks(pool);
    const capacity = materialReadbackBytes / graphReceiptBytes;
    for (let i = 0; i <= capacity; i++) first.capture(encoder, {} as GPUBuffer, i !== 0);
    second.capture(encoder, {} as GPUBuffer, true);
    second.submitted();
    first.submitted();
    await Promise.all([pendingMaterialChecks(first.receipts), pendingMaterialChecks(second.receipts)]);
    expect(mapAsync).toHaveBeenCalledTimes(3);
    expect(getMappedRange).toHaveBeenCalledTimes(3);
    expect(getMappedRange).toHaveBeenCalledWith(0, materialReadbackBytes);
    expect(first.receipts).toMatchObject([{completed: capacity - 1, status: MaterialStatus.Invalid}, {completed: 1, status: MaterialStatus.Repeated}]);
    expect(second.receipts).toMatchObject([{completed: 1, status: MaterialStatus.Repeated}]);
    first.reset();
    expect(first.receipts).toHaveLength(0);
    expect(second.receipts).toHaveLength(1);
  } finally {
    vi.unstubAllGlobals();
  }
});

it('checks material structure, shader and scene settings independently when polling', () => {
  const active = {graph: 'a/b', shader: 'c', settings: 'd'};
  expect(sameTraceInputs(undefined, active)).toBe(false);
  expect(sameTraceInputs(active, {...active})).toBe(true);
  expect(sameTraceInputs(active, {...active, graph: 'a', shader: 'b/c'})).toBe(false);
  for (const field of ['graph', 'shader', 'settings']) {
    expect(sameTraceInputs(active, {...active, [field]: ''})).toBe(false);
  }
});
