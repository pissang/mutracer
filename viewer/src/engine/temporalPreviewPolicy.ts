import {oidn3Resolution, pixels, sameExtent, traceCeiling, type Extent, type PreviewResolution} from './oidn3Resolution';
import type {GpuFrameTiming} from './frameGpuTimer';

export const DEFAULT_PREVIEW_FRAME_BUDGET_MS = 100;
export const PREVIEW_FRAME_BUDGET_RANGE = [16, 500] as const;
export const PREVIEW_MIN_SCALE = .125;

const RESOLUTION_TIERS = [1, .85, .7, .6, .5, .42, .35, .28, .22, .18, PREVIEW_MIN_SCALE];
function frameBudget(target: number) {
  return {target, over: target * 1.05, fit: target * .94, upshift: target * .85,
    recovery: target * .75, plateauFixed: target * .75, severe: target * 1.5};
}
const MIN_GROWTH_COST_FACTOR = .25;
const PLATEAU_PROBE_MARGIN = .1;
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
  staged: boolean;
}

type FrameSample = Omit<Measurement, 'fixed'>;

interface SlowResolution {
  pair: PreviewResolution;
  failedProbe: boolean;
}

interface Trial {
  from: PreviewResolution;
  beforeMs: number;
  predictedMs: number;
  direction: 'lower' | 'higher';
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

function measure(frame: number, gpu?: GpuFrameTiming): FrameSample {
  const reconstruction = gpu?.denoiseMs;
  const trace = reconstruction === undefined || !gpu ? undefined : Math.max(0, gpu.totalMs - reconstruction - (gpu.presentMs ?? 0));
  // The fenced frame time still lets both resolutions adapt without timestamps.
  const traceMs = trace ?? frame * .5;
  const reconstructionMs = reconstruction ?? frame * .5;
  return {frame, trace: traceMs, reconstruction: reconstructionMs, staged: trace !== undefined};
}

function settledMeasurement(samples: FrameSample[]): Measurement {
  const frame = median(samples.map(sample => sample.frame));
  const measured = samples.filter(sample => sample.staged);
  const staged = measured.length > samples.length / 2;
  const trace = staged ? median(measured.map(sample => sample.trace)) : frame * .5;
  const reconstruction = staged ? median(measured.map(sample => sample.reconstruction)) : frame * .5;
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
  private changed = 0;
  private workloadChange?: 'faster' | 'lighter' | 'input' | 'output' | 'both';
  private faster = 0;
  private slower = 0;
  private slowBaseline?: number;
  private higherCandidate?: PreviewResolution;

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
    const traceBudget = this.budget.target * .5;
    const fullScaleMs = fullScaleSampleMs * FRAME_COST_PER_SAMPLE;
    this.current = this.candidates.find(pair => pair.scale >= .35 && pair.scale <= .6 && fullScaleMs * pixels(pair.input) / pixels(this.viewport!) <= traceBudget) ??
      this.candidates.find(pair => pair.scale <= .35) ?? this.current;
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
    if (this.samples.length < required) {
      // An obviously unsuitable higher tier need not remain on screen for the
      // full trial. Still wait for a whole settled window before rejecting it.
      if (this.trial?.direction === 'higher' && this.samples.length === WINDOW_FRAMES &&
          settledMeasurement(this.samples).frame > Math.max(this.budget.severe, (this.trial.plateauLimit ?? 0) * 1.2)) {
        this.rejectTrial(this.trial, current);
      }
      return;
    }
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
    const slow = timing.frame > this.budget.over;
    if (timing.frame <= this.budget.target) this.plateauBaseline = undefined;
    this.slower = slow ? this.slower + 1 : 0;
    this.slowBaseline = slow ? Math.min(this.slowBaseline ?? timing.frame, timing.frame) : undefined;
    // Several slow windows distinguish a lasting budget miss from ordinary frame pacing variation.
    if (slow && (this.slower >= DOWNSHIFT_WINDOWS || timing.frame > this.budget.severe) && !(this.blockedInput && this.blockedOutput)) {
      const smaller = this.candidates.filter(pair => noLarger(pair, current) && !sameResolution(pair, current) &&
        (!this.blockedInput || sameExtent(pair.input, current.input)) && (!this.blockedOutput || sameExtent(pair.output, current.output)));
      // Fixed costs cannot be removed by changing resolution. When fitting the budget is
      // impossible, probe a meaningful reduction of adjustable work and verify the gain.
      const adjustable = (this.blockedInput ? 0 : timing.trace) + (this.blockedOutput ? 0 : timing.reconstruction);
      const reducedWork = timing.frame - adjustable * (1 - UNFIT_WORK_FACTOR);
      const next = smaller.find(pair => predicted(pair) <= this.budget.fit) ?? smaller.find(pair => predicted(pair) <= reducedWork);
      if (next && hasGain(timing.frame, predicted(next))) {
        this.markSlow(current);
        this.startTrial(next, this.slowBaseline!, predicted(next), 'lower', timing.staged);
        return;
      }
    }
    const larger = this.candidates.filter(pair => noLarger(current, pair) && !sameResolution(pair, current) &&
      !this.tooSlow.some(slow => slow.failedProbe && noLarger(slow.pair, pair)));
    const higher = timing.frame <= this.budget.upshift ? larger.find(pair => predicted(pair) <= this.budget.fit &&
      !this.tooSlow.some(slow => noLarger(slow.pair, pair) && predicted(pair) > this.budget.recovery)) : undefined;
    // If a fixed-cost bottleneck leaves the target out of reach and no useful downshift
    // remains, recover quality without worsening the best settled frame time. Keep the
    // same baseline through several successful probes so tolerated losses cannot accumulate.
    const plateau = slow && this.slower >= DOWNSHIFT_WINDOWS &&
      ((this.blockedInput && this.blockedOutput) || (timing.staged && timing.fixed >= this.budget.plateauFixed));
    if (plateau) this.plateauBaseline = Math.min(this.plateauBaseline ?? timing.frame, timing.frame);
    const plateauLimit = plateau ? this.plateauBaseline! + MIN_GAIN_MS : undefined;
    const probeBudget = plateau ? this.plateauBaseline! * (1 + PLATEAU_PROBE_MARGIN) : Math.max(this.budget.over, timing.frame + MIN_GAIN_MS);
    // A downshift may coincide with a transient load disappearing. Permit a recovery
    // probe toward a known tier even when the one-size pixel model is too pessimistic.
    const recovery = !higher && this.tooSlow.length && !this.recoveryBlocked && (timing.frame <= this.budget.over || plateau) ?
      larger.find(pair => this.tooSlow.some(slow => noLarger(pair, slow.pair)) &&
        timing.frame + (predicted(pair) - timing.frame) * this.growthCostFactor <= probeBudget) : undefined;
    const next = higher ?? recovery;
    this.faster = next ? (next === this.higherCandidate ? this.faster + 1 : 1) : 0;
    this.higherCandidate = next;
    if (next && this.faster >= UPSHIFT_WINDOWS) this.startTrial(next, timing.frame, predicted(next), 'higher', timing.staged, recovery ? plateauLimit : undefined);
  }

