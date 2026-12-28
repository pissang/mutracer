import {oidn3Resolution, pixels, sameExtent, traceCeiling, type Extent, type PreviewResolution} from './oidn3Resolution';
import type {GpuFrameTiming} from './frameGpuTimer';

export const DEFAULT_PREVIEW_FRAME_BUDGET_MS = 100;
export const PREVIEW_FRAME_BUDGET_RANGE = [16, 500] as const;
export const PREVIEW_MIN_SCALE = .125;

const RESOLUTION_TIERS = [1, .85, .7, .6, .5, .42, .35, .28, .22, .18, PREVIEW_MIN_SCALE];
function frameBudget(target: number) {
  return {target, over: target * 1.03, fit: target * .97, swap: target * .85,
    recovery: target * .75, plateauFixed: target * .75, severe: target * 1.5};
}
const MIN_GROWTH_COST_FACTOR = .25;
const PLATEAU_PROBE_MARGIN = .1;
const SETTLE_FRAMES = 2;
const WINDOW_FRAMES = 7;
const DECISION_WINDOWS = 3;
const SMOOTHING_WINDOWS = 5;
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
  staged: boolean;
}

type FrameSample = Omit<Measurement, 'fixed'> & {interval?: number};

interface SlowResolution {
  pair: PreviewResolution;
  failedProbe: boolean;
  frame?: number;
}

interface Trial {
  from: PreviewResolution;
  beforeMs: number;
  predictedMs: number;
  goal: 'latency' | 'quality';
  staged: boolean;
  plateauLimit?: number;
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

function measure(frame: number, gpu?: GpuFrameTiming, interval?: number): FrameSample {
  const reconstruction = gpu?.denoiseMs, present = gpu?.presentMs ?? 0;
  if (gpu && reconstruction !== undefined && reconstruction > 0 && Number.isFinite(gpu.totalMs) &&
      present >= 0 && gpu.totalMs >= reconstruction + present) {
    return {frame, interval, trace: gpu.totalMs - reconstruction - present, reconstruction, staged: true};
  }
  return {frame, interval, trace: frame * .5, reconstruction: frame * .5, staged: false};
}

// Smooth ordinary variation across window medians without averaging a
// transient stall or the old cost of a substantially different workload into it.
function stableMean(values: number[]) {
  const mid = median(values);
  const cluster = values.filter(value => Math.abs(value - mid) <= mid * .5);
  return cluster.reduce((sum, value) => sum + value, 0) / cluster.length;
}

function settledMeasurement(samples: FrameSample[], center = median): Measurement {
  // A stall in a fenced job can also stretch the *next* presentation interval.
  // Taking the maximum per frame counts that single stall twice.
  const intervals = samples.flatMap(sample => sample.interval === undefined ? [] : [sample.interval]);
  const frame = Math.max(center(samples.map(sample => sample.frame)),
    intervals.length > samples.length / 2 ? median(intervals) : 0);
  const measured = samples.filter(sample => sample.staged);
  const staged = measured.length > samples.length / 2;
  const trace = staged ? center(measured.map(sample => sample.trace)) : frame * .5;
  const reconstruction = staged ? center(measured.map(sample => sample.reconstruction)) : frame * .5;
  return {frame, trace, reconstruction, fixed: Math.max(0, frame - trace - reconstruction), staged};
}

const hasGain = (before: number, after: number) => before - after >= Math.max(MIN_GAIN_MS, before * MIN_GAIN_RATIO);
const workloadChanged = (before: number, after: number) => Math.abs(after - before) >= Math.max(MIN_GAIN_MS, before * WORKLOAD_CHANGE_RATIO);

export class TemporalPreviewResolution {
  private budget = frameBudget(DEFAULT_PREVIEW_FRAME_BUDGET_MS);
  private viewport?: Extent;
  private candidates: PreviewResolution[] = [];
  private current?: PreviewResolution;
  private moving = false;
  private measured = false;
  private estimated = false;
  private warmup = SETTLE_FRAMES;
  private samples: FrameSample[] = [];
  private windows: Measurement[] = [];
  private lastMeasured?: PreviewResolution;
  private trial?: Trial;
  /** Resolutions observed over budget during this workload; dominated pairs are also ineligible for upshifts. */
  private tooSlow: SlowResolution[] = [];
  private blockedInput = false;
  private blockedOutput = false;
  private recoveryBlocked = false;
  private growthCostFactor = 1;
  private plateauBaseline?: number;
  private anchor?: Measurement;

