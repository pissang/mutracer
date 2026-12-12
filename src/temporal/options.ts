import type {CustomDenoiserOptions, OIDNDenoiserOptions} from '../Render.js';
import {INTERACTIVE_HISTORY_WEIGHT} from './interactiveHistory.js';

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
  /** Stabilisation radius, from 0 through 3. Default `3` offline or `0` interactive. */
  postRadius?: number;
  /** Apply the glint-preserving impulse filter; requires postRadius greater than zero. Default `true` offline or `false` interactive. */
  stabilizeSparkle?: boolean;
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
   * Neighboring frames per direction, from 0 through 32, or an adaptive `{min, max}`.
   * Default `{min: 8, max: 16}`.
   */
  historyRadius?: TemporalHistoryRadius;
  /** Spatial denoiser applied once to the accumulated image. Default OIDN `cleanAuxLarge`. */
  denoiser?: Exclude<TemporalSpatialDenoiser, AtrousDenoiserOptions>;
  /** Accumulate albedo and normal for OIDN when the history radius is positive. Default `false`. */
  accumulateGuides?: boolean;
  /**
   * Follow apparent reflection motion in the WebGPU window. Curvature
   * correction is available in perspective views. Changing reflections and
   * uncertain motion can leave more noise. Default `false`.
   */
  reflectionMotion?: boolean;
  /**
   * Extra frames per side for static surfaces and gradual lighting, integer 0–32.
   * Requires offline OIDN, automatic history invalidation and positive postRadius.
   * Adds latency and GPU memory. Default 0 (disabled).
   */
  stabilizationRadius?: number;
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
  /** Spatial denoiser applied once to the accumulated image. Default OIDN `small`. */
  denoiser?: TemporalSpatialDenoiser;
  /** Jitter and antialias the à-trous result. Requires the à-trous denoiser. WebGPU only. Default `false`. */
  taa?: boolean;
}

export type TemporalDenoiserOptions = OfflineTemporalDenoiserOptions | InteractiveTemporalDenoiserOptions;

export interface NormalizedTemporalOptions {
  readonly mode: TemporalMode;
  readonly historyRadius: Readonly<{min: number; max: number}>;
  readonly taa?: true;
  readonly postRadius: number;
  readonly stabilizeSparkle: boolean;
  readonly denoiser: TemporalSpatialDenoiser;
  readonly accumulateGuides: boolean;
  readonly reflectionMotion: boolean;
  readonly stabilizationRadius?: number;
  readonly historyInvalidation: 'auto' | 'manual';
  readonly memoryBudget?: number;
}

function integer(value: number, name: string, min: number, max: number) {
  if (!Number.isInteger(value) || value < min || value > max) throw new RangeError(`${name} must be an integer from ${min} through ${max}.`);
  return value;
}

const OFFLINE_DEFAULTS = Object.freeze({historyRadius: Object.freeze({min: 8, max: 16}), postRadius: 3, stabilizeSparkle: true,
  denoiser: Object.freeze({type: 'oidn' as const, model: 'cleanAuxLarge' as const})});
/** Tuned for the zero-latency preview: a short history, the small OIDN network and no post stabilization. */
const INTERACTIVE_DEFAULTS = Object.freeze({historyRadius: INTERACTIVE_HISTORY_WEIGHT, postRadius: 0, stabilizeSparkle: false,
  denoiser: Object.freeze({type: 'oidn' as const, model: 'small' as const})});

export function normalizeTemporalOptions(value: TemporalDenoiserOptions = {}): NormalizedTemporalOptions {
  if (!value || typeof value !== 'object') throw new TypeError('Temporal denoiser options must be an object.');
  const known = new Set(['mode', 'historyRadius', 'taa', 'stabilizationRadius', 'postRadius', 'stabilizeSparkle', 'denoiser', 'accumulateGuides', 'reflectionMotion', 'historyInvalidation', 'memoryBudget']);
  for (const key of Object.keys(value)) if (!known.has(key)) throw new Error(`Unknown temporal denoiser option ${key}.`);
  const mode = value.mode ?? 'offline';
  if (mode !== 'offline' && mode !== 'interactive') throw new Error("mode must be 'offline' or 'interactive'.");
  const defaults = mode === 'offline' ? OFFLINE_DEFAULTS : INTERACTIVE_DEFAULTS;
  const requested = value.historyRadius ?? defaults.historyRadius;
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
  const postRadius = integer(value.postRadius ?? defaults.postRadius, 'postRadius', 0, 3);
  const stabilizeSparkle = value.stabilizeSparkle ?? defaults.stabilizeSparkle;
  if (typeof stabilizeSparkle !== 'boolean') throw new TypeError('stabilizeSparkle must be a boolean.');
  if (stabilizeSparkle && postRadius === 0) throw new Error('stabilizeSparkle requires postRadius greater than zero.');
  const denoiser = value.denoiser === undefined ? defaults.denoiser : value.denoiser;
  if (denoiser && (denoiser as {type: string}).type === 'jnlm') throw new Error('JNLM cannot denoise a temporal window.');
  if (denoiser && 'schedule' in denoiser) throw new Error('Temporal spatial denoiser schedule is fixed.');
  const spatial = denoiser?.type === 'atrous' ? normalizeAtrous(denoiser, mode, historyRadius.max) : denoiser && Object.freeze({...denoiser});
  // Mode-specific options, read for JavaScript callers that pass them in the other mode.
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
  const reflectionMotion = offlineOnly('reflectionMotion', loose.reflectionMotion);
  const historyInvalidation = value.historyInvalidation ?? 'auto';
  if (historyInvalidation !== 'auto' && historyInvalidation !== 'manual') throw new Error("historyInvalidation must be 'auto' or 'manual'.");
  if (value.memoryBudget !== undefined && (!Number.isSafeInteger(value.memoryBudget) || value.memoryBudget < 0)) throw new RangeError('memoryBudget must be a non-negative safe integer.');
  const stabilizationRadius = integer(loose.stabilizationRadius ?? 0, 'stabilizationRadius', 0, 32);
  if (stabilizationRadius && (mode !== 'offline' || spatial?.type !== 'oidn' || !postRadius || historyInvalidation !== 'auto')) {
    throw new Error('stabilizationRadius requires offline OIDN with positive postRadius and automatic history invalidation.');
  }
  return Object.freeze({mode, ...(stabilizationRadius ? {stabilizationRadius} : {}), historyRadius: Object.freeze(historyRadius), postRadius, stabilizeSparkle,
    denoiser: spatial, ...(taa ? {taa: true as const} : {}), accumulateGuides, reflectionMotion, historyInvalidation, memoryBudget: value.memoryBudget});
}
