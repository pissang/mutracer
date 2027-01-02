import {describe, expect, it} from 'vitest';
import {resolveReflectionMotion} from '../../src/temporal/options';
import {temporalLatency} from '../../src/temporal/schedule';
import {normalizeWithWindows} from '../temporalWindows';
import {estimateTemporalMemory, nextTemporalMemoryPlan, planTemporalMemory, temporalHistorySlots, temporalMemoryTiers} from '../../src/temporal/memoryPlan';

const limits = {maxTextureDimension2D: 16384, maxTextureArrayLayers: 2048,
  maxBufferSize: 2 ** 40, maxStorageBufferBindingSize: 2 ** 40};

describe('temporal memory planner', () => {
  it.each([4, 17])('keeps automatic tracking through every extra-window budget and retry tier at %i spp', samples => {
    const options = resolveReflectionMotion(normalizeWithWindows(), true);
    const plan = (memoryBudget?: number) => planTemporalMemory(768, 432, {...options, memoryBudget}, limits, 5, samples);
    let current = plan();
    for (const [radius, effective] of [[4, .5], [2, .35], [1, .2], [0, .15]]) {
      expect(current.strength).toBeCloseTo(effective);
      expect(temporalLatency(current)).toBe(19 + radius);
      expect(current.reflectionMotion).toBe(true);
      expect(current.stabilizationRadius ?? 0).toBe(radius);
      expect(current.historyRadius.max).toBe(16);
      expect(plan(current.bytes)).toEqual(current);
      const next = plan(current.bytes - 1);
      expect(nextTemporalMemoryPlan(768, 432, options, current, limits, 5, samples)).toEqual(next);
      current = next;
    }
    expect(current).toMatchObject({reflectionMotion: false, historyRadius: {max: 16}, strength: .15});
    expect(current.stabilizationRadius).toBeUndefined();
    expect(plan(1_010_000_000)).toMatchObject({reflectionMotion: true, strength: .15});
  });

  it('respects capture capability, binding limits and explicit reflection choices', () => {
    const auto = normalizeWithWindows({strength: .625});
    const limited = {...limits, maxStorageBufferBindingSize: 24_000_000};
    const plan = (options: typeof auto) => planTemporalMemory(768, 432, options, limited);
    // With no smooth reflector or insufficient capture bindings, auto starts off.
    expect(plan(auto).stabilizationRadius).toBeUndefined();
    expect(plan(normalizeWithWindows({strength: .625, reflectionMotion: false}))).toEqual(plan(auto));
    const reduced = plan(resolveReflectionMotion(auto, true));
    expect(reduced.reflectionMotion).toBe(false);
    expect(reduced.stabilizationRadius).toBeUndefined();
    expect(() => plan(normalizeWithWindows({strength: .625, reflectionMotion: true}))).toThrow(/device limits/);
  });

  it('charges the adaptive lookahead only while an extra offline window survives', () => {
    for (const accumulateGuides of [false, true]) {
      const options = normalizeWithWindows({strength: 1, reflectionMotion: true, accumulateGuides});
      const adaptive = normalizeWithWindows({strength: 1, reflectionMotion: true, accumulateGuides, highFrequencyRetention: 'adaptive'});
      const base = planTemporalMemory(32, 24, options, limits);
      const full = planTemporalMemory(32, 24, adaptive, limits);
      expect(full.bytes - base.bytes).toBe(32 + 32 * 24 * (48 + (accumulateGuides ? 80 : 40)));
      const reduced = planTemporalMemory(32, 24, {...adaptive, memoryBudget: base.bytes}, limits);
      expect(reduced.stabilizationRadius).toBeLessThan(base.stabilizationRadius!);
      const off = {...options, stabilizationRadius: undefined};
      const budget = estimateTemporalMemory(32, 24, off);
      expect(planTemporalMemory(32, 24, {...adaptive, memoryBudget: budget}, limits))
        .toEqual(planTemporalMemory(32, 24, off, limits));
    }
  });

  it('uses the full requested plan when no budget forces degradation', () => {
    const options = normalizeWithWindows();
    const plan = planTemporalMemory(32, 24, options, limits);
    expect(plan.historyRadius).toEqual({min: 8, max: 16});
    expect(plan.postRadius).toBe(3);
    expect(plan.bytes).toBe(estimateTemporalMemory(32, 24, options));
  });

  it('degrades history before post, then reaches the minimum history-one post-zero plan', () => {
    const options = normalizeWithWindows();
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
    const options = normalizeWithWindows({historyRadius: 0, postRadius: 3});
    expect(temporalMemoryTiers(options)).toEqual([
      {historyRadius: {min: 0, max: 0}, postRadius: 3},
      {historyRadius: {min: 0, max: 0}, postRadius: 2},
      {historyRadius: {min: 0, max: 0}, postRadius: 1},
      {historyRadius: {min: 0, max: 0}, postRadius: 0},
    ]);
  });

  it('chooses the first quality tier within the budget', () => {
    const base = normalizeWithWindows();
    const tiers = temporalMemoryTiers(base);
    const next = normalizeWithWindows({memoryBudget: estimateTemporalMemory(32, 24, {...base, ...tiers[2]})});
    const plan = planTemporalMemory(32, 24, next, limits);
    expect(plan.historyRadius).toEqual({min: 4, max: 4});
    expect(plan.postRadius).toBe(3);
  });

  it('rejects a budget below the smallest supported plan', () => {
    const base = normalizeWithWindows();
    const tiers = temporalMemoryTiers(base);
    const smallest = estimateTemporalMemory(32, 24, {...base, ...tiers.at(-1)!});
    const options = normalizeWithWindows({memoryBudget: smallest - 1});
    expect(() => planTemporalMemory(32, 24, options, limits)).toThrow(/minimum plan/);
  });

  it('budgets the full offline OIDN guide ring and two window scratch images', () => {
    const base = normalizeWithWindows();
    const windowed = normalizeWithWindows({accumulateGuides: true});
    const w = 1280, h = 720;
    const budget = estimateTemporalMemory(w, h, base);
    // Windowed guides fill the 33-slot history ring and keep the packed inputs of each waiting and
    // finished frame; the base ring of 20 slots lets those frames keep one guide layer and pack again.
    expect(estimateTemporalMemory(w, h, windowed) - budget)
      .toBe(w * h * ((33 - 20) * 8 + 32 + 3 * 48 + 4 * 80 - (4 * (32 + 8) + 48)));
    expect(planTemporalMemory(w, h, {...windowed, memoryBudget: budget}, limits).historyRadius.max).toBe(8);
    for (const override of [{historyRadius: 0}, {spatial: null}] as const) {
      const options = normalizeWithWindows({...override, accumulateGuides: true});
      expect(estimateTemporalMemory(w, h, options)).toBe(estimateTemporalMemory(w, h, {...options, accumulateGuides: false}));
    }
  });

  it('budgets retained custom AOV copies for the offline look-ahead', () => {
    const plain = normalizeWithWindows({spatial: null});
    const custom = normalizeWithWindows({spatial: {type: 'custom', denoiser: {async denoise() {}}, aovs: ['roughness', 'motion']}});
    expect(estimateTemporalMemory(32, 24, custom)).toBeGreaterThan(estimateTemporalMemory(32, 24, plain));
  });

  it('budgets the per-material revision table and post change lists', () => {
    const options = normalizeWithWindows({historyRadius: 1, postRadius: 1});
    const base = estimateTemporalMemory(32, 24, options);
    const withMaterials = estimateTemporalMemory(32, 24, options, 3);
    const postSlots = options.postRadius * 2 + 1;
    expect(withMaterials - base).toBe(3 * 8 - 8 + postSlots * ((3 + 1) * 4 - 8));
    const withoutPost = normalizeWithWindows({historyRadius: 1, postRadius: 0, stabilizeSparkle: false});
    expect(estimateTemporalMemory(32, 24, withoutPost, 3) - estimateTemporalMemory(32, 24, withoutPost)).toBe(3 * 8 - 8);
  });

  it('offers only the next eligible tier for a single OOM retry', () => {
    const options = normalizeWithWindows();
    const first = planTemporalMemory(32, 24, options, limits);
    const next = nextTemporalMemoryPlan(32, 24, options, first, limits);
    expect(next?.historyRadius).toEqual({min: 8, max: 8});
    expect(next?.postRadius).toBe(3);
  });

  it('budgets a word-aligned endpoint bitmap per history slot only above 16 spp', () => {
    const options = normalizeWithWindows({reflectionMotion: true});
    const slots = temporalHistorySlots(options);
    const bytes = (w: number, h: number, spp: number) => estimateTemporalMemory(w, h, options, 0, spp);
    expect(bytes(1280, 720, 16)).toBe(bytes(1280, 720, 1));
    expect(bytes(1280, 720, 64) - bytes(1280, 720, 16)).toBe(3_801_600);
    expect(bytes(1280, 720, 256)).toBe(bytes(1280, 720, 64));
    expect(bytes(9, 5, 17) - bytes(9, 5, 16)).toBe(8 * slots);
    const budget = {...options, memoryBudget: bytes(1280, 720, 16)};
    expect(planTemporalMemory(1280, 720, budget, limits, 0, 16).historyRadius.max).toBe(16);
    expect(planTemporalMemory(1280, 720, budget, limits, 0, 17)).toMatchObject({
      historyRadius: {max: 16}, stabilizationRadius: 2, strength: .35, reflectionMotion: true});
  });

  it('accounts for reflection motion history, capture and scratch', () => {
    const plain = normalizeWithWindows();
    const enabled = normalizeWithWindows({reflectionMotion: true, stabilizationRadius: 0});
    expect(estimateTemporalMemory(1280, 720, enabled) - estimateTemporalMemory(1280, 720, plain))
      .toBe(788_889_600);
  });
});
