import type {CustomDenoiserOptions, OIDNDenoiserOptions} from '../Render.js';
import {INTERACTIVE_HISTORY_WEIGHT} from './interactiveHistory.js';
import {DEFAULT_TEMPORAL_STRENGTH, strengthSettings} from './strength.js';

export type TemporalMode = 'offline' | 'interactive';
export type TemporalHistoryRadius = number | Readonly<{min: number; max: number}>;

/**
 * Built-in edge-stopping à-trous filter for interactive previews, much cheaper
 * than OIDN. It filters the accumulated radiance divided by the accumulated
 * albedo, guided by depth, normals and the per-pixel variance of the history,
 * and its radius shrinks as history accumulates. The filtered image never
 * feeds back into history. Requires interactive mode with a positive
 * `historyRadius`, and 9 storage buffers per shader stage (10 with `specular`).
 */
export interface AtrousDenoiserOptions {
  type: 'atrous';
  /** Filter passes, integer 1–5; pass `n` reaches 2^n pixels. Default `5`. */
  iterations?: number;
  /** Scales the noise tolerance, from 0.1 through 10. Higher values remove more noise and more detail. Default `1`. */
  strength?: number;
  /**
   * Filter the first surface's specular reflection separately, with a radius
   * set by roughness and reflection distance. Captures the primary-hit
   * reflection and specular reflectance, and adds 128 bytes per pixel. Default `true`.
   */
  specular?: boolean;
}

export type TemporalSpatialDenoiser = Omit<OIDNDenoiserOptions, 'schedule'> |
  Omit<CustomDenoiserOptions, 'schedule'> | AtrousDenoiserOptions | null;

/** Default settings of the interactive à-trous filter. */
export const DEFAULT_ATROUS_OPTIONS: Readonly<Required<Omit<AtrousDenoiserOptions, 'type'>>> = Object.freeze({iterations: 5, strength: 1, specular: true});

function normalizeAtrous(value: AtrousDenoiserOptions, mode: TemporalMode, historyRadius: number): Readonly<Required<AtrousDenoiserOptions>> {
  for (const key of Object.keys(value)) {
    if (key !== 'type' && !(key in DEFAULT_ATROUS_OPTIONS)) throw new Error(`Unknown atrous denoiser option ${key}.`);
  }
  if (mode !== 'interactive') throw new Error('The atrous denoiser requires interactive mode.');
  if (historyRadius < 1) throw new Error('The atrous denoiser requires a positive historyRadius.');
  const iterations = integer(value.iterations ?? DEFAULT_ATROUS_OPTIONS.iterations, 'iterations', 1, 5);
  const strength = value.strength ?? DEFAULT_ATROUS_OPTIONS.strength;
  if (typeof strength !== 'number' || !(strength >= .1 && strength <= 10)) throw new RangeError('strength must be from 0.1 through 10.');
  const specular = value.specular ?? DEFAULT_ATROUS_OPTIONS.specular;
  if (typeof specular !== 'boolean') throw new TypeError('specular must be a boolean.');
  return Object.freeze({type: 'atrous', iterations, strength, specular});
}

/** Options shared by both temporal modes. */
export interface TemporalDenoiserBaseOptions {
  /**
   * Default `'auto'`. Light edits and abrupt mesh emission changes can reduce
   * offline history locally. Interactive mode splits history on light edits.
   * `'manual'` uses explicit cuts and frame gaps.
   */
  historyInvalidation?: 'auto' | 'manual';
  /** GPU-byte budget for temporal history and scratch. Default `undefined` (full plan). */
  memoryBudget?: number;
}

/** Symmetric window over earlier and later frames. */
export interface OfflineTemporalDenoiserOptions extends TemporalDenoiserBaseOptions {
  /** Window direction. Default `'offline'`. */
  mode?: 'offline';
  /**
   * How much history to trust, from 0 through 1. Higher values flicker less
   * on still surfaces and under steady lighting, and add latency, GPU memory
   * and possible lag or trails on moving content. Lower values follow motion
   * more closely. Values are rounded to whole frames, so nearby values can
   * give the same result. Default `0.5`.
   */
  strength?: number;
  /** Spatial denoiser applied once to the accumulated image. Default OIDN `cleanAuxLarge`. */
  denoiser?: Exclude<TemporalSpatialDenoiser, AtrousDenoiserOptions>;
  /**
   * Follow apparent reflection motion in the WebGPU window. Curvature
   * correction is available in perspective views. Changing reflections and
   * uncertain motion can leave more noise. `'auto'` enables it when the scene
   * has a visible smooth reflector and the device supports it, decided at
   * `attach()`; a memory budget drops it first. `true` fails on devices
   * without enough storage buffers. Default `'auto'`.
   */
  reflectionMotion?: boolean | 'auto';
}

