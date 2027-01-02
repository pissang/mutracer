import {normalizeTemporalOptions, type BuiltinTemporalDenoiserOptions, type TemporalWindowOverrides} from '../src/temporal/options';
import {BuiltinTemporalDenoiser} from '../src/temporal/builtin';
import type Engine from '../src/Engine';

const WINDOW_KEYS = ['highFrequencyRetention', 'historyRadius', 'postRadius', 'stabilizationRadius', 'stabilizeSparkle', 'accumulateGuides'] as const;
export type TemporalTestOptions = Record<string, unknown> & {type?: 'builtin'};

/** Splits offline window fields into the internal overrides. */
export function splitWindows(input: TemporalTestOptions = {}): [BuiltinTemporalDenoiserOptions, TemporalWindowOverrides | undefined] {
  const options: Record<string, unknown> = {...input}, windows: Record<string, unknown> = {};
  for (const key of WINDOW_KEYS) if (key in options) { windows[key] = options[key]; delete options[key]; }
  return [options as BuiltinTemporalDenoiserOptions, Object.keys(windows).length ? windows as TemporalWindowOverrides : undefined];
}

export function normalizeWithWindows(input: TemporalTestOptions = {}) {
  return normalizeTemporalOptions(...splitWindows(input));
}

/** Creates the internal builtin implementation for window and capture regression tests. */
export function createTemporal(engine: Engine, input: TemporalTestOptions = {}) {
  const [options, windows] = splitWindows(input);
  const temporal = new BuiltinTemporalDenoiser(engine, options);
  if (windows) temporal._setWindows(windows);
  return temporal;
}
