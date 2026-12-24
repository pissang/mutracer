import { expect, it } from 'vitest';
import { TemporalPreviewResolution, temporalMotion } from '../src/engine/temporalPreviewPolicy';

function frames(resolution: TemporalPreviewResolution, ...times: number[]) {
  for (const time of times) {
    resolution.record(time);
    resolution.setMoving(true);
  }
}

it('requires consecutive over-budget frames and caps downshifts per interaction', () => {
  const resolution = new TemporalPreviewResolution();
  resolution.setMoving(true);
  frames(resolution, 110, 110, 110, 100, 110, 110, 110);
  expect(resolution.scale).toBe(.5);
  frames(resolution, 110);
  expect(resolution.scale).toBe(.35);
  frames(resolution, 110, 110, 110, 110);
  expect(resolution.scale).toBe(.25);
  frames(resolution, ...Array(8).fill(110));
  expect(resolution.scale).toBe(.25);

  resolution.setMoving(false);
  resolution.setMoving(true);
  expect(resolution.scale).toBe(.25);
  frames(resolution, 110, 110, 110, 110);
  expect(resolution.scale).toBe(.18);
  frames(resolution, ...Array(8).fill(110));
  expect(resolution.scale).toBe(.125);

  resolution.setMoving(false);
  resolution.setMoving(true);
  frames(resolution, ...Array(8).fill(110));
  expect(resolution.scale).toBe(.125);
});

it('moves frames far over budget straight to the tier predicted to fit', () => {
  const resolution = new TemporalPreviewResolution();
  resolution.setMaxScale(1);
  resolution.setMoving(true);
  frames(resolution, 190);
  expect(resolution.scale).toBe(1);
  frames(resolution, 156);
  expect(resolution.scale).toBe(.5);

  const slow = new TemporalPreviewResolution();
  slow.setMaxScale(1);
  slow.setMoving(true);
  frames(slow, 440, 440);
  expect(slow.scale).toBe(.35);
  frames(slow, 130);
  expect(slow.scale).toBe(.35);
});

it('keeps fixed output work in the prediction and stays above the reconstruction floor', () => {
  const resolution = new TemporalPreviewResolution();
  resolution.setMaxScale(1, 1 / 3);
  resolution.setMoving(true);
  for (let frame = 0; frame < 2; frame++) {
    resolution.record(155, 90);
    resolution.setMoving(true);
  }
  expect(resolution.scale).toBe(.35);
  frames(resolution, 155, 155, 140, 140);
  expect(resolution.scale).toBe(1 / 3);
});

it('starts at the tier estimated from the first final-render sample for each cap', () => {
  const resolution = new TemporalPreviewResolution();
  resolution.setMaxScale(1);
  resolution.estimate(undefined);
  expect(resolution.scale).toBe(1);
  resolution.estimate(128);
  expect(resolution.scale).toBe(.5);
  resolution.estimate(56);
  expect(resolution.scale).toBe(.5);
  resolution.setMaxScale(.8);
  resolution.estimate(56);
  expect(resolution.scale).toBe(.8);

  const measured = new TemporalPreviewResolution();
  measured.setMaxScale(1);
  measured.setMoving(true);
  frames(measured, 20);
  measured.estimate(1000);
  expect(measured.scale).toBe(1);
});

it('keeps the estimated tier while the sample time jitters across a tier boundary', () => {
  const resolution = new TemporalPreviewResolution();
  resolution.setMaxScale(1);
  // At scale .5, 330 ms predicts a 99 ms frame and 340 ms a 102 ms frame.
  for (let i = 0; i < 20; i++) {
    resolution.estimate(i % 2 ? 340 : 330);
    expect(resolution.scale).toBe(.5);
  }
});

it('predicts the same tier from a sample estimate and from a measured frame of equal cost', () => {
  for (const fullScaleFrameMs of [390, 410, 1000, 2400]) {
    const estimated = new TemporalPreviewResolution();
    estimated.setMaxScale(1);
    estimated.estimate(fullScaleFrameMs / 1.2);
    const measured = new TemporalPreviewResolution();
    measured.setMaxScale(1);
    measured.setMoving(true);
    frames(measured, fullScaleFrameMs, fullScaleFrameMs);
    expect(measured.scale, `${fullScaleFrameMs} ms`).toBe(estimated.scale);
  }
});

it('uses recent sustained headroom to move up one tier when motion starts again', () => {
  const resolution = new TemporalPreviewResolution();
  resolution.setMoving(true);
  frames(resolution, ...Array(8).fill(110));
  frames(resolution, 20, 20, 20, 40, 20, 20, 20);
  resolution.setMoving(false);
  resolution.setMoving(true);
  expect(resolution.scale).toBe(.25);

  frames(resolution, 20, 20, 20, 20, 20);
  expect(resolution.scale).toBe(.25);
  resolution.setMoving(false);
  expect(resolution.scale).toBe(.25);
  resolution.setMoving(true);
  expect(resolution.scale).toBe(.35);

  frames(resolution, 20, 20, 20, 20);
  resolution.setMoving(false);
  resolution.setMoving(true);
  expect(resolution.scale).toBe(.5);
  frames(resolution, 20, 20, 20, 20);
  resolution.setMoving(false);
  resolution.setMoving(true);
  expect(resolution.scale).toBe(.5);
});

it('uses the configured cap and only visits fixed tiers below it', () => {
  const resolution = new TemporalPreviewResolution();
  resolution.setMaxScale(.8);
  expect(resolution.scale).toBe(.8);
  resolution.setMoving(true);
  frames(resolution, 110, 110, 110, 110);
  expect(resolution.scale).toBe(.5);
  resolution.setMaxScale(.3);
  expect(resolution.scale).toBe(.3);
  frames(resolution, 110, 110, 110, 110);
  expect(resolution.scale).toBe(.25);
  resolution.setMaxScale(.1);
  frames(resolution, ...Array(8).fill(110));
  expect(resolution.scale).toBe(.1);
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
