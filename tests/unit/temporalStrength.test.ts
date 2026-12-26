import {describe, expect, it} from 'vitest';
import {normalizeWithWindows} from '../temporalWindows';
import {estimateTemporalMemory, planTemporalMemory} from '../../src/temporal/memoryPlan';
import {resolveReflectionMotion} from '../../src/temporal/options';
import {strengthSettings, effectiveStrength} from '../../src/temporal/strength';
import {temporalLatency} from '../../src/temporal/schedule';
import {autoReflectionMotion, isSmoothReflector} from '../../src/temporal/reflectionAuto';
import {reflectionCaptureStorageBuffers} from '../../src/renderer/tracePipelineLayout';

const limits = {maxTextureDimension2D: 16384, maxTextureArrayLayers: 2048,
  maxBufferSize: 2 ** 40, maxStorageBufferBindingSize: 2 ** 40};

describe('temporal strength', () => {
  it('enables the default four frames only while automatic tracking is active', () => {
    expect(normalizeWithWindows({strength: 0.5})).toEqual(normalizeWithWindows());
    expect(normalizeWithWindows()).toMatchObject({historyRadius: {min: 8, max: 16}, postRadius: 3, strength: 0.5});
    const original = normalizeWithWindows();
    expect(original.stabilizationRadius).toBeUndefined();
    const active = resolveReflectionMotion(original, true);
    expect(active.stabilizationRadius).toBe(4);
    expect(temporalLatency(active)).toBe(23);
    const off = resolveReflectionMotion(active, false);
    expect(off).toEqual(original);
    expect(temporalLatency(off)).toBe(19);
    expect(resolveReflectionMotion(off, true)).toEqual(active);
  });

  it.each([
    [0, 2, 5, 2, 0], [.1, 3, 7, 2, 0], [.15, 4, 8, 2, 0], [.175, 4, 9, 2, 1], [.2, 4, 9, 2, 1],
    [.25, 5, 11, 3, 1], [.35, 6, 13, 3, 2], [.4, 7, 14, 3, 3], [.425, 7, 14, 3, 3], [.5, 8, 16, 3, 4],
    [.6, 8, 16, 3, 6], [.625, 8, 16, 3, 6], [.75, 8, 16, 3, 8], [.875, 8, 16, 3, 12],
    [.9, 8, 16, 3, 13], [1, 8, 16, 3, 16],
  ])('maps strength %f to the tracked and untracked windows', (strength, min, max, postRadius, radius) => {
    expect(strengthSettings(strength)).toEqual({historyRadius: {min, max}, postRadius, stabilizationRadius: radius});
    for (const reflectionMotion of [false, true]) {
      const options = normalizeWithWindows({strength, reflectionMotion});
      expect(temporalLatency(options)).toBe(max + postRadius + (reflectionMotion ? radius : 0));
      expect(effectiveStrength(options)).toBeCloseTo(reflectionMotion || !radius ? strength : .15);
    }
  });

  it('never decreases any window as strength grows', () => {
    let previous = strengthSettings(0);
    for (let i = 1; i <= 1000; i++) {
      const next = strengthSettings(i / 1000);
      expect(next.historyRadius.min).toBeGreaterThanOrEqual(previous.historyRadius.min);
      expect(next.historyRadius.max).toBeGreaterThanOrEqual(previous.historyRadius.max);
      expect(next.postRadius).toBeGreaterThanOrEqual(previous.postRadius);
      expect(next.stabilizationRadius).toBeGreaterThanOrEqual(previous.stabilizationRadius);
      previous = next;
    }
  });

  it('lets explicit window options override the derived settings', () => {
    const options = normalizeWithWindows({strength: 1, historyRadius: 4, stabilizationRadius: 0});
    expect(options).toMatchObject({historyRadius: {min: 4, max: 4}, postRadius: 3, strength: 1});
    expect(options.stabilizationRadius).toBeUndefined();
  });

  it('rejects invalid strength and denoiser types', () => {
    for (const strength of [-0.1, 1.1, NaN, '0.5']) {
      expect(() => normalizeWithWindows({strength: strength as number})).toThrow(/strength/);
    }
    expect(() => normalizeWithWindows({type: 'oidn', strength: 0.5} as never)).toThrow(/builtin/);
  });

  it('keeps default-strength custom, unfiltered and manual sequences valid', () => {
    const custom = {type: 'custom', denoiser: {reset() {}, denoise() {}}};
    for (const config of [{spatial: custom}, {spatial: null}, {historyInvalidation: 'manual'}]) {
      const options = normalizeWithWindows({...config, reflectionMotion: true});
      expect(options.stabilizationRadius).toBeUndefined();
      expect(temporalLatency(options)).toBe(19);
      expect(resolveReflectionMotion(normalizeWithWindows({...config, strength: 1}), true).stabilizationRadius).toBeUndefined();
    }
  });

  it('reports the effective strength of the selected plan', () => {
    const plan = (strength: number, memoryBudget?: number) =>
      planTemporalMemory(32, 24, normalizeWithWindows({strength, memoryBudget, reflectionMotion: true}), limits);
    for (const strength of [0, 0.5, 1]) expect(plan(strength).strength).toBeCloseTo(strength);
    const full = normalizeWithWindows({strength: 1, reflectionMotion: true});
    const reduced = plan(1, estimateTemporalMemory(32, 24, full) - 1);
    expect(reduced.strength).toBeLessThan(1);
    expect(reduced.strength).toBeGreaterThanOrEqual(0.5);
  });
});

describe('automatic reflection motion', () => {
  it.each([false, true])('requires capture storage on the active texture path (bindless=%s)', bindless => {
    const required = reflectionCaptureStorageBuffers(bindless);
    const enabled = (maxStorageBuffersPerShaderStage: number) => autoReflectionMotion({
      backend: 'webgpu', device: {limits: {maxStorageBuffersPerShaderStage}},
      getDiagnostics: () => ({materialTextures: {active: bindless ? 'bindless' : 'atlas'}}),
      scene: {meshes: [{visible: true, materials: [{specularWeight: 1, specularRoughness: 0}]}]},
    } as unknown as Parameters<typeof autoReflectionMotion>[0]);
    expect(enabled(required - 1)).toBe(false);
    expect(enabled(required)).toBe(true);
  });

  it('resolves when attaching and reports the explicit choices', () => {
    expect(normalizeWithWindows()).toMatchObject({reflectionMotion: false, reflectionMotionAuto: true});
    expect(normalizeWithWindows({reflectionMotion: 'auto'})).toEqual(normalizeWithWindows());
    expect(normalizeWithWindows({reflectionMotion: true}).reflectionMotionAuto).toBeUndefined();
    expect(normalizeWithWindows({reflectionMotion: false}).reflectionMotionAuto).toBeUndefined();
  });

  it('drops an automatic reflection window before shrinking history', () => {
    const auto = resolveReflectionMotion(normalizeWithWindows(), true);
    const explicit = normalizeWithWindows({reflectionMotion: true});
    const withoutReflection = estimateTemporalMemory(32, 24, normalizeWithWindows({reflectionMotion: false}));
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
