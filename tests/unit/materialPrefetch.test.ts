import MaterialGraph from '../../src/scene/MaterialGraph';
import {normalizeGraph} from '../../src/renderer/materialGraph/normalize';
import {flattenGraph} from '../../src/renderer/materialGraph/flatten';
import {buildGraphProgram} from '../../src/renderer/materialGraph/interpreter';
import {supportsSurfaceTrace} from '../../src/renderer/wgpuEditingVariant';
import Render from '../../src/Render';
import {renderFixture} from '../helpers/renderPipeline';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {scheduleEditingPrefetch, editingPrefetchPlan, selectEditingTrace, editingPrefetchEdits, materialEdits, MaterialPrefetch, trimTraceVariants} from '../../src/renderer/materialPrefetch';
import {TraceCompileQueue, type TraceRequest, type TraceVariant} from '../../src/renderer/traceCompilation';
import {compactVertexLayout, generatedTangentLayout} from '../../src/renderer/compactVertices';
import {createPlaneGeometry} from '../../src/util/commonGeometry';
import {MATERIAL_SHADER_CAPABILITIES} from '../../src/renderer/shaderCapabilities';

it('keeps geometry and both opacity projections on the full editing trace', () => {
  const plan = (terminal: 'opacity' | 'shadowOpacity' | 'specularRoughness') => {
    const graph = normalizeGraph(new MaterialGraph({nodes: [
      {id: 'uv', category: 'texcoord', type: 'vector2'},
      {id: 'value', category: 'separate2', type: 'vector2', inputs: {in: {connection: {node: 'uv'}}}}
    ], terminal: {[terminal]: {node: 'value', output: 'outx'}}}));
    const {program} = buildGraphProgram(flattenGraph(graph));
    if (!program) throw Error('Expected an interpreted graph');
    return {key: graph.key, graphs: [graph], structures: [graph], programs: new Map([[graph.key, program]])};
  };
  const surface = plan('specularRoughness');
  expect(supportsSurfaceTrace(surface, false, false)).toBe(true);
  expect(supportsSurfaceTrace(surface, true, false)).toBe(false);
  expect(supportsSurfaceTrace(surface, false, true)).toBe(false);
  expect(supportsSurfaceTrace(plan('opacity'), false, false)).toBe(false);
  expect(supportsSurfaceTrace(plan('shadowOpacity'), false, false)).toBe(false);
});

it('tracks optional surface work without holding the first frame or the reserved edit slot', async () => {
  const queue = new TraceCompileQueue();
  const surface = Promise.withResolvers<void>();
  const main = Promise.withResolvers<void>();
  const edit = vi.fn(async () => {});
  const warm = vi.fn(() => surface.promise);
  const ready = queue.submit('prefetch', () => main.promise, {} as TraceVariant);
  const warmed = queue.submit('prefetch', warm);
  expect(warm).not.toHaveBeenCalled();
  main.resolve();
  await ready;
  expect(warm).toHaveBeenCalledOnce();
  expect(queue.pending).toBe(1);
  expect(queue.ready(0)).toBe(false);
  await queue.submit('edit', edit, {} as TraceVariant);
  expect(edit).toHaveBeenCalledOnce();
  surface.resolve();
  await warmed;
  expect(queue.ready(0)).toBe(true);
});

it('cancels queued surface work on disposal and releases its waiter', async () => {
  const queue = new TraceCompileQueue();
  const main = Promise.withResolvers<void>();
  const ready = queue.submit('edit', () => main.promise, {} as TraceVariant);
  const warm = vi.fn(async () => {});
  const warmed = queue.submit('prefetch', warm);
  queue.dispose();
  await warmed;
  main.resolve();
  await ready;
  expect(warm).not.toHaveBeenCalled();
  expect(queue.pending).toBe(0);
});

function preparation() {
  const variants = new Map<string, TraceVariant>();
  const finish: (() => void)[] = [];
  const drain = vi.fn(async () => {});
  const start = vi.fn(({signature}: TraceRequest) => {
    const variant = {status: 'pending', settled: new Promise<void>(resolve => finish.push(resolve))} as TraceVariant;
    variants.set(signature, variant);
    return variant;
  });
  return {
    job: {
      queue: {onSubmittedWorkDone: drain} as unknown as GPUQueue, ready: () => true,
      candidates: [1, 1, 2].map(id => ({id})), variants, failed: new Set(['2']),
      request: ({id}: Record<string, boolean | number>) => ({signature: String(id)}) as TraceRequest, start
    }, start, drain, finish, variants
  };
}