  constructor(private readonly rasterAlignment?: number) {}

  get resolution() { return this.current; }

  setFrameBudget(targetMs: number) {
    if (this.budget.target === targetMs) return;
    this.budget = frameBudget(targetMs);
    // Past accept/reject decisions were made against a different budget.
    this.resetMeasurements();
  }

  setViewport(viewport: Extent) {
    if (this.viewport && sameExtent(viewport, this.viewport)) return;
    this.viewport = {width: viewport.width, height: viewport.height};
    this.candidates = [];
    const ceiling = traceCeiling(viewport, this.rasterAlignment);
    const traces = [ceiling, ...RESOLUTION_TIERS.filter(scale => scale < ceiling)];
    for (const trace of traces) {
      if (!trace) continue;
      for (const output of RESOLUTION_TIERS) {
        const pair = oidn3Resolution(viewport, trace, output, this.rasterAlignment);
        if (pair && !this.candidates.some(other => sameResolution(other, pair))) this.candidates.push(pair);
      }
    }
    this.candidates.sort((a, b) => quality(b) - quality(a));
    this.current = this.candidates.find(pair => pair.scale <= .5) ?? this.candidates[0];
    this.measured = this.estimated = false;
    this.resetMeasurements();
  }

  /** A final sample gives an initial estimate of tracing cost, before temporal timing is available. */
  estimate(fullScaleSampleMs: number | undefined, {minScale = .35, maxScale = .6} = {}) {
    if (this.measured || this.estimated || !fullScaleSampleMs || !(fullScaleSampleMs > 0) || !this.viewport) return;
    const traceBudget = this.budget.target * .5;
    const fullScaleMs = fullScaleSampleMs * FRAME_COST_PER_SAMPLE;
    this.current = this.candidates.find(pair => pair.scale >= minScale && pair.scale <= maxScale && fullScaleMs * pixels(pair.input) / pixels(this.viewport!) <= traceBudget) ??
      this.candidates.find(pair => pair.scale <= minScale) ?? this.current;
    this.estimated = true;
  }

  /** A scene or camera cut, or a changed render configuration, invalidates workload-specific evidence. */
  resetMeasurements() {
    this.trial = undefined;
    this.tooSlow = [];
    this.blockedInput = this.blockedOutput = this.recoveryBlocked = false;
    this.growthCostFactor = 1;
    this.plateauBaseline = undefined;
    this.beginSize();
  }

  setMoving(moving: boolean) {
    // Keep observations at a settled size through brief gaps in input. Intervals spanning
    // a gap do not represent the cost of a preview frame.
    if (moving !== this.moving) this.lastMeasured = undefined;
    this.moving = moving;
  }

  // Presentation-only feedback already excludes the wait for the first
  // frame. After warmup, allow an early downshift only if every interval
  // misses budget. Keep the normal windows for trials and quality changes.
  recordPresentation(intervalMs: number) {
    this.record(intervalMs);
    if (!this.current || this.trial || this.anchor || this.windows.length ||
        this.samples.length !== DECISION_WINDOWS || !this.samples.every(s => s.frame > this.budget.over)) return;
    this.adjust(this.current, settledMeasurement(this.samples));
  }

