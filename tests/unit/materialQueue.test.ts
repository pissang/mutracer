
import MaterialGraph from '../../src/scene/MaterialGraph';
import OpenPBRMaterial from '../../src/scene/OpenPBRMaterial';
import {sceneGraphProgram} from '../../src/renderer/materialGraph/fixed';
import {flattenGraph} from '../../src/renderer/materialGraph/flatten';
import {normalizeGraph} from '../../src/renderer/materialGraph/normalize';
import {editableSurface, editingScalarPrefix, packSurfaceOffsets, packSurfaceScalars} from '../../src/renderer/materialGraph/surfaceParameters';
import {MATERIAL_FLOAT_COUNT, materialLayoutFields} from '../../src/renderer/materialLayoutSchema';
import {largeSurfaceGraph} from '../fixtures/largeSurfaceGraph';
import {materialGraphShader} from '../../src/renderer/materialGraph/shader';
import {MaterialGraphState} from '../../src/renderer/materialGraph/state';
import {describe, expect, it} from 'vitest';
import {graphRecordBytes} from '../../src/renderer/continuationLayout';
import {samplingPatternCode} from '../../src/renderer/sampling';
import {requestMaterialPipelines} from '../../src/renderer/traceCompilation';
import {WGPUShaderCache} from '../../src/renderer/WGPUShaderCache';
import {QUEUED_VIEWPORT_GUIDES, retainedShaderCapabilities, shaderCapabilitiesInclude} from '../../src/renderer/shaderCapabilities';
import {materialQueueOptions, requireViewportGuides} from '../../src/renderer/wgpuShaderSource';

function fixture() {
  const created: string[] = [];
  const cache = new WGPUShaderCache({
    createShaderModule: () => ({}),
    createComputePipelineAsync: async ({compute}: GPUComputePipelineDescriptor) => {
      created.push(compute.entryPoint!);
      return {};
    }
  } as unknown as GPUDevice);
  return {cache, created, layout: {} as GPUPipelineLayout};
}

