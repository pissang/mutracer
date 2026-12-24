import { temporalDenoiseEnabled } from '../src/engine/denoiserSettings';
import { expect, it } from 'vitest';
import { TemporalPreviewResolution, temporalMotion } from '../src/engine/temporalPreviewPolicy';
import type { GpuFrameTiming } from '../src/engine/frameGpuTimer';

function setup() {
  const resolution = new TemporalPreviewResolution();
  resolution.setViewport({width: 1608, height: 1296});
  resolution.setMoving(true);
  return resolution;
}

function frames(resolution: TemporalPreviewResolution, count: number, time: number, gpu?: GpuFrameTiming) {
  for (let i = 0; i < count; i++) resolution.record(time, gpu);
}

it('reduces OIDN output when its work dominates instead of only reducing trace resolution', () => {
  const resolution = setup();
  const first = resolution.resolution!;
  frames(resolution, 2, 155, {totalMs: 145, pathTraceMs: 12, denoiseMs: 130, presentMs: 3});
  expect(resolution.resolution!.output.width).toBeLessThan(first.output.width);
  expect(resolution.resolution!.input.width).toBe(first.input.width);
});

it('reduces tracing when tracing dominates', () => {
  const resolution = setup();
  const first = resolution.resolution!;
  frames(resolution, 3, 85, {totalMs: 80, pathTraceMs: 65, denoiseMs: 12, presentMs: 3});
  expect(resolution.resolution!.input.width).toBeLessThan(first.input.width);
  expect(resolution.resolution!.output.width).toBe(first.output.width);
});

it('allows both resolutions to drop below the former trace floor without timestamps', () => {
  const resolution = setup();
  frames(resolution, 30, 100);
  const pair = resolution.resolution!;
  expect(pair.input.width).toBeLessThan(1608 / 3);
  expect(pair.output.width).toBeLessThan(1608);
  expect(pair.output.width).toBeLessThanOrEqual(pair.input.width * 3);
  expect(pair.output.height).toBeLessThanOrEqual(pair.input.height * 3);
});

it('does not jump to minimum quality when large fixed overhead makes the budget unreachable', () => {
  const resolution = setup();
  frames(resolution, 2, 200, {totalMs: 40, denoiseMs: 20, presentMs: 2});
  expect(resolution.resolution!.input.width).toBeGreaterThan(1608 * .125);
  expect(resolution.resolution!.output.width).toBeGreaterThan(1608 * .125);
});

it('waits for sustained headroom before increasing quality', () => {
  const resolution = setup();
  frames(resolution, 30, 100);
  const low = resolution.resolution;
  frames(resolution, 17, 15);
  expect(resolution.resolution).toBe(low);
  frames(resolution, 18, 15);
  expect(resolution.resolution).not.toBe(low);
});

it('uses the initial trace estimate once and replans for a changed viewport', () => {
  const resolution = setup();
  const initial = resolution.resolution!;
  resolution.estimate(500);
  const estimated = resolution.resolution!;
  expect(estimated.input.width).toBeLessThan(initial.input.width);
  const canvas = Object.create({width: 1608, height: 1296});
  resolution.setViewport(canvas);
  expect(resolution.resolution).toBe(estimated);
  resolution.estimate(20);
  expect(resolution.resolution).toBe(estimated);
  resolution.setViewport({width: 901, height: 601});
  expect(resolution.resolution!.output.width).toBe(901);
  resolution.setViewport({width: 8, height: 20});
  expect(resolution.resolution).toBeUndefined();
});

it('clears noisy streaks on a new interaction and ignores incomplete timings', () => {
  const resolution = setup();
  const pair = resolution.resolution;
  frames(resolution, 2, 80);
  resolution.setMoving(false);
  resolution.record(150);
  resolution.setMoving(true);
  frames(resolution, 1, NaN);
  frames(resolution, 2, 80);
  expect(resolution.resolution).toBe(pair);
  frames(resolution, 1, 80);
  expect(resolution.resolution).not.toBe(pair);
});

it('uses sustained presentation intervals but ignores resource preparation gaps after a size change', () => {
  const resolution = setup();
  const initial = resolution.resolution;
  for (let i = 0; i < 4; i++) resolution.record(45, undefined, 80);
  const reduced = resolution.resolution;
  expect(reduced).not.toBe(initial);
  resolution.record(45, undefined, 1000);
  frames(resolution, 2, 45);
  expect(resolution.resolution).toBe(reduced);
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
