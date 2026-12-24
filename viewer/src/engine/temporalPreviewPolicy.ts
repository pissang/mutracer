import {oidn3Resolution, pixels, sameExtent, traceCeiling, type Extent, type PreviewResolution} from './oidn3Resolution';
import type {GpuFrameTiming} from './frameGpuTimer';

export const PREVIEW_TARGET_FRAME_MS = 1000 / 15;
export const PREVIEW_MIN_SCALE = .125;

const RESOLUTION_TIERS = [1, .85, .7, .6, .5, .42, .35, .28, .22, .18, PREVIEW_MIN_SCALE];
const OVER_BUDGET_MS = PREVIEW_TARGET_FRAME_MS;
const FIT_MS = PREVIEW_TARGET_FRAME_MS * .93;
const UPSHIFT_MS = PREVIEW_TARGET_FRAME_MS * .85;
const DOWNSHIFT_STREAK = 3;
const FAST_DOWNSHIFT_STREAK = 2;
const UPSHIFT_STREAK = 18;
const UNFIT_WORK_FACTOR = .7;
const FRAME_COST_PER_SAMPLE = 1.2;

interface Cost {
  trace: number;
  reconstruction: number;
  fixed: number;
}

/** A larger reconstructed image and more rays both contribute to image quality. */
function quality(resolution: PreviewResolution) {
  return Math.log(pixels(resolution.input)) * .65 + Math.log(pixels(resolution.output));
}

function sameResolution(a: PreviewResolution, b: PreviewResolution) {
  return sameExtent(a.input, b.input) && sameExtent(a.output, b.output);
}

export class TemporalPreviewResolution {
  private viewport?: Extent;
  private candidates: PreviewResolution[] = [];
  private current?: PreviewResolution;
  private moving = false;
  private slow = 0;
  private heavy = 0;
  private fast = 0;
  private measured = false;
  private estimated = false;
  private cost?: Cost;
  private lastMeasured?: PreviewResolution;

  get resolution() { return this.current; }

  setViewport(viewport: Extent) {
    if (this.viewport && sameExtent(viewport, this.viewport)) return;
    this.viewport = {width: viewport.width, height: viewport.height};
    this.candidates = [];
    const ceiling = traceCeiling(viewport);
    const traces = [ceiling, ...RESOLUTION_TIERS.filter(scale => scale < ceiling)];
    for (const trace of traces) {
      if (!trace) continue;
      for (const output of RESOLUTION_TIERS) {
        const pair = oidn3Resolution(viewport, trace, output);
        if (pair && !this.candidates.some(other => sameResolution(other, pair))) this.candidates.push(pair);
      }
    }
    this.candidates.sort((a, b) => quality(b) - quality(a));
    // Start with a moderate trace size and the largest supported reconstruction.
    this.current = this.candidates.find(pair => pair.scale <= .5) ?? this.candidates[0];
    this.clearStreaks();
    this.cost = undefined;
    this.lastMeasured = undefined;
    this.measured = this.estimated = false;
  }

  /** A final sample gives an initial estimate of tracing cost, before temporal timing is available. */
  estimate(fullScaleSampleMs: number | undefined) {
    if (this.measured || this.estimated || !fullScaleSampleMs || !(fullScaleSampleMs > 0) || !this.viewport) return;
    const traceBudget = PREVIEW_TARGET_FRAME_MS * .5;
    const fullScaleMs = fullScaleSampleMs * FRAME_COST_PER_SAMPLE;
    this.current = this.candidates.find(pair => pair.scale >= .35 && pair.scale <= .6 && fullScaleMs * pixels(pair.input) / pixels(this.viewport!) <= traceBudget) ??
      this.candidates.find(pair => pair.scale <= .35) ?? this.current;
    this.estimated = true;
  }

  setMoving(moving: boolean) {
    if (moving !== this.moving) {
      this.clearStreaks();
      this.lastMeasured = undefined;
    }
    this.moving = moving;
  }