describe('shared material queue', () => {
  it('shares the RGB Sobol checkpoint across surface and volume integrators', () => {
    const analytic = {HAS_VOLUMES: true};
    const sobol = samplingPatternCode('sobol');
    expect(materialQueueOptions(analytic, sobol, false)?.volume).toBe(true);
    expect(materialQueueOptions({HAS_VOLUMES: false}, sobol, false)?.volume).toBe(false);
    expect(materialQueueOptions(analytic, sobol, true)).toBeUndefined();
    for (const pattern of ['random', 'zsobol'] as const) {
      for (const volume of [false, true]) {
        expect(materialQueueOptions({HAS_VOLUMES: volume}, samplingPatternCode(pattern), false)).toBeUndefined();
      }
    }
    expect(materialQueueOptions({...analytic, SPECTRAL: true}, sobol, false)).toBeUndefined();
    for (const flag of ['SINGLE_VOLUME_BOX', 'HAS_VOLUME_NOISE']) {
      expect(materialQueueOptions({...analytic, [flag]: true}, sobol, false)).toEqual(
        materialQueueOptions(analytic, sobol, false));
    }
  });

  it('reuses the queued evaluator for a trailing scalar gain and keeps connected factors distinct', async () => {
    const {cache, created, layout} = fixture();
    const state = new MaterialGraphState();
    state.interpreterAvailable = true;
    const graph = new MaterialGraph({
      nodes: [{id: 'n', category: 'noise3d', type: 'float'}],
      terminal: {baseWeight: {node: 'n'}, specularRoughness: {node: 'n'}}
    });
    const material = new OpenPBRMaterial({graph});
    const compile = async () => {
      state.request([material]);
      const plan = state.candidate(true, undefined, true);
      expect(plan).toBe(state.requested);
      const hooks = materialGraphShader(plan, false, true, [], {volume: false, coatFrames: false});
      const module = cache.createShaderModule({code: hooks.graph!.declarations + hooks.graph!.evaluate});
      await cache.createComputePipelineAsync({layout, compute: {entryPoint: 'main', module}});
      await requestMaterialPipelines(cache, layout, module, hooks.deferred!, hooks.directGraph);
      state.installShader(plan.shaderKey!);
    };
    await compile();
    graph.setNode({id: 'gain', category: 'multiply', type: 'float',
      inputs: {in1: {connection: {node: 'n'}}, in2: {value: .25}}});
    graph.setTerminalInput('specularRoughness', {node: 'gain'});
    await compile();
    graph.setTerminalInput('specularRoughness', {node: 'n'});
    await compile();
    expect(created).toEqual(['main', 'graphPass']);
    graph.setInput('gain', 'in2', {connection: {node: 'n'}});
    graph.setTerminalInput('specularRoughness', {node: 'gain'});
    await compile();
    expect(created).toEqual(['main', 'graphPass', 'graphPass']);
  });

  it('splits paired transmission only for independent coat frames', () => {
    const state = new MaterialGraphState();
    state.interpreterAvailable = true;
    state.request([new OpenPBRMaterial({graph: largeSurfaceGraph(3)})]);
    for (const coatFrames of [false, true]) {
      const queue = {volume: false, coatFrames};
      const hooks = materialGraphShader(state.requested, coatFrames, true, [], {...queue, guides: 'pair'});
      expect(hooks.queuedPair).toBe(coatFrames ? 'split' : 'inline');
      expect(materialGraphShader(state.requested, coatFrames, true, [], queue).queuedPair).toBeUndefined();
    }
  });

  it('retains viewport guide support across compatible edits and excludes other integrators', () => {
    const scene = {SAMPLING_PATTERN: samplingPatternCode('sobol'), USE_COAT_NORMAL_FRAMES: true};
    const still = retainedShaderCapabilities(scene);
    const interactive = {...scene};
    requireViewportGuides(interactive, false);
    const viewport = retainedShaderCapabilities(interactive);
    expect(shaderCapabilitiesInclude(viewport, still)).toBe(true);
    expect(shaderCapabilitiesInclude(still, viewport)).toBe(false);
    expect(retainedShaderCapabilities(scene, viewport)).toEqual(viewport);
    for (const [overrides, alpha] of [
      [{HAS_VOLUMES: true}, false], [{SPECTRAL: true}, false], [{}, true]
    ] as const) {
      const other = {...scene, ...overrides};
      requireViewportGuides(other, alpha);
      expect(retainedShaderCapabilities(other).MATERIAL_CAPABILITIES & QUEUED_VIEWPORT_GUIDES).toBe(0);
    }
    const plain = {SAMPLING_PATTERN: samplingPatternCode('sobol'), USE_COAT_NORMAL_FRAMES: false};
    requireViewportGuides(plain, false);
    expect(retainedShaderCapabilities(plain).MATERIAL_CAPABILITIES & QUEUED_VIEWPORT_GUIDES).toBe(QUEUED_VIEWPORT_GUIDES);
  });

  it('reuses ordering across graph edits and retains in-flight programs', async () => {
    const {cache, created, layout} = fixture();
    const trace = cache.createShaderModule({code: 'trace'});
    const compile = (source: string) => requestMaterialPipelines(cache, layout, trace, source);
    const [a, b, again] = await Promise.all([compile('a'), compile('b'), compile('a')]);
    expect(created).toEqual(['countHits', 'orderHits', 'graphPass', 'graphPass']);
    expect(a[2]).not.toBe(b[2]);
    a.forEach((pipeline, i) => expect(again[i]).toBe(pipeline));
    await requestMaterialPipelines(cache, {} as GPUPipelineLayout, trace, 'a');
    expect(created.slice(4)).toEqual(['countHits', 'orderHits', 'graphPass']);
  });
});

it.each([
  ['USE_NORMAL_MAPS', 'shading'],
  ['USE_COAT_NORMAL_MAPS', 'coatNormal']
])('reserves %s across edits while the map is inactive', (flag, field) => {
  const sobol = samplingPatternCode('sobol');
  const active = retainedShaderCapabilities({[flag]: true});
  const retained = retainedShaderCapabilities({HAS_FUZZ: true}, active);
  const queue = materialQueueOptions({...retained, [flag]: false}, sobol, false);
  expect(queue).toMatchObject({[field]: true});
  expect(queue).toEqual(materialQueueOptions({...retained, [flag]: true}, sobol, false));
  expect(graphRecordBytes(false, [], queue)).toBe(graphRecordBytes(false, [], materialQueueOptions({}, sobol, false)) + 16);
});

