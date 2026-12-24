import { temporalDenoiseEnabled } from '../src/engine/denoiserSettings';
import { expect, it } from 'vitest';
import { TemporalPreviewResolution, temporalMotion, PREVIEW_TARGET_FRAME_MS } from '../src/engine/temporalPreviewPolicy';
import type { GpuFrameTiming } from '../src/engine/frameGpuTimer';
import { pixels, type PreviewResolution } from '../src/engine/oidn3Resolution';

function setup(viewport = {width: 1608, height: 1296}) {
  const resolution = new TemporalPreviewResolution();
  resolution.setViewport(viewport);
  resolution.setMoving(true);
  return resolution;
}

function frames(resolution: TemporalPreviewResolution, count: number, time: number, gpu?: GpuFrameTiming) {
  for (let i = 0; i < count; i++) resolution.record(time, gpu);
}

function simulate(resolution: TemporalPreviewResolution, count: number, timing: (pair: PreviewResolution) => number) {
  const visited = new Set<PreviewResolution>();
  for (let i = 0; i < count; i++) {
    const pair = resolution.resolution!;
    visited.add(pair);
    resolution.record(timing(pair));
  }
  return visited;
}

it('reduces OIDN output when its work dominates instead of only reducing trace resolution', () => {
  const resolution = setup();
  const first = resolution.resolution!;
  frames(resolution, 9, 155, {totalMs: 145, pathTraceMs: 12, denoiseMs: 130, presentMs: 3});
  expect(resolution.resolution!.output.width).toBeLessThan(first.output.width);
  expect(resolution.resolution!.input.width).toBe(first.input.width);
});

it('reduces tracing when tracing dominates', () => {
  const resolution = setup();
  const first = resolution.resolution!;
  frames(resolution, 23, 85, {totalMs: 80, pathTraceMs: 65, denoiseMs: 12, presentMs: 3});
  expect(resolution.resolution!.input.width).toBeLessThan(first.input.width);
  expect(resolution.resolution!.output.width).toBe(first.output.width);
});

it('can reach below the former trace floor when a lower resolution actually saves time', () => {
  const resolution = setup();
  const initial = resolution.resolution!;
  const timing = (pair: PreviewResolution) => 5 + 180 * pixels(pair.input) / pixels(initial.input) + 180 * pixels(pair.output) / pixels(initial.output);
  simulate(resolution, 160, timing);
  const pair = resolution.resolution!;
  expect(pair.input.width).toBeLessThan(1608 / 3);
  expect(pair.output.width).toBeLessThan(1608);
  expect(pair.output.width).toBeLessThanOrEqual(pair.input.width * 3);
  expect(pair.output.height).toBeLessThanOrEqual(pair.input.height * 3);
  expect(timing(pair)).toBeLessThan(PREVIEW_TARGET_FRAME_MS * 1.05);
  expect(simulate(resolution, 100, timing)).toEqual(new Set([pair]));
});

it('rolls back an ineffective downshift and holds quality under a persistent unscalable bottleneck', () => {
  const resolution = setup();
  const first = resolution.resolution;
  frames(resolution, 23, 100); // Even without GPU timing we can try reducing pixel work.
  expect(resolution.resolution).not.toBe(first);
  frames(resolution, 16, 100); // The actual duration did not improve.
  expect(resolution.resolution).toBe(first);
  expect(simulate(resolution, 500, () => 100)).toEqual(new Set([first]));
});

it('holds steady when large fixed overhead leaves too little adjustable work', () => {
  const resolution = setup();
  const first = resolution.resolution;
  frames(resolution, 200, 200, {totalMs: 40, denoiseMs: 20, presentMs: 2});
  expect(resolution.resolution).toBe(first);
});

it('rejects a failed upshift once, holds the tested tier, and retries only after sustained faster work', () => {
  const resolution = setup({width: 32, height: 32});
  const initial = resolution.resolution!;
  expect(initial.input.width).toBe(16);
  // The measured cost at the higher tier is much larger than the pixel prediction.
  const visited = simulate(resolution, 120, pair => pair === initial ? 25 : 105);
  expect(visited.size).toBe(2);
  expect(resolution.resolution).toBe(initial);
  expect(simulate(resolution, 500, pair => pair === initial ? 25 : 105)).toEqual(new Set([initial]));
  // The scene has become cheaper and the returned-to tier now has sustained headroom.
  simulate(resolution, 180, pair => pair === initial ? 15 : 40);
  const higher = resolution.resolution!;
  expect(higher.input.width).toBe(32);
  expect(simulate(resolution, 100, pair => pair === initial ? 15 : 40)).toEqual(new Set([higher]));
});

