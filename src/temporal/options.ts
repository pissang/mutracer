import {validateCustomGuides} from '../renderer/denoisingGuides.browser.js';
import type {CustomDenoiserOptions, OIDNDenoiserOptions} from '../Render.js';
import type {OIDNTemporalModel, CustomTemporalFilter} from './interactiveModel.js';
import {DEFAULT_TEMPORAL_STRENGTH, strengthSettings} from './strength.js';

export type TemporalDenoiserType = 'builtin' | 'oidn' | 'custom';
export type TemporalHistoryRadius = number | Readonly<{min: number; max: number}>;

export type TemporalSpatialDenoiser = Omit<OIDNDenoiserOptions, 'schedule'> |
  Omit<CustomDenoiserOptions, 'schedule'> | null;

/** Options for temporal animation denoising. */
export interface TemporalDenoiserBaseOptions {
  /**
   * Default `'auto'`. Light edits and abrupt mesh emission changes can reduce
   * history locally.
   * `'manual'` uses explicit cuts and frame gaps.
   */
  historyInvalidation?: 'auto' | 'manual';
  /** GPU-byte budget for temporal history and scratch. Default `undefined` (full plan). */
  memoryBudget?: number;
}

/** Symmetric window over earlier and later frames. */
export interface BuiltinTemporalDenoiserOptions extends TemporalDenoiserBaseOptions {
  /** MuTracer's bidirectional temporal window. Default `'builtin'`. */
  type?: 'builtin';
  model?: never;
  denoiser?: never;
  /**
   * How much history to trust, from 0 through 1. Higher values flicker less
   * on still surfaces and under steady lighting, and add latency, GPU memory
   * and possible lag or trails on moving content. Lower values follow motion
   * more closely. Values are rounded to whole frames, so nearby values can
   * give the same result. Default `0.5`.
   */
  strength?: number;
  /** Spatial denoiser applied once to the accumulated image. Default OIDN `cleanAuxLarge`. */
  spatial?: TemporalSpatialDenoiser;
  /**
   * Follow apparent reflection motion in the WebGPU window. Curvature
   * correction is available in perspective views. Changing reflections and
   * uncertain motion can leave more noise. `'auto'` enables it when the scene
   * has a visible smooth reflector and the device supports it, decided at
   * the beginning of a sequence; a memory budget drops it first. `true` fails on devices
   * without enough storage buffers. Default `'auto'`.
   */
  reflectionMotion?: boolean | 'auto';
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

/** Past-only OIDN 3 Temporal reconstruction, with zero future-frame latency. */
export interface OIDNTemporalDenoiserOptions {
  type: 'oidn';
  /** Existing model on the engine's device (MuTracer owns a separate instance), or a loader returning a model owned by MuTracer. Required. */
  model: OIDNTemporalModel | ((device: GPUDevice) => OIDNTemporalModel | Promise<OIDNTemporalModel>);
  /**
   * @deprecated Omit this option for OIDN 3. The default and both values keep
   * history across scene and camera edits. Call reset() before a cut.
   */
  historyInvalidation?: 'auto' | 'manual';
  spatial?: never;
  denoiser?: never;
}

/** Caller-owned GPU filter with independent, past-only temporal history. */
export interface CustomTemporalDenoiserOptions {
  type: 'custom';
  /** Custom filter instance. MuTracer calls reset at history boundaries; the caller owns its resources. Required. */
  denoiser: CustomTemporalFilter;
  /**
   * Default 'auto' resets on scene replacement, mesh membership, visibility, volume,
   * background and light changes, and abrupt mesh emission changes.
   * 'manual' leaves these cuts to reset(). Both modes reset on frame gaps and jitter mode changes.
   */
  historyInvalidation?: 'auto' | 'manual';
  model?: never;
  spatial?: never;
}

export type TemporalDenoiserOptions = BuiltinTemporalDenoiserOptions | OIDNTemporalDenoiserOptions | CustomTemporalDenoiserOptions;
export type RealtimeTemporalDenoiserOptions = OIDNTemporalDenoiserOptions | CustomTemporalDenoiserOptions;

export function normalizeRealtimeOptions(options: RealtimeTemporalDenoiserOptions) {
  const keys = new Set(['type', options.type === 'oidn' ? 'model' : 'denoiser', 'historyInvalidation']);
  for (const key of Object.keys(options)) if (!keys.has(key)) throw new Error(`Unknown ${options.type} temporal denoiser option ${key}.`);
  if (options.type === 'oidn') {
    if (!options.model || (typeof options.model !== 'function' && typeof options.model.createInstance !== 'function')) {
      throw new TypeError('OIDN temporal denoising requires an OIDN 3 Temporal model or loader.');
    }
  } else if (!options.denoiser || typeof options.denoiser.denoise !== 'function' || typeof options.denoiser.reset !== 'function') {
    throw new TypeError('Custom temporal denoising requires a denoiser with denoise() and reset().');
  }
  const historyInvalidation = options.historyInvalidation ?? 'auto';
  if (historyInvalidation !== 'auto' && historyInvalidation !== 'manual') throw new Error("historyInvalidation must be 'auto' or 'manual'.");
  if (options.type === 'oidn') return Object.freeze({type: options.type, model: options.model});
  return Object.freeze({...options, historyInvalidation});
}

export interface NormalizedTemporalOptions {
  readonly highFrequencyRetention?: 'baseline' | 'fixed' | 'adaptive';
  readonly type: 'builtin';
  readonly historyRadius: Readonly<{min: number; max: number}>;
  readonly postRadius: number;
  readonly stabilizeSparkle: boolean;
  readonly spatial: TemporalSpatialDenoiser;
  readonly accumulateGuides: boolean;
  /** Effective value; `reflectionMotionAuto` resolves it when attaching. */
  readonly reflectionMotion: boolean;
  readonly reflectionMotionAuto?: true;
  /** Requested offline strength. */
  readonly strength: number;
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
  spatial: Object.freeze({type: 'oidn' as const, model: 'cleanAuxLarge' as const})});
