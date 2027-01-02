import {dispatchQuery, queryTiles} from '../../src/renderer/traceAovs';
import {graphHeader, graphBlock, QUERY_LAYERS} from '../../src/renderer/continuationLayout';
import {compactRayTrace, gpu, rayTrace, tokens} from './shaderSourceFormattingFixture';
import {afterEach, beforeEach, expect, it, vi} from 'vitest';
import {makeShaderDataDefinitions} from 'webgpu-utils';
import {samplingPatternCode} from '../../src/renderer/sampling';
import {WORKGROUP_SIZE} from '../../src/renderer/wgsl/rayTrace.compute';
import {declarations} from '../../src/renderer/wgsl/chunks/continuation.wgsl';
import {
  CONTINUATION_BINDING, CONTINUATION_BYTES, CONTINUATION_HEADER_BYTES,
  continuationCapacity, continuationMode, requestedContinuation, ContinuationResources, dispatchTrace
} from '../../src/renderer/volumeContinuation';

const limits = {
  maxBufferSize: 2 ** 26, maxStorageBufferBindingSize: 2 ** 26,
  maxComputeWorkgroupsPerDimension: 65535, maxStorageBuffersPerShaderStage: 10
} as GPUSupportedLimits;
const flags = {HAS_VOLUMES: true, SINGLE_VOLUME_BOX: true, SPECTRAL: false, SAMPLING_PATTERN: samplingPatternCode('sobol')};

function mockDevice() {
  const createBuffer = vi.fn(({size}: GPUBufferDescriptor) => ({size, destroy: vi.fn()}));
  const device = {
    createBuffer, createShaderModule: () => ({}), createBindGroup: () => ({}),
    createComputePipeline: ({compute}: GPUComputePipelineDescriptor) => ({
      label: compute.entryPoint, getBindGroupLayout: () => ({})
    })
  } as unknown as GPUDevice;
  return {device, createBuffer};
}

beforeEach(() => {
  vi.stubGlobal('GPUBufferUsage', {STORAGE: 1, COPY_SRC: 2, INDIRECT: 4});
  vi.stubGlobal('GPUShaderStage', {COMPUTE: 4});
});
afterEach(() => { vi.unstubAllGlobals(); });

it('matches host capacity, header and queue binding to the reflected WGSL layout', () => {
  const {structs, storages} = makeShaderDataDefinitions(declarations('compact'));
  expect(structs.Continuation.size).toBe(CONTINUATION_BYTES);
  expect(Object.values(structs.Continuation.fields).map(f => f.offset)).toEqual([
    0, 12, 16, 28, 32, 44, 48, 60, 64, 80, 92, 96, 108, 112, 116, 120, 124
  ]);
  expect(Object.values(structs.PathQueue.fields).map(f => f.offset)).toEqual([0, 4, 8, 12, 16, 20, 32]);
  expect(structs.PathQueue.fields.paths.offset).toBe(CONTINUATION_HEADER_BYTES);
  expect(storages.queue.binding).toBe(CONTINUATION_BINDING);
  const {device} = mockDevice();
  const resources = new ContinuationResources();
  resources.use(device, WORKGROUP_SIZE, 'compact');
  const q = resources.current!;
  expect(q.buffer.size).toBe(structs.PathQueue.fields.paths.offset + continuationCapacity * structs.Continuation.size);
  expect(q.bytes).toBeLessThanOrEqual(64 * 1024 * 1024);
  expect(q.bytes + CONTINUATION_BYTES).toBeGreaterThan(64 * 1024 * 1024);
});

it('uses surface queues only for requested, compatible deep RGB Sobol traces', () => {
  const surface = {...flags, HAS_VOLUMES: false, SINGLE_VOLUME_BOX: false};
  const select = (depth: number, options = surface, incompatible = false) =>
    continuationMode(requestedContinuation('surface', depth), limits, options, WORKGROUP_SIZE, incompatible);
  expect(requestedContinuation(undefined, 10)).toBeUndefined();
  expect(select(5)).toBeUndefined();
  for (const depth of [6, 8, 9, 10, 15]) expect(select(depth)).toBe('surface');
  expect(select(10, flags)).toBeUndefined();
  expect(select(10, {...surface, SPECTRAL: true})).toBeUndefined();
  expect(select(10, {...surface, SAMPLING_PATTERN: samplingPatternCode('random')})).toBeUndefined();
  expect(select(10, surface, true)).toBeUndefined();
});