describe('idle material pipelines', () => {
  beforeEach(() => { vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout', 'performance']}); });
  afterEach(() => { vi.useRealTimers(); });

  it('allows scene setup before speculative compilation and cancels on disposal', () => {
    const start = vi.fn();
    const cancel = scheduleEditingPrefetch(start);
    expect(start).not.toHaveBeenCalled();
    cancel();
    vi.runAllTimers();
    expect(start).not.toHaveBeenCalled();
    scheduleEditingPrefetch(start);
    vi.runAllTimers();
    expect(start).toHaveBeenCalledOnce();
  });

  it.each([[true, true], [true, false], [false, true], [false, false]])(
    'prepares the opposite displacement traversal (runtime layout %s, displaced %s)', async (runtimeVertexLayout, enabled) => {
      const {job, start, finish} = preparation();
      const scheduler = new MaterialPrefetch();
      const first = {signature: 'editing', graphPlan: {shape: {fixed: new Map()}},
        runtimeVertexLayout, hasDisplacement: enabled} as TraceRequest;
      const displacement = vi.fn(() => ({signature: 'alternate'} as TraceRequest));
      scheduler.prepare({...job, first, displacement, candidates: [], parallelism: 1});
      scheduler.finish(true);
      await vi.advanceTimersByTimeAsync(200);
      expect(start).toHaveBeenCalledWith(first);
      expect(displacement).not.toHaveBeenCalled();
      finish.shift()!();
      await vi.advanceTimersByTimeAsync(200);
      expect(displacement).toHaveBeenCalledWith(!enabled);
      expect(start.mock.calls.map(([r]) => r.signature)).toEqual(['editing', 'alternate']);
      finish.shift()!();
      scheduler.stop();
    });

  it('discards a pending GPU fence when an on-demand scene changes without another frame', async () => {
    const {engine, scene, targets, pipeline} = renderFixture();
    const render = new Render(engine, {maxSamples: 2});
    const scheduler = new MaterialPrefetch();
    const {job, drain, start} = preparation();
    let release!: () => void;
    drain.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
    try {
      render.refine();
      const signal = vi.mocked(targets[0].setRenderFinished!);
      signal.mockImplementation(finished => finished ? scheduler.finish() : scheduler.frame());
      scheduler.prepare(job);
      expect(render.refine()).toBe('finished');
      await vi.advanceTimersByTimeAsync(100);
      expect(drain).toHaveBeenCalledOnce();
      vi.mocked(pipeline.setMeshes).mockClear();
      engine.scene = {...scene};
      expect(engine.update()).toBe(true);
      expect(signal).toHaveBeenLastCalledWith(false);
      expect(signal.mock.invocationCallOrder.at(-1)).toBeLessThan(vi.mocked(pipeline.setMeshes).mock.invocationCallOrder[0]);
      release();
      await vi.advanceTimersByTimeAsync(10000);
      expect(start).not.toHaveBeenCalled();
    } finally {
      scheduler.stop();
      render.dispose();
      engine.dispose();
    }
  });

  it('only starts after completion and a GPU fence, then refills free slots', async () => {
    const scheduler = new MaterialPrefetch();
    const {job, drain, start, finish, variants} = preparation();
    job.candidates.push(...[3, 4, 5, 6, 7, 8, 9].map(id => ({id})));
    let busy = true;
    scheduler.prepare({...job, ready: () => !busy});
    scheduler.frame();
    await vi.advanceTimersByTimeAsync(10000);
    expect(drain).not.toHaveBeenCalled();
    scheduler.finish();
    await vi.advanceTimersByTimeAsync(200);
    expect(start).not.toHaveBeenCalled();
    busy = false;
    await vi.advanceTimersByTimeAsync(400);
    expect([...variants.keys()]).toEqual(['1', '3', '4', '5']);
    expect(scheduler.inFlight).toBe(4);
    expect(variants.get('1')?.idlePrefetch).toBe('unused');
    finish.splice(1, 1)[0]();
    await vi.advanceTimersByTimeAsync(10);
    expect(start).toHaveBeenCalledTimes(5);
    expect(scheduler.inFlight).toBe(4);
    scheduler.frame();
    finish.splice(0, 2).forEach(done => done());
    await vi.advanceTimersByTimeAsync(10000);
    expect(start).toHaveBeenCalledTimes(5);
    scheduler.finish();
    await vi.advanceTimersByTimeAsync(150);
    expect([...variants.keys()]).toEqual(['1', '3', '4', '5', '6', '7', '8']);
    scheduler.stop();
    finish.forEach(done => done());
    await vi.runAllTimersAsync();
    expect(start).toHaveBeenCalledTimes(7);
    expect(scheduler.inFlight).toBe(0);
  });

  it('coalesces repeated completions and yields between driver submissions', async () => {
    const scheduler = new MaterialPrefetch();
    const {job, start, finish} = preparation();
    job.candidates.push({id: 3});
    scheduler.prepare(job);
    scheduler.finish();
    scheduler.frame();
    await vi.advanceTimersByTimeAsync(100);
    expect(start).not.toHaveBeenCalled();
    scheduler.finish();
    scheduler.finish();
    await vi.advanceTimersByTimeAsync(40);
    expect(start).toHaveBeenCalledTimes(1);
    scheduler.frame();
    await vi.advanceTimersByTimeAsync(1000);
    expect(start).toHaveBeenCalledTimes(1);
    scheduler.stop();
    finish[0]();
    await vi.runAllTimersAsync();
    expect(start).toHaveBeenCalledTimes(1);
    expect(scheduler.inFlight).toBe(0);
  });

  it('leaves room for offline readback and resumes only after the last output', async () => {
    const scheduler = new MaterialPrefetch();
    const {job, drain, start, finish} = preparation();
    scheduler.prepare(job);
    for (let i = 0; i < 3; i++) {
      scheduler.finish(true);
      await vi.advanceTimersByTimeAsync(50);
      scheduler.frame();
    }
    expect(drain).not.toHaveBeenCalled();
    scheduler.finish(true);
    await vi.advanceTimersByTimeAsync(100);
    expect(start).toHaveBeenCalledTimes(1);
    scheduler.stop();
    finish[0]();
    await vi.runAllTimersAsync();
  });

  it('requires a new fence if rendering resumes and finishes during a long GPU batch', async () => {
    const scheduler = new MaterialPrefetch();
    const {job, start, drain} = preparation();
    const fences: (() => void)[] = [];
    drain.mockImplementation(() => new Promise<void>(resolve => fences.push(resolve)));
    scheduler.prepare(job);
    scheduler.finish();
    await vi.advanceTimersByTimeAsync(8000);
    scheduler.frame();
    scheduler.finish();
    await vi.advanceTimersByTimeAsync(100);
    fences.shift()!();
    await vi.advanceTimersByTimeAsync(100);
    expect(start).not.toHaveBeenCalled();
    expect(drain).toHaveBeenCalledTimes(2);
    fences.shift()!();
    await vi.advanceTimersByTimeAsync(1);
    expect(start).toHaveBeenCalledTimes(1);
    scheduler.stop();
  });

  it('ignores a superseded GPU fence even when it fails after the next frame', async () => {
    const scheduler = new MaterialPrefetch();
    const old = preparation(), next = preparation();
    let reject!: () => void;
    old.drain.mockImplementation(() => new Promise<void>((_, fail) => { reject = fail; }));
    scheduler.prepare(old.job);
    scheduler.finish();
    await vi.advanceTimersByTimeAsync(3000);
    scheduler.prepare(next.job);
    scheduler.finish();
    reject();
    await vi.advanceTimersByTimeAsync(5500);
    expect(old.start).not.toHaveBeenCalled();
    expect(next.start).toHaveBeenCalledTimes(1);
    scheduler.stop();
  });

  it('reserves the entire cache for demanded variants when necessary', async () => {
    const scheduler = new MaterialPrefetch();
    const {job, variants, start} = preparation();
    for (let i = 0; i < 64; i++) variants.set('used' + i, {status: 'ready'} as TraceVariant);
    trimTraceVariants(variants);
    const used = [...variants.keys()];
    variants.set('unused', {status: 'ready', idlePrefetch: 'unused'} as TraceVariant);
    trimTraceVariants(variants);
    expect([...variants.keys()]).toEqual(used);
    scheduler.prepare(job);
    scheduler.finish();
    await vi.runAllTimersAsync();
    expect(start).not.toHaveBeenCalled();
    expect([...variants.keys()]).toEqual(used);
  });

  it('finishes a deferred editing shader before predictions and skips it on undo', async () => {
    const scheduler = new MaterialPrefetch();
    const {job, variants, start, finish} = preparation();
    const source = {status: 'ready'} as TraceVariant;
    const first = {signature: 'editing'} as TraceRequest;
    variants.set('original', source);
    let busy = true;
    scheduler.prepare({...job, source, first, ready: () => !busy});
    scheduler.finish();
    await vi.advanceTimersByTimeAsync(200);
    expect(start).not.toHaveBeenCalled();
    busy = false;
    await vi.advanceTimersByTimeAsync(500);
    expect([...variants.keys()]).toEqual(['original', 'editing', '1']);
    expect(variants.get('editing')?.idlePrefetch).toBeUndefined();
    expect(variants.get('1')?.idlePrefetch).toBe('unused');
    finish.forEach(done => done());
    await vi.runAllTimersAsync();
    scheduler.prepare({...job, source, first});
    scheduler.finish();
    await vi.runAllTimersAsync();
    expect(start).toHaveBeenCalledTimes(2);
  });

  it('limits a warmed pipeline to two new suggestions across edits and undo', async () => {
    const scheduler = new MaterialPrefetch();
    const {job, variants, start, finish} = preparation();
    const source = {status: 'ready', idlePrefetch: 'adopted'} as TraceVariant;
    variants.set('1', source);
    job.candidates.push(...[3, 4, 5, 6].map(id => ({id})));
    for (let i = 0; i < 2; i++) {
      scheduler.prepare({...job, source});
      scheduler.finish();
      await vi.advanceTimersByTimeAsync(500);
      finish.splice(0).forEach(done => done());
      await vi.runAllTimersAsync();
      expect(start).toHaveBeenCalledTimes(2);
      expect(scheduler.inFlight).toBe(0);
    }
    expect([...variants.keys()]).toEqual(['1', '3', '4']);
  });

  it('skips the plain tangent pipeline only when all materials use graphs', () => {
    const scene = compactVertexLayout([createPlaneGeometry()]).constants;
    const plain = (graphs: readonly unknown[]) => [...materialEdits(scene, {graphs})]
      .some(edit => edit.USE_TANGENT && !edit.USE_ANISOTROPY_DIRECTIONS);
    expect(plain([])).toBe(true);
    expect(plain([{}, undefined])).toBe(true);
    expect(plain([{}, {}])).toBe(false);
  });

  it('skips tangent prediction for incomplete vertex layouts', () => {
    const uv = {HAS_VERTEX_UV: true, TANGENT_OFF: 6, MATERIALINDEX_OFF: 24};
    expect(generatedTangentLayout(uv)).toEqual({});
    expect(generatedTangentLayout({...uv, ATTR_STRIDE: 0})).toEqual({});
    expect(generatedTangentLayout({HAS_VERTEX_UV: true, ATTR_STRIDE: 6})).toEqual({});
  });

  it('predicts both installed tangent layouts without changing the active features or packing any vertices', () => {
    const plane = createPlaneGeometry();
    const {constants, stride} = compactVertexLayout([plane]);
    const scene = {...constants, MATERIAL_CAPABILITIES: 0};
    const edits = [...materialEdits(scene)];
    for (const flag of ['HAS_COAT', 'HAS_FUZZ', 'SPECTRAL', 'HAS_ALPHA_BLEND', 'HAS_THIN_FILM', 'HAS_SUBSURFACE']) {
      expect(edits.some(edit => edit[flag])).toBe(true);
    }
    expect(edits).toContainEqual(expect.objectContaining({SPECTRAL: true, MATERIAL_CAPABILITIES: MATERIAL_SHADER_CAPABILITIES.transmission}));
    for (const USE_TANGENT of [true, false]) {
      expect(edits).toContainEqual(expect.objectContaining({USE_TANGENT, HAS_VERTEX_TANGENT: true,
        ATTR_STRIDE: stride + 1, MATERIALINDEX_OFF: plane.vertexCount * (stride + 1)}));
    }
    expect(scene).toEqual({...constants, MATERIALINDEX_OFF: plane.vertexCount * stride, MATERIAL_CAPABILITIES: 0});
    expect(plane.tangent).toBeFalsy();
    expect(edits.filter(edit => edit.HAS_MEDIUM).every(edit => edit.HAS_SUBSURFACE ||
      Number(edit.MATERIAL_CAPABILITIES) & MATERIAL_SHADER_CAPABILITIES.transmission)).toBe(true);
  });

  it('yields only missing bevel, spectral, and non-runtime tangent complements for editor prefetch', () => {
    const plane = createPlaneGeometry();
    const {constants: base} = compactVertexLayout([plane]);
    const runtime = [...editingPrefetchEdits(base, {runtimeVertexLayout: true})];
    expect(runtime).toHaveLength(2);
    expect(runtime[0]).toEqual(expect.objectContaining({HAS_BEVEL: true}));
    expect(runtime[1]).toEqual(expect.objectContaining({SPECTRAL: true}));
    expect([...editingPrefetchEdits({...base, HAS_BEVEL: true}, {runtimeVertexLayout: true})]).toHaveLength(1);
    expect([...editingPrefetchEdits({...base, HAS_BEVEL: true, SPECTRAL: true}, {runtimeVertexLayout: true})]).toHaveLength(0);
    const staticLayout = [...editingPrefetchEdits(base, {runtimeVertexLayout: false})];
    expect(staticLayout).toHaveLength(3);
    expect(staticLayout[2]).toEqual(expect.objectContaining({HAS_VERTEX_TANGENT: true, USE_TANGENT: true}));
  });

  it('respects a custom prefetch parallelism cap', async () => {
    const scheduler = new MaterialPrefetch();
    const {job, start, finish, variants} = preparation();
    job.candidates.push(...[3, 4, 5].map(id => ({id})));
    scheduler.prepare({...job, parallelism: 2});
    scheduler.finish();
    await vi.advanceTimersByTimeAsync(400);
    expect([...variants.keys()]).toEqual(['1', '3']);
    expect(scheduler.inFlight).toBe(2);
    scheduler.stop();
    finish.forEach(done => done());
    await vi.runAllTimersAsync();
    expect(start).toHaveBeenCalledTimes(2);
  });
});

it('selects fixed editing programs only with a compatible cached trace and prioritizes undo', () => {
  const variants = new Map<string, TraceVariant>();
  const request = (key: string, editing: boolean): TraceRequest => ({
    constants: {}, hasDisplacement: false, hasAlpha: false, hasSceneAlpha: false, defineCode: '', pipelineConstantsKeys: [],
    structureKey: key, baseSignature: editing ? 'shared' : key, fallbackSignature: '', blasLayoutMask: 1,
    lightTree: false, captureReflections: false, viewportCapture: editing,
    capabilities: {SCENE_CAPABILITIES: 0, LIGHT_CAPABILITIES: 0, MATERIAL_CAPABILITIES: 0},
    graphPlan: {key, graphs: [], structures: [], shape: {
      fixed: new Map(), shaderKey: key, specialized: [], interpreterBytes: 0
    }},
    signature: key + (editing ? '/editing' : '/lean'), inlineGraph: !editing
  });
  const lean = request('original', false), editing = request('original', true);
  const select = (key: string) => selectEditingTrace(request(key, false), request(key, true), variants);
  expect(select('original')).toEqual({chosen: lean});
  const universal = {...editing, signature: 'universal', graphPlan: {...editing.graphPlan,
    shape: {...editing.graphPlan.shape!, fixed: undefined, universal: true}}};
  for (const status of ['pending', 'ready'] as const) {
    variants.set(universal.signature, {status} as TraceVariant);
    expect(selectEditingTrace(lean, universal, variants)).toEqual({chosen: universal});
  }
  variants.clear();
  variants.set(lean.signature, {status: 'ready'} as TraceVariant);
  const prefetch = editingPrefetchPlan('editing', lean.graphPlan, {},
    {runtimeVertexLayout: true, chosenIsLean: true, editingRequest: editing});
  expect(prefetch.first).toBe(editing);
  // A cold scene must not select the editing kernel just because another graph ran.
  expect(select('new').chosen.inlineGraph).toBe(true);
  variants.set(editing.signature, {status: 'ready', editingFamily: editing.baseSignature, material: {}} as TraceVariant);
  const next = request('new', true);
  expect(select('new')).toEqual({chosen: next});
  expect(selectEditingTrace(request('new', false), {...next, baseSignature: 'other layout'}, variants).chosen.inlineGraph).toBe(true);
  const followUp = editingPrefetchPlan('editing', next.graphPlan, {},
    {runtimeVertexLayout: true, chosenIsLean: false, editingRequest: next});
  expect(followUp.first).toBeUndefined();
  expect([...followUp.candidates]).toEqual([]);
  expect(select('original')).toEqual({chosen: lean});
  variants.set(next.signature, {status: 'failed'} as TraceVariant);
  expect(select('new').chosen.inlineGraph).toBe(true);
});
