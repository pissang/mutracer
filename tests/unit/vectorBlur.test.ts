import {afterEach, expect, it, vi} from 'vitest';
import {makeShaderDataDefinitions} from 'webgpu-utils';
import {expandMotion, gatherMotion, invertMotion} from '../../src/renderer/vectorBlurShader';
import {estimateTemporalMemory, temporalHistorySlots} from '../../src/temporal/memoryPlan';
import {normalizeTemporalOptions} from '../../src/temporal/options';
import {temporalLatency} from '../../src/temporal/schedule';

it('normalizes a centered vector exposure once and leaves disabled plans unchanged', () => {
  const blur = (shutterAngle: number) => normalizeTemporalOptions({motionBlur: {shutterAngle}});
  expect(blur(0)).toEqual(normalizeTemporalOptions());
  expect(blur(90).blurHalfFrames).toBe(.125);
  expect(blur(360).blurHalfFrames).toBe(.5);
  for (const angle of [NaN, Infinity, -1, 361]) expect(() => blur(angle)).toThrow(RangeError);
  for (const motionBlur of [true, null, {}, {shutterAngle: 90, typo: 1}]) {
    expect(() => normalizeTemporalOptions({motionBlur} as never)).toThrow();
  }
});

it('accounts for vector scratch and retains motion through the longest delayed output', () => {
  const options = {reflectionMotion: true, strength: 1};
  const full = normalizeTemporalOptions({...options, motionBlur: {shutterAngle: 120}});
  expect(temporalHistorySlots(full)).toBeGreaterThan(temporalLatency(full));
  const enabled = normalizeTemporalOptions({motionBlur: {shutterAngle: 90}});
  const off = normalizeTemporalOptions();
  expect(temporalLatency(enabled)).toBe(temporalLatency(off));
  expect(estimateTemporalMemory(20, 10, enabled) - estimateTemporalMemory(20, 10, off)).toBe(32 * 200 + 32);
});

afterEach(() => { vi.unstubAllGlobals(); });

it('uses a common parameter block across all vector passes', () => {
  vi.stubGlobal('GPUShaderStage', {COMPUTE: 4});
  for (const [shader, count] of [[invertMotion, 4], [expandMotion, 6], [gatherMotion, 6]] as const) {
    const defs = makeShaderDataDefinitions(shader);
    expect(defs.uniforms.p.size).toBe(32);
    expect(defs.entryPoints.main.resources.map(r => r.entry.binding).sort()).toEqual(Array.from({length: count}, (_,i) => i));
  }
});
