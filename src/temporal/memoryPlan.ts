import {vectorBlurBytes} from '../renderer/vectorBlur.js';
import {motionCoverageBytes} from '../renderer/temporalComposeShader.js';
import {idPlanes, endpointPlanes, wideKeyBytes, type KeyLayout} from '../renderer/temporalIdentity.js';
import {adaptiveParamsBytes, adaptivePlanes, stabilityBytes, stabilitySlots, tapBytes} from './stability.js';
import {type NormalizedTemporalOptions} from './options.js';
import {reflectionEndpointShrinkSamples, reflectionEndpointSlotBytes} from '../renderer/temporalReflectionLayout.js';
import {temporalOverflowBuckets, temporalOverflowEntryBytes, temporalGuideBytes, temporalMaterialBytes, temporalMotionBytes} from '../renderer/temporalKernels.js';
import {effectiveStrength} from './strength.js';

export function isOutOfMemory(error: unknown): boolean {
  if (typeof GPUOutOfMemoryError !== 'undefined' && error instanceof GPUOutOfMemoryError) return true;
  return typeof error === 'object' && error !== null &&
    ('name' in error && (error as {name?: string}).name === 'GPUOutOfMemoryError' ||
      'message' in error && /out of memory/i.test(String((error as {message?: unknown}).message)));
}

export interface TemporalMemoryPlan {
  readonly historyRadius: Readonly<{min: number; max: number}>;
  readonly postRadius: number;
  readonly bytes: number;
  /** Effective additional frames per side. Absent when stabilization is disabled. */
  readonly stabilizationRadius?: number;
  /** Whether the window follows reflection motion. */
  readonly reflectionMotion: boolean;
  /** Requested strength if all its windows fit. A shorter or unavailable
   * window can lower this value even when the main history stays full. */
  readonly strength?: number;
}

export interface TemporalMemoryLimits {
  readonly maxTextureDimension2D: number;
  readonly maxTextureArrayLayers: number;
  readonly maxBufferSize: number;
  readonly maxStorageBufferBindingSize: number;
}

export interface TemporalMemoryOptions extends NormalizedTemporalOptions {
  // TemporalSequence releases its borrowed result before advancing, unlike
  // the internal push/drain queue. Cuts do not restart the input counter.
  /** @internal */ readonly _sequence?: {frameCount?: number; compact: KeyLayout};
  /** @internal */ readonly _meshCount?: number;
}

export const TEMPORAL_MAX_FINISHED = 4;
const ceilDiv = (value: number, divisor: number) => Math.ceil(value / divisor);

export function postHistorySlots(options: TemporalMemoryOptions) {
  if (!options.postRadius) return 0;
  return Math.min(options._sequence?.frameCount ?? Infinity, 2 * options.postRadius + 1);
}

export function temporalHistorySlots(options: TemporalMemoryOptions) {
  const history = options.historyRadius.max, post = options.postRadius;
  // At an offline push, the window center is R frames old. Its earliest
  // post dependency is another 2P frames back (output lag plus past tap).
  // Vector blur reads the center motion layer at publication, after stabilization.
  const delay = options.blurHalfFrames ? history + post + (options.stabilizationRadius ?? 0) : 0;
  return Math.min(options._sequence?.frameCount ?? Infinity, Math.max(2 * history, history + 2 * post, delay) + 1);
}

// Only evaluated for the center frame, never for a neighbor or post tap.
export function temporalMaterialSlots(options: TemporalMemoryOptions) {
  return options._sequence ? Math.min(options._sequence.frameCount ?? Infinity, options.historyRadius.max + 1)
    : temporalHistorySlots(options);
}

export function usesTemporalGuideWindow(options: NormalizedTemporalOptions) {
  return options.accumulateGuides &&
    options.spatial?.type === 'oidn' && options.historyRadius.max > 0;
}

export function usesReflectionEndpointEligibility(options: NormalizedTemporalOptions, samples: number) {
  return options.reflectionMotion && samples > reflectionEndpointShrinkSamples;
}

