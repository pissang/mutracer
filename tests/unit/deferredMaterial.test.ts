import {MAX_PATH_EVENTS_WGPU, PATH_EVENTS_PER_BOUNCE} from '../../src/renderer/pathLimits';
import {MAX_DENOISING_GUIDE_DEPTH} from '../../src/renderer/denoisingGuidePolicy';
import {expect, it, vi} from 'vitest';
import {queryTiles} from '../../src/renderer/traceAovs';
import {sameTraceInputs, traceQueryStage} from '../../src/renderer/traceCompilation';
import {makeShaderDataDefinitions} from 'webgpu-utils';
import {CONTINUATION_BINDING, argsBytes, graphMiB, graphMaxMiB, graphBlock, graphRecordBytes, graphSlotsForStride, graphBytes, graphCapacity, graphHeader, graphReceiptBytes, graphBins, graphStride, framedGraphStride, compactGraphStride, compactHitGraphStride,
  continuationDispatch, materialWaves, materialWaveLimit, resumeWidth, WORKGROUP_SIZE} from '../../src/renderer/continuationLayout';
import {deferredModule, deferredTrace} from '../../src/renderer/materialGraph/deferred';
import {graphGeometryNeeds} from '../../src/renderer/materialGraph/compactHit';
import {editableResults} from '../../src/renderer/materialGraph/queuedResults';
import {emptyGraphIR, graphTerminals} from '../../src/renderer/materialGraph/ir';
import {GPUReadbackPool} from '../../src/renderer/GPUReadbackPool.js';
import {materialTileParts, materialReadbackBytes, MaterialReadbacks, MaterialStatus, completeMaterialQueue, pendingMaterialChecks} from '../../src/renderer/materialReceipt';
import {materialDispatchState, MATERIAL_SHADER_CAPABILITIES} from '../../src/renderer/shaderCapabilities';
import {dispatchTrace, graphQueueBytes} from '../../src/renderer/volumeContinuation';

