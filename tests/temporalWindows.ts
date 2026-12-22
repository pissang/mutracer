import {normalizeTemporalOptions, type TemporalDenoiserOptions, type TemporalWindowOverrides} from '../src/temporal/options';
import {TemporalDenoiser} from '../src/temporal';
import type Engine from '../src/Engine';

const WINDOW_KEYS = ['highFrequencyRetention', 'historyRadius', 'postRadius', 'stabilizationRadius', 'stabilizeSparkle', 'accumulateGuides'] as const;
export type TemporalTestOptions = Record<string, unknown> & {mode?: 'offline' | 'interactive'};

/** Splits offline window fields into the internal overrides; interactive options pass through. */
export function splitWindows(input: TemporalTestOptions = {}): [TemporalDenoiserOptions, TemporalWindowOverrides | undefined] {
  if (input.mode === 'interactive') return [input as TemporalDenoiserOptions, undefined];
  const options: Record<string, unknown> = {...input}, windows: Record<string, unknown> = {};
  for (const key of WINDOW_KEYS) if (key in options) { windows[key] = options[key]; delete options[key]; }
  return [options as TemporalDenoiserOptions, Object.keys(windows).length ? windows as TemporalWindowOverrides : undefined];
}

export function normalizeWithWindows(input: TemporalTestOptions = {}) {
  return normalizeTemporalOptions(...splitWindows(input));
}

/** Creates a temporal denoiser whose offline windows may be set explicitly. */
export function createTemporal(engine: Engine, input: TemporalTestOptions = {}) {
  const [options, windows] = splitWindows(input);
  const temporal = new TemporalDenoiser(engine, options);
  if (windows) temporal._setWindows(windows);
  return temporal;
}
