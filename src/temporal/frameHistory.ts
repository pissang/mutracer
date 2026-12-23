import type {DisplaySettings} from '../Display.js';
import {temporalHistorySlots} from './memoryPlan.js';
import type {NormalizedTemporalOptions} from './options.js';
import {temporalLatency} from './schedule.js';

interface FrameInfo {
  index: number;
  samples: number;
  settings: Required<DisplaySettings>;
  epoch: number;
  lightingRevision: number;
  flatBackground?: boolean;
}

// Display and cut metadata can outlive a GPU history slot. The oldest stability
// tap is one radius behind the delayed output. Always keep the previous frame.
export function frameInfoSlots(options: NormalizedTemporalOptions) {
  return Math.max(2, temporalHistorySlots(options), temporalLatency(options) + (options.stabilizationRadius ?? 0) + 1);
}

// Bound total exposure travel across a display window, including reversals.
// One 8-bit code relative to white is a reuse budget, not a bound after tone mapping.
function displayStep(previous: FrameInfo, current: FrameInfo) {
  const {toneMappingExposure: a, ...left} = previous.settings;
  const {toneMappingExposure: b, ...right} = current.settings;
  if (JSON.stringify(left) !== JSON.stringify(right)) return 1;
  if (a === b) return 0;
  return a > 0 && b > 0 && Number.isFinite(a + b) ? Math.abs(a - b) / Math.max(a, b) : 1;
}

export class FrameHistory {
  private readonly slots: (FrameInfo & {frame: number; postDistance: number})[] = [];
  constructor(readonly capacity: number) {}

  set(frame: number, info: FrameInfo, displaySpace = false) {
    const previous = frame > 0 ? this.get(frame - 1) : undefined;
    const postDistance = previous && previous.epoch === info.epoch
      ? previous.postDistance + (displaySpace ? displayStep(previous, info) : 0) : frame;
    this.slots[frame % this.capacity] = {frame, postDistance, ...info};
  }

  get(frame: number) {
    const info = this.slots[frame % this.capacity];
    if (info?.frame !== frame) throw new Error('Missing temporal frame metadata for frame ' + frame);
    return info;
  }

  readonly epoch = (frame: number) => this.get(frame).epoch;
  canReusePost(i: number, j: number) {
    return Math.abs(this.get(i).postDistance - this.get(j).postDistance) < 1 / 255;
  }
  readonly lightingRevision = (frame: number) => this.get(frame).lightingRevision;
  get size() { return this.slots.length; }
  clear() { this.slots.length = 0; }
}