it('keeps the original pipeline unless both configuration and device support continuation', () => {
  expect(continuationMode(undefined, limits, flags, WORKGROUP_SIZE, false)).toBeUndefined();
  expect(continuationMode('compact', limits, flags, WORKGROUP_SIZE, false)).toBe('compact');
  expect(continuationMode('compact', limits, flags, WORKGROUP_SIZE, true)).toBeUndefined();
  for (const edit of [{HAS_VOLUMES: false}, {SINGLE_VOLUME_BOX: false}, {SPECTRAL: true},
    {SAMPLING_PATTERN: samplingPatternCode('random')}, {SAMPLING_PATTERN: samplingPatternCode('zsobol')}]) {
    expect(continuationMode('compact', limits, {...flags, ...edit}, WORKGROUP_SIZE, false)).toBeUndefined();
  }
  for (const edit of [{maxBufferSize: 1024}, {maxStorageBufferBindingSize: 1024},
    {maxComputeWorkgroupsPerDimension: 1}, {maxStorageBuffersPerShaderStage: 9}]) {
    expect(continuationMode('compact', {...limits, ...edit}, flags, WORKGROUP_SIZE, false)).toBeUndefined();
  }
});

it('reuses scratch across resolutions, resets every dispatch and releases on switching off', () => {
  const {device, createBuffer} = mockDevice();
  const resources = new ContinuationResources();
  const calls: unknown[] = [];
  const pass = {
    setPipeline: (p: GPUComputePipeline) => calls.push(p.label),
    setBindGroup: vi.fn(),
    dispatchWorkgroups: (...dims: number[]) => calls.push(dims),
    dispatchWorkgroupsIndirect: (buffer: GPUBuffer, offset: number) => calls.push([buffer, offset])
  } as unknown as GPUComputePassEncoder;
  const trace = {label: 'trace'} as GPUComputePipeline;
  const draw = (width: number) => dispatchTrace(pass, trace, [], width, 9, WORKGROUP_SIZE, resources.current);
  draw(4);
  resources.use(device, WORKGROUP_SIZE, 'compact');
  const first = resources.current!;
  draw(17);
  resources.use(device, WORKGROUP_SIZE, 'compact');
  draw(3840);
  expect(createBuffer).toHaveBeenCalledTimes(2);
  resources.use(device, WORKGROUP_SIZE);
  draw(4);
  expect(calls).toEqual([
    'trace', [1, 2, 1],
    'reset', [1], 'trace', [3, 2, 1], 'prepare', [1], 'trace', [first.args, 0],
    'reset', [1], 'trace', [480, 2, 1], 'prepare', [1], 'trace', [first.args, 0],
    'trace', [1, 2, 1]
  ]);
  resources.use(device, WORKGROUP_SIZE, 'compact');
  expect(resources.current).not.toBe(first);
  resources.dispose();
  resources.dispose();
  for (const {value} of createBuffer.mock.results) expect(value.destroy).toHaveBeenCalledTimes(1);
});

it('releases the first allocation when creating indirect arguments fails', () => {
  const {device, createBuffer} = mockDevice();
  const buffer = {size: 0, destroy: vi.fn()};
  createBuffer.mockReturnValueOnce(buffer).mockImplementationOnce(() => { throw Error('allocation'); });
  const resources = new ContinuationResources();
  expect(() => resources.use(device, WORKGROUP_SIZE, 'compact')).toThrow('allocation');
  expect(buffer.destroy).toHaveBeenCalledOnce();
  expect(resources.current).toBeUndefined();
});

it('preserves queue bindings through build formatting and omits them for ordinary traces', () => {
  gpu();
  const options = {hasDisplacement: false, hasVolumes: true, volumeMode: 'singleBox' as const, spectral: false};
  expect(makeShaderDataDefinitions(rayTrace(options)).storages.queue).toBeUndefined();
  for (const continuation of ['compact', 'count'] as const) {
    const enabled = {...options, continuation};
    const shader = compactRayTrace(enabled);
    expect(tokens(shader)).toEqual(tokens(rayTrace(enabled)));
    expect(makeShaderDataDefinitions(shader).storages.queue.binding).toBe(CONTINUATION_BINDING);
    const tracked = {...enabled, volumeMode: 'tracking' as const};
    const trackedSource = compactRayTrace(tracked);
    expect(tokens(trackedSource)).toEqual(tokens(rayTrace(tracked)));
    expect(makeShaderDataDefinitions(trackedSource).storages.queue.binding).toBe(CONTINUATION_BINDING);
    expect(rayTrace({...enabled, volumeMode: 'analytic'})).toBe(rayTrace({...options, volumeMode: 'analytic'}));
  }
});