it('reserves both dynamic vertex attributes across editing layout changes', () => {
  const sobol = samplingPatternCode('sobol');
  const attributes = {USE_TANGENT: true, USE_VERTEX_COLOR: true};
  const dynamic = materialQueueOptions({}, sobol, false, {runtimeVertexLayout: true});
  expect(dynamic).toEqual(materialQueueOptions(attributes, sobol, false));
  const compact = materialQueueOptions({}, sobol, false);
  expect(graphRecordBytes(false, [], dynamic)).toBe(graphRecordBytes(false, [], compact) + 32);
});

it.each([true, false])('shares a trace across color and roughness edits with volume=%s', async volume => {
  const {cache, created, layout} = fixture();
  const state = new MaterialGraphState();
  state.interpreterAvailable = true;
  const color = new OpenPBRMaterial({graph: new MaterialGraph({
    nodes: [{id: 'c', category: 'constant', type: 'color3', inputs: {value: {value: [.2, .3, .4]}}}],
    terminal: {baseColor: {node: 'c'}}
  })});
  const rough = new OpenPBRMaterial({graph: largeSurfaceGraph(3)});
  for (const materials of [[color], [color, rough], [rough], [color]]) {
    state.request(materials);
    const plan = state.requested;
    const hooks = materialGraphShader(plan, true, true, [], {volume, coatFrames: true});
    expect(hooks.deferred).toBeDefined();
    const module = cache.createShaderModule({code: hooks.graph!.declarations + hooks.graph!.evaluate});
    await cache.createComputePipelineAsync({layout, compute: {entryPoint: 'main', module}});
    await requestMaterialPipelines(cache, layout, module, hooks.deferred!, hooks.directGraph);
    state.installShader(plan.shaderKey!);
  }
  expect(created).toEqual(['main', 'graphPass', 'graphPass', 'graphPass']);
});

it('reuses main across wide and narrow surface edits with a small compatible neighbour', async () => {
  const {cache, created, layout} = fixture();
  const state = new MaterialGraphState();
  state.interpreterAvailable = true;
  const small = new OpenPBRMaterial({graph: new MaterialGraph({
    nodes: [{id: 'rough', category: 'constant', type: 'float', inputs: {value: {value: .25}}}],
    terminal: {specularRoughness: {node: 'rough'}}
  })});
  const queue = materialQueueOptions({}, samplingPatternCode('sobol'), false);
  state.request([small]);
  expect(materialGraphShader(state.requested, false, true, [], queue).graphStride).toBe(graphRecordBytes(false, [], {guides: 'blend', viewport: false}));
  const graph = largeSurfaceGraph(19);
  const large = new OpenPBRMaterial({graph});
  for (const width of [19, 3, 19]) {
    large.graph = largeSurfaceGraph(width);
    state.request([small, large]);
    const plan = state.requested;
    expect(plan.specialized).toHaveLength(0);
    expect(plan.programs?.size).toBe(2);
    const hooks = materialGraphShader(plan, false, true, [], queue);
    expect(hooks.directGraph).toBe(true);
    expect(materialGraphShader(plan, false).deferred).toBeUndefined();
    const module = cache.createShaderModule({code: hooks.graph!.declarations});
    await cache.createComputePipelineAsync({layout, compute: {entryPoint: 'main', module}});
    await requestMaterialPipelines(cache, layout, module, hooks.deferred!, hooks.directGraph);
    state.installShader(plan.shaderKey!);
  }
  expect(created).toEqual(['main', 'graphPass', 'graphPass']);
  state.request([small, large, new OpenPBRMaterial({graph: largeSurfaceGraph(3)})]);
  const mixed = materialGraphShader(state.requested, false, true, [], queue);
  expect(mixed.deferred).toBeDefined();
  expect(mixed.directGraph).toBe(true);
  state.request([small, large, ...[3, 5].map(width => new OpenPBRMaterial({graph: largeSurfaceGraph(width)}))]);
  const sorted = materialGraphShader(state.requested, false, true, [], queue);
  expect(sorted.deferred).toBeDefined();
  expect(sorted.directGraph).toBeFalsy();
});

