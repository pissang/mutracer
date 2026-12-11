import type {ColorRGB} from '../types.js';
import type {TemporalMode} from './options.js';
import {hasEmissionStep} from './emission.js';
import {hasTemporalFrameGap} from './schedule.js';

type Emissions = ReadonlyMap<number, ColorRGB>;

/** Metadata of one captured frame that decides whether it continues the previous frame's history. */
export interface TemporalFrameMetadata {
  readonly frameSequence: number;
  /** Compared by identity. */
  readonly scene: unknown;
  /** Compared by identity. */
  readonly cameraSource: unknown;
  readonly sceneRevision: number;
  readonly lightingRevision: number;
  readonly sampleSequenceOffset: number | undefined;
  readonly jittered: boolean;
  /** Emission per mesh; present only while emission edits are tracked. */
  readonly emissions?: Emissions;
}

/** What the next frame compares against; undefined before the first frame of a shot. */
export interface PreviousTemporalFrame {
  readonly frameSequence: number;
  readonly scene: unknown;
  readonly cameraSource: unknown;
  readonly sceneRevision: number;
  readonly sampleSequenceOffset: number | undefined;
  readonly jittered: boolean;
  /** The lighting revision stored with the frame: offline it counts emission steps, manual invalidation stores 0. */
  readonly lightingRevision: number;
  readonly emissions?: Emissions;
  /** Offline emission steps so far in the shot. */
  readonly emissionRevision: number;
}

export interface TemporalInvalidationConfig {
  readonly mode: TemporalMode;
  readonly historyInvalidation: 'auto' | 'manual';
  /** Preview TAA cuts history when the sample jitter turns on or off. */
  readonly taa?: boolean;
}

export interface TemporalInvalidation {
  /** The frame starts a new history epoch. */
  readonly cut: boolean;
  /** The frame repeats the previous sample sequence offset, so its noise correlates. */
  readonly repeatedOffset: boolean;
  readonly next: PreviousTemporalFrame;
}

/** True when the frame directly follows the previous one in the same scene, revision and camera. */
export function continuesTemporalFrame(previous: PreviousTemporalFrame | undefined, current: TemporalFrameMetadata) {
  return previous !== undefined && previous.frameSequence === current.frameSequence - 1 &&
    previous.sceneRevision === current.sceneRevision && previous.scene === current.scene &&
    previous.cameraSource === current.cameraSource;
}

/**
 * Decides whether a captured frame cuts history. Manual invalidation responds only to frame gaps and the
 * preview TAA jitter switch; `TemporalDenoiser.cut()` covers the rest.
 */
export function invalidateTemporalHistory(previous: PreviousTemporalFrame | undefined, current: TemporalFrameMetadata,
  config: TemporalInvalidationConfig): TemporalInvalidation {
  const auto = config.historyInvalidation === 'auto';
  const offline = config.mode === 'offline';
  const emissionStep = !!current.emissions && !!previous?.emissions && hasEmissionStep(previous.emissions, current.emissions);
  const emissionRevision = (previous?.emissionRevision ?? 0) + (offline && emissionStep ? 1 : 0);
  const cut = !!previous && (
    (!!config.taa && previous.jittered !== current.jittered) ||
    hasTemporalFrameGap(previous.frameSequence, current.frameSequence) ||
    (auto && (current.scene !== previous.scene || current.sceneRevision !== previous.sceneRevision ||
      current.cameraSource !== previous.cameraSource ||
      (!offline && (previous.lightingRevision !== current.lightingRevision || emissionStep)))));
  return {
    cut,
    repeatedOffset: previous?.sampleSequenceOffset === current.sampleSequenceOffset,
    next: {
      frameSequence: current.frameSequence, scene: current.scene, cameraSource: current.cameraSource,
      sceneRevision: current.sceneRevision, sampleSequenceOffset: current.sampleSequenceOffset, jittered: current.jittered,
      lightingRevision: auto ? current.lightingRevision + emissionRevision : 0,
      emissions: current.emissions ?? previous?.emissions, emissionRevision,
    },
  };
}