  private startTrial(next: PreviewResolution, beforeMs: number, predictedMs: number, direction: Trial['direction'], staged: boolean, plateauLimit?: number) {
    this.trial = {from: this.current!, beforeMs, predictedMs, direction, staged, plateauLimit};
    this.current = next;
    this.beginSize();
  }

  private evaluateTrial(current: PreviewResolution, timing: Measurement, trial: Trial) {
    this.trial = undefined;
    // A downshift must actually improve frame time, not just reduce pixel work. An
    // upshift must fit the budget. Roll back once and remember the failed direction.
    const accepted = trial.direction === 'lower' ? hasGain(trial.beforeMs, timing.frame) ||
      (timing.frame <= this.budget.target && trial.beforeMs - timing.frame >= MIN_GAIN_MS) :
      timing.frame <= (trial.plateauLimit ?? Math.max(this.budget.target, Math.min(trial.beforeMs, this.budget.over)));
    if (accepted) {
      this.anchor = timing;
      if (trial.direction === 'higher') {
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
    if (trial.direction === 'lower') {
      // A failed single-axis performance probe gives evidence about that axis only.
      // With no stage timing, or after a rendering failure, do not blindly probe again.
      this.blockedInput ||= !trial.staged || failedFrame || !sameExtent(current.input, trial.from.input);
      this.blockedOutput ||= !trial.staged || failedFrame || !sameExtent(current.output, trial.from.output);
      if (failedFrame) this.recoveryBlocked = true;
      else if (this.blockedInput && this.blockedOutput) this.growthCostFactor = MIN_GROWTH_COST_FACTOR;
    } else {
      this.markSlow(current, true);
      this.recoveryBlocked = true;
      this.growthCostFactor = 1;
    }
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
    // Learn again only after several settled windows show a genuine workload change
    // at the same resolution, rather than retrying rejected tiers on timing jitter.
    const change = faster ? 'faster' : lighter ? 'lighter' : inputHeavier && outputHeavier ? 'both' :
      inputHeavier ? 'input' : outputHeavier ? 'output' : undefined;
    this.changed = change ? (change === this.workloadChange ? this.changed + 1 : 1) : 0;
    this.workloadChange = change;
    if (this.changed < WORKLOAD_CHANGE_WINDOWS) return;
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
