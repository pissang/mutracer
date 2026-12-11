import {describe, expect, it} from 'vitest';
import {resolveInteractiveWindow} from '../../src/temporal/interactiveWindow.js';
import {normalizeTemporalOptions, type TemporalDenoiserOptions} from '../../src/temporal/options.js';

const tuning = {_stationaryHistoryWeight: 16, _movingHistoryWeight: 16, _validateMovingHistoryNeighborhood: true,
  _fillEdges: true, _carryMixedHistory: true, _guideHistory: {stationary: 16, moving: 4}};
const resolve = (options: TemporalDenoiserOptions) => resolveInteractiveWindow(normalizeTemporalOptions(options));

describe('interactive temporal window resolution', () => {
  it('gives the atrous filter its albedo guide, moments and specular history', () => {
    const window = resolve({mode: 'interactive', denoiser: {type: 'atrous'}});
    expect(window).toEqual({albedoHistory: true, guideHistory: {stationary: 16, moving: 4}, moments: true,
      specular: true, jittered: false, trackEmission: true, baseRadius: 5,
      shader: {...tuning, _moments: true, _specular: true, _jittered: undefined}});
    expect(Object.isFrozen(window)).toBe(true);
    expect(Object.isFrozen(window.shader)).toBe(true);
  });

  it('jitters with preview TAA and drops the specular history on request', () => {
    const window = resolve({mode: 'interactive', denoiser: {type: 'atrous', specular: false}, taa: true});
    expect(window).toMatchObject({moments: true, specular: false, jittered: true});
    expect(window.shader).toEqual({...tuning, _moments: true, _specular: false, _jittered: true});
  });

  it('accumulates the OIDN albedo guide only with history', () => {
    const guided = resolve({mode: 'interactive', denoiser: {type: 'oidn', model: 'standard'}});
    expect(guided).toMatchObject({albedoHistory: true, guideHistory: {stationary: 16, moving: 4}, moments: false,
      specular: false, jittered: false, trackEmission: true});
    expect(guided.shader).toEqual(tuning);
    const instant = resolve({mode: 'interactive', historyRadius: 0, denoiser: {type: 'oidn', model: 'standard'}});
    expect(instant.albedoHistory).toBe(false);
    expect(instant.guideHistory).toBeUndefined();
    expect(instant).toMatchObject({baseRadius: 0, trackEmission: false});
    expect(instant.shader).toEqual({...tuning, _stationaryHistoryWeight: 0, _movingHistoryWeight: 0, _guideHistory: undefined});
  });

  it.each([
    [1, {base: 1, weight: 1, guide: {stationary: 1, moving: 1}}],
    [5, {base: 5, weight: 5, guide: {stationary: 5, moving: 4}}],
    [16, {base: 5, weight: 16, guide: {stationary: 16, moving: 4}}],
    [32, {base: 5, weight: 32, guide: {stationary: 16, moving: 4}}],
  ])('derives the window from historyRadius %i as the maximum history weight', (historyRadius, expected) => {
    const window = resolve({mode: 'interactive', historyRadius, denoiser: {type: 'oidn', model: 'small'}});
    expect(window.baseRadius).toBe(expected.base);
    expect(window.guideHistory).toEqual(expected.guide);
    expect(window.shader).toEqual({...tuning, _stationaryHistoryWeight: expected.weight,
      _movingHistoryWeight: expected.weight, _guideHistory: expected.guide});
  });

  it('leaves the offline window without interactive tuning', () => {
    expect(resolve({})).toEqual({albedoHistory: false, moments: false, specular: false, jittered: false, trackEmission: true});
  });
});
