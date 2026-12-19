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
}

// Display and cut metadata can outlive a GPU history slot. The oldest stability
// tap is one radius behind the delayed output. Always keep the previous frame.
export function frameInfoSlots(options: NormalizedTemporalOptions) {
  return Math.max(2, temporalHistorySlots(options), temporalLatency(options) + (options.stabilizationRadius ?? 0) + 1);
}

export class FrameHistory {
  private readonly slots: (FrameInfo & {frame: number})[] = [];
  constructor(readonly capacity: number) {}

  set(frame: number, info: FrameInfo) {
    this.slots[frame % this.capacity] = {frame, ...info};
  }

  get(frame: number) {
    const info = this.slots[frame % this.capacity];
    if (info?.frame !== frame) throw new Error('Missing temporal frame metadata for frame ' + frame);
    return info;
  }

  readonly epoch = (frame: number) => this.get(frame).epoch;
  readonly lightingRevision = (frame: number) => this.get(frame).lightingRevision;
  get size() { return this.slots.length; }
  clear() { this.slots.length = 0; }
}
