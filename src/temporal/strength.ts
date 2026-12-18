// Maps the public offline `strength` to the current window settings. The curve
// is private: a release may change it as long as a larger value never reuses
// less history.
//
// 0 to 0.5 grows the HDR history window from {2, 5} to today's {8, 16} and the
// post window from 2 to 3 frames. 0.5 to 1 adds the stationary window, from 0
// to 16 extra frames per side. Rounding to whole frames quantizes the value.

/** Default offline strength, today's settings. */
export const DEFAULT_TEMPORAL_STRENGTH = 0.5;
const LOW = {min: 2, max: 5, post: 2} as const;
const MEDIUM = {min: 8, max: 16, post: 3} as const;
const MAX_STABILIZATION = 16;

export interface StrengthSettings {
  readonly historyRadius: Readonly<{min: number; max: number}>;
  readonly postRadius: number;
  readonly stabilizationRadius: number;
}

const lerp = (from: number, to: number, t: number) => Math.round(from + (to - from) * t);

export function strengthSettings(strength: number): StrengthSettings {
  if (typeof strength !== 'number' || !(strength >= 0 && strength <= 1)) throw new RangeError('strength must be a number from 0 through 1.');
  if (strength <= DEFAULT_TEMPORAL_STRENGTH) {
    const t = strength / DEFAULT_TEMPORAL_STRENGTH;
    return Object.freeze({historyRadius: Object.freeze({min: lerp(LOW.min, MEDIUM.min, t), max: lerp(LOW.max, MEDIUM.max, t)}),
      postRadius: lerp(LOW.post, MEDIUM.post, t), stabilizationRadius: 0});
  }
  const t = (strength - DEFAULT_TEMPORAL_STRENGTH) / (1 - DEFAULT_TEMPORAL_STRENGTH);
  return Object.freeze({historyRadius: Object.freeze({min: MEDIUM.min, max: MEDIUM.max}), postRadius: MEDIUM.post,
    stabilizationRadius: lerp(0, MAX_STABILIZATION, t)});
}

/**
 * The strength whose settings reuse no more history than an effective plan,
 * for reporting. Plans off the curve, such as a capped history window, map to
 * the strength of their longest window.
 */
export function effectiveStrength({historyRadius, postRadius, stabilizationRadius = 0}: {
  historyRadius: Readonly<{min: number; max: number}>; postRadius: number; stabilizationRadius?: number;
}) {
  if (stabilizationRadius > 0 && historyRadius.max >= MEDIUM.max && postRadius >= MEDIUM.post) {
    return DEFAULT_TEMPORAL_STRENGTH + (1 - DEFAULT_TEMPORAL_STRENGTH) * Math.min(1, stabilizationRadius / MAX_STABILIZATION);
  }
  const t = Math.max(0, Math.min(1, (historyRadius.max - LOW.max) / (MEDIUM.max - LOW.max)));
  return DEFAULT_TEMPORAL_STRENGTH * t;
}
