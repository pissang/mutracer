import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {makeShaderDataDefinitions} from 'webgpu-utils';
import {normalizeTemporalOptions} from '../../src/temporal/options';
import {estimateTemporalMemory} from '../../src/temporal/memoryPlan';
import {createPreviewAtrousClampWGSL, createPreviewAtrousIterationWGSL, createPreviewAtrousPrepareWGSL,
  createPreviewAtrousVarianceWGSL, packPreviewAtrousParams, previewAtrousBankBytes, previewAtrousCaptureWGSL,
  previewAtrousScratchBytes, previewAtrousStorageBuffers, previewAtrousWindowBytes, PREVIEW_ATROUS_PARAMS_WORDS} from '../../src/renderer/previewAtrousShader';
import {createInteractiveWindowWGSL} from '../../src/renderer/temporalWindowShader';

beforeEach(() => { vi.stubGlobal('GPUShaderStage', {COMPUTE: 4}); });
afterEach(() => { vi.unstubAllGlobals(); });

describe('atrous denoiser options', () => {
  it('fills defaults in interactive mode', () => {
    const options = normalizeTemporalOptions({mode: 'interactive', denoiser: {type: 'atrous'}});
    expect(options.denoiser).toEqual({type: 'atrous', iterations: 5, strength: 1, specular: true});
    expect(Object.isFrozen(options.denoiser)).toBe(true);
    expect(normalizeTemporalOptions({mode: 'interactive', denoiser: {type: 'atrous', iterations: 3, strength: 2, specular: false}}).denoiser)
      .toEqual({type: 'atrous', iterations: 3, strength: 2, specular: false});
  });

  it('rejects offline mode, zero history and invalid values', () => {
    // @ts-expect-error JavaScript callers can still pass the offline à-trous combination.
    expect(() => normalizeTemporalOptions({denoiser: {type: 'atrous'}})).toThrow(/interactive/);
    expect(() => normalizeTemporalOptions({mode: 'interactive', historyRadius: 0, denoiser: {type: 'atrous'}})).toThrow(/historyRadius/);
    for (const denoiser of [{iterations: 0}, {iterations: 6}, {iterations: 2.5}, {strength: 0}, {strength: 11}]) {
      expect(() => normalizeTemporalOptions({mode: 'interactive', denoiser: {type: 'atrous', ...denoiser}})).toThrow(RangeError);
    }
    expect(() => normalizeTemporalOptions({mode: 'interactive', denoiser: {type: 'atrous', specular: 1 as unknown as boolean}})).toThrow(/boolean/);
    expect(() => normalizeTemporalOptions({mode: 'interactive', denoiser: {type: 'atrous', radius: 2} as never})).toThrow(/radius/);
  });
});

describe('atrous denoiser memory', () => {
  it('budgets the albedo history, window banks, scratch and one uniform per pass', () => {
    const width = 373, height = 211, pixels = width * height;
    const base = normalizeTemporalOptions({mode: 'interactive', postRadius: 0, stabilizeSparkle: false, denoiser: null});
    for (const specular of [false, true]) for (const iterations of [1, 4]) {
      const atrous = normalizeTemporalOptions({mode: 'interactive', postRadius: 0, stabilizeSparkle: false,
        denoiser: {type: 'atrous', iterations, specular}});
      expect(estimateTemporalMemory(width, height, atrous) - estimateTemporalMemory(width, height, base)).toBe(16 * pixels +
        previewAtrousWindowBytes(pixels, specular) + previewAtrousScratchBytes(specular) * pixels + (iterations + 3) * PREVIEW_ATROUS_PARAMS_WORDS * 4);
    }
  });

  it('aligns each window bank to a storage binding offset', () => {
    for (const pixels of [1, 15, 17, 373 * 211]) for (const stride of [1, 2]) {
      const bytes = previewAtrousBankBytes(pixels, stride);
      expect(bytes % 256).toBe(0);
      expect(bytes).toBeGreaterThanOrEqual(pixels * stride * 16);
      expect(bytes - pixels * stride * 16).toBeLessThan(256);
    }
  });
});

describe('atrous denoiser shader contracts', () => {
  const windowOptions = {_stationaryHistoryWeight: 16, _movingHistoryWeight: 16, _validateMovingHistoryNeighborhood: true,
    _fillEdges: true, _carryMixedHistory: true, _guideHistory: {stationary: 16, moving: 4}, _moments: true};
  const storages = (code: string) => Object.keys(makeShaderDataDefinitions(code).storages).length;

  it('packs the shared pass parameters', () => {
    const data = packPreviewAtrousParams({width: 7, height: 9, slot: 2, bank: 1, step: 4, last: 1, maxStep: 16, strength: .5});
    expect(data.byteLength).toBe(PREVIEW_ATROUS_PARAMS_WORDS * 4);
    expect([...new Uint32Array(data, 0, 7)]).toEqual([7, 9, 2, 1, 4, 1, 16]);
    expect(new Float32Array(data)[7]).toBe(.5);
    for (const split of [false, true]) {
      for (const code of [createPreviewAtrousPrepareWGSL(split), createPreviewAtrousClampWGSL(split),
        createPreviewAtrousVarianceWGSL(split), createPreviewAtrousIterationWGSL(split)]) {
        expect(makeShaderDataDefinitions(code).uniforms.p.size).toBe(PREVIEW_ATROUS_PARAMS_WORDS * 4);
      }
    }
  });

  it.each([false, true])('binds every pass densely from zero (split=%s)', split => {
    const passes = [createPreviewAtrousPrepareWGSL(split), createPreviewAtrousClampWGSL(split),
      createPreviewAtrousVarianceWGSL(split), createPreviewAtrousIterationWGSL(split), ...(split ? [previewAtrousCaptureWGSL] : [])];
    for (const code of passes) {
      const bindings = makeShaderDataDefinitions(code).entryPoints.main.resources.map(resource => resource.entry.binding).sort((a, b) => a - b);
      expect(bindings).toEqual(bindings.map((_, index) => index));
    }
    expect(Math.max(...passes.map(storages))).toBeLessThanOrEqual(previewAtrousStorageBuffers(split));
  });

  it.each([false, true])('keeps the window within the declared storage budget (split=%s)', specular => {
    const window = makeShaderDataDefinitions(createInteractiveWindowWGSL(true, {...windowOptions, _specular: specular}));
    expect(window.storages.moments.binding).toBe(15);
    if (specular) expect(window.storages.specular.binding).toBe(16);
    else expect(window.storages.specular).toBeUndefined();
    expect(Object.keys(window.storages).length).toBe(previewAtrousStorageBuffers(specular));
  });
});
