import {describe, expect, it} from 'vitest';
import {resolveInteractiveWindow} from '../../src/temporal/interactiveWindow.js';
import {normalizeTemporalOptions, type TemporalDenoiserOptions} from '../../src/temporal/options.js';

const viewer = {_stationaryHistoryWeight: 16, _movingHistoryWeight: 16, _validateMovingHistoryNeighborhood: true,
  _fillEdges: true, _carryMixedHistory: true, _guideHistory: {stationary: 8, moving: 2}};
const resolve = (options: TemporalDenoiserOptions, window?: typeof viewer) =>
  resolveInteractiveWindow(normalizeTemporalOptions(options), window);

describe('interactive temporal window resolution', () => {
  it('gives the atrous filter its albedo guide, moments and specular history', () => {
    const window = resolve({mode: 'interactive', historyRadius: 5, denoiser: {type: 'atrous'}});
    expect(window).toEqual({albedoHistory: true, guideHistory: {stationary: 16, moving: 4}, moments: true,
      specular: true, jittered: false, trackEmission: false,
      shader: {_guideHistory: {stationary: 16, moving: 4}, _moments: true, _specular: true, _jittered: undefined}});
    expect(Object.isFrozen(window)).toBe(true);
    expect(Object.isFrozen(window.shader)).toBe(true);
  });

  it('keeps the caller tuning and jitters with preview TAA', () => {
    const window = resolve({mode: 'interactive', historyRadius: 5, denoiser: {type: 'atrous', specular: false}, taa: true}, viewer);
    expect(window).toMatchObject({albedoHistory: true, guideHistory: {stationary: 8, moving: 2}, moments: true,
      specular: false, jittered: true, trackEmission: true});
    expect(window.shader).toEqual({...viewer, _moments: true, _specular: false, _jittered: true});
  });

  it('accumulates the OIDN albedo guide only with history', () => {
    const guided = resolve({mode: 'interactive', denoiser: {type: 'oidn', model: 'standard'}}, viewer);
    expect(guided).toMatchObject({albedoHistory: true, guideHistory: {stationary: 8, moving: 2}, moments: false,
      specular: false, jittered: false, trackEmission: true});
    expect(guided.shader).toEqual(viewer);
    const instant = resolve({mode: 'interactive', historyRadius: 0, denoiser: {type: 'oidn', model: 'standard'}}, viewer);
    expect(instant.albedoHistory).toBe(false);
    expect(instant.guideHistory).toBeUndefined();
    expect(instant.shader).toEqual({...viewer, _guideHistory: undefined});
  });

  it('leaves the window untuned when the viewer never prepares it', () => {
    expect(resolve({mode: 'interactive', denoiser: {type: 'oidn', model: 'standard'}})).toEqual({albedoHistory: false,
      moments: false, specular: false, jittered: false, trackEmission: false});
    expect(resolve({}).trackEmission).toBe(true);
  });
});
