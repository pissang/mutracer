import {describe, expect, it} from 'vitest';
import {normalizeTemporalOptions} from '../../src/temporal/options.js';
import {INTERACTIVE_HISTORY_WEIGHT, interactiveBaseRadius} from '../../src/temporal/interactiveHistory.js';
import schedule from '../fixtures/display-schedule.json';
import {historyNeighbors, readyThrough, temporalLatency} from '../../src/temporal/schedule.js';

describe('temporal denoiser options', () => {
  it('freezes the offline adopted defaults', () => {
    const options = normalizeTemporalOptions();
    expect(options).toEqual({mode: 'offline', historyRadius: {min: 8, max: 16}, postRadius: 3,
      stabilizeSparkle: true, denoiser: {type: 'oidn', model: 'cleanAuxLarge'}, accumulateGuides: false, reflectionMotion: false, reflectionMotionAuto: true, strength: 0.5, historyInvalidation: 'auto', memoryBudget: undefined});
    expect(Object.isFrozen(options)).toBe(true);
    expect(Object.isFrozen(options.historyRadius)).toBe(true);
  });

  it('accepts a boolean guide-accumulation option', () => {
    expect(normalizeTemporalOptions({accumulateGuides: true}).accumulateGuides).toBe(true);
    expect(() => normalizeTemporalOptions({accumulateGuides: null as unknown as boolean})).toThrow(/boolean/);
    expect(normalizeTemporalOptions({reflectionMotion: true}).reflectionMotion).toBe(true);
    expect(() => normalizeTemporalOptions({reflectionMotion: null as unknown as boolean})).toThrow(/boolean/);
  });

  it('defaults interactive mode to the preview tuning', () => {
    expect(normalizeTemporalOptions({mode: 'interactive'})).toMatchObject({historyRadius: {min: 16, max: 16}, postRadius: 0,
      stabilizeSparkle: false});
    expect(() => normalizeTemporalOptions({mode: 'interactive', stabilizeSparkle: true})).toThrow(/postRadius/);
    expect(normalizeTemporalOptions({mode: 'interactive'}).denoiser).toEqual({type: 'oidn', model: 'small'});
    expect(normalizeTemporalOptions().denoiser).toEqual({type: 'oidn', model: 'cleanAuxLarge'});
  });

  it('rejects enabled offline-only options in interactive mode', () => {
    for (const option of ['accumulateGuides', 'reflectionMotion']) {
      expect(() => normalizeTemporalOptions({mode: 'interactive', [option]: true})).toThrow(/offline/);
      expect(normalizeTemporalOptions({mode: 'interactive', [option]: false} as never)).toMatchObject({[option]: false});
    }
  });

  it('matches the interactive history weight and motion radius of the display schedule contract', () => {
    const {interactiveHistoryWeight: weight, interactiveMotionRadius} = schedule.temporalContract;
    expect(normalizeTemporalOptions({mode: 'interactive'}).historyRadius).toEqual({min: weight, max: weight});
    expect(INTERACTIVE_HISTORY_WEIGHT).toBe(weight);
    // The native preview compiles its window shader with this weight and dispatches this base radius.
    expect(interactiveBaseRadius(weight)).toBe(interactiveMotionRadius);
  });

  it('uses the causal radius and rejects incompatible settings', () => {
    // @ts-expect-error JavaScript callers can still pass an adaptive interactive radius.
    expect(() => normalizeTemporalOptions({mode: 'interactive', historyRadius: {min: 1, max: 2}})).toThrow(/offline/);
    expect(() => normalizeTemporalOptions({postRadius: 0})).toThrow(/stabilizeSparkle/);
    expect(() => normalizeTemporalOptions({historyRadius: 33})).toThrow(RangeError);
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
