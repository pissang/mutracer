import schedule from '../../tests/fixtures/display-schedule.json';
import { temporalDenoiseEnabled } from '../src/engine/denoiserSettings';
import { expect, it } from 'vitest';
import { StationaryPreview, TemporalPreviewResolution, temporalMotion, DEFAULT_PREVIEW_FRAME_BUDGET_MS } from '../src/engine/temporalPreviewPolicy';
import type { GpuFrameTiming } from '../src/engine/frameGpuTimer';
import { pixels, type PreviewResolution } from '../src/engine/oidn3Resolution';

const LEGACY_TEST_BUDGET_MS = 1000 / 15;

function setup(viewport = {width: 1608, height: 1296}) {
  const resolution = new TemporalPreviewResolution();
  resolution.setFrameBudget(LEGACY_TEST_BUDGET_MS);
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

it('defaults to a 100 ms frame budget and re-evaluates the same workload when the budget changes', () => {
  const resolution = new TemporalPreviewResolution();
  expect(DEFAULT_PREVIEW_FRAME_BUDGET_MS).toBe(100);
  resolution.setViewport({width: 1608, height: 1296});
  resolution.setMoving(true);
  const initial = resolution.resolution;
  frames(resolution, 60, 90, {totalMs: 80, pathTraceMs: 20, denoiseMs: 58, presentMs: 2});
  expect(resolution.resolution).toBe(initial);
  resolution.setFrameBudget(50);
  frames(resolution, 9, 90, {totalMs: 80, pathTraceMs: 20, denoiseMs: 58, presentMs: 2});
  expect(resolution.resolution).not.toBe(initial);
  resolution.setFrameBudget(100);
  const reduced = resolution.resolution;
  frames(resolution, 60, 95, {totalMs: 60, pathTraceMs: 30, denoiseMs: 28, presentMs: 2});
  // The lower budget's in-flight trial cannot roll back the current resolution after a retarget.
  expect(resolution.resolution).toBe(reduced);
  frames(resolution, 60, 80, {totalMs: 60, pathTraceMs: 30, denoiseMs: 28, presentMs: 2});
  expect(resolution.resolution!.output.width).toBeGreaterThan(reduced!.output.width);
});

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

it('spends spare trace capacity when OIDN output must shrink to meet the budget', () => {
  const resolution = setup();
  resolution.setFrameBudget(100);
  const initial = resolution.resolution!;
  const visited = new Set<PreviewResolution>();
  for (let i = 0; i < 250; i++) {
    const pair = resolution.resolution!;
    const trace = 8 * pixels(pair.input) / pixels(initial.input);
    const denoise = 100 * pixels(pair.output) / pixels(initial.output);
    const frame = 5 + trace + denoise;
    resolution.record(frame, {totalMs: trace + denoise, denoiseMs: denoise});
    if (i >= 60) {
      visited.add(pair);
      expect(frame).toBeLessThanOrEqual(100);
    }
  }
  expect(visited.size).toBe(1);
  expect(resolution.resolution).toMatchObject({scale: .7, outputScale: .85});
});

it('finds a sustainable upgrade even if adjacent windows favor different tiers', () => {
  const resolution = setup();
  resolution.setFrameBudget(100);
  const initial = resolution.resolution!;
  const settled = new Set<PreviewResolution>();
  for (let i = 0; i < 300; i++) {
    const pair = resolution.resolution!;
    const trace = (Math.floor(i / 7) % 2 ? 34 : 25) * pixels(pair.input) / pixels(initial.input);
    resolution.record(20 + trace, {totalMs: 15 + trace, denoiseMs: 15});
    if (i >= 100) settled.add(pair);
  }
  expect(settled.size).toBe(1);
  expect(resolution.resolution).toMatchObject({scale: .7, outputScale: 1});
});

it('counts a stall spanning a fence and the next presentation only once', () => {
  const resolution = setup();
  const first = resolution.resolution;
  frames(resolution, 2, 65);
  for (let i = 0; i < 210; i++) {
    const phase = i % 7;
    resolution.record(phase === 0 || phase === 3 ? 170 : 65, undefined, phase === 1 || phase === 4 ? 170 : 65);
    expect(resolution.resolution).toBe(first);
  }
});

it('keeps a settled size through one severe window but responds to sustained pressure', () => {
  const resolution = setup();
  const first = resolution.resolution;
  frames(resolution, 37, 65);
  frames(resolution, 7, 220);
  expect(resolution.resolution).toBe(first);
  frames(resolution, 35, 65);
  expect(resolution.resolution).toBe(first);
  frames(resolution, 21, 130);
  expect(resolution.resolution).not.toBe(first);
});

it('resolves conflicting trial timings before rejecting a quality upgrade', () => {
  const resolution = setup({width: 32, height: 32});
  frames(resolution, 23, 25);
  const higher = resolution.resolution!;
  expect(higher.input.width).toBe(32);
  frames(resolution, 9, 130);
  frames(resolution, 7, 58);
  expect(resolution.resolution).toBe(higher);
  frames(resolution, 120, 58);
  expect(resolution.resolution).toBe(higher);
});

it('holds the best measured tier through periodic load and occasional spikes', () => {
  const resolution = setup();
  resolution.setFrameBudget(40);
  const initial = resolution.resolution!;
  const tail = new Set<PreviewResolution>();
  for (let i = 0; i < 360; i++) {
    const pair = resolution.resolution!;
    const load = 1 + .08 * Math.sin(i * .17);
    const trace = 30 * load * pixels(pair.input) / pixels(initial.input);
    const denoise = 60 * load * pixels(pair.output) / pixels(initial.output);
    resolution.record(4 + trace + denoise + (i % 37 === 4 ? 80 : 0), {totalMs: trace + denoise, denoiseMs: denoise});
    if (i >= 170) tail.add(pair);
  }
  expect(tail.size).toBe(1);
  expect(resolution.resolution).toMatchObject({scale: .28, outputScale: .6});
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
  expect(timing(pair)).toBeLessThan(LEGACY_TEST_BUDGET_MS * 1.05);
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

it('recovers previously visited quality when temporary load vanishes during a downshift', () => {
  const resolution = setup();
  const initial = resolution.resolution!;
  frames(resolution, 9, 140, {totalMs: 106, denoiseMs: 65, presentMs: 1});
  expect(resolution.resolution).not.toBe(initial);
  // The earlier load has disappeared. The real stage costs now have substantial
  // fixed components, so linear pixel estimates overstate the cost of recovery.
  const sizes = new Set<PreviewResolution>();
  for (let i = 0; i < 220; i++) {
    sizes.add(resolution.resolution!);
    resolution.record(58, {totalMs: 29, denoiseMs: 16, presentMs: 1});
  }
  expect(resolution.resolution).toBe(initial);
  expect(sizes.size).toBeLessThanOrEqual(5);
  frames(resolution, 500, 58, {totalMs: 29, denoiseMs: 16, presentMs: 1});
  expect(resolution.resolution).toBe(initial);
});

it('can recover quality at the edge of the frame budget without accepting a slower cadence', () => {
  const resolution = setup();
  const initial = resolution.resolution!;
  frames(resolution, 9, 140, {totalMs: 106, denoiseMs: 65, presentMs: 1});
  const reduced = resolution.resolution!;
  // Fixed pacing holds this tier and its higher neighbors just above the exact target.
  frames(resolution, 400, 67, {totalMs: 13, denoiseMs: 7, presentMs: 1});
  const recovered = resolution.resolution!;
  expect(recovered.input.width).toBeGreaterThanOrEqual(reduced.input.width);
  expect(recovered.output.width).toBeGreaterThan(reduced.output.width);
  expect(recovered.output.width).toBeLessThanOrEqual(initial.output.width);
  frames(resolution, 300, 67, {totalMs: 13, denoiseMs: 7, presentMs: 1});
  expect(resolution.resolution).toBe(recovered);
});

it('rejects a recovery probe once when the actual workload has not become cheaper', () => {
  const resolution = setup();
  const initial = resolution.resolution!;
  frames(resolution, 9, 140, {totalMs: 106, denoiseMs: 65, presentMs: 1});
  const reduced = resolution.resolution!;
  frames(resolution, 16, 58, {totalMs: 29, denoiseMs: 16, presentMs: 1});
  const visited = new Set<PreviewResolution>();
  for (let i = 0; i < 250; i++) {
    const pair = resolution.resolution!;
    visited.add(pair);
    if (pair === reduced) resolution.record(58, {totalMs: 29, denoiseMs: 16, presentMs: 1});
    else resolution.record(115, {totalMs: 100, denoiseMs: 70, presentMs: 1});
  }
  expect(visited.size).toBe(2);
  expect(resolution.resolution).toBe(reduced);
  frames(resolution, 500, 58, {totalMs: 29, denoiseMs: 16, presentMs: 1});
  expect(resolution.resolution).toBe(reduced);
});

it('reopens recovery when GPU work falls even though frame pacing stays fixed', () => {
  const resolution = setup();
  const initial = resolution.resolution!;
  frames(resolution, 9, 140, {totalMs: 106, denoiseMs: 65, presentMs: 1});
  const reduced = resolution.resolution!;
  frames(resolution, 16, 58, {totalMs: 29, denoiseMs: 16, presentMs: 1});
  for (let i = 0; i < 150; i++) {
    const pair = resolution.resolution!;
    if (pair === reduced) resolution.record(58, {totalMs: 29, denoiseMs: 16, presentMs: 1});
    else resolution.record(115, {totalMs: 100, denoiseMs: 70, presentMs: 1});
  }
  expect(resolution.resolution).toBe(reduced);
  // CPU pacing is unchanged, but GPU work now costs much less at the same size.
  frames(resolution, 250, 58, {totalMs: 13, denoiseMs: 7, presentMs: 1});
  expect(resolution.resolution!.output.width).toBe(initial.output.width);
  expect(resolution.resolution!.input.width).toBeGreaterThanOrEqual(initial.input.width);
});

it('recovers quality on a fixed-cost plateau even when the target remains unreachable', () => {
  const resolution = setup();
  const initial = resolution.resolution!;
  frames(resolution, 9, 140, {totalMs: 106, denoiseMs: 65, presentMs: 1});
  expect(resolution.resolution).not.toBe(initial);
  // The CPU or pacing overhead now pins frame time to 80 ms at every resolution.
  frames(resolution, 500, 80, {totalMs: 21, denoiseMs: 12, presentMs: 1});
  expect(resolution.resolution).toBe(initial);
  frames(resolution, 500, 80, {totalMs: 21, denoiseMs: 12, presentMs: 1});
  expect(resolution.resolution).toBe(initial);
});

it('recovers quality on an empirically demonstrated plateau without GPU timestamps', () => {
  const resolution = setup();
  const initial = resolution.resolution!;
  frames(resolution, 9, 140);
  expect(resolution.resolution).not.toBe(initial);
  // Frame time is fixed at 80 ms regardless of pixels. A further downshift establishes
  // the bottleneck empirically, even when the GPU pass timing is unavailable.
  frames(resolution, 500, 80);
  expect(resolution.resolution).toBe(initial);
  frames(resolution, 300, 80);
  expect(resolution.resolution).toBe(initial);
});

it('does not accumulate small frame-time losses across plateau recovery probes', () => {
  const resolution = setup();
  frames(resolution, 9, 140, {totalMs: 106, denoiseMs: 65, presentMs: 1});
  const reduced = resolution.resolution!;
  const timing = (pair: PreviewResolution) => 80 + 6 * Math.max(0,
    pair.input.width / reduced.input.width - 1 + pair.output.width / reduced.output.width - 1);
  for (let i = 0; i < 600; i++) resolution.record(timing(resolution.resolution!), {totalMs: 21, denoiseMs: 12, presentMs: 1});
  const settled = resolution.resolution!;
  expect(timing(settled)).toBeLessThanOrEqual(84);
  for (let i = 0; i < 500; i++) resolution.record(timing(resolution.resolution!), {totalMs: 21, denoiseMs: 12, presentMs: 1});
  expect(resolution.resolution).toBe(settled);
});

it('allows reducing OIDN output after a trace-only reduction has no effect', () => {
  const resolution = setup();
  const initial = resolution.resolution!;
  for (let i = 0; i < 400; i++) {
    const pair = resolution.resolution!;
    const reconstruction = 25 * pixels(pair.output) / pixels(initial.output);
    // Tracing costs 60 ms regardless of its raster size, but reconstruction scales.
    resolution.record(65 + reconstruction, {totalMs: 61 + reconstruction, denoiseMs: reconstruction, presentMs: 1});
  }
  const reduced = resolution.resolution!;
  expect(reduced.input).toEqual(initial.input);
  expect(reduced.output.width).toBeLessThan(initial.output.width);
  const reconstruction = 25 * pixels(reduced.output) / pixels(initial.output);
  frames(resolution, 200, 65 + reconstruction, {totalMs: 61 + reconstruction, denoiseMs: reconstruction, presentMs: 1});
  expect(resolution.resolution).toBe(reduced);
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
  expect(timing(reduced)).toBeLessThan(LEGACY_TEST_BUDGET_MS * 1.05);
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

it('keeps updating a stationary preview only until the requested samples have been presented', () => {
  const preview = new StationaryPreview();
  const pose = {camera: 1, scene: 1};
  expect(preview.next(false, false, pose, 2)).toBe('handoff');
  expect(preview.next(true, true, pose, 2)).toBe('preview');
  preview.presented(1);
  expect(preview.next(false, true, pose, 2)).toBe('preview');
  expect(preview.samples).toBe(0);
  preview.presented(1);
  expect(preview.next(false, true, {...pose}, 2)).toBe('preview');
  expect(preview.next(false, true, pose, 2)).toBe('preview');
  preview.presented(1);
  expect(preview.next(false, true, pose, 2)).toBe('finished');
  expect(preview.next(false, true, pose, 3)).toBe('preview');
  expect(preview.samples).toBe(2);
  expect(preview.next(false, false, pose, 3)).toBe('handoff');
  expect(preview.samples).toBeUndefined();
});

it('restarts the stationary sample budget after motion, a camera change or a scene edit', () => {
  const preview = new StationaryPreview();
  for (const pose of [{camera: 1, scene: 1}, {camera: 2, scene: 1}, {camera: 2, scene: 2}]) {
    expect(preview.next(false, true, pose, 1)).toBe('preview');
    preview.presented(1);
    expect(preview.next(false, true, pose, 1)).toBe('finished');
  }
  const pose = {camera: 2, scene: 2};
  expect(preview.next(true, true, pose, 1)).toBe('preview');
  expect(preview.next(false, true, pose, 1)).toBe('preview');
  expect(preview.samples).toBe(0);
});

it('counts only presented samples toward the stationary preview limit', () => {
  const preview = new StationaryPreview();
  const pose = {camera: 1, scene: 1};
  const {limit, presented, expectedSamples} = schedule.stationaryPreview;
  presented.forEach((samples, i) => {
    expect(preview.next(false, true, pose, limit)).toBe('preview');
    if (samples) preview.presented(samples);
    expect(preview.samples).toBe(expectedSamples[i]);
  });
  expect(preview.next(false, true, pose, limit)).toBe('finished');
});