const OFFLINE_KEYS = new Set(['type', 'spatial', 'historyInvalidation', 'memoryBudget', 'strength', 'reflectionMotion']);
const WINDOW_KEYS = new Set(['highFrequencyRetention', 'historyRadius', 'postRadius', 'stabilizationRadius', 'stabilizeSparkle', 'accumulateGuides']);

/** @internal Resolves public options and test window overrides into one internal form. */
export function normalizeTemporalOptions(options: BuiltinTemporalDenoiserOptions = {}, windows?: TemporalWindowOverrides): NormalizedTemporalOptions {
  if (!options || typeof options !== 'object') throw new TypeError('Temporal denoiser options must be an object.');
  const type = options.type ?? 'builtin';
  if (type !== 'builtin') throw new Error('Expected the builtin temporal denoiser.');
  for (const key of Object.keys(options)) if (!OFFLINE_KEYS.has(key)) throw new Error(`Unknown builtin temporal denoiser option ${key}.`);
  for (const key of Object.keys(windows ?? {})) if (!WINDOW_KEYS.has(key)) throw new Error(`Unknown temporal window ${key}.`);
  const strength = options.strength ?? DEFAULT_TEMPORAL_STRENGTH;
  const derived = strengthSettings(strength);
  const retention = windows?.highFrequencyRetention;
  if (retention !== undefined && retention !== 'baseline' && retention !== 'fixed' && retention !== 'adaptive') {
    throw new Error('Unknown highFrequencyRetention mode.');
  }
  const requested = windows?.historyRadius ?? derived.historyRadius;
  let historyRadius: {min: number; max: number};
  if (typeof requested === 'number') {
    const radius = integer(requested, 'historyRadius', 0, 32);
    historyRadius = {min: radius, max: radius};
  } else {
    const min = integer(requested.min, 'historyRadius.min', 0, 32);
    const max = integer(requested.max, 'historyRadius.max', 0, 32);
    if (min > max) throw new RangeError('historyRadius.min must not exceed historyRadius.max.');
    historyRadius = {min, max};
  }
  const postRadius = integer(windows?.postRadius ?? derived.postRadius, 'postRadius', 0, 3);
  const stabilizeSparkle = windows?.stabilizeSparkle ?? OFFLINE_DEFAULTS.stabilizeSparkle;
  if (typeof stabilizeSparkle !== 'boolean') throw new TypeError('stabilizeSparkle must be a boolean.');
  if (stabilizeSparkle && postRadius === 0) throw new Error('stabilizeSparkle requires postRadius greater than zero.');
  const denoiser = options.spatial === undefined ? OFFLINE_DEFAULTS.spatial : options.spatial;
  if (denoiser && (denoiser as {type: string}).type === 'jnlm') throw new Error('JNLM cannot denoise a temporal window.');
  if (denoiser && denoiser.type !== 'oidn' && denoiser.type !== 'custom') {
    throw new Error('Temporal spatial denoising requires an OIDN or custom denoiser.');
  }
  if (denoiser && 'schedule' in denoiser) throw new Error('Temporal spatial denoiser schedule is fixed.');
  if (denoiser?.type === 'custom') validateCustomGuides(denoiser);
  const spatial = denoiser && Object.freeze({...denoiser});
  const accumulateGuides = windows?.accumulateGuides === undefined ? false : windows.accumulateGuides;
  if (typeof accumulateGuides !== 'boolean') throw new TypeError('accumulateGuides must be a boolean.');
  // 'auto' resolves when attaching.
  const requestedReflection = options.reflectionMotion === undefined ? 'auto' : options.reflectionMotion;
  if (requestedReflection !== 'auto' && typeof requestedReflection !== 'boolean') throw new TypeError('reflectionMotion must be a boolean.');
  const reflectionMotionAuto = requestedReflection === 'auto';
  const reflectionMotion = requestedReflection === true;
  const historyInvalidation = options.historyInvalidation ?? 'auto';
  if (historyInvalidation !== 'auto' && historyInvalidation !== 'manual') throw new Error("historyInvalidation must be 'auto' or 'manual'.");
  if (options.memoryBudget !== undefined && (!Number.isSafeInteger(options.memoryBudget) || options.memoryBudget < 0)) throw new RangeError('memoryBudget must be a non-negative safe integer.');
  const stabilizationRadius = integer(windows?.stabilizationRadius ?? derived.stabilizationRadius ?? 0, 'stabilizationRadius', 0, 32);
  if (stabilizationRadius && (spatial?.type !== 'oidn' || !postRadius || historyInvalidation !== 'auto')) {
    throw new Error(windows?.stabilizationRadius === undefined
      ? `strength ${strength} requires the OIDN denoiser and automatic history invalidation; use 0.5 or less otherwise.`
      : 'stabilizationRadius requires offline OIDN with positive postRadius and automatic history invalidation.');
  }
  const highFrequencyRetention = stabilizationRadius && (retention === 'fixed' || strength === 1) ? retention : undefined;
  return Object.freeze({type, ...(highFrequencyRetention ? {highFrequencyRetention} : {}),
    ...(stabilizationRadius ? {stabilizationRadius} : {}), historyRadius: Object.freeze(historyRadius), postRadius, stabilizeSparkle,
    spatial, accumulateGuides, reflectionMotion, ...(reflectionMotionAuto ? {reflectionMotionAuto: true as const} : {}),
    strength, historyInvalidation, memoryBudget: options.memoryBudget});
}
