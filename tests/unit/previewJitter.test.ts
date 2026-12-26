import {expect, it} from 'vitest';
import {mat4} from '../../src/math';
import {jitteredProjection, PREVIEW_JITTER_BIT, PREVIEW_JITTER_PHASES, previewFlags, previewJitter,
  SINGLE_SAMPLE_PREVIEW_BIT, usesPreviewJitter, VOLUME_SAMPLES_MASK, VOLUME_SAMPLES_SHIFT} from '../../src/renderer/previewJitter';
import {SQRT_ROULETTE_BIT, WGPU_SCENE_FEATURE_BITS} from '../../src/renderer/WGPUSceneFeatures';

it('clears single-sample lighting when switching budgets without disturbing other trace flags', () => {
  const scene = SQRT_ROULETTE_BIT | Object.values(WGPU_SCENE_FEATURE_BITS).reduce((a, b) => a | b);
  const single = previewFlags(scene, 1, 4);
  const budget = (flags: number) => (flags & VOLUME_SAMPLES_MASK) >>> VOLUME_SAMPLES_SHIFT;
  expect(budget(single)).toBe(4);
  expect(budget(previewFlags(single, 1, 'auto'))).toBe(0);
  expect(budget(previewFlags(single, 1))).toBe(1);
  expect(single & SINGLE_SAMPLE_PREVIEW_BIT).toBeTruthy();
  expect(single & PREVIEW_JITTER_BIT).toBeTruthy();
  const multi = previewFlags(single, 4, 2);
  expect(budget(multi)).toBe(0);
  expect(multi & SINGLE_SAMPLE_PREVIEW_BIT).toBe(0);
  expect(multi & PREVIEW_JITTER_BIT).toBeTruthy();
  expect(previewFlags(multi, 0)).toBe(scene);
});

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

it('keeps converged sampling on its regular grid', () => {
  expect(usesPreviewJitter(1)).toBe(true);
  expect(usesPreviewJitter(15)).toBe(true);
  expect(usesPreviewJitter(16)).toBe(false);
});