  record(frameMs: number, gpu?: GpuFrameTiming, intervalMs?: number) {
    const current = this.current;
    if (!current || !this.moving || !Number.isFinite(frameMs) || frameMs <= 0) return;
    const interval = this.lastMeasured === current && intervalMs && intervalMs > 0 && Number.isFinite(intervalMs) ? intervalMs : undefined;
    this.lastMeasured = current;
    this.measured = true;
    // A new history can compile pipelines or allocate workspace in its first frames.
    if (this.warmup > 0) { this.warmup--; return; }
    this.samples.push(measure(frameMs, gpu, interval));
    if (this.samples.length < WINDOW_FRAMES) return;
    const window = settledMeasurement(this.samples);
    this.samples.length = 0;
    this.windows.push(window);
    if (this.trial) {
      // A single noisy window must not blacklist a good size. Break a split
      // decision with a third window, keeping the common trial short.
      if (this.windows.length < 2) return;
      const trial = this.trial;
      if (this.windows.length === 2 && this.accepts(trial, window) !== this.accepts(trial, this.windows[0])) return;
      this.evaluateTrial(current, settledMeasurement(this.windows), trial);
      this.windows.length = 0;
      return;
    }
    // Choose from the same robust cost estimate for all pairs. Voting on
    // individual winners can stall forever when neighboring tiers trade places.
    if (this.windows.length < DECISION_WINDOWS) {
      if (!this.anchor && this.windows.length === 1 && window.frame > this.budget.severe) this.adjust(current, window);
      return;
    }
    const timing = settledMeasurement(this.windows, stableMean);
    this.observeWorkload(timing);
    this.adjust(current, timing);
    if (this.windows.length >= SMOOTHING_WINDOWS) this.windows.shift();
  }

  private adjust(current: PreviewResolution, timing: Measurement) {
    const predicted = (pair: PreviewResolution) => timing.trace * pixels(pair.input) / pixels(current.input) +
      timing.reconstruction * pixels(pair.output) / pixels(current.output) + timing.fixed;
    const slow = timing.frame > this.budget.over;
    if (slow && !this.windows.slice(-DECISION_WINDOWS).every(sample => sample.frame > this.budget.target)) return;
    if (timing.frame <= this.budget.target) this.plateauBaseline = undefined;
    if (slow) {
      const next = this.reduceCost(current, timing, predicted);
      if (next) {
        this.markSlow(current, timing.frame);
        this.startTrial(next, timing.frame, predicted(next), 'latency', timing.staged);
        return;
      }
    }
    const better = this.candidates.filter(pair => quality(pair) > quality(current) &&
      (timing.staged || noLarger(current, pair)) && !this.failed(pair));
    // Near the budget, give up detail in one stage only if that also saves time.
    const higher = !slow && better.find(pair => predicted(pair) <= this.budget.fit &&
      (noLarger(current, pair) || predicted(pair) < timing.frame || timing.frame < this.budget.swap) &&
      !this.tooSlow.some(previous => noLarger(previous.pair, pair) && predicted(pair) > this.budget.recovery));
    if (higher) this.startTrial(higher, timing.frame, predicted(higher), 'quality', timing.staged);
    else this.recover(current, timing, better, predicted);
  }

  private failed(pair: PreviewResolution) {
    return this.tooSlow.some(previous => previous.failedProbe && noLarger(previous.pair, pair));
  }

  private reduceCost(current: PreviewResolution, timing: Measurement, predicted: (pair: PreviewResolution) => number) {
    if (this.blockedInput && this.blockedOutput) return;
    // Only measured stage costs justify moving pixels from one stage to the other.
    const choices = this.candidates.filter(pair => pair !== current &&
      (noLarger(pair, current) || (timing.staged && !this.failed(pair))) &&
      (!this.blockedInput || sameExtent(pair.input, current.input)) &&
      (!this.blockedOutput || sameExtent(pair.output, current.output)));
    const fit = choices.find(pair => predicted(pair) <= this.budget.fit);
    if (fit) return fit;
    // With high fixed costs, probe a meaningful reduction of adjustable work.
    const adjustable = (this.blockedInput ? 0 : timing.trace) + (this.blockedOutput ? 0 : timing.reconstruction);
    const reducedWork = timing.frame - adjustable * (1 - UNFIT_WORK_FACTOR);
    const next = choices.find(pair => noLarger(pair, current) && predicted(pair) <= reducedWork);
    return next && hasGain(timing.frame, predicted(next)) ? next : undefined;
  }

