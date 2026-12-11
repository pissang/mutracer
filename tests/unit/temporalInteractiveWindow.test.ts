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
      specular: true, jittered: false, trackEmission: true,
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
    expect(instant.shader).toEqual({...tuning, _guideHistory: undefined});
  });

  it('leaves the offline window without interactive tuning', () => {
    expect(resolve({})).toEqual({albedoHistory: false, moments: false, specular: false, jittered: false, trackEmission: true});
  });
});