/**
 * Offline frames pack their presentation inputs from the guide ring again at
 * output instead of retaining full-precision copies, so the ring covers the
 * frames waiting for post and stabilization. Windowed and custom guides keep
 * the copies.
 */
export function repacksPresentationInputs(options: NormalizedTemporalOptions) {
  return !usesTemporalGuideWindow(options) && options.spatial?.type !== 'custom';
}

export function temporalGuideSlots(options: TemporalMemoryOptions) {
  // The guide window addresses both textures with the same frame slot.
  if (usesTemporalGuideWindow(options)) return temporalHistorySlots(options);
  const wait = repacksPresentationInputs(options) ? options.postRadius + (options.stabilizationRadius ?? 0) : 0;
  return Math.min(options._sequence?.frameCount ?? Infinity, options.historyRadius.max + 1 + wait);
}

/** Budget for history, scratch and pending outputs. Includes bounded queues and transients. */
export function estimateTemporalMemory(width: number, height: number, options: TemporalMemoryOptions, materialCount=0, samples=0) {
  const pixels = width * height;
  const historySlots = temporalHistorySlots(options);
  const guideSlots = temporalGuideSlots(options);
  const postSlots = postHistorySlots(options);
  const sequence = options._sequence;
  const idBytes = sequence?.compact.ids ? idPlanes * 4 : wideKeyBytes;
  const endpointBytes = sequence?.compact.endpoints ? endpointPlanes * 4 : wideKeyBytes;
  const history = historySlots * (pixels * (16 + idBytes + temporalMotionBytes) + 80 + temporalOverflowBuckets * temporalOverflowEntryBytes) +
    pixels * (guideSlots * temporalGuideBytes + temporalMaterialSlots(options) * temporalMaterialBytes) + 32;
  const window = pixels * (usesTemporalGuideWindow(options) ? 64 : 32) + 112;
  const pyramidBytes = scales.reduce((sum, scale) => sum + ceilDiv(width, scale) * ceilDiv(height, scale) * 8, 0);
  const grids = gridScratchBytes(width, height);
  // The public sequence lends the window planes to post once spatial filtering finishes.
  const borrowed = sequence ? 16 * (options.reflectionMotion ? 3 : 2) : 0;
  const post = postSlots ? postSlots * (pixels * 16 + pyramidBytes) + pixels * (76 - borrowed) + grids + 120 : 0;
  const coverage = motionCoverageBytes(pixels);
  const composition = coverage + 16 + (options.stabilizeSparkle && options.postRadius > 0 ? 32 : 0);
  // A finished frame keeps its output and accumulated HDR, and either its packed presentation inputs or
  // a guide layer to pack them again into one shared set at presentation.
  const repack = repacksPresentationInputs(options);
  const copyGuide = !sequence || options.highFrequencyRetention === 'adaptive';
  const finishedBytes = repack ? 32 + (copyGuide ? temporalGuideBytes : 0) : 80;
  const queuedFrames = pixels * ((sequence ? 1 : TEMPORAL_MAX_FINISHED) * finishedBytes + (repack ? 48 : 0));
  const pending = Math.min((sequence?.frameCount ?? Infinity) - 1, options.postRadius + (options.stabilizationRadius ?? 0));
  // A waiting frame keeps its accumulated HDR and, without repacking, its packed presentation inputs.
  const pendingBytes = repack ? 16 : 64;
  const pendingAndTransient = pixels * ((sequence ? pending : options.postRadius) * pendingBytes + 32);
  const customAovs = options.spatial?.type === 'custom' ? guideSlots * ((options.spatial.aovs?.length ?? 0) + 2) * pixels * 16 : 0;
  const materialRevisionTable = Math.max(8, materialCount * 8);
  const changedMaterialIds = options.postRadius > 0 ? postSlots * Math.max(8, (materialCount + 1) * 4) : 0;
  // Two history textures, one window sum, the extended center AOV and the beauty sum.
  const reflection = options.reflectionMotion ? pixels * ((8 + endpointBytes) * historySlots + 64) : 0;
  const endpoints = usesReflectionEndpointEligibility(options, samples) ? reflectionEndpointSlotBytes(pixels) * historySlots : 0;
  const stability = options.stabilizationRadius ? stabilityBytes(pixels, options.stabilizationRadius,
    options._meshCount ?? 0, sequence ? 0 : pendingBytes, sequence?.frameCount,
    !!sequence && options.highFrequencyRetention !== 'adaptive') : 0;
  // Persistent F2 guides plus one extra retained finished frame.
  const adaptive = options.highFrequencyRetention === 'adaptive' && stability
    ? adaptiveParamsBytes + pixels * (adaptivePlanes.length * 16 + finishedBytes) : 0;
  const blur = options.blurHalfFrames ? vectorBlurBytes(pixels) : 0;
  return blur + adaptive + stability + history + window + reflection + endpoints + post + composition + queuedFrames + pendingAndTransient + customAovs + materialRevisionTable + changedMaterialIds;
}