  private recover(current: PreviewResolution, timing: Measurement, better: PreviewResolution[], predicted: (pair: PreviewResolution) => number) {
    if (this.recoveryBlocked || !this.tooSlow.length) return;
    const fixed = timing.fixed >= this.budget.plateauFixed;
    const plateau = timing.frame > this.budget.over;
    if (plateau && (!this.anchor || !(fixed || (this.blockedInput && this.blockedOutput)))) return;
    // Keep one baseline through successive plateau probes so small losses cannot accumulate.
    if (plateau) this.plateauBaseline = Math.min(this.plateauBaseline ?? timing.frame, timing.frame);
    const plateauLimit = plateau ? this.plateauBaseline! + MIN_GAIN_MS : undefined;
    const probeBudget = plateau ? this.plateauBaseline! * (1 + PLATEAU_PROBE_MARGIN) :
      fixed ? Math.max(this.budget.over, timing.frame + MIN_GAIN_MS) : this.budget.over;
    const next = better.find(pair => {
      if (!noLarger(current, pair) || !this.tooSlow.some(entry => noLarger(pair, entry.pair))) return false;
      // An untested intermediate size can still fit. Revisiting an actual miss
      // needs evidence of a cheaper workload or a fixed-cost bottleneck.
      const previous = this.tooSlow.find(entry => entry.pair === pair)?.frame;
      const cost = predicted(pair);
      if (previous !== undefined && !plateau && !fixed && !hasGain(previous, cost)) return false;
      return timing.frame + (cost - timing.frame) * this.growthCostFactor <= probeBudget;
    });
    if (next) this.startTrial(next, timing.frame, predicted(next), 'quality', timing.staged, plateauLimit);
  }

  private startTrial(next: PreviewResolution, beforeMs: number, predictedMs: number, goal: Trial['goal'], staged: boolean, plateauLimit?: number) {
    this.trial = {from: this.current!, beforeMs, predictedMs, goal, staged, plateauLimit};
    this.current = next;
    this.beginSize();
  }

  private accepts(trial: Trial, timing: Measurement) {
    if (trial.goal === 'latency') return timing.frame <= this.budget.target || hasGain(trial.beforeMs, timing.frame);
    return timing.frame <= (trial.plateauLimit ?? Math.max(this.budget.target, Math.min(trial.beforeMs, this.budget.over)));
  }

  private evaluateTrial(current: PreviewResolution, timing: Measurement, trial: Trial) {
    this.trial = undefined;
    if (this.accepts(trial, timing)) {
      this.anchor = timing;
      if (trial.goal === 'quality') {
        // The preceding smaller tier offered no meaningful speed advantage in a
        // fixed-cost plateau. It must not be selected again for this workload.
        this.blockedInput = this.blockedOutput = trial.plateauLimit !== undefined;
        // Learn the marginal cost of a real quality increase. A fixed-cost bottleneck
        // can make the one-size pixel model pessimistic, so use the measured slope for
        // a bounded recovery toward a previously visited tier. Every probe is still verified.
        const predictedIncrease = trial.predictedMs - trial.beforeMs;
        if (predictedIncrease >= MIN_GAIN_MS) this.growthCostFactor = Math.max(MIN_GROWTH_COST_FACTOR,
          Math.min(1, (timing.frame - trial.beforeMs) / predictedIncrease));
      } else {
        this.growthCostFactor = 1;
        this.plateauBaseline = undefined;
      }
      this.recoveryBlocked = false;
      return;
    }
    this.rejectTrial(trial, current);
  }

  /** A preparation or frame failure also rejects the trial, restoring its last measured size. */
  rejectPendingTrial() {
    if (!this.trial || !this.current) return false;
    this.rejectTrial(this.trial, this.current, true);
    return true;
  }