it('matches the hit buffer to both indirect dispatch layouts', () => {
  vi.stubGlobal('GPUShaderStage', {COMPUTE: 4});
  try {
    const attributes = {shading: true, coatNormal: true, tangent: true, vertexColor: true};
    const {structs, storages} = makeShaderDataDefinitions(deferredTrace({volume: false, frames: true, fields: [], ...attributes}, true));
    expect(storages.graphQ.binding).toBe(CONTINUATION_BINDING);
    expect(structs.GraphQueue.fields.blocks.offset).toBe(graphHeader);
    expect(structs.GraphQueue.fields.bins.offset).toBe(graphReceiptBytes);
    expect(graphHeader - graphReceiptBytes).toBe(graphBins * Uint32Array.BYTES_PER_ELEMENT);
    for (const [frames, fields, stride, state] of [
      [false, [], compactGraphStride, {}], [true, [], framedGraphStride, {}],
      [true, graphTerminals, graphStride, {guides: 'pair', viewport: true, lightTree: true, medium: true, ...attributes}]
    ] as const) {
      expect(graphRecordBytes(frames, [...fields], state)).toBe(stride);
      for (const volume of [false, true]) {
        const options = {volume, frames, fields: [...fields], ...state};
        const layout = makeShaderDataDefinitions(deferredTrace(options, frames)).structs;
        const evaluation = makeShaderDataDefinitions(deferredModule('', '', [], options, true)).structs;
        expect(evaluation.GraphBlock).toEqual(layout.GraphBlock);
        expect(layout.GraphQueue.fields.blocks.offset).toBe(graphHeader);
        expect(layout.GraphOutput.size).toBe(16);
        expect(layout.GraphPath.size).toBe(96);
        expect(layout.GraphTail.fields.path.offset + layout.GraphPath.size).toBe(layout.GraphTail.size);
        let offset = 0;
        for (const [name, size] of [
          ['hits', layout.GraphHit.size], ['outputs', layout.GraphOutput.size], ['tails', layout.GraphTail.size]
        ] as const) {
          expect(layout.GraphBlock.fields[name].offset).toBe(offset);
          offset += graphBlock * size;
        }
        if (layout.GraphGuide) {
          expect(layout.GraphBlock.fields.guides.offset).toBe(offset);
          offset += graphBlock * layout.GraphGuide.size;
        }
        expect(offset).toBe(graphBlock * stride);
        expect(layout.GraphBlock.size).toBe(offset);
      }
    }
    for (const frames of [false, true]) {
      for (const fields of [['opacity'], ['opacity', 'baseWeight'], ['opacity', 'coatColor'], graphTerminals]) {
        for (const state of [{}, {guides: 'blend'}, {guides: 'blend', viewport: false}, {guides: 'volume'},
          {guides: 'volume', lightTree: true}, {medium: true}, {guides: 'pair'}, {guides: 'pair', viewport: false},
          {coatNormal: true}, {tangent: true, vertexColor: true}, {shading: true, tangent: true, vertexColor: true}] as const) {
          const {GraphBlock} = makeShaderDataDefinitions(deferredTrace({volume: false, frames, fields, ...state}, frames)).structs;
          const stride = graphRecordBytes(frames, fields, state);
          expect(GraphBlock.size).toBe(graphBlock * stride);
          expect(graphSlotsForStride(stride)).toBe(Math.floor((graphBytes - graphHeader) / GraphBlock.size) * graphBlock);
        }
      }
    }
    const full = makeShaderDataDefinitions(deferredTrace({volume: false, frames: true, fields: graphTerminals, guides: 'pair', medium: true, ...attributes}, true)).structs;
    const offsets = graphTerminals.map(name => {
      const outputs = full.GraphBlock.fields.outputs.offset;
      if (name === 'baseColor') return outputs + full.GraphOutput.fields.color.offset;
      if (name === 'specularRoughness') return outputs + full.GraphOutput.fields.roughness.offset;
      return full.GraphBlock.fields.hits.offset + full.GraphHit.fields['out_' + name].offset;
    });
    expect(new Set(offsets).size).toBe(graphTerminals.length);
    expect(graphCapacity % graphBlock).toBe(0);
    expect(graphBytes).toBe(graphHeader + graphCapacity * graphStride);
    expect(graphBytes + argsBytes).toBeLessThanOrEqual(graphMiB * 1024 * 1024);
    expect(graphBytes + argsBytes + full.GraphBlock.size).toBeGreaterThan(graphMiB * 1024 * 1024);
    const {firstIndex, secondIndex} = structs.GraphTail.fields;
    expect(secondIndex.offset).toBe(firstIndex.offset + 4);
    expect(structs.GraphHit.fields.shading).toBeDefined();
    expect(structs.GraphHit.fields.extra).toBeDefined();
    for (const draw of [false, true]) {
      const {structs} = makeShaderDataDefinitions(continuationDispatch(WORKGROUP_SIZE, draw, true));
      expect(structs.Header.fields.records.offset).toBe(graphHeader);
    }
  } finally {
    vi.unstubAllGlobals();
  }
});

it('reserves both sharp guide paths and bounds long walks', () => {
  expect(materialWaves).toBeLessThan(resumeWidth);
  const beauty = materialWaveLimit(4, false, false);
  expect(materialWaveLimit(4, false, false, true)).toBe(beauty + 2 * MAX_DENOISING_GUIDE_DEPTH);
  expect(materialWaveLimit(MAX_PATH_EVENTS_WGPU, false, false, true, true)).toBe(materialWaves);
  expect(materialWaveLimit(4, true, false)).toBe(beauty + 1);
  expect(materialWaveLimit(4, true, false, true, true)).toBe(2 * (beauty + MAX_PATH_EVENTS_WGPU));
  expect(materialWaveLimit(MAX_PATH_EVENTS_WGPU, true, false, true, true)).toBeLessThanOrEqual(materialWaves);
});

