import type {InteractiveWindowOptions} from '../renderer/temporalWindowShader.js';

/** Default and maximum interactive history weight: the cap for still and reliably tracked pixels. */
export const INTERACTIVE_HISTORY_WEIGHT = 16;
/** History span for fast motion without reliable correspondence; also the window's base radius. */
export const INTERACTIVE_MOTION_RADIUS = 5;
/** Albedo guide history weight for moving pixels. */
const INTERACTIVE_MOVING_GUIDE_WEIGHT = 4;

/**
 * Window base radius (`p.radiusMax`) for the effective `historyRadius`: it caps fast untrusted motion, bounds the
 * smooth-metal direct taps and normalizes the tap weights.
 */
export function interactiveBaseRadius(historyRadius: number) {
  return Math.min(INTERACTIVE_MOTION_RADIUS, historyRadius);
}

/**
 * Interactive window tuning for the effective `historyRadius`, the maximum history weight: still and trusted
 * moving pixels reach it, with a validated moving neighborhood, filled screen edges, carried mixed history and
 * albedo guide weights bounded by it.
 */
export function interactiveWindowTuning(historyRadius: number): Readonly<InteractiveWindowOptions> {
  return Object.freeze({
    _stationaryHistoryWeight: historyRadius, _movingHistoryWeight: historyRadius,
    _validateMovingHistoryNeighborhood: true, _fillEdges: true, _carryMixedHistory: true,
    _guideHistory: Object.freeze({stationary: Math.min(INTERACTIVE_HISTORY_WEIGHT, historyRadius),
      moving: Math.min(INTERACTIVE_MOVING_GUIDE_WEIGHT, historyRadius)}),
  });
}