  private rejectTrial(trial: Trial, current: PreviewResolution, failedFrame = false) {
    this.trial = undefined;
    if (trial.goal === 'latency' && noLarger(current, trial.from)) {
      // A failed single-axis performance probe gives evidence about that axis only.
      // With no stage timing, or after a rendering failure, do not blindly probe again.
      this.blockedInput ||= !trial.staged || failedFrame || !sameExtent(current.input, trial.from.input);
      this.blockedOutput ||= !trial.staged || failedFrame || !sameExtent(current.output, trial.from.output);
      if (failedFrame) this.recoveryBlocked = true;
      else if (this.blockedInput && this.blockedOutput) this.growthCostFactor = MIN_GROWTH_COST_FACTOR;
    } else {
      this.markSlow(current);
      this.recoveryBlocked = true;
      this.growthCostFactor = 1;
    }
    this.current = trial.from;
    this.beginSize();
  }

  private markSlow(pair: PreviewResolution, frame?: number) {
    const previous = this.tooSlow.find(slow => slow.pair === pair);
    // A tier left a second time has already had a recovery opportunity.
    if (previous) previous.failedProbe = true;
    else this.tooSlow.push({pair, frame, failedProbe: frame === undefined});
  }

  private observeWorkload(timing: Measurement) {
    const anchor = this.anchor ??= timing;
    const faster = timing.frame < anchor.frame && workloadChanged(anchor.frame, timing.frame);
    // A change in either stage matters, even if the other stage offsets it and
    // the sum stays unchanged. Without timestamps both estimates move together.
    const comparableStages = timing.staged === anchor.staged;
    const inputHeavier = comparableStages && timing.trace > anchor.trace && workloadChanged(anchor.trace, timing.trace);
    const outputHeavier = comparableStages && timing.reconstruction > anchor.reconstruction && workloadChanged(anchor.reconstruction, timing.reconstruction);
    const adjustable = timing.trace + timing.reconstruction;
    const previousAdjustable = anchor.trace + anchor.reconstruction;
    const lighter = comparableStages && timing.staged && timing.frame <= this.budget.over &&
      adjustable < previousAdjustable && workloadChanged(previousAdjustable, adjustable);
    if (!faster && !lighter && !inputHeavier && !outputHeavier) return;
    if (faster) { this.tooSlow = []; this.recoveryBlocked = false; }
    else if (lighter) {
      // Frame pacing may remain fixed while GPU work falls. Re-open only the bounded
      // recovery search toward the previously visited tiers in this case.
      for (const slow of this.tooSlow) slow.failedProbe = false;
      this.recoveryBlocked = false;
    }
    this.growthCostFactor = 1;
    this.plateauBaseline = undefined;
    if (inputHeavier) this.blockedInput = false;
    if (outputHeavier) this.blockedOutput = false;
    this.anchor = timing;
  }

  private beginSize() {
    this.samples = [];
    this.lastMeasured = undefined;
    this.anchor = undefined;
    this.warmup = SETTLE_FRAMES;
    this.windows.length = 0;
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

/** Count only presented samples at the settled pose, independently of OIDN history length. */
export class StationaryPreview {
  private pose?: {scene: number; camera: number};
  samples?: number;

  reset() {
    this.pose = undefined;
    this.samples = undefined;
  }

  next(moving: boolean, keep: boolean, inputs: {scene: number; camera: number}, limit: number) {
    if (moving || !keep) {
      this.reset();
      return moving ? 'preview' : 'handoff';
    }
    if (this.pose?.camera !== inputs.camera || this.pose.scene !== inputs.scene) {
      this.pose = inputs;
      this.samples = 0;
    }
    return this.finished(limit) ? 'finished' : 'preview';
  }

  finished(limit: number) {
    return this.samples !== undefined && this.samples >= limit;
  }

  presented(samples: number) {
    if (this.samples !== undefined) this.samples += samples;
  }
}
