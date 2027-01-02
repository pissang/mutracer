import {nextPreviewScale} from './util.js';

const RECOVERY_FRAMES = 4;
const WINDOW = 5;

/** Feedback for scale-based previews. Only compare frames taken at the same raster and budget. */
export class PreviewScaleHistory {
  private times: number[] = [];
  private target = 0;
  private scale = 0;
  private width = 0;
  private height = 0;

  reset() {
    this.times.length = 0;
  }

  record(elapsed: number, scale: number, max: number, {targetFrameMs: target, minScale: min}: {targetFrameMs: number; minScale: number},
      {width, height}: {width: number; height: number}) {
    if (scale !== this.scale || target !== this.target || width !== this.width || height !== this.height) {
      this.reset();
      this.target = target;
      this.scale = scale;
      this.width = width;
      this.height = height;
    }
    // A cold preview may be much too expensive. Once settled, a single slow
    // display or filter completion should not resize it and restart sampling.
    this.times.push(elapsed);
    if (this.times.length > WINDOW) this.times.shift();
    const ordered = [...this.times].sort((a, b) => a - b);
    const median = ordered[Math.floor(ordered.length / 2)];
    const next = nextPreviewScale(scale, median, target, max, scale, min);
    if (next === scale || (next > scale && ordered.length < RECOVERY_FRAMES)) return scale;
    this.reset();
    return Math.min(next, scale * 1.25);
  }
}