/** Zero-latency history from earlier frames for previews. */
export interface InteractiveTemporalDenoiserOptions extends TemporalDenoiserBaseOptions {
  mode: 'interactive';
  /**
   * Maximum weight of reprojected history relative to one current frame, from 0 through 32. Still and reliably
   * tracked pixels reach it; fast motion without reliable correspondence uses a shorter history. Smooth metals
   * use up to two direct past frames, bounded by this value. Default `16`.
   */
  historyRadius?: number;
  /** Stabilisation radius, from 0 through 3. Default `0`. */
  postRadius?: number;
  /** Apply the glint-preserving impulse filter; requires postRadius greater than zero. Default `false`. */
  stabilizeSparkle?: boolean;
  /** Spatial denoiser applied once to the accumulated image. Default OIDN `small`. */
  denoiser?: TemporalSpatialDenoiser;
  /** Jitter and antialias the à-trous result. Requires the à-trous denoiser. WebGPU only. Default `false`. */
  taa?: boolean;
}

/**
 * @internal Explicit offline windows for tests and experiments. They override
 * the windows `strength` selects and are not part of the public options.
 */
export interface TemporalWindowOverrides {
  highFrequencyRetention?: NormalizedTemporalOptions['highFrequencyRetention'];
  historyRadius?: TemporalHistoryRadius;
  postRadius?: number;
  stabilizationRadius?: number;
  stabilizeSparkle?: boolean;
  accumulateGuides?: boolean;
}

export type TemporalDenoiserOptions = OfflineTemporalDenoiserOptions | InteractiveTemporalDenoiserOptions;

export interface NormalizedTemporalOptions {
  readonly highFrequencyRetention?: 'baseline' | 'fixed' | 'adaptive';
  readonly mode: TemporalMode;
  readonly historyRadius: Readonly<{min: number; max: number}>;
  readonly taa?: true;
  readonly postRadius: number;
  readonly stabilizeSparkle: boolean;
  readonly denoiser: TemporalSpatialDenoiser;
  readonly accumulateGuides: boolean;
  /** Effective value; `reflectionMotionAuto` resolves it when attaching. */
  readonly reflectionMotion: boolean;
  readonly reflectionMotionAuto?: true;
  /** Requested offline strength. */
  readonly strength?: number;
  readonly stabilizationRadius?: number;
  readonly historyInvalidation: 'auto' | 'manual';
  readonly memoryBudget?: number;
}

function integer(value: number, name: string, min: number, max: number) {
  if (!Number.isInteger(value) || value < min || value > max) throw new RangeError(`${name} must be an integer from ${min} through ${max}.`);
  return value;
}

// Offline windows come from `strength`; see strength.ts.
const OFFLINE_DEFAULTS = Object.freeze({stabilizeSparkle: true,
  denoiser: Object.freeze({type: 'oidn' as const, model: 'cleanAuxLarge' as const})});
/** Tuned for the zero-latency preview: a short history, the small OIDN network and no post stabilization. */
const INTERACTIVE_DEFAULTS = Object.freeze({historyRadius: INTERACTIVE_HISTORY_WEIGHT, postRadius: 0, stabilizeSparkle: false,
  denoiser: Object.freeze({type: 'oidn' as const, model: 'small' as const})});

const SHARED_KEYS = ['mode', 'denoiser', 'historyInvalidation', 'memoryBudget'];
const OFFLINE_KEYS = new Set([...SHARED_KEYS, 'strength', 'reflectionMotion']);
const INTERACTIVE_KEYS = new Set([...SHARED_KEYS, 'historyRadius', 'postRadius', 'stabilizeSparkle', 'taa']);
const WINDOW_KEYS = new Set(['highFrequencyRetention', 'historyRadius', 'postRadius', 'stabilizationRadius', 'stabilizeSparkle', 'accumulateGuides']);

