import {expect, it, vi} from 'vitest';
import schedule from '../../tests/fixtures/display-schedule.json';
import {
  HANDOFF_DEADLINE_MS, HANDOFF_FADE_MS, DEFAULT_HANDOFF_SAMPLES, TemporalHandoff, type HandoffFrame,
} from '../src/engine/temporalHandoff';

const contract = schedule.temporalContract;

interface FakeRender { frame: HandoffFrame }
interface Snapshot { id: string }

function fixture({filter = true, denoise = true, maxSamples = 16, canFade = false, minSamples = DEFAULT_HANDOFF_SAMPLES} = {}) {
  const final: FakeRender = {frame: {complete: true, samples: 1, maxSamples, denoisedSamples: 0, finished: false}};
  let time = 0;
  let presenter: ((render: FakeRender) => FakeRender | undefined) | undefined;
  const capture = Promise.withResolvers<Snapshot | null>();
  const fadeDone = Promise.withResolvers<void>();
  const fade = {finished: fadeDone.promise, cancel: vi.fn()};
  const options = {
    final,
    now: () => time,
    inspect: (render: FakeRender) => render.frame,
    denoise: () => ({enabled: denoise, whileConverging: filter}),
    minSamples: () => minSamples,
    present: vi.fn((render: FakeRender) => render),
    setPresenter: vi.fn((next?: typeof presenter) => { presenter = next; }),
    canFade: () => canFade,
    capture: vi.fn(() => capture.promise),
    fade: vi.fn(() => fade),
  };
  const handoff = new TemporalHandoff<FakeRender, Snapshot>(options);
  return {
    handoff, final, options, capture, fade, fadeDone,
    setTime(value: number) { time = value; },
    tick(render: FakeRender = final) { return presenter?.(render); },
    get presenter() { return presenter; },
  };
}

/** Lets resolved captures and fades reach the handoff. */
const settle = () => new Promise(resolve => setTimeout(resolve, 0));

/** Puts a temporal frame on the canvas and stops motion. */
function hold(f: ReturnType<typeof fixture>) {
  f.handoff.temporalPresented();
  f.handoff.motionStopped();
  expect(f.handoff.waiting).toBe(true);
}

it('uses the default two-sample threshold and transition deadline', () => {
  expect(HANDOFF_DEADLINE_MS).toBe(contract.handoffDeadlineMs);
  expect(DEFAULT_HANDOFF_SAMPLES).toBe(contract.viewerHandoffSamples);
});

it.each(schedule.viewportTemporalHandoff)('$name', row => {
  const f = fixture({filter: row.filter, minSamples: row.minSamples, maxSamples: row.maxSamples});
  hold(f);
  const frame = f.final.frame;
  for (const [index, event] of row.events.entries()) {
    if (event === 'filtered') frame.denoisedSamples = 1;
    if (event === 'filteredTwo') frame.denoisedSamples = 2;
    if (event === 'filteredFour') frame.denoisedSamples = 4;
    if (event === 'eight') frame.samples = 8;
    if (event === 'two') frame.samples = 2;
    if (event === 'three') frame.samples = 3;
    if (event === 'four') frame.samples = 4;
    if (event.endsWith('Timeout') || event === 'timeout') f.setTime(contract.handoffDeadlineMs);
    if (event === 'staleTimeout') frame.complete = false;
    if (event === 'complete') frame.complete = true;
    if (event === 'finished') frame.finished = true;
    const render = event === 'preview' ? {frame: {...frame}} : f.final;
    expect(Boolean(f.tick(render))).toBe(row.presented[index]);
  }
  expect(f.options.present).toHaveBeenCalledTimes(row.presented.filter(Boolean).length);
  expect(f.handoff.waiting).toBe(false);
  expect(f.presenter).toBeUndefined();
});

it('holds only a temporal image that is on the canvas', () => {
  const f = fixture();
  f.handoff.motionStopped();
  expect(f.handoff.waiting).toBe(false);
  expect(f.options.setPresenter).not.toHaveBeenCalled();
});