it('uses the same compact range for each material evaluation and its resume', () => {
  const calls: string[] = [];
  const groups = Array.from({length: 4}, () => ({} as GPUBindGroup));
  const binds: number[] = [];
  const trace = {label: 'trace'} as GPUComputePipeline;
  const material = ['count', 'order', 'evaluate'].map(label => ({label} as GPUComputePipeline));
  const queue = {
    controls: {index: 3}, reset: () => calls.push('reset'), prepare: () => calls.push('prepare'), args: {}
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
  const dispatch = (stages: GPUComputePipeline[], bounces: number, volume = false, waveBudget = 0, opaque = false) =>
    dispatchTrace(pass, trace, groups, 16, 16, WORKGROUP_SIZE, queue, undefined, {stages, bounces, volume, waveBudget, opaque});
  dispatch(material, materialWaves);
  expect(binds).toEqual([0, 1, 2, 3, ...Array(MAX_PATH_EVENTS_WGPU + 1).fill(3)]);
  expect(calls).toEqual(['reset', 'trace', 'direct',
    ...Array.from({length: MAX_PATH_EVENTS_WGPU + 1}, () => ['prepare', 'count', 'order', 'evaluate', 'trace']).flat()]);
  calls.length = 0;
  dispatch(material, 4);
  expect(calls.filter(c => c === 'prepare')).toHaveLength(4 * PATH_EVENTS_PER_BOUNCE + 1);
  calls.length = 0;
  dispatch(material, 4, true);
  expect(calls.filter(c => c === 'prepare')).toHaveLength(4 * PATH_EVENTS_PER_BOUNCE + 2);
  calls.length = 0;
  dispatch(material.slice(2), 4);
  expect(calls.filter(c => c === 'prepare')).toHaveLength(4 * PATH_EVENTS_PER_BOUNCE + 1);
  calls.length = 0;
  dispatch(material.slice(2), 4, true);
  expect(calls.filter(c => c === 'prepare')).toHaveLength(4 * PATH_EVENTS_PER_BOUNCE + 2);
  calls.length = 0;
  dispatch(material.slice(2), 4, false, 0, true);
  expect(calls).toEqual(['reset', 'trace', 'direct',
    ...Array.from({length: 6}, () => ['prepare', 'evaluate', 'trace']).flat()]);
  calls.length = 0;
  dispatch(material, 4, true, 3);
  expect(calls.filter(c => c === 'prepare')).toHaveLength(3);
  calls.length = 0;
  dispatch(material, 4, true, 1);
  expect(calls).toEqual(['reset', 'trace', 'direct', 'prepare', 'count', 'order', 'evaluate', 'trace']);
  const guide = {label: 'guide'} as GPUComputePipeline;
  for (const guides of [false, true]) {
    calls.length = 0;
    dispatchTrace(pass, trace, groups, 16, 16, WORKGROUP_SIZE, queue, undefined, {
      stages: material.slice(2), bounces: 4, volume: false, waveBudget: 2, opaque: false,
      paired: true, guide, guides
    });
    const wave = ['prepare', 'evaluate', 'trace', ...(guides ? ['guide'] : [])];
    expect(calls).toEqual(['reset', 'trace', 'direct', ...wave, ...wave]);
  }
  // Reuse the same editing pipelines across opacity changes on glass.
  for (const alpha of [false, true, false]) {
    calls.length = 0;
    const active = materialDispatchState({HAS_ALPHA: alpha, MATERIAL_CAPABILITIES: MATERIAL_SHADER_CAPABILITIES.transmission});
    dispatchTrace(pass, trace, groups, 16, 16, WORKGROUP_SIZE, queue, undefined, {
      stages: material.slice(2), bounces: 4, volume: false, waveBudget: 0,
      paired: true, guide, guides: true, ...active
    });
    expect(calls.filter(c => c === 'prepare')).toHaveLength(materialWaveLimit(4, false, false, true, alpha));
  }
});

it('rejects truncated, pending or unsupported material receipts before publication', () => {
  const good = new Uint32Array([3, 2, 3, 3, 0, 3, 2, 1, 3, 0, 0, 0]);
  expect(completeMaterialQueue(good)).toBe(true);
  expect(completeMaterialQueue(good.subarray(0, 11))).toBe(false);
  const wrapped = 3 * graphCapacity;
  const repeated = new Uint32Array([wrapped, 3, wrapped, wrapped, 0, wrapped, wrapped, wrapped - graphCapacity, wrapped, 0, 0, 0]);
  expect(completeMaterialQueue(repeated)).toBe(true);
  repeated[1] = 2;
  expect(completeMaterialQueue(repeated)).toBe(false);
  repeated[1] = 3;
  repeated[0]++;
  expect(completeMaterialQueue(repeated)).toBe(false);
  for (const i of [0, 2, 3, 4, 5, 8, 9, 10, 11]) {
    const bad = good.slice();
    bad[i]++;
    expect(completeMaterialQueue(bad)).toBe(false);
  }
  good[1] = 3;
  expect(completeMaterialQueue(good)).toBe(false);
  good.fill(0);
  expect(completeMaterialQueue(good)).toBe(false);
  good[1] = 1;
  expect(completeMaterialQueue(good)).toBe(true);
});

it('limits fully covered and adaptive material tiles without splitting small renders', () => {
  expect(materialTileParts(640, 360, 1, 1, graphSlotsForStride(graphRecordBytes(false, [], {guides: 'blend'})))).toBe(1);
  const fullRows = Math.floor(graphCapacity / (640 * WORKGROUP_SIZE)) * WORKGROUP_SIZE;
  expect(materialTileParts(640, fullRows, 1, 1)).toBe(1);
  expect(materialTileParts(640, fullRows + 1, 1, 1)).toBeGreaterThan(1);
  const compact = materialTileParts(1920, 1080, 1, 1, graphSlotsForStride(compactGraphStride));
  expect(compact).toBeLessThan(materialTileParts(1920, 1080, 1, 1, graphCapacity));
  expect(Math.ceil(1080 / compact) * 1920).toBeLessThanOrEqual(graphSlotsForStride(compactGraphStride));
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
    expect(batch.pendingBatch()).toBeUndefined();
    expect(batch.pendingBatch(true)).toBe(receipt.ready);
    await receipt.ready;
    expect(copy.destroy).toHaveBeenCalledOnce();
    expect(receipt).toMatchObject({completed: 0, status: MaterialStatus.Invalid});
    expect(pendingMaterialChecks([receipt])).toBeUndefined();
  } finally {
    vi.unstubAllGlobals();
  }
});

