export const PREVIEW_TARGET_FRAME_MS = 80;
export const PREVIEW_MIN_SCALE = .125;

const RESOLUTION_TIERS = [.5, .35, .25, .18, PREVIEW_MIN_SCALE];
const MIN_STREAK = 4;
/** Frame times above this multiple of the target count against the current tier. */
const OVER_BUDGET = 1.25;
/** Temporal frame cost relative to one final-render sample over the same pixels: fewer bounces plus filtering. */
const FRAME_COST_PER_SAMPLE = 1.2;
/** Frames far over budget move straight to the tier predicted to fit after this many frames. */
const FAST_STREAK = 2;
const FAST_OVER_BUDGET = 1.5;
const MAX_DOWNSHIFTS = 2;

export class TemporalPreviewResolution {
  private tiers = RESOLUTION_TIERS;
  private tier = 0;
  private moving = false;
  private streak = 0;
  private downshifts = 0;
  /** Consecutive frames far over budget, and the latest frame time. */
  private heavy = 0;
  private lastMs = 0;
  /** Whether a frame was measured at the current cap; until then estimate() picks the tier. */
  private measured = false;

  get scale() { return this.tiers[this.tier]; }

  setMaxScale(maxScale: number) {
    if (maxScale === this.tiers[0]) return;
    this.tiers = [maxScale, ...RESOLUTION_TIERS.filter(scale => scale < maxScale)];
    this.tier = 0;
    this.streak = this.heavy = 0;
    this.measured = false;
  }

  /**
   * Before the first measured frame, starts at the highest tier predicted to
   * fit, from a final-render sample time scaled to the full display size.
   */
  estimate(fullScaleSampleMs: number | undefined) {
    if (this.measured || !fullScaleSampleMs || !(fullScaleSampleMs > 0)) return;
    let tier = 0;
    while (tier < this.tiers.length - 1 &&
      fullScaleSampleMs * FRAME_COST_PER_SAMPLE * this.tiers[tier] ** 2 > PREVIEW_TARGET_FRAME_MS * OVER_BUDGET) tier++;
    this.tier = tier;
  }

  setMoving(moving: boolean) {
    if (moving && !this.moving) {
      if (this.streak <= -MIN_STREAK) this.tier = Math.max(0, this.tier - 1);
      this.streak = this.heavy = 0;
      this.downshifts = 0;
    } else if (moving && (this.streak >= MIN_STREAK || this.heavy >= FAST_STREAK) &&
        this.downshifts < MAX_DOWNSHIFTS && this.tier < this.tiers.length - 1) {
      let tier = this.tier + 1;
      // Frame time scales with pixel count, so predict the first tier that fits.
      if (this.heavy >= FAST_STREAK) {
        const scale = this.scale;
        while (tier < this.tiers.length - 1 && this.lastMs * (this.tiers[tier] / scale) ** 2 > PREVIEW_TARGET_FRAME_MS) tier++;
      }
      this.tier = tier;
      this.downshifts++;
      this.streak = this.heavy = 0;
    }
    this.moving = moving;
  }

  record(frameMs: number) {
    this.heavy = frameMs > PREVIEW_TARGET_FRAME_MS * FAST_OVER_BUDGET ? this.heavy + 1 : 0;
    this.lastMs = frameMs;
    this.measured = true;
    if (frameMs > PREVIEW_TARGET_FRAME_MS * OVER_BUDGET) this.streak = Math.max(0, this.streak) + 1;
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