it('gives a newly presented temporal image ownership of the canvas during a handoff', () => {
  const f = fixture();
  hold(f);
  f.handoff.temporalPresented();
  expect(f.handoff.waiting).toBe(false);
  expect(f.presenter).toBeUndefined();
  expect(f.options.present).not.toHaveBeenCalled();
  f.handoff.motionStopped();
  expect(f.handoff.waiting).toBe(true);
});

it('restores ordinary presentation when cancelled or when the final render fails', () => {
  const cancelled = fixture();
  hold(cancelled);
  cancelled.handoff.cancel();
  expect(cancelled.handoff.waiting).toBe(false);
  expect(cancelled.presenter).toBeUndefined();
  cancelled.handoff.motionStopped();
  expect(cancelled.handoff.waiting).toBe(false);

  const failed = fixture();
  failed.handoff.temporalPresented();
  failed.handoff.finalFailed();
  failed.handoff.motionStopped();
  expect(failed.handoff.waiting).toBe(true);
  failed.handoff.finalFailed();
  expect(failed.handoff.waiting).toBe(false);
  expect(failed.presenter).toBeUndefined();
});

it('keeps an unheld temporal image across display setting changes but drops a held one', () => {
  const f = fixture();
  f.handoff.temporalPresented();
  f.handoff.settingsChanged();
  f.handoff.motionStopped();
  expect(f.handoff.waiting).toBe(true);
  f.handoff.settingsChanged();
  expect(f.handoff.waiting).toBe(false);
  expect(f.presenter).toBeUndefined();
});

it('does not capture a snapshot when the display cannot fade', () => {
  const f = fixture({canFade: false, minSamples: 1});
  hold(f);
  f.final.frame.denoisedSamples = 1;
  expect(f.tick()).toBe(f.final);
  expect(f.options.capture).not.toHaveBeenCalled();
  expect(f.options.fade).not.toHaveBeenCalled();
});

it('waits for the snapshot, then fades it out over the final image', async () => {
  const f = fixture({canFade: true, minSamples: 1});
  hold(f);
  expect(f.options.capture).toHaveBeenCalledOnce();
  f.final.frame.denoisedSamples = 1;
  expect(f.tick()).toBeUndefined();

  const snapshot = {id: 'temporal'};
  f.capture.resolve(snapshot);
  await settle();
  expect(f.tick()).toBe(f.final);
  expect(f.options.fade).toHaveBeenCalledWith(snapshot, HANDOFF_FADE_MS);
  expect(f.presenter).toBeUndefined();

  f.fadeDone.resolve();
  await settle();
  expect(f.fade.cancel).toHaveBeenCalledOnce();
});

it('presents without a fade when the snapshot is late or a temporal frame interrupts the fade', async () => {
  const late = fixture({canFade: true, minSamples: 1});
  hold(late);
  late.final.frame.denoisedSamples = 1;
  late.setTime(HANDOFF_DEADLINE_MS);
  expect(late.tick()).toBe(late.final);
  late.capture.resolve({id: 'late'});
  await settle();
  expect(late.options.fade).not.toHaveBeenCalled();

  const interrupted = fixture({canFade: true, minSamples: 1});
  hold(interrupted);
  interrupted.capture.resolve({id: 'temporal'});
  await settle();
  interrupted.final.frame.denoisedSamples = 1;
  interrupted.tick();
  expect(interrupted.options.fade).toHaveBeenCalledOnce();
  interrupted.handoff.temporalPresented();
  expect(interrupted.fade.cancel).toHaveBeenCalledOnce();
  interrupted.fadeDone.resolve();
  await settle();
  expect(interrupted.fade.cancel).toHaveBeenCalledOnce();
});

it('keeps holding when the display does not show the final render', () => {
  const f = fixture({minSamples: 1});
  hold(f);
  f.final.frame.denoisedSamples = 1;
  f.options.present.mockReturnValueOnce(undefined as unknown as FakeRender);
  expect(f.tick()).toBeUndefined();
  expect(f.handoff.waiting).toBe(true);
  expect(f.tick()).toBe(f.final);
  expect(f.handoff.waiting).toBe(false);
});
