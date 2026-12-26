/** Default offline strength. */
export const DEFAULT_TEMPORAL_STRENGTH = 0.5;
const LOW = {min: 2, max: 5, post: 2} as const;
const MEDIUM = {min: 8, max: 16, post: 3} as const;

// Strength in percent keeps half-frame boundaries such as 0.175 exact.
// The first knot is the upper end of the zero-radius plateau.
const knots = [[15, 0], [20, 1], [35, 2], [DEFAULT_TEMPORAL_STRENGTH * 100, 4], [75, 8], [100, 16]] as const;

export interface StrengthSettings {
  readonly historyRadius: Readonly<{min: number; max: number}>;
  readonly postRadius: number;
  readonly stabilizationRadius: number;
}

function interpolate(value: number, from: 0 | 1) {
  const to = 1 - from;
  if (value <= knots[0][from]) return knots[0][to];
  for (let i = 1; i < knots.length; i++) {
    const a = knots[i - 1], b = knots[i];
    if (value <= b[from]) return a[to] + (b[to] - a[to]) * (value - a[from]) / (b[from] - a[from]);
  }
  return knots[knots.length - 1][to];
}

export function strengthSettings(strength: number): StrengthSettings {
  if (typeof strength !== 'number' || !(strength >= 0 && strength <= 1)) throw new RangeError('strength must be a number from 0 through 1.');
  const t = Math.min(1, strength / DEFAULT_TEMPORAL_STRENGTH);
  const frames = (key: keyof typeof LOW) => Math.round(LOW[key] + (MEDIUM[key] - LOW[key]) * t);
  return Object.freeze({historyRadius: Object.freeze({min: frames('min'), max: frames('max')}),
    postRadius: frames('post'), stabilizationRadius: Math.round(interpolate(strength * 100, 0))});
}

/** Keep the request when its rounded windows fit. Otherwise report the
 * limiting window on the curve. A plan can retain a longer HDR history. */
export function effectiveStrength({historyRadius, postRadius, stabilizationRadius = 0, strength}: {
  historyRadius: Readonly<{min: number; max: number}>; postRadius: number; stabilizationRadius?: number; strength?: number;
}) {
  const fits = (settings: StrengthSettings) => historyRadius.max >= settings.historyRadius.max &&
    historyRadius.min >= settings.historyRadius.min && postRadius >= settings.postRadius;
  if (strength !== undefined) {
    const requested = strengthSettings(strength);
    if (fits(requested) && stabilizationRadius >= requested.stabilizationRadius) return strength;
  }
  const stationary = interpolate(stabilizationRadius, 1) / 100;
  if (fits(strengthSettings(stationary))) return Math.min(strength ?? 1, stationary);
  const history = (historyRadius.max - LOW.max) / (MEDIUM.max - LOW.max);
  const minimum = (historyRadius.min - LOW.min) / (MEDIUM.min - LOW.min);
  const post = postRadius < LOW.post ? 0 : postRadius < MEDIUM.post ? .5 : 1;
  return Math.max(0, Math.min(strength ?? 1, stationary, DEFAULT_TEMPORAL_STRENGTH * Math.min(history, minimum, post)));
}
