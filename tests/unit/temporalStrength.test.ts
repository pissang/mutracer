import {describe, expect, it} from 'vitest';
import {normalizeTemporalOptions} from '../../src/temporal/options';
import {estimateTemporalMemory, planTemporalMemory} from '../../src/temporal/memoryPlan';
import {temporalLatency} from '../../src/temporal/schedule';
import {isSmoothReflector} from '../../src/temporal/reflectionAuto';

const limits = {maxTextureDimension2D: 16384, maxTextureArrayLayers: 2048,
  maxBufferSize: 2 ** 40, maxStorageBufferBindingSize: 2 ** 40};
const steps = Array.from({length: 21}, (_, i) => i / 20);

describe('temporal strength', () => {
  it('keeps the default at today\'s offline settings', () => {
    expect(normalizeTemporalOptions({strength: 0.5})).toEqual(normalizeTemporalOptions());
    expect(normalizeTemporalOptions()).toMatchObject({historyRadius: {min: 8, max: 16}, postRadius: 3, strength: 0.5});
    expect(normalizeTemporalOptions().stabilizationRadius).toBeUndefined();
  });

  it('never reuses less history as strength grows', () => {
    let previous = -1;
    for (const strength of steps) {
      const latency = temporalLatency(normalizeTemporalOptions({strength}));
      expect(latency).toBeGreaterThanOrEqual(previous);
      previous = latency;
    }
    expect(temporalLatency(normalizeTemporalOptions({strength: 0}))).toBeLessThan(temporalLatency(normalizeTemporalOptions()));
    expect(normalizeTemporalOptions({strength: 1}).stabilizationRadius).toBeGreaterThan(0);
  });

  it('lets explicit window options override the derived settings', () => {
    const options = normalizeTemporalOptions({strength: 1, historyRadius: 4, stabilizationRadius: 0});
    expect(options).toMatchObject({historyRadius: {min: 4, max: 4}, postRadius: 3, strength: 1});
    expect(options.stabilizationRadius).toBeUndefined();
  });

  it('rejects invalid values and settings that cannot stabilize', () => {
    for (const strength of [-0.1, 1.1, NaN, '0.5']) {
      expect(() => normalizeTemporalOptions({strength: strength as number})).toThrow(/strength/);
    }
    expect(() => normalizeTemporalOptions({mode: 'interactive', strength: 0.5} as never)).toThrow(/offline/);
    expect(() => normalizeTemporalOptions({strength: 0.75, denoiser: null})).toThrow(/strength 0.75/);
    expect(() => normalizeTemporalOptions({strength: 0.75, historyInvalidation: 'manual'})).toThrow(/strength/);
    expect(normalizeTemporalOptions({strength: 0.75, denoiser: null, stabilizationRadius: 0}).denoiser).toBeNull();
  });

  it('reports the effective strength of the selected plan', () => {
    const plan = (strength: number, memoryBudget?: number) =>
      planTemporalMemory(32, 24, normalizeTemporalOptions({strength, memoryBudget}), limits);
    for (const strength of [0, 0.5, 1]) expect(plan(strength).strength).toBeCloseTo(strength);
    const full = normalizeTemporalOptions({strength: 1});
    const reduced = plan(1, estimateTemporalMemory(32, 24, full) - 1);
    expect(reduced.strength).toBeLessThan(1);
    expect(reduced.strength).toBeGreaterThanOrEqual(0.5);
  });
});

describe('automatic reflection motion', () => {
  it('resolves when attaching and reports the explicit choices', () => {
    expect(normalizeTemporalOptions()).toMatchObject({reflectionMotion: false, reflectionMotionAuto: true});
    expect(normalizeTemporalOptions({reflectionMotion: 'auto'})).toEqual(normalizeTemporalOptions());
    expect(normalizeTemporalOptions({reflectionMotion: true}).reflectionMotionAuto).toBeUndefined();
    expect(normalizeTemporalOptions({reflectionMotion: false}).reflectionMotionAuto).toBeUndefined();
    expect(normalizeTemporalOptions({mode: 'interactive'}).reflectionMotionAuto).toBeUndefined();
  });

  it('drops an automatic reflection window before shrinking history', () => {
    const auto = {...normalizeTemporalOptions(), reflectionMotion: true};
    const explicit = normalizeTemporalOptions({reflectionMotion: true});
    const withoutReflection = estimateTemporalMemory(32, 24, normalizeTemporalOptions({reflectionMotion: false}));
    const budgeted = planTemporalMemory(32, 24, {...auto, memoryBudget: withoutReflection}, limits);
    expect(budgeted).toMatchObject({reflectionMotion: false, historyRadius: {min: 8, max: 16}, postRadius: 3});
    expect(planTemporalMemory(32, 24, auto, limits).reflectionMotion).toBe(true);
    expect(planTemporalMemory(32, 24, {...explicit, memoryBudget: withoutReflection}, limits)).toMatchObject({reflectionMotion: true});
  });

  it('detects smooth reflectors from specular and coat lobes', () => {
    const base = {specularWeight: 1, specularRoughness: 0.5, coatWeight: 0, coatRoughness: 0};
    expect(isSmoothReflector(base)).toBe(false);
    expect(isSmoothReflector({...base, specularRoughness: 0.2})).toBe(true);
    expect(isSmoothReflector({...base, specularWeight: 0, specularRoughness: 0})).toBe(false);
    expect(isSmoothReflector({...base, coatWeight: 0.5})).toBe(true);
    expect(isSmoothReflector({...base, graph: {}})).toBe(true);
  });
});