it('keeps the trace pipeline across adding, sorting and removing compatible queued graphs', async () => {
  const state = new MaterialGraphState();
  state.interpreterAvailable = true;
  const {cache, created, layout} = fixture();
  const materials = [3, 5, 19, 7].map(width => new OpenPBRMaterial({graph: largeSurfaceGraph(width)}));
  for (const count of [1, 2, 3, 4, 3, 2, 1]) {
    state.request(materials.slice(0, count));
    const plan = state.requested;
    const hooks = materialGraphShader(plan, true, true, [], {volume: false, coatFrames: true});
    const module = cache.createShaderModule({code: hooks.graph!.declarations + hooks.graph!.evaluate});
    await cache.createComputePipelineAsync({layout, compute: {entryPoint: 'main', module}});
    const stages = await requestMaterialPipelines(cache, layout, module, hooks.deferred!, hooks.directGraph);
    expect(stages).toHaveLength(count === 4 ? 3 : 1);
    state.installShader(plan.shaderKey!);
  }
  expect(created).toEqual(['main', 'graphPass', 'graphPass', 'graphPass', 'countHits', 'orderHits', 'graphPass']);
});

it('allows the first offline render to compile the requested graph without a preview pipeline', () => {
  const state = new MaterialGraphState();
  state.interpreterAvailable = true;
  state.request([new OpenPBRMaterial({graph: largeSurfaceGraph(3)})]);
  expect(state.candidate(false)).toBe(state.active);
  expect(state.candidate(false, undefined, true)).toBe(state.requested);
  state.fail(state.revision, new Error('failed compilation'));
  expect(state.candidate(false, undefined, true)).toBe(state.active);
});

it('updates queued scalar copies per instance without changing the original parameter slots', () => {
  const state = new MaterialGraphState();
  state.interpreterAvailable = true;
  const materials = [1, 2].map(scale => new OpenPBRMaterial({graph: largeSurfaceGraph(3, scale)}));
  const fields = materialLayoutFields();
  const padding = fields.find(field => field.name === '_padding1')!.offset / 4;
  const row = fields.find(field => field.name === 'emission')!.offset / 4;
  expect(fields.find(field => field.name === 'emissiveMapIndex')!.offset / 4).toBe(row + 3);
  for (const scale of [2, 3]) {
    materials[1].graph = largeSurfaceGraph(3, scale);
    state.request(materials);
    const plan = state.requested;
    state.installShader(plan.shaderKey!);
    const program = [...plan.programs!.values()][0];
    expect(program.queuedSurface).toBeDefined();
    const packed = state.pack(new Float32Array(2 * MATERIAL_FLOAT_COUNT), []);
    const values = materials.map((_, index) => {
      const base = (packed[index * MATERIAL_FLOAT_COUNT + padding + 1] + 2) * MATERIAL_FLOAT_COUNT;
      const mirrors = program.parameterWidths.map((_, slot) =>
        packed[base + Math.floor(slot / 4) * MATERIAL_FLOAT_COUNT + row + slot % 4]);
      expect(mirrors).toEqual(program.parameterWidths.map((_, slot) => packed[base + slot * MATERIAL_FLOAT_COUNT]));
      return mirrors;
    });
    expect(values[0]).toContain(519);
    expect(values[1]).toContain(519 * scale);
  }
});

it('does not spill the identity gain into a neighbouring material when no slots exist', () => {
  const stride = MATERIAL_FLOAT_COUNT;
  const packed = new Float32Array(5 * stride).fill(9);
  packSurfaceScalars(packed, 0, 0);
  expect(packed.every(value => value === 9)).toBe(true);
  packSurfaceScalars(packed, 0, 4);
  const row = materialLayoutFields().find(field => field.name === 'emission')!.offset / 4;
  expect(packed[stride + row]).toBe(1);
  expect(packed.slice(4 * stride).every(value => value === 9)).toBe(true);
});

