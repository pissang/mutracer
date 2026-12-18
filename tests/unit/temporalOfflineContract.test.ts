import {expect, it} from 'vitest';
import fixture from '../fixtures/temporal-offline.json';
import {normalizeWithWindows} from '../temporalWindows';
import {readyThrough, temporalLatency} from '../../src/temporal/schedule';
import {planTemporalMemory} from '../../src/temporal/memoryPlan';
import {effectiveStrength} from '../../src/temporal/strength';
import {isSmoothReflector} from '../../src/temporal/reflectionAuto';

it('normalizes offline options shared with the native host', () => {
  for (const {input, expected} of fixture.options) {
    expect(normalizeWithWindows(input)).toEqual(expected);
  }
  for (const input of fixture.invalid) expect(() => normalizeWithWindows(input)).toThrow();
});

it('matches the offline readiness and flush boundaries', () => {
  for (const row of fixture.schedule) {
    const options = normalizeWithWindows(row.input);
    expect(temporalLatency(options)).toBe(row.latency);
    expect(readyThrough(row.pushed, options, row.flush)).toBe(row.ready);
  }
});

it('matches memory tiers and exact allocation sizes', () => {
  for (const row of fixture.memory) {
    const limits = {...fixture.limits, ...row.overrides};
    expect(planTemporalMemory(row.width, row.height, normalizeWithWindows(row.input), limits, row.materials))
      .toEqual(row.expected);
  }
});

it('matches the strength curve and smooth-reflector rule shared with the native host', () => {
  for (const row of fixture.strength) {
    const options = normalizeWithWindows({strength: row.strength});
    expect({historyRadius: options.historyRadius, postRadius: options.postRadius, stabilizationRadius: options.stabilizationRadius ?? 0,
      latency: temporalLatency(options)}).toEqual({historyRadius: row.historyRadius, postRadius: row.postRadius,
      stabilizationRadius: row.stabilizationRadius, latency: row.latency});
    expect(effectiveStrength(options)).toBeCloseTo(row.effective, 12);
  }
  for (const {smooth, ...material} of fixture.reflectors) expect(isSmoothReflector(material)).toBe(smooth);
});
