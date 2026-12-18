import {describe, expect, it} from 'vitest';
import {normalizeTemporalOptions} from '../../src/temporal/options';
import {normalizeWithWindows} from '../temporalWindows';
import {INTERACTIVE_HISTORY_WEIGHT, interactiveBaseRadius} from '../../src/temporal/interactiveHistory.js';
import schedule from '../fixtures/display-schedule.json';
import {historyNeighbors, readyThrough, temporalLatency} from '../../src/temporal/schedule.js';

describe('temporal denoiser options', () => {
  it('freezes the offline adopted defaults', () => {
    const options = normalizeWithWindows();
    expect(options).toEqual({mode: 'offline', historyRadius: {min: 8, max: 16}, postRadius: 3,
      stabilizeSparkle: true, denoiser: {type: 'oidn', model: 'cleanAuxLarge'}, accumulateGuides: false, reflectionMotion: false, reflectionMotionAuto: true, strength: 0.5, historyInvalidation: 'auto', memoryBudget: undefined});
    expect(Object.isFrozen(options)).toBe(true);
    expect(Object.isFrozen(options.historyRadius)).toBe(true);
  });

  it('accepts a boolean guide-accumulation option', () => {
    expect(normalizeWithWindows({accumulateGuides: true}).accumulateGuides).toBe(true);
    expect(() => normalizeWithWindows({accumulateGuides: null as unknown as boolean})).toThrow(/boolean/);
    expect(normalizeWithWindows({reflectionMotion: true}).reflectionMotion).toBe(true);
    expect(() => normalizeWithWindows({reflectionMotion: null as unknown as boolean})).toThrow(/boolean/);
  });

  it('defaults interactive mode to the preview tuning', () => {
    expect(normalizeWithWindows({mode: 'interactive'})).toMatchObject({historyRadius: {min: 16, max: 16}, postRadius: 0,
      stabilizeSparkle: false});
    expect(() => normalizeWithWindows({mode: 'interactive', stabilizeSparkle: true})).toThrow(/postRadius/);
    expect(normalizeWithWindows({mode: 'interactive'}).denoiser).toEqual({type: 'oidn', model: 'small'});
    expect(normalizeWithWindows().denoiser).toEqual({type: 'oidn', model: 'cleanAuxLarge'});
  });

  it('rejects offline-only and window options in the other mode', () => {
    for (const option of ['strength', 'reflectionMotion', 'stabilizationRadius', 'accumulateGuides']) {
      expect(() => normalizeWithWindows({mode: 'interactive', [option]: false} as never)).toThrow(/Unknown interactive/);
    }
    for (const option of ['historyRadius', 'postRadius', 'stabilizeSparkle', 'taa', 'stabilizationRadius', 'accumulateGuides']) {
      expect(() => normalizeTemporalOptions({[option]: 1} as never)).toThrow(/Unknown offline/);
    }
  });

  it('matches the interactive history weight and motion radius of the display schedule contract', () => {
    const {interactiveHistoryWeight: weight, interactiveMotionRadius} = schedule.temporalContract;
    expect(normalizeWithWindows({mode: 'interactive'}).historyRadius).toEqual({min: weight, max: weight});
    expect(INTERACTIVE_HISTORY_WEIGHT).toBe(weight);
    // The native preview compiles its window shader with this weight and dispatches this base radius.
    expect(interactiveBaseRadius(weight)).toBe(interactiveMotionRadius);
  });

  it('uses the causal radius and rejects incompatible settings', () => {
    expect(() => normalizeWithWindows({mode: 'interactive', historyRadius: {min: 1, max: 2}})).toThrow(/offline/);
    expect(() => normalizeWithWindows({postRadius: 0})).toThrow(/stabilizeSparkle/);
    expect(() => normalizeWithWindows({historyRadius: 33})).toThrow(RangeError);
  });
});

describe('temporal schedule', () => {
  const offline = {mode: 'offline' as const, historyRadius: {min: 8, max: 16}, postRadius: 3};
  it('accounts for both offline windows', () => {
    expect(temporalLatency(offline)).toBe(19);
    expect(readyThrough(19, offline)).toBe(-1);
    expect(readyThrough(20, offline)).toBe(0);
    expect(readyThrough(4, offline, true)).toBe(3);
  });
  it('truncates neighbors at shot ends', () => {
    expect(historyNeighbors(0, 3, offline, 2)).toEqual([1, 2]);
    expect(historyNeighbors(2, 3, offline, 2)).toEqual([1, 0]);
    expect(historyNeighbors(2, 5, offline, 2)).toEqual([1, 3, 0, 4]);
    expect(historyNeighbors(2, 5, {...offline, mode: 'interactive'}, 2)).toEqual([1, 0]);
  });
});
