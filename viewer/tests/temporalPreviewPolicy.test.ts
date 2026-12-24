import { temporalDenoiseEnabled } from '../src/engine/denoiserSettings';
import { expect, it } from 'vitest';
import { TemporalPreviewResolution, temporalMotion } from '../src/engine/temporalPreviewPolicy';

function frames(resolution: TemporalPreviewResolution, ...times: number[]) {
  for (const time of times) {
    resolution.record(time);
    resolution.setMoving(true);
  }
}

it('targets 15 fps and continuously lowers expensive previews to the floor', () => {
  const resolution = new TemporalPreviewResolution();
  resolution.setMaxScale(1, 1 / 3);
  resolution.setMoving(true);
  frames(resolution, 80, 80);
  expect(resolution.scale).toBe(1);
  frames(resolution, 80);
  expect(resolution.scale).toBe(.85);
  frames(resolution, ...Array(30).fill(80));
  expect(resolution.scale).toBe(1 / 3);
});

it('moves far over-budget frames straight to an estimated fitting tier', () => {
  const resolution = new TemporalPreviewResolution();
  resolution.setMaxScale(1, 1 / 3);
  resolution.setMoving(true);
  frames(resolution, 250);
  expect(resolution.scale).toBe(1);
  frames(resolution, 250);
  expect(resolution.scale).toBe(.5);
  for (let frame = 0; frame < 2; frame++) resolution.record(150, 90);
  expect(resolution.scale).toBe(1 / 3);
});

it('raises resolution during the same interaction when the next tier has headroom', () => {
  const resolution = new TemporalPreviewResolution();
  resolution.setMaxScale(1, 1 / 3);
  resolution.estimate(300);
  expect(resolution.scale).toBe(.42);
  resolution.setMoving(true);
  frames(resolution, ...Array(5).fill(30));
  expect(resolution.scale).toBe(.42);
  frames(resolution, 30);
  expect(resolution.scale).toBe(.5);
  frames(resolution, ...Array(6).fill(30));
  expect(resolution.scale).toBe(.6);
  // The next tier would exceed the headroom bound.
  frames(resolution, ...Array(8).fill(45));
  expect(resolution.scale).toBe(.6);
});

it('keeps the initial estimated tier while the final sample time jitters', () => {
  const resolution = new TemporalPreviewResolution();
  resolution.setMaxScale(1, 1 / 3);
  resolution.estimate(undefined);
  expect(resolution.scale).toBe(1);
  resolution.estimate(300);
  expect(resolution.scale).toBe(.42);
  resolution.estimate(30);
  expect(resolution.scale).toBe(.42);
  resolution.setMaxScale(.8, 1 / 3);
  resolution.estimate(50);
  expect(resolution.scale).toBe(.8);
});

it('clears noisy streaks on a new interaction and ignores incomplete timings', () => {
  const resolution = new TemporalPreviewResolution();
  resolution.setMaxScale(1, 1 / 3);
  resolution.setMoving(true);
  frames(resolution, 80, 80);
  resolution.setMoving(false);
  resolution.record(150);
  resolution.setMoving(true);
  frames(resolution, NaN, 0, 80);
  expect(resolution.scale).toBe(1);
  frames(resolution, 80, 80);
  expect(resolution.scale).toBe(.85);
});

it('ends preview as soon as camera and explicit sync activity settle', () => {
  const active = temporalMotion(undefined, 100, 150, false, true, true);
  expect(active.moving).toBe(true);
  const settled = temporalMotion(active.change, 117, 150, false, true, false);
  expect(settled.moving).toBe(false);
  expect(temporalMotion(settled.change, 118, 150, false, false, true).moving).toBe(true);
});

it('gives scene edits the full idle delay, including edits with a camera change', () => {
  const first = temporalMotion(undefined, 100, 150, true, true, false);
  expect(first.moving).toBe(true);
  expect(temporalMotion(first.change, 249, 150, false, false, false).moving).toBe(true);
  const next = temporalMotion(first.change, 249, 150, true, false, false);
  expect(temporalMotion(next.change, 398, 150, false, false, false).moving).toBe(true);
  expect(temporalMotion(next.change, 399, 150, false, false, false).moving).toBe(false);
});

it('respects the master denoiser switch for temporal previews', () => {
  expect(temporalDenoiseEnabled({denoise: false, output: 'final'})).toBe(false);
  expect(temporalDenoiseEnabled({denoise: true, output: 'final'})).toBe(true);
  expect(temporalDenoiseEnabled({denoise: true, output: 'normal'})).toBe(false);
});