  /** Measure the completed frame, separating pixel-dependent costs using GPU pass timings when available. */
  record(frameMs: number, gpu?: GpuFrameTiming, intervalMs?: number) {
    const current = this.current;
    if (!current || !this.moving || !Number.isFinite(frameMs) || frameMs <= 0) return;
    // A size change can involve preparing new GPU resources. Only use the
    // presentation interval for consecutive frames at the same resolution.
    if (this.lastMeasured === current && intervalMs && Number.isFinite(intervalMs)) frameMs = Math.max(frameMs, intervalMs);
    this.lastMeasured = current;
    this.measured = true;
    const reconstruction = gpu?.denoiseMs;
    const trace = reconstruction === undefined || !gpu ? undefined : Math.max(0, gpu.totalMs - reconstruction - (gpu.presentMs ?? 0));
    // With no timestamps, both resolutions remain adjustable from the fenced frame time.
    const traceMs = trace ?? frameMs * .5;
    const reconstructionMs = reconstruction ?? frameMs * .5;
    const sample: Cost = {trace: traceMs / pixels(current.input), reconstruction: reconstructionMs / pixels(current.output),
      fixed: Math.max(0, frameMs - traceMs - reconstructionMs)};
    const previous = this.cost;
    this.cost = previous ? {trace: previous.trace * .5 + sample.trace * .5,
      reconstruction: previous.reconstruction * .5 + sample.reconstruction * .5,
      fixed: previous.fixed * .5 + sample.fixed * .5} : sample;
    const cost = this.cost;
    const predicted = (pair: PreviewResolution) => cost.trace * pixels(pair.input) + cost.reconstruction * pixels(pair.output) + cost.fixed;
    const tracePixels = pixels(current.input), outputPixels = pixels(current.output);
    const smaller = this.candidates.filter(pair => pixels(pair.input) <= tracePixels && pixels(pair.output) <= outputPixels && !sameResolution(pair, current));
    const larger = this.candidates.filter(pair => pixels(pair.input) >= tracePixels && pixels(pair.output) >= outputPixels && !sameResolution(pair, current));
    this.slow = frameMs > OVER_BUDGET_MS ? this.slow + 1 : 0;
    this.heavy = frameMs > PREVIEW_TARGET_FRAME_MS * 1.5 ? this.heavy + 1 : 0;
    // Wait for sustained headroom before changing history again.
    const next = larger.find(pair => predicted(pair) <= UPSHIFT_MS);
    this.fast = next && frameMs <= UPSHIFT_MS ? this.fast + 1 : 0;
    if (smaller.length && (this.heavy >= FAST_DOWNSHIFT_STREAK || this.slow >= DOWNSHIFT_STREAK)) {
      // When fixed overhead makes the target unreachable, reduce adjustable work
      // progressively. One GPU or CPU stall should not send quality to the floor.
      const reducedWork = cost.fixed + (predicted(current) - cost.fixed) * UNFIT_WORK_FACTOR;
      this.current = smaller.find(pair => predicted(pair) <= FIT_MS) ??
        smaller.find(pair => predicted(pair) <= reducedWork) ?? smaller.at(-1);
      this.clearStreaks();
    } else if (next && this.fast >= UPSHIFT_STREAK) {
      this.current = next;
      this.clearStreaks();
    }
  }

  private clearStreaks() { this.slow = this.heavy = this.fast = 0; }
}

export interface TemporalChange {
  at: number;
  source: 'scene' | 'sync';
}

export function temporalMotion(previous: TemporalChange | undefined, now: number, idleMs: number,
    sceneChanged: boolean, cameraChanged: boolean, active: boolean) {
  // Scene edits have no explicit end signal, even when they coincide with a camera update.
  const source = sceneChanged ? 'scene' : cameraChanged || active ? 'sync' : undefined;
  const change: TemporalChange | undefined = source ? {at: now, source} : previous;
  const moving = active || (change?.source === 'scene' && now - change.at < idleMs);
  return {change, moving};
}