it('covers each display pixel once within the queue allocated for the smaller trace', () => {
  for (const groups of [1, 3, 7, 30]) {
    const width = 37, height = 25, pixels = new Uint8Array(width * height);
    for (const tile of queryTiles(width, height, groups * graphBlock)) {
      expect(tile.x * tile.y).toBeLessThanOrEqual(groups);
      for (let y = tile.offsetY; y < Math.min(height, tile.offsetY + tile.y * WORKGROUP_SIZE); y++)
        for (let x = tile.offsetX; x < Math.min(width, tile.offsetX + tile.x * WORKGROUP_SIZE); x++)
          pixels[x + y * width]++;
    }
    expect(pixels.every(value => value === 1)).toBe(true);
  }
  expect(queryTiles(37, 25)).toHaveLength(1);
  expect(() => queryTiles(37, 25, graphBlock - 1)).toThrow(RangeError);
});

it('reuses the query stage across evaluators only for the same trace pipeline', () => {
  const trace = {} as GPUComputePipeline;
  const first = {module: {} as GPUShaderModule};
  const next = {module: {} as GPUShaderModule};
  expect(traceQueryStage(trace, first)).toBe(first);
  expect(traceQueryStage(trace, next)).toBe(first);
  expect(traceQueryStage({} as GPUComputePipeline, next)).toBe(next);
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
    const good = new Uint32Array([3, 2, 3, 3, 0, 3, 2, 1, 3, 0, 0, 0]);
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
    const pending = first.pendingBatch();
    expect(pending).toBeDefined();
    await Promise.all([pending, second.pendingBatch()]);
    expect(first.pendingBatch()).toBe(pending);
    expect(mapAsync).toHaveBeenCalledTimes(3);
    expect(getMappedRange).toHaveBeenCalledTimes(3);
    expect(getMappedRange).toHaveBeenCalledWith(0, materialReadbackBytes);
    expect(first.receipts).toMatchObject([{completed: capacity - 1, status: MaterialStatus.Invalid}, {completed: 1, status: MaterialStatus.Repeated}]);
    expect(second.receipts).toMatchObject([{completed: 1, status: MaterialStatus.Repeated}]);
    first.reset();
    expect(first.receipts).toHaveLength(0);
    expect(second.receipts).toHaveLength(1);
    expect(first.pendingBatch()).toBeUndefined();
    expect(second.consume()).toBe(1);
    expect(second.pendingBatch()).toBeUndefined();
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

it.each([[0, 1, false], [1, 1, false], [0, 3, false], [1, 3, false], [0, 3, true]] as const)(
  'retries a full grid after overflow (repeats %i, sparse parts %i, unfinished tile %s)', async (repeated, parts, unfinished) => {
  vi.stubGlobal('GPUBufferUsage', {COPY_DST: 1, MAP_READ: 2});
  vi.stubGlobal('GPUMapMode', {READ: 1});
  try {
    const slots = graphSlotsForStride(graphStride);
    const overflow = new Uint32Array([slots + 1, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0]);
    let row: Uint32Array;
    const device = {createBuffer: () => ({
      mapAsync: async () => {}, getMappedRange: () => row.buffer
    })} as unknown as GPUDevice;
    const batch = new MaterialReadbacks(new GPUReadbackPool(device, materialReadbackBytes));
    const encoder = {copyBufferToBuffer: vi.fn()} as unknown as GPUCommandEncoder;
    const grid = () => batch.tileParts(1920, 1080, 1, 1, graphStride);
    const submit = async (complete: boolean, ...tiles: Uint32Array[]) => {
      row = new Uint32Array(tiles.flatMap(tile => Array.from(tile)));
      for (const tile of tiles) batch.capture(encoder, {} as GPUBuffer, complete && tile === tiles.at(-1));
      batch.submitted();
      await pendingMaterialChecks(batch.receipts);
      return batch.consume();
    };
    const run = (...tiles: Uint32Array[]) => submit(true, ...tiles);
    batch.beginBatch(0);
    const full = grid();
    expect(full).toBeGreaterThan(parts);
    // One more first visit than the next smaller grid could accommodate.
    const hits = Math.floor((parts - 1) * slots / full) + 1;
    const count = hits + repeated;
    const sparse = new Uint32Array([count, 1 + repeated, count, count, 0, count, hits, repeated, count, 0, 0, 0]);
    expect(await run(sparse)).toBe(1);
    batch.beginBatch(1);
    expect(grid()).toBe(full);
    batch.beginBatch(0);
    expect(grid()).toBe(parts);
    const more = new Uint32Array([3, 1, 2, 2, 0, 2, 0, 1, 2, 0, 0, 0]);
    expect(await (unfinished ? run(overflow, more) : run(overflow))).toBe('retry');
    batch.reset();
    batch.beginBatch(0);
    expect(grid()).toBe(full);
    expect(batch.waveBudget).toBe(unfinished ? 0 : repeated ? 3 : 1);
    // A replay can span submissions. The first tile still needs the full
    // grid even when the last one is sparse.
    const dense = new Uint32Array([slots, 1, slots, slots, 0, slots, 0, 0, slots, 0, 0, 0]);
    expect(await submit(false, dense)).toBe(0);
    expect(await run(sparse)).toBe(1);
    batch.beginBatch(0);
    expect(grid()).toBe(full);
    expect(await run(sparse)).toBe(1);
    batch.beginBatch(0);
    expect(grid()).toBe(full);
    expect(await run(sparse)).toBe(1);
    batch.beginBatch(0);
    expect(grid()).toBe(parts);
    expect(await run(overflow)).toBe('retry');
    batch.reset();
    batch.beginBatch(0);
    expect(grid()).toBe(full);
    expect(await run(overflow)).toBe('invalid');
  } finally {
    vi.unstubAllGlobals();
  }
});

it('adds headroom while coverage grows and releases it when coverage stabilizes', () => {
  const batch = new MaterialReadbacks(new GPUReadbackPool({} as GPUDevice, materialReadbackBytes));
  const slots = graphSlotsForStride(graphStride);
  function nextGrid(peak: number) {
    batch.receipts.push({completed: 1, status: MaterialStatus.Single, peak, waves: 1, ready: Promise.resolve()});
    expect(batch.consume()).toBe(1);
    batch.beginBatch(0);
    return batch.tileParts(1920, 1080, 1, 1);
  }
  batch.beginBatch(0);
  expect(nextGrid(slots / 2)).toBe(1);
  expect(nextGrid(3 * slots / 4)).toBe(2);
  expect(nextGrid(3 * slots / 4)).toBe(1);
  batch.beginBatch(1);
  expect(batch.tileParts(1920, 1080, 1, 1)).toBe(materialTileParts(1920, 1080, 1, 1));
});

it('sizes the next replayable batch from the busiest wave and retries only unfinished work', async () => {
  vi.stubGlobal('GPUBufferUsage', {COPY_DST: 1, MAP_READ: 2});
  vi.stubGlobal('GPUMapMode', {READ: 1});
  try {
    let row = new Uint32Array(12);
    const device = {createBuffer: () => ({
      mapAsync: async () => {}, getMappedRange: () => row.buffer, unmap() {}
    })} as unknown as GPUDevice;
    const batch = new MaterialReadbacks(new GPUReadbackPool(device, materialReadbackBytes));
    const encoder = {copyBufferToBuffer: vi.fn()} as unknown as GPUCommandEncoder;
    async function finish(header: number[]) {
      row = new Uint32Array(header);
      batch.capture(encoder, {} as GPUBuffer, true);
      batch.submitted();
      await pendingMaterialChecks(batch.receipts);
      return batch.consume();
    }
    batch.beginBatch(0);
    expect(batch.waveBudget).toBe(0);
    expect(await finish([4, 1, 4, 4, 0, 4, 4, 0, 4, 0, 0, 0])).toBe(1);
    batch.beginBatch(0);
    expect(batch.waveBudget).toBe(1);
    // First glass frame uses the full limit. Subsequent paired batches can
    // speculate again once the new depth has been observed.
    batch.beginBatch(0, true, true);
    expect(batch.waveBudget).toBe(0);
    expect(await finish([4, 1, 4, 4, 0, 4, 4, 0, 4, 0, 0, 0])).toBe(1);
    batch.beginBatch(0, true, true);
    expect(batch.waveBudget).toBe(3);
    expect(await finish([8, 3, 7, 7, 0, 7, 6, 4, 7, 0, 0, 0])).toBe('retry');
    batch.beginBatch(0);
    expect(batch.waveBudget).toBe(0);
    expect(await finish([8, 4, 8, 8, 0, 8, 8, 4, 8, 0, 0, 0])).toBe(1);
    batch.beginBatch(1);
    expect(batch.waveBudget).toBe(0);
    batch.beginBatch(0);
    expect(batch.waveBudget).toBe(5);
    expect(await finish([9, 6, 9, 9, 0, 9, 8, 5, 9, 0, 0, 0])).toBe('invalid');
    // Two outstanding paths cannot come from a final wave of one.
    expect(await finish([12, 5, 10, 10, 0, 10, 9, 8, 10, 0, 0, 0])).toBe('invalid');
  } finally {
    vi.unstubAllGlobals();
  }
});

it('preserves first-wave overflow eligibility across tile grid changes in one batch', async () => {
  vi.stubGlobal('GPUBufferUsage', {COPY_DST: 1, MAP_READ: 2});
  vi.stubGlobal('GPUMapMode', {READ: 1});
  try {
    const slots = graphBlock, bytes = graphHeader + slots * graphStride;
    const rows = [[1,1,1,1,0,1,1,0,1,0,0,0], [slots+1,1,0,0,1,0,0,0,0,0,0,0], [0,1,0,0,0,0,0,0,0,0,0,0]];
    const device = {createBuffer: () => ({
      mapAsync: async () => {}, getMappedRange: () => new Uint32Array(rows.shift()!).buffer, unmap() {}
    })} as unknown as GPUDevice;
    const batch = new MaterialReadbacks(new GPUReadbackPool(device, materialReadbackBytes));
    const capture = () => batch.capture({copyBufferToBuffer() {}} as unknown as GPUCommandEncoder, {} as GPUBuffer, true);
    batch.beginBatch(0);
    capture(); batch.submitted(); await pendingMaterialChecks(batch.receipts);
    expect(batch.consume()).toBe(1);
    batch.beginBatch(0);
    expect(batch.tileParts(32, 32, 1, 1, graphStride, bytes)).toBe(1);
    capture();
    expect(batch.tileParts(32, 32, 4, 4, graphStride, bytes)).toBe(1);
    capture(); batch.submitted(); await pendingMaterialChecks(batch.receipts);
    expect(batch.consume()).toBe('retry');
  } finally { vi.unstubAllGlobals(); }
});

it('submits the final copies before mapping a full receipt buffer', async () => {
  vi.stubGlobal('GPUBufferUsage', {COPY_DST: 1, MAP_READ: 2});
  vi.stubGlobal('GPUMapMode', {READ: 1});
  try {
    const capacity = materialReadbackBytes / graphReceiptBytes;
    const mapAsync = vi.fn().mockResolvedValue(undefined);
    const getMappedRange = (_offset: number, size: number) => {
      const rows = new Uint32Array(size / Uint32Array.BYTES_PER_ELEMENT);
      for (let i = 0; i < rows.length; i += graphReceiptBytes / Uint32Array.BYTES_PER_ELEMENT) rows[i + 1] = 1;
      return rows.buffer;
    };
    const device = {createBuffer: () => ({mapAsync, getMappedRange})} as unknown as GPUDevice;
    const batch = new MaterialReadbacks(new GPUReadbackPool(device, materialReadbackBytes));
    const encoder = {copyBufferToBuffer: vi.fn()} as unknown as GPUCommandEncoder;
    const queue = {} as GPUBuffer;
    batch.capture(encoder, queue, true);
    const first = batch.groupSize(capacity);
    expect(first).toBe(capacity - 1);
    for (let i = 0; i < first; i++) batch.capture(encoder, queue, false);
    expect(mapAsync).not.toHaveBeenCalled();
    expect(batch.groupSize(1)).toBe(1);
    expect(mapAsync).toHaveBeenCalledTimes(1);
    batch.capture(encoder, queue, true);
    batch.submitted();
    await pendingMaterialChecks(batch.receipts);
    expect(batch.consume()).toBe(2);
  } finally {
    vi.unstubAllGlobals();
  }
});

it('bounds the full material grid by actual binding, indirect dispatch and scratch limits', () => {
  const limits = {maxStorageBufferBindingSize: 2 ** 32 - 4, maxBufferSize: 2 ** 32 - 4,
    maxComputeWorkgroupsPerDimension: 65535} as GPUSupportedLimits;
  const queue = (stride: number, edit: Partial<GPUSupportedLimits> = {}, width = 1920, height = 1080) =>
    graphQueueBytes({...limits, ...edit}, stride, width, height);
  for (const stride of [384, 576]) {
    const bytes = queue(stride);
    expect(bytes).toBe(graphHeader + 1920 * 1080 * stride);
    const batch = new MaterialReadbacks(new GPUReadbackPool({} as GPUDevice, materialReadbackBytes));
    expect(batch.tileParts(1920, 1080, 1, 1, stride, bytes)).toBe(1);
    const bound = 128 * 1024 * 1024;
    const small = queue(stride, {maxBufferSize: bound});
    expect(small).toBe(queue(stride, {maxStorageBufferBindingSize: bound}));
    expect(small).toBeLessThanOrEqual(bound);
    expect(batch.tileParts(1920, 1080, 1, 1, stride, small)).toBeGreaterThan(1);
    expect(queue(stride, {maxComputeWorkgroupsPerDimension: 17})).toBe(graphHeader + 17 * graphBlock * stride);
  }
  const ceiling = graphMaxMiB * 1024 * 1024;
  const full = queue(graphStride, {}, 4096, 4096) + argsBytes;
  expect(full).toBeLessThanOrEqual(ceiling);
  expect(full + graphBlock * graphStride).toBeGreaterThan(ceiling);
});

it('reserves three waves after a single-wave transmissive frame to avoid grazing retries', async () => {
  vi.stubGlobal('GPUBufferUsage', {COPY_DST: 1, MAP_READ: 2});
  vi.stubGlobal('GPUMapMode', {READ: 1});
  try {
    const device = {createBuffer: () => ({
      mapAsync: async () => {},
      getMappedRange: () => new Uint32Array([64, 1, 64, 64, 0, 64, 0, 0, 64, 0, 0, 0]).buffer,
      unmap() {}
    })} as unknown as GPUDevice;
    const batch = new MaterialReadbacks(new GPUReadbackPool(device, materialReadbackBytes));
    batch.beginBatch(0, false, true);
    batch.capture({copyBufferToBuffer() {}} as unknown as GPUCommandEncoder, {} as GPUBuffer, true);
    batch.submitted();
    await pendingMaterialChecks(batch.receipts);
    expect(batch.consume()).toBe(1);
    batch.beginBatch(0, false, true);
    expect(batch.waveBudget).toBe(3);
    batch.beginBatch(0, false, false);
    expect(batch.waveBudget).toBe(1);
  } finally { vi.unstubAllGlobals(); }
});

it('keeps exact hit weights and two scalar outputs in 64 bytes across frame and attribute layouts', () => {
  vi.stubGlobal('GPUShaderStage', {COMPUTE: 4});
  try {
    const attributes = {shading: true, coatNormal: true, tangent: true, vertexColor: true, compactHit: true};
    for (const frames of [false, true]) {
      for (const fields of [[], ['specularWeight', 'baseWeight'], ['opacity', 'specularWeight', 'baseWeight']] as const) {
        for (const guides of [undefined, 'blend', 'pair', 'volume'] as const) {
          const state = {...attributes, ...(guides ? {guides} : {})};
          const options = {volume: guides === 'volume', frames, fields: [...fields], ...state};
          const trace = makeShaderDataDefinitions(deferredTrace(options, frames)).structs;
          const evalMod = makeShaderDataDefinitions(deferredModule('', '', [], options, true)).structs;
          expect(evalMod.GraphBlock).toEqual(trace.GraphBlock);
          expect(trace.GraphHit.size).toBe(fields.length > 2 ? 80 : 64);
          expect(trace.GraphBlock.size).toBe(graphBlock * graphRecordBytes(frames, [...fields], state));
        }
      }
    }
    expect(graphRecordBytes(true, [], {compactHit: true})).toBe(compactHitGraphStride);
    expect(editableResults([], true, true)).toEqual(['baseColor', 'specularRoughness', 'specularWeight', 'baseWeight']);
    expect(graphGeometryNeeds(emptyGraphIR(), true)).toEqual({uv: false, normal: false, frame: false});
  } finally {
    vi.unstubAllGlobals();
  }
});