it('does not keep revisiting a high tier that became too slow after an accepted upshift', () => {
  const resolution = setup({width: 32, height: 32});
  const initial = resolution.resolution!;
  simulate(resolution, 100, pair => pair === initial ? 15 : 40);
  const higher = resolution.resolution!;
  expect(higher.input.width).toBe(32);
  // A load increase makes the higher tier unsuitable. The controller can check recovery
  // once, but must then keep the measured lower tier for this workload.
  simulate(resolution, 220, pair => pair.input.width === 16 ? 15 : 105);
  expect(resolution.resolution).toBe(initial);
  expect(simulate(resolution, 500, pair => pair.input.width === 16 ? 15 : 105)).toEqual(new Set([initial]));
});

it('reopens a blocked downshift when adjustable work materially increases', () => {
  const resolution = setup();
  const initial = resolution.resolution!;
  simulate(resolution, 150, () => 100);
  expect(resolution.resolution).toBe(initial);
  const timing = (pair: PreviewResolution) => 6 + 110 * pixels(pair.input) / pixels(initial.input) + 80 * pixels(pair.output) / pixels(initial.output);
  simulate(resolution, 250, timing);
  const reduced = resolution.resolution!;
  expect(reduced).not.toBe(initial);
  expect(timing(reduced)).toBeLessThan(PREVIEW_TARGET_FRAME_MS * 1.05);
});

it('ignores initialization, isolated slow frames, and small variations around the target', () => {
  const resolution = setup();
  const initial = resolution.resolution;
  frames(resolution, 1, 1500);
  frames(resolution, 1, 200);
  for (let i = 0; i < 60; i++) {
    frames(resolution, 4, 66);
    frames(resolution, 3, 140);
  }
  expect(resolution.resolution).toBe(initial);
});

it('keeps a previously settled tier through a single window of pacing stalls', () => {
  const resolution = setup();
  const pair = resolution.resolution;
  frames(resolution, 16, 65);
  frames(resolution, 7, 85);
  frames(resolution, 35, 65);
  expect(resolution.resolution).toBe(pair);
});

it('returns to the measured size when a trial cannot prepare or render', () => {
  const resolution = setup({width: 32, height: 32});
  const initial = resolution.resolution!;
  frames(resolution, 23, 25);
  expect(resolution.resolution).not.toBe(initial);
  expect(resolution.rejectPendingTrial()).toBe(true);
  expect(resolution.resolution).toBe(initial);
  expect(resolution.rejectPendingTrial()).toBe(false);
  expect(simulate(resolution, 100, () => 25)).toEqual(new Set([initial]));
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

it('keeps observations across short input gaps without counting time spent idle', () => {
  const resolution = setup();
  const initial = resolution.resolution;
  for (let i = 0; i < 23; i++) {
    resolution.setMoving(false);
    resolution.record(2000);
    resolution.setMoving(true);
    resolution.record(90, undefined, 2000); // The interval spans an input gap.
  }
  expect(resolution.resolution).not.toBe(initial);
});

it('uses settled presentation intervals as well as fenced frame times', () => {
  const resolution = setup();
  const initial = resolution.resolution;
  for (let i = 0; i < 23; i++) resolution.record(45, undefined, 90);
  const reduced = resolution.resolution;
  expect(reduced).not.toBe(initial);
  resolution.record(45, undefined, 1000); // The size changed; this could be resource preparation.
  frames(resolution, 15, 45);
  expect(resolution.resolution).toBe(reduced);
});

it('re-evaluates rejected tiers on an explicit camera or scene cut', () => {
  const resolution = setup({width: 32, height: 32});
  const initial = resolution.resolution!;
  simulate(resolution, 120, pair => pair === initial ? 25 : 105);
  expect(resolution.resolution).toBe(initial);
  resolution.resetMeasurements();
  simulate(resolution, 150, pair => pair === initial ? 25 : 45);
  expect(resolution.resolution!.input.width).toBe(32);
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
