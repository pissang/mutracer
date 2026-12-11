import type {InteractiveWindowOptions} from '../renderer/temporalWindowShader.js';
import {usesInteractiveAlbedoHistory} from './memoryPlan.js';
import type {NormalizedTemporalOptions} from './options.js';

/** History weights of the albedo guide the atrous filter demodulates by when the caller sets none. */
const ATROUS_GUIDE_HISTORY = Object.freeze({stationary: 16, moving: 4});

/** Window switches resolved once from the normalized options and the viewer's tuning. */
export interface ResolvedInteractiveWindow {
  /** Accumulates the albedo history next to the radiance history. */
  readonly albedoHistory: boolean;
  /** Albedo history weights; set only with `albedoHistory`. */
  readonly guideHistory?: Readonly<{stationary: number; moving: number}>;
  /** Accumulates the luminance moments the atrous filter reads. */
  readonly moments: boolean;
  /** Accumulates the separate first-surface specular history. */
  readonly specular: boolean;
  /** Reprojects to the preview TAA's jittered sample grid. */
  readonly jittered: boolean;
  /** Emission edits invalidate history: always offline, and with moving interactive history. */
  readonly trackEmission: boolean;
  /** Window shader options; budget downgrades change only the radii, never these. */
  readonly shader?: Readonly<InteractiveWindowOptions>;
}

export function resolveInteractiveWindow(normalized: NormalizedTemporalOptions,
  windowOptions?: InteractiveWindowOptions): ResolvedInteractiveWindow {
  const denoiser = normalized.denoiser;
  // The atrous filter demodulates by the albedo history and needs the luminance moments.
  const requested = denoiser?.type === 'atrous' ? {...windowOptions,
    _guideHistory: windowOptions?._guideHistory ?? ATROUS_GUIDE_HISTORY, _moments: true,
    _specular: denoiser.specular !== false, _jittered: normalized.taa} : windowOptions;
  // A budget downgrade keeps a positive history radius, so the albedo decision holds for every plan.
  const albedoHistory = usesInteractiveAlbedoHistory({...normalized, _accumulateInteractiveAlbedo: !!requested?._guideHistory});
  const shader = albedoHistory ? requested : requested && {...requested, _guideHistory: undefined};
  const guideHistory = albedoHistory ? requested?._guideHistory : undefined;
  const moments = !!shader?._moments;
  return Object.freeze({
    albedoHistory,
    ...(guideHistory ? {guideHistory: Object.freeze({...guideHistory})} : {}),
    moments,
    specular: moments && !!shader?._specular,
    jittered: !!shader?._jittered,
    trackEmission: normalized.mode === 'offline' || !!windowOptions?._movingHistoryWeight,
    ...(shader ? {shader: Object.freeze(shader)} : {}),
  });
}