it('binds a survey or a path queue only for the matching integrator', () => {
  gpu();
  const surface = {hasDisplacement: false, hasVolumes: false, spectral: false, hasAlpha: false};
  const box = {...surface, hasVolumes: true, volumeMode: 'singleBox' as const};
  for (const [options, continuation, wrong] of [
    [surface, 'probeSurface', box], [box, 'probeBox', surface], [surface, 'surface', box]
  ] as const) {
    const enabled = {...options, continuation};
    const shader = compactRayTrace(enabled);
    expect(tokens(shader)).toEqual(tokens(rayTrace(enabled)));
    const {storages} = makeShaderDataDefinitions(shader);
    const queue = continuation === 'surface';
    expect(storages[queue ? 'queue' : 'survey'].binding).toBe(CONTINUATION_BINDING);
    expect(storages[queue ? 'survey' : 'queue']).toBeUndefined();
    expect(rayTrace({...wrong, continuation})).toBe(rayTrace(wrong));
  }
});

it('resizes material scratch by complete workgroups and the active record layout', () => {
  const {device, createBuffer} = mockDevice();
  const gpu = Object.assign(device, {limits});
  const resources = new ContinuationResources();
  const plan = {controls: {index: 3, layout: {} as GPUPipelineLayout}, stages: [], stride: 384, opaque: true, paired: false, alpha: false};
  const use = (width: number, stride = plan.stride) => {
    resources.use(gpu, WORKGROUP_SIZE, {...plan, stride}, width, 15);
    return resources.current!.buffer;
  };
  const first = use(9);
  expect(first.size).toBe(graphHeader + 4 * graphBlock * plan.stride);
  expect(use(16)).toBe(first);
  const previous = resources.current!;
  plan.controls = {index: 3, layout: {} as GPUPipelineLayout};
  expect(use(16)).toBe(first);
  expect(resources.current!.controls?.layout).toBe(plan.controls.layout);
  expect(resources.current!.prepare).not.toBe(previous.prepare);
  expect(use(17).size).toBe(graphHeader + 6 * graphBlock * plan.stride);
  expect(first.destroy).toHaveBeenCalledOnce();
  expect(use(17, 576).size).toBe(graphHeader + 6 * graphBlock * 576);
  expect(createBuffer).toHaveBeenCalledTimes(6);
});

it.each([2, 3])('retains the scene prefix across layered AOV waves at output group %i', index => {
  const {device} = mockDevice();
  const resources = new ContinuationResources();
  const width = 1280, height = 720;
  const material = {
    controls: {index, layout: {} as GPUPipelineLayout}, stride: 384, paired: false,
    stages: [{}, {}, {}] as GPUComputePipeline[]
  };
  const bytes = graphHeader + width * height * material.stride;
  resources.use(Object.assign(device, {limits: {...limits, maxBufferSize: bytes * 2,
    maxStorageBufferBindingSize: bytes * 2}}), WORKGROUP_SIZE, material, width, height);
  const queue = resources.current!;
  const groups = Array.from({length: index + 1}, () => ({} as GPUBindGroup));
  const setBindGroup = vi.fn(), indirect = vi.fn();
  const pass = {setPipeline: vi.fn(), setBindGroup, dispatchWorkgroups: vi.fn(),
    dispatchWorkgroupsIndirect: indirect} as unknown as GPUComputePassEncoder;
  const slots = (queue.buffer.size - graphHeader) / material.stride;
  const tiles = queryTiles(width, height, slots);
  expect(tiles).toHaveLength(1);
  for (let sweep = 0; sweep < 2; sweep++) {
    for (const {x, y} of tiles) {
      dispatchQuery(pass, {} as GPUComputePipeline, groups, index, {} as GPUBindGroup, x, y,
        {queue, material, layered: true});
    }
  }
  expect(indirect).toHaveBeenCalledTimes(2 * QUERY_LAYERS * (material.stages.length + 1));
  for (let i = 0; i < index; i++) {
    expect(setBindGroup.mock.calls.filter(([slot]) => slot === i)).toEqual([[i, groups[i]], [i, groups[i]]]);
  }
  resources.dispose();
});