/** @internal Resolves public options and test window overrides into one internal form. */
export function normalizeTemporalOptions(options: TemporalDenoiserOptions = {}, windows?: TemporalWindowOverrides): NormalizedTemporalOptions {
  if (!options || typeof options !== 'object') throw new TypeError('Temporal denoiser options must be an object.');
  const mode = options.mode ?? 'offline';
  if (mode !== 'offline' && mode !== 'interactive') throw new Error("mode must be 'offline' or 'interactive'.");
  const known = mode === 'offline' ? OFFLINE_KEYS : INTERACTIVE_KEYS;
  for (const key of Object.keys(options)) if (!known.has(key)) throw new Error(`Unknown ${mode} temporal denoiser option ${key}.`);
  for (const key of Object.keys(windows ?? {})) if (!WINDOW_KEYS.has(key)) throw new Error(`Unknown temporal window ${key}.`);
  if (windows && mode !== 'offline') throw new Error('Temporal window overrides are offline only.');
  // Interactive options and offline overrides share the window fields from here on.
  const value: TemporalWindowOverrides & TemporalDenoiserBaseOptions & {strength?: number; reflectionMotion?: unknown;
    taa?: unknown; denoiser?: TemporalSpatialDenoiser} = {...options, ...windows};
  const defaults = mode === 'offline' ? OFFLINE_DEFAULTS : INTERACTIVE_DEFAULTS;
  // Window overrides replace the settings `strength` derives.
  const strength = value.strength;
  const derived = mode === 'offline' ? strengthSettings(strength ?? DEFAULT_TEMPORAL_STRENGTH) : undefined;
  const retention = windows?.highFrequencyRetention;
  if (retention !== undefined && retention !== 'baseline' && retention !== 'fixed' && retention !== 'adaptive') {
    throw new Error('Unknown highFrequencyRetention mode.');
  }
  const requested = value.historyRadius ?? derived?.historyRadius ?? INTERACTIVE_DEFAULTS.historyRadius;
  let historyRadius: {min: number; max: number};
  if (typeof requested === 'number') {
    const radius = integer(requested, 'historyRadius', 0, 32);
    historyRadius = {min: radius, max: radius};
  } else {
    if (mode !== 'offline') throw new Error('Adaptive historyRadius is available only in offline mode.');
    const min = integer(requested.min, 'historyRadius.min', 0, 32);
    const max = integer(requested.max, 'historyRadius.max', 0, 32);
    if (min > max) throw new RangeError('historyRadius.min must not exceed historyRadius.max.');
    historyRadius = {min, max};
  }
  const postRadius = integer(value.postRadius ?? derived?.postRadius ?? INTERACTIVE_DEFAULTS.postRadius, 'postRadius', 0, 3);
  const stabilizeSparkle = value.stabilizeSparkle ?? defaults.stabilizeSparkle;
  if (typeof stabilizeSparkle !== 'boolean') throw new TypeError('stabilizeSparkle must be a boolean.');
  if (stabilizeSparkle && postRadius === 0) throw new Error('stabilizeSparkle requires postRadius greater than zero.');
  const denoiser = value.denoiser === undefined ? defaults.denoiser : value.denoiser;
  if (denoiser && (denoiser as {type: string}).type === 'jnlm') throw new Error('JNLM cannot denoise a temporal window.');
  if (denoiser && 'schedule' in denoiser) throw new Error('Temporal spatial denoiser schedule is fixed.');
  const spatial = denoiser?.type === 'atrous' ? normalizeAtrous(denoiser, mode, historyRadius.max) : denoiser && Object.freeze({...denoiser});
  const loose: {stabilizationRadius?: number; taa?: unknown; accumulateGuides?: unknown; reflectionMotion?: unknown} = value;
  const taa = loose.taa ?? false;
  if (typeof taa !== 'boolean') throw new TypeError('taa must be a boolean.');
  if (taa && spatial?.type !== 'atrous') throw new Error('taa requires the interactive atrous denoiser.');
  const offlineOnly = (name: string, option: unknown = false) => {
    if (typeof option !== 'boolean') throw new TypeError(`${name} must be a boolean.`);
    if (option && mode !== 'offline') throw new Error(`${name} is available only in offline mode.`);
    return option;
  };
  const accumulateGuides = offlineOnly('accumulateGuides', loose.accumulateGuides);
  // 'auto' resolves when attaching; it never applies interactively.
  const requestedReflection = loose.reflectionMotion === undefined ? 'auto' : loose.reflectionMotion;
  const reflectionMotionAuto = mode === 'offline' && requestedReflection === 'auto';
  const reflectionMotion = requestedReflection !== 'auto' && offlineOnly('reflectionMotion', requestedReflection);
  const historyInvalidation = value.historyInvalidation ?? 'auto';
  if (historyInvalidation !== 'auto' && historyInvalidation !== 'manual') throw new Error("historyInvalidation must be 'auto' or 'manual'.");
  if (value.memoryBudget !== undefined && (!Number.isSafeInteger(value.memoryBudget) || value.memoryBudget < 0)) throw new RangeError('memoryBudget must be a non-negative safe integer.');
  const stabilizationRadius = integer(loose.stabilizationRadius ?? derived?.stabilizationRadius ?? 0, 'stabilizationRadius', 0, 32);
  if (stabilizationRadius && (mode !== 'offline' || spatial?.type !== 'oidn' || !postRadius || historyInvalidation !== 'auto')) {
    throw new Error(loose.stabilizationRadius === undefined
      ? `strength ${strength} requires the OIDN denoiser and automatic history invalidation; use 0.5 or less otherwise.`
      : 'stabilizationRadius requires offline OIDN with positive postRadius and automatic history invalidation.');
  }
  const highFrequencyRetention = stabilizationRadius && (retention === 'fixed' || strength === 1) ? retention : undefined;
  return Object.freeze({mode, ...(highFrequencyRetention ? {highFrequencyRetention} : {}),
    ...(stabilizationRadius ? {stabilizationRadius} : {}), historyRadius: Object.freeze(historyRadius), postRadius, stabilizeSparkle,
    denoiser: spatial, ...(taa ? {taa: true as const} : {}), accumulateGuides, reflectionMotion, ...(reflectionMotionAuto ? {reflectionMotionAuto: true as const} : {}),
    ...(mode === 'offline' ? {strength: strength ?? DEFAULT_TEMPORAL_STRENGTH} : {}), historyInvalidation, memoryBudget: value.memoryBudget});
}