it('keeps vectors and the following material intact across a partial scalar row', () => {
  const stride = MATERIAL_FLOAT_COUNT;
  const packed = new Float32Array(7 * stride);
  for (let i = 0; i < 7; i++) packed.set([i, i + 1, i + 2, i + 3], i * stride);
  const expected = packed.slice();
  const row = materialLayoutFields().find(field => field.name === 'emission')!.offset / 4;
  expected.set([1, 2, 3, 4], stride + row);
  expected.set([5, 1], 2 * stride + row);
  packSurfaceScalars(packed, stride, 5);
  expect(packed).toEqual(expected);
});

it('mirrors scalar offset groups without touching the inline parameters or adjacent records', () => {
  const graph = new MaterialGraph({
    nodes: [{id: 'n0', category: 'noise3d', type: 'float'}],
    terminal: {specularRoughness: {node: 'n0'}}
  });
  const offset = materialLayoutFields().find(field => field.name === 'emission')!.offset / 4;
  const stride = MATERIAL_FLOAT_COUNT;
  for (let i = 1; i <= 17; i++) {
    const node = 'n' + i;
    graph.setNode({id: node, category: 'add', type: 'float',
      inputs: {in1: {connection: {node: 'n' + (i - 1)}}, in2: {value: i}}});
    graph.setNode({id: 'gain', category: 'multiply', type: 'float',
      inputs: {in1: {connection: {node}}, in2: {value: .5}}});
    for (const gain of [false, true]) {
      graph.setTerminalInput('specularRoughness', {node: gain ? 'gain' : node});
      const ir = flattenGraph(normalizeGraph(graph));
      const program = sceneGraphProgram(ir).program!;
      const count = program.parameterWidths.length;
      const packed = new Float32Array((count + 2) * stride).fill(-1);
      for (let j = 0; j < count; j++) packed.set(ir.parameters.slice(j * 4, j * 4 + 4), (j + 1) * stride);
      packSurfaceScalars(packed, stride, count);
      const expected = packed.slice();
      packSurfaceOffsets(packed, stride, program);
      const surface = editableSurface(program);
      const used = (i - 1) % 3 + 1;
      const values = [0, 0, 0, gain ? .5 : 1];
      for (let j = 0; j < used; j++) values[j] = i - used + 1 + j;
      const slot = surface.inputs.at(-2)!;
      expect(slot % 4).toBe(3);
      expect(slot - 3).toBeGreaterThan(count);
      expect(slot).toBeLessThan(count * 4);
      expected.set(values, stride * (1 + Math.floor(slot / 4)) + offset);
      const edit = materialLayoutFields().find(field => field.name === 'ior')!.offset / 4;
      const tail = Array(16).fill(0);
      for (let j = 0; j < i % 16; j++) tail[j] = i - i % 16 + j + 1;
      tail[15] = gain ? .5 : 1;
      expected.set(tail, stride + edit);
      expect(editingScalarPrefix(program)!.nodes.length / 5).toBe(1 + i - i % 16);
      expect(packed).toEqual(expected);
    }
  }
});

