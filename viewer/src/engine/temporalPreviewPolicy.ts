import {oidn3Resolution, pixels, sameExtent, traceCeiling, type Extent, type PreviewResolution} from './oidn3Resolution';
import type {GpuFrameTiming} from './frameGpuTimer';

export const PREVIEW_TARGET_FRAME_MS = 1000 / 15;
export const PREVIEW_MIN_SCALE = .125;

const RESOLUTION_TIERS = [1, .85, .7, .6, .5, .42, .35, .28, .22, .18, PREVIEW_MIN_SCALE];
const OVER_BUDGET_MS = PREVIEW_TARGET_FRAME_MS * 1.05;
const FIT_MS = PREVIEW_TARGET_FRAME_MS * .94;
const UPSHIFT_MS = PREVIEW_TARGET_FRAME_MS * .85;
const RECOVERY_MS = PREVIEW_TARGET_FRAME_MS * .75;
const SETTLE_FRAMES = 2;
const WINDOW_FRAMES = 7;
const TRIAL_WINDOWS = 2;
const DOWNSHIFT_WINDOWS = 3;
const UPSHIFT_WINDOWS = 3;
const WORKLOAD_CHANGE_WINDOWS = 3;
const WORKLOAD_CHANGE_RATIO = .2;
const MIN_GAIN_MS = 4;
const MIN_GAIN_RATIO = .08;
const UNFIT_WORK_FACTOR = .7;
const FRAME_COST_PER_SAMPLE = 1.2;

interface Measurement {
  frame: number;
  trace: number;
  reconstruction: number;
  fixed: number;
}

type FrameSample = Omit<Measurement, 'fixed'>;

interface SlowResolution {
  pair: PreviewResolution;
  failedProbe: boolean;
}

interface Trial {
  from: PreviewResolution;
  beforeMs: number;
  direction: 'lower' | 'higher';
}

/** A larger reconstructed image and more rays both contribute to image quality. */
function quality(resolution: PreviewResolution) {
  return Math.log(pixels(resolution.input)) * .65 + Math.log(pixels(resolution.output));
}

function noLarger(a: PreviewResolution, b: PreviewResolution) {
  return a.input.width <= b.input.width && a.input.height <= b.input.height &&
    a.output.width <= b.output.width && a.output.height <= b.output.height;
}

function sameResolution(a: PreviewResolution, b: PreviewResolution) {
  return sameExtent(a.input, b.input) && sameExtent(a.output, b.output);
}

function median(values: number[]) {
  values.sort((a, b) => a - b);
  return values[Math.floor(values.length / 2)];
}

function measure(frame: number, gpu?: GpuFrameTiming): FrameSample {
  const reconstruction = gpu?.denoiseMs;
  const trace = reconstruction === undefined || !gpu ? undefined : Math.max(0, gpu.totalMs - reconstruction - (gpu.presentMs ?? 0));
  // The fenced frame time still lets both resolutions adapt without timestamps.
  const traceMs = trace ?? frame * .5;
  const reconstructionMs = reconstruction ?? frame * .5;
  return {frame, trace: traceMs, reconstruction: reconstructionMs};
}

function settledMeasurement(samples: FrameSample[]): Measurement {
  const frame = median(samples.map(sample => sample.frame));
  const trace = median(samples.map(sample => sample.trace));
  const reconstruction = median(samples.map(sample => sample.reconstruction));
  return {frame, trace, reconstruction, fixed: Math.max(0, frame - trace - reconstruction)};
}

const hasGain = (before: number, after: number) => before - after >= Math.max(MIN_GAIN_MS, before * MIN_GAIN_RATIO);

export class TemporalPreviewResolution {
  private viewport?: Extent;
  private candidates: PreviewResolution[] = [];
  private current?: PreviewResolution;
  private moving = false;
  private measured = false;
  private estimated = false;
  private warmup = SETTLE_FRAMES;
  private samples: FrameSample[] = [];
  private lastMeasured?: PreviewResolution;
  private trial?: Trial;
  /** Resolutions observed over budget during this workload; dominated pairs are also ineligible for upshifts. */
  private tooSlow: SlowResolution[] = [];
  private lowerBlocked = false;
  private anchor?: Measurement;
  private changed = 0;
  private workloadChange?: 'faster' | 'heavier';
  private faster = 0;
  private slower = 0;
  private slowBaseline?: number;
  private higherCandidate?: PreviewResolution;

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
    this.current = this.candidates.find(pair => pair.scale <= .5) ?? this.candidates[0];
    this.measured = this.estimated = false;
    this.resetMeasurements();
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

  /** A scene or camera cut, or a changed render configuration, invalidates workload-specific evidence. */
  resetMeasurements() {
    this.trial = undefined;
    this.tooSlow = [];
    this.lowerBlocked = false;
    this.beginSize();
  }

  setMoving(moving: boolean) {
    // Keep observations at a settled size through brief gaps in input. Intervals spanning
    // a gap do not represent the cost of a preview frame.
    if (moving !== this.moving) this.lastMeasured = undefined;
    this.moving = moving;
  }

  record(frameMs: number, gpu?: GpuFrameTiming, intervalMs?: number) {
    const current = this.current;
    if (!current || !this.moving || !Number.isFinite(frameMs) || frameMs <= 0) return;
    if (this.lastMeasured === current && intervalMs && Number.isFinite(intervalMs)) frameMs = Math.max(frameMs, intervalMs);
    this.lastMeasured = current;
    this.measured = true;
    // A new history can compile pipelines or allocate workspace in its first frames.
    if (this.warmup > 0) { this.warmup--; return; }
    this.samples.push(measure(frameMs, gpu));
    const required = this.trial ? WINDOW_FRAMES * TRIAL_WINDOWS : WINDOW_FRAMES;
    if (this.samples.length < required) return;
    const timing = settledMeasurement(this.samples);
    this.samples.length = 0;
    if (this.trial) {
      this.evaluateTrial(current, timing, this.trial);
      return;
    }
    this.observeWorkload(timing);
    this.adjust(current, timing);
  }

