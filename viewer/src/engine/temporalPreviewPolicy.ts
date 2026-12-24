export const PREVIEW_TARGET_FRAME_MS = 1000 / 15;
export const PREVIEW_MIN_SCALE = .125;

const RESOLUTION_TIERS = [.85, .7, .6, .5, .42, .35, .25, .18];
const OVER_BUDGET_MS = PREVIEW_TARGET_FRAME_MS * 1.1;
const UPSHIFT_MS = PREVIEW_TARGET_FRAME_MS * .85;
const DOWNSHIFT_STREAK = 3;
const FAST_DOWNSHIFT_STREAK = 2;
const UPSHIFT_STREAK = 6;
const FRAME_COST_PER_SAMPLE = 1.2;

export class TemporalPreviewResolution {
  private tiers = [.5, ...RESOLUTION_TIERS.filter(scale => scale < .5), PREVIEW_MIN_SCALE];
  private minScale = PREVIEW_MIN_SCALE;
  private tier = 0;
  private moving = false;
  private slow = 0;
  private heavy = 0;
  private fast = 0;
  private measured = false;
  private estimated = false;

  get scale() { return this.tiers[this.tier]; }

  setMaxScale(maxScale: number, minScale = Math.min(maxScale, PREVIEW_MIN_SCALE)) {
    if (maxScale === this.tiers[0] && minScale === this.minScale) return;
    this.minScale = minScale;
    this.tiers = [maxScale, ...RESOLUTION_TIERS.filter(scale => scale < maxScale && scale > minScale)];
    if (minScale < maxScale) this.tiers.push(minScale);
    this.tier = 0;
    this.clearStreaks();
    this.measured = this.estimated = false;
  }

  /** Estimate the initial tier once; later decisions use completed preview frames. */
  estimate(fullScaleSampleMs: number | undefined) {
    if (this.measured || this.estimated || !fullScaleSampleMs || !(fullScaleSampleMs > 0)) return;
    this.tier = this.fittingTier(fullScaleSampleMs * FRAME_COST_PER_SAMPLE, 0);
    this.estimated = true;
  }

  private fittingTier(fullScaleFrameMs: number, from: number, fixedMs = 0) {
    let tier = from;
    while (tier < this.tiers.length - 1 && fullScaleFrameMs * this.tiers[tier] ** 2 + fixedMs > PREVIEW_TARGET_FRAME_MS) tier++;
    return tier;
  }

  setMoving(moving: boolean) {
    if (moving !== this.moving) this.clearStreaks();
    this.moving = moving;
  }

  /** Evaluate every measured frame; a short streak prevents repeated history resets from timing noise. */
  record(frameMs: number, fixedMs = 0) {
    if (!Number.isFinite(frameMs) || frameMs <= 0) return;
    this.measured = true;
    if (!this.moving) return;
    fixedMs = Math.max(0, Math.min(frameMs, fixedMs));
    const fullScaleMs = (frameMs - fixedMs) / this.scale ** 2;
    this.slow = frameMs > OVER_BUDGET_MS ? this.slow + 1 : 0;
    this.heavy = frameMs > PREVIEW_TARGET_FRAME_MS * 1.5 ? this.heavy + 1 : 0;
    const nextLarger = this.tier > 0 ? this.tiers[this.tier - 1] : undefined;
    this.fast = nextLarger !== undefined && fullScaleMs * nextLarger ** 2 + fixedMs <= UPSHIFT_MS ? this.fast + 1 : 0;
    if (this.tier < this.tiers.length - 1 && (this.heavy >= FAST_DOWNSHIFT_STREAK || this.slow >= DOWNSHIFT_STREAK)) {
      const next = this.tier + 1;
      this.tier = this.heavy >= FAST_DOWNSHIFT_STREAK ? this.fittingTier(fullScaleMs, next, fixedMs) : next;
      this.clearStreaks();
    } else if (this.fast >= UPSHIFT_STREAK) {
      this.tier--;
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
