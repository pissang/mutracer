import {afterEach, beforeEach, expect, it, vi} from 'vitest';
import {makeShaderDataDefinitions} from 'webgpu-utils';
import {mat4} from '../../src/math';
import {jitteredProjection, PREVIEW_JITTER_PHASES, previewJitter} from '../../src/renderer/previewJitter';
import {packPreviewTaaParams, PREVIEW_TAA_PARAMS_BYTES, previewTaaWGSL} from '../../src/renderer/previewTaaShader';
import {createInteractiveWindowWGSL} from '../../src/renderer/temporalWindowShader';
import {estimateTemporalMemory} from '../../src/temporal/memoryPlan';
import {normalizeTemporalOptions} from '../../src/temporal/options';

beforeEach(() => { vi.stubGlobal('GPUShaderStage', {COMPUTE: 4}); });
afterEach(() => { vi.unstubAllGlobals(); });

it('cycles through 16 distinct Halton phases within the preview footprint', () => {
  const phases = Array.from({length: PREVIEW_JITTER_PHASES}, (_, index) => previewJitter(index));
  expect(phases[0][0]).toBe(0);
  expect(phases[0][1]).toBeCloseTo(-1 / 48, 8);
  expect(phases[1][0]).toBe(-0.03125);
  expect(phases[1][1]).toBeCloseTo(1 / 48, 8);
  expect(new Set(phases.map(String)).size).toBe(PREVIEW_JITTER_PHASES);
  expect(phases.flat().every(value => value > -0.0625 && value < 0.0625)).toBe(true);
  expect(previewJitter(PREVIEW_JITTER_PHASES)).toEqual(phases[0]);
});

it('maps a jittered ray into its original pixel for both projection types', () => {
  const perspective = mat4.perspective(mat4.create(), Math.PI / 3, 1.5, .01, 100);
  const orthographic = mat4.ortho(mat4.create(), -1, 2, -1, 2, .01, 100);
  for (const projection of [perspective, orthographic]) {
    const point = [.5, .3, -3, 1];
    const project = (matrix: Float32Array) => {
      const clip = [0, 1, 2, 3].map(row => point.reduce((sum, value, col) => sum + matrix[row + col * 4] * value, 0));
      return [clip[0] / clip[3], clip[1] / clip[3], clip[2] / clip[3]];
    };
    const jitter = previewJitter(4);
    const before = project(projection);
    const after = project(jitteredProjection(projection, jitter, 24, 16));
    expect((before[0] - after[0]) * 12).toBeCloseTo(jitter[0], 5);
    expect((before[1] - after[1]) * 8).toBeCloseTo(jitter[1], 5);
    expect(after[2]).toBe(before[2]);
  }
});

it('packs resolve parameters and keeps the interactive shader bindings compatible', () => {
  const parameters = packPreviewTaaParams(368, 384, 2, 1, [.125, -.25], [.03125, -.015625], .875, true, true);
  expect(parameters.byteLength).toBe(PREVIEW_TAA_PARAMS_BYTES);
  expect([...new Uint32Array(parameters, 0, 4)]).toEqual([368, 384, 2, 1]);
  expect([...new Float32Array(parameters, 16, 3)]).toEqual([.125, -.25, .875]);
  expect(new Uint32Array(parameters, 28, 1)[0]).toBe(3);
  expect([...new Float32Array(parameters, 32, 2)]).toEqual([.03125, .015625]);
  const resolve = makeShaderDataDefinitions(previewTaaWGSL);
  expect(resolve.uniforms.p.size).toBe(PREVIEW_TAA_PARAMS_BYTES);
  expect(resolve.structs.Params.fields.jitter.offset).toBe(32);
  expect(Object.keys(resolve.storages)).toHaveLength(5);
  const window = makeShaderDataDefinitions(createInteractiveWindowWGSL(true, {_jittered: true}));
  expect(window.structs.Params.fields.jitterMotion.offset).toBe(48);
});

it('opts in only with the interactive à-trous filter and budgets the resolve', () => {
  const input = {mode: 'interactive', denoiser: {type: 'atrous'}} as const;
  const base = normalizeTemporalOptions(input);
  const taa = normalizeTemporalOptions({...input, taa: true});
  expect(base.taa).toBeUndefined();
  expect(taa.taa).toBe(true);
  expect(() => normalizeTemporalOptions({mode: 'interactive', taa: true})).toThrow(/atrous/);
  expect(() => normalizeTemporalOptions({...input, taa: 'on' as never})).toThrow(TypeError);
  expect(estimateTemporalMemory(16, 16, taa) - estimateTemporalMemory(16, 16, base))
    .toBe(16 * 16 * 48 + PREVIEW_TAA_PARAMS_BYTES + 16);
});