  private adjust(current: PreviewResolution, timing: Measurement) {
    const predicted = (pair: PreviewResolution) => timing.trace * pixels(pair.input) / pixels(current.input) +
      timing.reconstruction * pixels(pair.output) / pixels(current.output) + timing.fixed;
    const slow = timing.frame > OVER_BUDGET_MS;
    this.slower = slow ? this.slower + 1 : 0;
    this.slowBaseline = slow ? Math.min(this.slowBaseline ?? timing.frame, timing.frame) : undefined;
    // Several slow windows distinguish a lasting budget miss from ordinary frame pacing variation.
    if (slow && (this.slower >= DOWNSHIFT_WINDOWS || timing.frame > PREVIEW_TARGET_FRAME_MS * 1.5) && !this.lowerBlocked) {
      const smaller = this.candidates.filter(pair => noLarger(pair, current) && !sameResolution(pair, current));
      // Fixed costs cannot be removed by changing resolution. When fitting the budget is
      // impossible, probe a meaningful reduction of adjustable work and verify the gain.
      const reducedWork = timing.fixed + (timing.trace + timing.reconstruction) * UNFIT_WORK_FACTOR;
      const next = smaller.find(pair => predicted(pair) <= FIT_MS) ?? smaller.find(pair => predicted(pair) <= reducedWork);
      if (next && hasGain(timing.frame, predicted(next))) {
        this.markSlow(current);
        this.startTrial(next, this.slowBaseline!, 'lower');
        return;
      }
    }
    const next = timing.frame <= UPSHIFT_MS ? this.candidates.find(pair => noLarger(current, pair) &&
      !sameResolution(pair, current) && predicted(pair) <= FIT_MS &&
      !this.tooSlow.some(slow => noLarger(slow.pair, pair) && (slow.failedProbe || predicted(pair) > RECOVERY_MS))) : undefined;
    this.faster = next ? (next === this.higherCandidate ? this.faster + 1 : 1) : 0;
    this.higherCandidate = next;
    if (next && this.faster >= UPSHIFT_WINDOWS) this.startTrial(next, timing.frame, 'higher');
  }

  private startTrial(next: PreviewResolution, beforeMs: number, direction: Trial['direction']) {
    this.trial = {from: this.current!, beforeMs, direction};
    this.current = next;
    this.beginSize();
  }

  private evaluateTrial(current: PreviewResolution, timing: Measurement, trial: Trial) {
    this.trial = undefined;
    // A downshift must actually improve frame time, not just reduce pixel work. An
    // upshift must fit the budget. Roll back once and remember the failed direction.
    const accepted = trial.direction === 'lower' ? hasGain(trial.beforeMs, timing.frame) ||
      (timing.frame <= PREVIEW_TARGET_FRAME_MS && trial.beforeMs - timing.frame >= MIN_GAIN_MS) :
      timing.frame <= PREVIEW_TARGET_FRAME_MS;
    if (accepted) {
      this.anchor = timing;
      if (trial.direction === 'higher') this.lowerBlocked = false;
      return;
    }
    this.rejectTrial(trial, current);
  }

  /** A preparation or frame failure also rejects the trial, restoring its last measured size. */
  rejectPendingTrial() {
    if (!this.trial || !this.current) return false;
    this.rejectTrial(this.trial, this.current);
    return true;
  }

  private rejectTrial(trial: Trial, current: PreviewResolution) {
    this.trial = undefined;
    if (trial.direction === 'lower') this.lowerBlocked = true;
    else this.markSlow(current, true);
    this.current = trial.from;
    this.beginSize();
  }

  private markSlow(pair: PreviewResolution, failedProbe = false) {
    const previous = this.tooSlow.find(slow => sameResolution(slow.pair, pair));
    // A tier left a second time has already had a recovery opportunity.
    if (previous) previous.failedProbe = true;
    else this.tooSlow.push({pair, failedProbe});
  }

  private observeWorkload(timing: Measurement) {
    const anchor = this.anchor ??= timing;
    const adjustable = timing.trace + timing.reconstruction;
    const previousAdjustable = anchor.trace + anchor.reconstruction;
    const faster = timing.frame < anchor.frame * (1 - WORKLOAD_CHANGE_RATIO);
    const heavier = adjustable > previousAdjustable * (1 + WORKLOAD_CHANGE_RATIO);
    // Learn again only after several settled windows show a genuine workload change
    // at the same resolution, rather than retrying rejected tiers on timing jitter.
    const change = faster ? 'faster' : heavier ? 'heavier' : undefined;
    this.changed = change ? (change === this.workloadChange ? this.changed + 1 : 1) : 0;
    this.workloadChange = change;
    if (this.changed < WORKLOAD_CHANGE_WINDOWS) return;
    if (faster) this.tooSlow = [];
    if (heavier) this.lowerBlocked = false;
    this.anchor = timing;
    this.changed = this.slower = this.faster = 0;
    this.slowBaseline = this.higherCandidate = undefined;
  }

  private beginSize() {
    this.samples = [];
    this.lastMeasured = undefined;
    this.anchor = undefined;
    this.warmup = SETTLE_FRAMES;
    this.faster = this.slower = this.changed = 0;
    this.slowBaseline = undefined;
    this.higherCandidate = undefined;
    this.workloadChange = undefined;
  }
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
