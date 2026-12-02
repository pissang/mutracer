import {describe, expect, it} from 'vitest';
import {normalizeTemporalOptions} from '../../src/temporal/options';
import {estimateTemporalMemory, nextTemporalMemoryPlan, planTemporalMemory, temporalGuideSlots, temporalHistorySlots, temporalMemoryTiers} from '../../src/temporal/memoryPlan';

const limits = {maxTextureDimension2D: 16384, maxTextureArrayLayers: 2048,
  maxBufferSize: 2 ** 40, maxStorageBufferBindingSize: 2 ** 40};

describe('temporal memory planner', () => {
  it('uses the full requested plan when no budget forces degradation', () => {
    const options = normalizeTemporalOptions();
    const plan = planTemporalMemory(32, 24, options, limits);
    expect(plan.historyRadius).toEqual({min: 8, max: 16});
    expect(plan.postRadius).toBe(3);
    expect(plan.bytes).toBe(estimateTemporalMemory(32, 24, options));
  });

  it('degrades history before post, then reaches the minimum history-one post-zero plan', () => {
    const options = normalizeTemporalOptions();
    expect(temporalMemoryTiers(options)).toEqual([
      {historyRadius: {min: 8, max: 16}, postRadius: 3},
      {historyRadius: {min: 8, max: 8}, postRadius: 3},
      {historyRadius: {min: 4, max: 4}, postRadius: 3},
      {historyRadius: {min: 2, max: 2}, postRadius: 3},
      {historyRadius: {min: 2, max: 2}, postRadius: 2},
      {historyRadius: {min: 2, max: 2}, postRadius: 1},
      {historyRadius: {min: 1, max: 1}, postRadius: 0},
    ]);
  });

  it('preserves zero requested history when post processing is degraded away', () => {
    const options = normalizeTemporalOptions({historyRadius: 0, postRadius: 3});
    expect(temporalMemoryTiers(options)).toEqual([
      {historyRadius: {min: 0, max: 0}, postRadius: 3},
      {historyRadius: {min: 0, max: 0}, postRadius: 2},
      {historyRadius: {min: 0, max: 0}, postRadius: 1},
      {historyRadius: {min: 0, max: 0}, postRadius: 0},
    ]);
  });

  it('chooses the first quality tier within the budget', () => {
    const base = normalizeTemporalOptions();
    const tiers = temporalMemoryTiers(base);
    const next = normalizeTemporalOptions({memoryBudget: estimateTemporalMemory(32, 24, {...base, ...tiers[2]})});
    const plan = planTemporalMemory(32, 24, next, limits);
    expect(plan.historyRadius).toEqual({min: 4, max: 4});
    expect(plan.postRadius).toBe(3);
  });

  it('rejects a budget below the smallest supported plan', () => {
    const base = normalizeTemporalOptions();
    const tiers = temporalMemoryTiers(base);
    const smallest = estimateTemporalMemory(32, 24, {...base, ...tiers.at(-1)!});
    const options = normalizeTemporalOptions({memoryBudget: smallest - 1});
    expect(() => planTemporalMemory(32, 24, options, limits)).toThrow(/minimum plan/);
  });

  it('stores at most two direct interactive taps and fits the ring to the layer limit', () => {
    const options = normalizeTemporalOptions({mode: 'interactive', historyRadius: 8, postRadius: 1});
    expect(temporalHistorySlots(options)).toBe(3);
    const plan = planTemporalMemory(32, 24, options, {...limits, maxTextureArrayLayers: 4});
    expect(plan.historyRadius).toEqual({min: 1, max: 1});
  });

  it('budgets both recursive buffers even at the minimum positive interactive radius', () => {
    const width = 32, height = 24, pixels = width * height;
    const settings = {mode: 'interactive', postRadius: 1, denoiser: null} as const;
    const withoutHistory = normalizeTemporalOptions({...settings, historyRadius: 0});
    const minimum = normalizeTemporalOptions({...settings, historyRadius: 1});
    // Both plans already need the same ring for post stabilization.
    expect(estimateTemporalMemory(width, height, minimum) - estimateTemporalMemory(width, height, withoutHistory))
      .toBe(2 * pixels * 16);

    const options = normalizeTemporalOptions({...settings, historyRadius: 5});
    const tier = temporalMemoryTiers(options).at(-1)!;
    const budget = estimateTemporalMemory(width, height, {...options, ...tier});
    const plan = planTemporalMemory(width, height, {...options, memoryBudget: budget}, limits);
    expect(plan).toEqual({...tier, bytes: budget});
    const full = planTemporalMemory(width, height, options, limits);
    const retry = nextTemporalMemoryPlan(width, height, options, full, limits);
    expect(retry).toEqual(plan);
    expect(() => planTemporalMemory(width, height, {...options, memoryBudget: budget - 1}, limits))
      .toThrow(/minimum plan/);
  });

  it('budgets the full offline OIDN guide ring and two window scratch images', () => {
    const base = normalizeTemporalOptions();
    const windowed = normalizeTemporalOptions({accumulateGuides: true});
    const w = 1280, h = 720;
    const budget = estimateTemporalMemory(w, h, base);
    expect(estimateTemporalMemory(w, h, windowed) - budget).toBe(w * h * (16 * 16 + 32));
    expect(planTemporalMemory(w, h, {...windowed, memoryBudget: budget}, limits).historyRadius.max).toBe(8);
    for (const override of [{historyRadius: 0}, {denoiser: null}] as const) {
      const options = normalizeTemporalOptions({...override, accumulateGuides: true});
      expect(estimateTemporalMemory(w, h, options)).toBe(estimateTemporalMemory(w, h, {...options, accumulateGuides: false}));
    }
  });

  it('keeps the interactive plan independent of guide accumulation', () => {
    const enabled = normalizeTemporalOptions({mode: 'interactive', accumulateGuides: true});
    const disabled = normalizeTemporalOptions({mode: 'interactive'});
    expect(planTemporalMemory(1280, 720, enabled, limits)).toEqual(planTemporalMemory(1280, 720, disabled, limits));
  });

  it('counts both packed interactive albedo banks for OIDN', () => {
    const width = 736, height = 752;
    const base = normalizeTemporalOptions({mode: 'interactive', postRadius: 0, stabilizeSparkle: false});
    const withAlbedo = {...base, _accumulateInteractiveAlbedo: true};
    const baseline = planTemporalMemory(width, height, base, limits).bytes;
    const enabled = planTemporalMemory(width, height, withAlbedo, limits);
    expect(enabled.bytes - baseline).toBe(width * height * 16);
    expect(temporalGuideSlots(withAlbedo)).toBe(1);
    for (const overridden of [{...base, denoiser: null}, {...base, historyRadius: {min: 0, max: 0}},
      normalizeTemporalOptions({mode: 'offline'})]) {
      expect(estimateTemporalMemory(width, height, {...overridden, _accumulateInteractiveAlbedo: true}))
        .toBe(estimateTemporalMemory(width, height, overridden));
    }
  });

  it('budgets retained custom AOV copies for the offline look-ahead', () => {
    const plain = normalizeTemporalOptions({denoiser: null});
    const custom = normalizeTemporalOptions({denoiser: {type: 'custom', denoiser: {async denoise() {}}, aovs: ['roughness', 'motion']}});
    expect(estimateTemporalMemory(32, 24, custom)).toBeGreaterThan(estimateTemporalMemory(32, 24, plain));
  });

  it('budgets the per-material revision table and post change lists', () => {
    const options = normalizeTemporalOptions({historyRadius: 1, postRadius: 1, mode: 'interactive'});
    const base = estimateTemporalMemory(32, 24, options);
    const withMaterials = estimateTemporalMemory(32, 24, options, 3);
    const postSlots = options.postRadius + 1;
    expect(withMaterials - base).toBe(3 * 8 - 8 + postSlots * ((3 + 1) * 4 - 8));
    const withoutPost = normalizeTemporalOptions({historyRadius: 1, postRadius: 0, mode: 'interactive', stabilizeSparkle: false});
    expect(estimateTemporalMemory(32, 24, withoutPost, 3) - estimateTemporalMemory(32, 24, withoutPost)).toBe(3 * 8 - 8);
  });

  it('offers only the next eligible tier for a single OOM retry', () => {
    const options = normalizeTemporalOptions();
    const first = planTemporalMemory(32, 24, options, limits);
    const next = nextTemporalMemoryPlan(32, 24, options, first, limits);
    expect(next?.historyRadius).toEqual({min: 8, max: 8});
    expect(next?.postRadius).toBe(3);
  });

  it('budgets a word-aligned endpoint bitmap per history slot only above 16 spp', () => {
    const options = normalizeTemporalOptions({reflectionMotion: true});
    const slots = temporalHistorySlots(options);
    const bytes = (w: number, h: number, spp: number) => estimateTemporalMemory(w, h, options, 0, spp);
    expect(bytes(1280, 720, 16)).toBe(bytes(1280, 720, 1));
    expect(bytes(1280, 720, 64) - bytes(1280, 720, 16)).toBe(3_801_600);
    expect(bytes(1280, 720, 256)).toBe(bytes(1280, 720, 64));
    expect(bytes(9, 5, 17) - bytes(9, 5, 16)).toBe(8 * slots);
    const budget = {...options, memoryBudget: bytes(1280, 720, 16)};
    expect(planTemporalMemory(1280, 720, budget, limits, 0, 16).historyRadius.max).toBe(16);
    expect(planTemporalMemory(1280, 720, budget, limits, 0, 17).historyRadius.max).toBe(8);
  });

  it('accounts for reflection motion history, capture and scratch only offline', () => {
    const plain = normalizeTemporalOptions();
    const enabled = normalizeTemporalOptions({reflectionMotion: true});
    expect(estimateTemporalMemory(1280, 720, enabled) - estimateTemporalMemory(1280, 720, plain))
      .toBe(788_889_600);
    const interactive = normalizeTemporalOptions({mode: 'interactive', reflectionMotion: true});
    expect(estimateTemporalMemory(1280, 720, interactive)).toBe(
      estimateTemporalMemory(1280, 720, {...interactive, reflectionMotion: false}));
  });
});