const scales = [2, 4, 8] as const;
function gridScratchBytes(width: number, height: number) {
  const grids = [...scales, ...scales, scales[0], scales[0]];
  return grids.reduce((sum, scale) => sum + ceilDiv(width, scale * 3) * ceilDiv(height, scale * 3) * 8, 0);
}

function layerLimits(width: number, height: number, options: TemporalMemoryOptions, limits: TemporalMemoryLimits, materialCount: number, samples: number) {
  if (width > limits.maxTextureDimension2D || height > limits.maxTextureDimension2D) return false;
  const history = temporalHistorySlots(options);
  const post = postHistorySlots(options);
  const compact = options._sequence?.compact;
  if (compact?.ids && history * idPlanes > limits.maxTextureArrayLayers ||
      options.reflectionMotion && compact?.endpoints && history * endpointPlanes > limits.maxTextureArrayLayers) return false;
  if (history > limits.maxTextureArrayLayers || temporalGuideSlots(options) > limits.maxTextureArrayLayers ||
    post > limits.maxTextureArrayLayers) return false;

  const pixels = width * height, image = pixels * 16;
  const overflow = history * temporalOverflowBuckets * temporalOverflowEntryBytes;
  const grids = [...scales, ...scales, scales[0], scales[0]].map(scale =>
    ceilDiv(width, scale * 3) * ceilDiv(height, scale * 3) * 8);
  const revisionTable = Math.max(8, materialCount * 8);
  const changedMaterialIds = options.postRadius > 0 ? post * Math.max(8, (materialCount + 1) * 4) : 0;
  const slots = options.stabilizationRadius ? stabilitySlots(options.stabilizationRadius, options._sequence?.frameCount) : 0;
  if (slots > limits.maxTextureArrayLayers) return false;
  const buffers = [slots ? stabilitySlots(options.stabilizationRadius!) * tapBytes : 0, slots ? Math.max(1, options._meshCount ?? 0) * 8 : 0, image, overflow, history * 80, image / 4, motionCoverageBytes(pixels), revisionTable, changedMaterialIds,
    ...(post ? grids : []), ...(options.reflectionMotion ? [pixels * 96] : []),
    ...(usesReflectionEndpointEligibility(options, samples) ? [reflectionEndpointSlotBytes(pixels) * history] : [])];
  return buffers.every(size => Number.isSafeInteger(size) &&
    size <= Math.min(limits.maxBufferSize, limits.maxStorageBufferBindingSize));
}

