import {preferInlineSurface} from '../../src/renderer/volumeContinuation.js';
import MaterialGraph from '../../src/scene/MaterialGraph';
import OpenPBRMaterial from '../../src/scene/OpenPBRMaterial';
import {largeSurfaceGraph} from '../fixtures/largeSurfaceGraph';
import {materialGraphShader} from '../../src/renderer/materialGraph/shader';
import {MaterialGraphState} from '../../src/renderer/materialGraph/state';
import {describe, expect, it} from 'vitest';
import {GraphOp} from '../../src/renderer/materialGraph/interpreter';
import {EXTENDED_REGISTERS} from '../../src/renderer/materialGraph/bytecode';
import {materialGraphShaderIR} from '../../src/renderer/materialGraph/specialize';
import {samplingPatternCode} from '../../src/renderer/sampling';
import {requestMaterialPipelines} from '../../src/renderer/traceCompilation';
import {WGPUShaderCache} from '../../src/renderer/WGPUShaderCache';
import {materialQueueOptions} from '../../src/renderer/wgpuShaderSource';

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
  it('shares the RGB Sobol checkpoint across surface and analytic volume integrators', () => {
    const analytic = {HAS_VOLUMES: true};
    const sobol = samplingPatternCode('sobol');
    expect(materialQueueOptions(analytic, sobol, false)?.volume).toBe(true);
    expect(materialQueueOptions({HAS_VOLUMES: false}, sobol, false)?.volume).toBe(false);
    expect(materialQueueOptions(analytic, sobol, true)).toBeUndefined();
    expect(materialQueueOptions(analytic, samplingPatternCode('random'), false)).toBeUndefined();
    const changes: Record<string, boolean>[] = [{SINGLE_VOLUME_BOX: true}, {HAS_VOLUME_NOISE: true}, {SPECTRAL: true}];
    for (const change of changes) {
      expect(materialQueueOptions({...analytic, ...change}, sobol, false)).toBeUndefined();
    }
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

it('keeps surface-only interpreter edits out of the cached trace and sort stages', async () => {
  const {cache, created, layout} = fixture();
  const entry = {instructions: [], terminals: []};
  const program = {surface: entry, emission: entry, opacity: entry, directOperands: true,
    parameterWidths: [], registers: EXTENDED_REGISTERS};
  const compile = async (operation: GraphOp) => {
    const hooks = materialGraphShaderIR([], true, {
      terminals: ['normal', 'baseColor', 'coatNormal', 'coatWeight', 'specularRoughness', 'opacity',
        'shadowOpacity', 'emissionColor', 'emissionLuminance', 'coatColor'],
      families: new Set([operation]), emission: new Set(), fixedPrograms: [program]
    }, true, true, [], {volume: true, coatFrames: true});
    const module = cache.createShaderModule({code: hooks.graph!.declarations});
    await cache.createComputePipelineAsync({layout, compute: {entryPoint: 'main', module}});
    await requestMaterialPipelines(cache, layout, module, hooks.deferred!);
  };
  await compile(GraphOp.Noise);
  await compile(GraphOp.Hsv);
  await compile(GraphOp.Noise);
  expect(created).toEqual(['main', 'countHits', 'orderHits', 'graphPass', 'graphPass']);
});

it('reuses main across wide and narrow surface edits with a simple inline neighbour', async () => {
  const {cache, created, layout} = fixture();
  const state = new MaterialGraphState();
  state.interpreterAvailable = true;
  const small = new OpenPBRMaterial({graph: new MaterialGraph({
    nodes: [{id: 'rough', category: 'constant', type: 'float', inputs: {value: {value: .25}}}],
    terminal: {specularRoughness: {node: 'rough'}}
  })});
  const queue = materialQueueOptions({}, samplingPatternCode('sobol'), false);
  state.request([small]);
  expect(materialGraphShader(state.requested, false, true, [], queue).deferred).toBeUndefined();
  const graph = largeSurfaceGraph(19);
  const large = new OpenPBRMaterial({graph});
  for (const width of [19, 3, 19]) {
    large.graph = largeSurfaceGraph(width);
    state.request([small, large]);
    const plan = state.requested;
    expect(plan.specialized).toHaveLength(1);
    expect(plan.programs?.size).toBe(1);
    expect(preferInlineSurface(plan, false, 256 * 144)).toBe(true);
    expect(preferInlineSurface(plan, true, 256 * 144)).toBe(false);
    expect(preferInlineSurface(plan, false, 640 * 360)).toBe(false);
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
