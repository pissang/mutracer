import {DEFAULT_TEMPORAL_STRENGTH, strengthSettings} from '../../src/temporal/strength.ts';

// Windows selected by strength, or the explicit windows of a capture experiment.
export function temporalWindows(temporal = {}) {
  const windows = {...strengthSettings(temporal.strength ?? DEFAULT_TEMPORAL_STRENGTH), ...temporal.experimentalWindows};
  // Auto is conservatively estimated until the first committed scene.
  if (temporal.experimentalWindows?.stabilizationRadius === undefined &&
      (temporal.reflectionMotion === false || temporal.historyInvalidation === 'manual' || !windows.postRadius)) {
    windows.stabilizationRadius = 0;
  }
  const history = windows.historyRadius;
  return {...windows, historyRadius: typeof history === 'number' ? {min: history, max: history} : history};
}
