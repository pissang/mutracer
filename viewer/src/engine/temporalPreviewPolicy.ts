export const PREVIEW_TARGET_FRAME_MS = 80;
export const PREVIEW_MIN_SCALE = .125;

const RESOLUTION_TIERS = [.5, .35, .25, .18, PREVIEW_MIN_SCALE];
const MIN_STREAK = 4;
const MAX_DOWNSHIFTS = 2;

export class TemporalPreviewResolution {
  private tiers = RESOLUTION_TIERS;
  private tier = 0;
  private moving = false;
  private streak = 0;
  private downshifts = 0;

  get scale() { return this.tiers[this.tier]; }

  setMaxScale(maxScale: number) {
    if (maxScale === this.tiers[0]) return;
    this.tiers = [maxScale, ...RESOLUTION_TIERS.filter(scale => scale < maxScale)];
    this.tier = 0;
    this.streak = 0;
  }

  setMoving(moving: boolean) {
    if (moving && !this.moving) {
      if (this.streak <= -MIN_STREAK) this.tier = Math.max(0, this.tier - 1);
      this.streak = 0;
      this.downshifts = 0;
    } else if (moving && this.streak >= MIN_STREAK && this.downshifts < MAX_DOWNSHIFTS && this.tier < this.tiers.length - 1) {
      this.tier++;
      this.downshifts++;
      this.streak = 0;
    }
    this.moving = moving;
  }

  record(frameMs: number) {
    if (frameMs > PREVIEW_TARGET_FRAME_MS * 1.25) this.streak = Math.max(0, this.streak) + 1;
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