function candidates(options: TemporalMemoryOptions): TemporalMemoryOptions[] {
  const seen = new Set<string>(), result: TemporalMemoryOptions[] = [];
  let {stabilizationRadius, reflectionMotion} = options;
  const add = (historyRadius: Readonly<{min: number; max: number}>, postRadius: number) => {
    const key = `${historyRadius.min}:${historyRadius.max}:${postRadius}:${stabilizationRadius}:${reflectionMotion}`;
    if (seen.has(key)) return;
    seen.add(key);
    result.push({...options, reflectionMotion, stabilizationRadius, historyRadius: Object.freeze({...historyRadius}), postRadius});
  };
  let radius = options.historyRadius;
  add(radius, options.postRadius);
  while (stabilizationRadius) {
    stabilizationRadius = Math.floor(stabilizationRadius / 2) || undefined;
    add(radius, options.postRadius);
  }
  // Without optical motion the extra window can smear a moving reflection
  // across a stationary surface. Never restore that window on a lower tier.
  if (options.reflectionMotionAuto && reflectionMotion) {
    reflectionMotion = false;
    add(radius, options.postRadius);
  }
  for (const maximum of [8, 4, 2]) {
    if (radius.max <= maximum) continue;
    const min = Math.min(radius.min, maximum);
    radius = {min, max: maximum}; add(radius, options.postRadius);
  }
  for (const postRadius of [2, 1]) if (options.postRadius > postRadius) add(radius, postRadius);
  if (radius.max > 1 || options.postRadius > 0) {
    const minimumHistory = Math.min(1, radius.max);
    add({min: minimumHistory, max: minimumHistory}, 0);
  }
  return result;
}

/** Select the first quality tier that fits the budget and the device's live layer/buffer limits. */
export function planTemporalMemory(width: number, height: number, options: TemporalMemoryOptions, limits: TemporalMemoryLimits, materialCount=0, samples=0): TemporalMemoryPlan {
  if (!Number.isInteger(width) || width < 1 || !Number.isInteger(height) || height < 1) throw new RangeError('Temporal dimensions must be positive integers.');
  const tiers = candidates(options);
  let minimum = Infinity;
  for (const candidate of tiers) {
    const bytes = estimateTemporalMemory(width, height, candidate, materialCount, samples);
    minimum = Math.min(minimum, bytes);
    if (Number.isSafeInteger(bytes) && layerLimits(width, height, candidate, limits, materialCount, samples) && (options.memoryBudget === undefined || bytes <= options.memoryBudget)) {
      return memoryPlan(candidate, bytes);
    }
  }
  if (!Number.isFinite(minimum)) minimum = 0;
  throw new RangeError(`Temporal memory budget or device limits cannot fit the minimum plan (${minimum} bytes).`);
}

export function nextTemporalMemoryPlan(width: number, height: number, options: TemporalMemoryOptions,
  current: TemporalMemoryPlan, limits: TemporalMemoryLimits, materialCount=0, samples=0): TemporalMemoryPlan | undefined {
  const tiers = candidates(options);
  const index = tiers.findIndex(candidate => candidate.historyRadius.min === current.historyRadius.min &&
    candidate.reflectionMotion === current.reflectionMotion &&
    candidate.stabilizationRadius === current.stabilizationRadius &&
    candidate.historyRadius.max === current.historyRadius.max && candidate.postRadius === current.postRadius);
  if (index < 0) return undefined;
  for (const candidate of tiers.slice(index + 1)) {
    const bytes = estimateTemporalMemory(width, height, candidate, materialCount, samples);
    if (Number.isSafeInteger(bytes) && layerLimits(width, height, candidate, limits, materialCount, samples) && (options.memoryBudget === undefined || bytes <= options.memoryBudget)) {
      return memoryPlan(candidate, bytes);
    }
  }
  return undefined;
}

function radii({historyRadius, postRadius, stabilizationRadius}: NormalizedTemporalOptions) {
  return {historyRadius, postRadius, ...(stabilizationRadius ? {stabilizationRadius} : {})};
}

function memoryPlan(candidate: NormalizedTemporalOptions, bytes: number): TemporalMemoryPlan {
  const windows = radii(candidate);
  return Object.freeze({...windows, bytes, reflectionMotion: candidate.reflectionMotion,
    strength: effectiveStrength(candidate)});
}

export function temporalMemoryTiers(options: NormalizedTemporalOptions) {
  return candidates(options).map(radii);
}
