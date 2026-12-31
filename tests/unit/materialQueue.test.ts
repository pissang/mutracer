import {describe, expect, it} from 'vitest';
import {GraphOp} from '../../src/renderer/materialGraph/interpreter';
import {EXTENDED_REGISTERS} from '../../src/renderer/materialGraph/bytecode';
import {materialGraphShaderIR} from '../../src/renderer/materialGraph/specialize';
import {samplingPatternCode} from '../../src/renderer/sampling';
import {requestMaterialPipelines} from '../../src/renderer/traceCompilation';
import {WGPUShaderCache} from '../../src/renderer/WGPUShaderCache';
import {supportsMaterialQueue} from '../../src/renderer/wgpuShaderSource';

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
  it('requires the analytic surface checkpoint and its sample stream', () => {
    const analytic = {HAS_VOLUMES: true};
    const sobol = samplingPatternCode('sobol');
    expect(supportsMaterialQueue(analytic, sobol, false)).toBe(true);
    expect(supportsMaterialQueue(analytic, sobol, true)).toBe(false);
    expect(supportsMaterialQueue(analytic, samplingPatternCode('random'), false)).toBe(false);
    const changes: Record<string, boolean>[] = [{HAS_VOLUMES: false}, {SINGLE_VOLUME_BOX: true}, {HAS_VOLUME_NOISE: true}, {SPECTRAL: true}];
    for (const change of changes) {
      expect(supportsMaterialQueue({...analytic, ...change}, sobol, false)).toBe(false);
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
    }, true, true, [], true);
    const module = cache.createShaderModule({code: hooks.graph!.declarations});
    await cache.createComputePipelineAsync({layout, compute: {entryPoint: 'main', module}});
    await requestMaterialPipelines(cache, layout, module, hooks.deferred!);
  };
  await compile(GraphOp.Noise);
  await compile(GraphOp.Hsv);
  await compile(GraphOp.Noise);
  expect(created).toEqual(['main', 'countHits', 'orderHits', 'graphPass', 'graphPass']);
});