it('recompiles small graphs on operation and connection edits while keeping main', async () => {
  const state = new MaterialGraphState();
  state.interpreterAvailable = true;
  const {cache, created, layout} = fixture();
  const material = new OpenPBRMaterial();
  const keys = new Set<string>(), programs = new Set<string>();
  for (const operation of ['add', 'multiply', 'subtract', 'add'] as const) {
    material.graph = new MaterialGraph({nodes: [
      {id: 'p', category: 'noise3d', type: 'float'},
      {id: 'f', category: 'abs', type: 'float', inputs: {in: {connection: {node: 'p'}}}},
      {id: 'value', category: operation, type: 'float', inputs: {
        in1: {connection: {node: operation === 'add' ? 'p' : 'f'}}, in2: {value: .25}}}
    ], terminal: {specularRoughness: {node: 'value'}}});
    state.request([material]);
    const plan = state.requested;
    keys.add(plan.shaderKey!);
    const hooks = materialGraphShader(plan, true, true, [], {volume: false, coatFrames: true});
    expect(hooks.deferred).toBeDefined();
    const module = cache.createShaderModule({code: hooks.graph!.declarations + hooks.graph!.evaluate});
    await cache.createComputePipelineAsync({layout, compute: {entryPoint: 'main', module}});
    await requestMaterialPipelines(cache, layout, module, hooks.deferred!, hooks.directGraph);
    state.installShader(plan.shaderKey!);
    const packed = state.pack(new Float32Array(MATERIAL_FLOAT_COUNT), []);
    programs.add(packed.join(','));
  }
  expect(programs.size).toBe(3);
  expect(keys.size).toBe(3);
  expect(created).toEqual(['main', 'graphPass', 'graphPass', 'graphPass']);
});

it.each(['opacity', 'emissionLuminance', 'coatWeight'])('retains main for %s arithmetic edits', async field => {
  const state = new MaterialGraphState();
  state.interpreterAvailable = true;
  const {cache, created, layout} = fixture();
  const material = new OpenPBRMaterial({alphaMode: 'blend'});
  for (const category of ['add', 'multiply', 'add'] as const) {
    material.graph = new MaterialGraph({nodes: [
      {id: 'x', category: 'noise3d', type: 'float'},
      {id: 'result', category, type: 'float', inputs: {in1: {connection: {node: 'x'}}, in2: {value: .5}}}
    ], terminal: {[field]: {node: 'result'}}});
    state.request([material]);
    const plan = state.requested;
    const hooks = materialGraphShader(plan, true, true, [], {volume: false, coatFrames: true});
    expect(hooks.directGraph).toBe(true);
    const module = cache.createShaderModule({code: hooks.graph!.declarations + hooks.graph!.evaluate});
    await cache.createComputePipelineAsync({layout, compute: {entryPoint: 'main', module}});
    await requestMaterialPipelines(cache, layout, module, hooks.deferred!, hooks.directGraph);
    state.installShader(plan.shaderKey!);
  }
  expect(created).toEqual(['main', 'graphPass', 'graphPass']);
});

it('shares negative program headers between lean and queued evaluators across scalar edits', async () => {
  const state = new MaterialGraphState();
  state.interpreterAvailable = true;
  const {cache, created, layout} = fixture();
  const graph = new MaterialGraph({
    nodes: [{id: 'n', category: 'constant', type: 'float', inputs: {value: {value: .2}}}],
    terminal: {specularRoughness: {node: 'n'}}
  });
  const material = new OpenPBRMaterial({graph});
  const offset = (name: string) => materialLayoutFields().find(field => field.name === name)!.offset / 4;
  const packed: Float32Array[] = [];
  for (const value of [.2, .7, .2]) {
    graph.setInput('n', 'value', {value});
    state.request([material]);
    const plan = state.requested;
    state.installShader(plan.shaderKey!);
    const buffer = state.pack(new Float32Array(MATERIAL_FLOAT_COUNT), []);
    const header = -buffer[offset('_padding1')];
    expect(header).toBeGreaterThan(0);
    expect(buffer[header * MATERIAL_FLOAT_COUNT + offset('normalMapScale')]).toBe(1);
    packed.push(buffer);
    for (const queue of [undefined, {volume: false, coatFrames: false}]) {
      const hooks = materialGraphShader(plan, false, true, [], queue);
      expect(!!hooks.deferred).toBe(!!queue);
      const module = cache.createShaderModule({code: hooks.graph!.declarations + hooks.graph!.evaluate});
      await cache.createComputePipelineAsync({layout, compute: {entryPoint: 'main', module}});
      if (hooks.deferred) await requestMaterialPipelines(cache, layout, module, hooks.deferred, hooks.directGraph);
    }
  }
  expect(packed[0]).not.toEqual(packed[1]);
  expect(packed[0]).toEqual(packed[2]);
  expect(created).toEqual(['main', 'main', 'graphPass']);
});
