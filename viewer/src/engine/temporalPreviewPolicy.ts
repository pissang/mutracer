export const PREVIEW_TARGET_FRAME_MS = 80;
export const PREVIEW_MIN_SCALE = .125;

const RESOLUTION_TIERS = [.5, .35, .25, .18, PREVIEW_MIN_SCALE];
const MIN_STREAK = 4;
/**
 * Longest frame that fits a tier: longer frames count against it. Tier
 * predictions use the same bound, so a predicted tier never starts over budget.
 */
const FITTING_FRAME_MS = PREVIEW_TARGET_FRAME_MS * 1.25;
/** Temporal frame cost relative to one final-render sample over the same pixels: fewer bounces plus filtering. */
const FRAME_COST_PER_SAMPLE = 1.2;
/** Frames far over budget move straight to the tier predicted to fit after this many frames. */
const FAST_STREAK = 2;
const FAST_OVER_BUDGET = 1.5;
const MAX_DOWNSHIFTS = 2;

export class TemporalPreviewResolution {
  private tiers = RESOLUTION_TIERS;
  private minScale = PREVIEW_MIN_SCALE;
  private tier = 0;
  private moving = false;
  private streak = 0;
  private downshifts = 0;
  /** Consecutive frames far over budget, and the latest frame time. */
  private heavy = 0;
  private lastMs = 0;
  private fixedMs = 0;
  /** Whether a frame was measured at the current cap; until then estimate() picks the tier. */
  private measured = false;
  /** Whether estimate() already picked the tier for the current cap. */
  private estimated = false;

  get scale() { return this.tiers[this.tier]; }

  setMaxScale(maxScale: number, minScale = Math.min(maxScale, PREVIEW_MIN_SCALE)) {
    if (maxScale === this.tiers[0] && minScale === this.minScale) return;
    this.minScale = minScale;
    this.tiers = [maxScale, ...RESOLUTION_TIERS.filter(scale => scale < maxScale && scale > minScale)];
    if (minScale < maxScale) this.tiers.push(minScale);
    this.tier = 0;
    this.streak = this.heavy = 0;
    this.measured = this.estimated = false;
  }

  /**
   * Before the first measured frame, starts at the highest tier predicted to
   * fit, from a final-render sample time scaled to the full display size. The
   * first estimate holds for the current cap: history prepares at its tier, and
   * sample-time jitter across a tier boundary would discard that preparation.
   * Measured frames adjust the tier from there.
   */
  estimate(fullScaleSampleMs: number | undefined) {
    if (this.measured || this.estimated || !fullScaleSampleMs || !(fullScaleSampleMs > 0)) return;
    this.tier = this.fittingTier(fullScaleSampleMs * FRAME_COST_PER_SAMPLE, 0);
    this.estimated = true;
  }

  /** First tier from `from` whose frame fits; frame time scales with pixel count. */
  private fittingTier(fullScaleFrameMs: number, from: number, fixedMs = 0) {
    let tier = from;
    while (tier < this.tiers.length - 1 && fullScaleFrameMs * this.tiers[tier] ** 2 + fixedMs > FITTING_FRAME_MS) tier++;
    return tier;
  }

  setMoving(moving: boolean) {
    if (moving && !this.moving) {
      if (this.streak <= -MIN_STREAK) this.tier = Math.max(0, this.tier - 1);
      this.streak = this.heavy = 0;
      this.downshifts = 0;
    } else if (moving && (this.streak >= MIN_STREAK || this.heavy >= FAST_STREAK) &&
        this.downshifts < MAX_DOWNSHIFTS && this.tier < this.tiers.length - 1) {
      const next = this.tier + 1;
      const fullScaleMs = (this.lastMs - this.fixedMs) / this.scale ** 2;
      this.tier = this.heavy >= FAST_STREAK ? this.fittingTier(fullScaleMs, next, this.fixedMs) : next;
      this.downshifts++;
      this.streak = this.heavy = 0;
    }
    this.moving = moving;
  }

  record(frameMs: number, fixedMs = 0) {
    this.heavy = frameMs > PREVIEW_TARGET_FRAME_MS * FAST_OVER_BUDGET ? this.heavy + 1 : 0;
    this.lastMs = frameMs;
    this.fixedMs = Math.min(frameMs, fixedMs);
    this.measured = true;
    if (frameMs > FITTING_FRAME_MS) this.streak = Math.max(0, this.streak) + 1;
    else if (frameMs < PREVIEW_TARGET_FRAME_MS * .5) this.streak = Math.min(0, this.streak) - 1;
    else this.streak = 0;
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
