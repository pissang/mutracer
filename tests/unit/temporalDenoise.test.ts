import {expect, it} from 'vitest';
import {FrameHistory, frameInfoSlots} from '../../src/temporal/frameHistory';
import {normalizeTemporalOptions} from '../../src/temporal/options';
import {Render} from '../../src/main';
import {BuiltinTemporalDenoiser} from '../../src/temporal/builtin';
import {renderFixture} from '../helpers/renderPipeline';

it('rejects new work after dispose', async () => {
  const {engine} = renderFixture();
  const render = new Render(engine);
  const temporal = new BuiltinTemporalDenoiser(engine, {spatial: null});
  temporal.attach(render);
  temporal.dispose();
  expect(() => temporal.dispose()).not.toThrow();
  for (const work of [temporal.push(render), temporal.drain().next(), temporal.flush().next()]) await expect(work).rejects.toThrow(/disposed/);
  expect(() => temporal.attach(render)).toThrow(/disposed/);
  render.dispose(); engine.dispose();
});

it('gives the operation lock to the first call of a turn', async () => {
  const {engine} = renderFixture();
  const render = new Render(engine);
  const temporal = new BuiltinTemporalDenoiser(engine, {spatial: null});
  temporal.attach(render);
  const first = (start: () => Promise<unknown>) => start().then(() => 'ok', (error: Error) => error.message);
  for (const [start, later] of [
    [() => temporal.push(render), () => temporal.push(render)],
    [() => temporal.push(render), () => temporal.flush().next()],
  ] as const) {
    const a = first(start);
    const b = first(later);
    expect(await b).toMatch(/A temporal push is already active/);
    expect(await a).not.toMatch(/already active/);
  }
  temporal.dispose(); render.dispose(); engine.dispose();
});

it('bounds display reuse across exposure ramps, reversals and cuts without breaking HDR', () => {
  const {engine} = renderFixture();
  const history = new FrameHistory(5);
  const base = engine.display._snapshotSettings();
  for (const [index, toneMappingExposure] of [1, 1.003, 1, 1, 1].entries()) {
    const settings = {...base, toneMappingExposure, contrast: base.contrast + Number(index >= 3)};
    history.set(index, {index, samples: 1, settings, epoch: Number(index === 4), lightingRevision: 0}, true);
  }
  expect(history.canReusePost(0, 1)).toBe(true);
  expect(history.canReusePost(2, 1)).toBe(true);
  expect(history.canReusePost(0, 2)).toBe(false);
  expect(history.canReusePost(2, 3)).toBe(false);
  expect(history.epoch(0)).toBe(history.epoch(3));
  expect(history.canReusePost(3, 4)).toBe(false);
  engine.dispose();
});

it('bounds metadata while preserving the oldest delayed stability tap', () => {
  const {engine} = renderFixture();
  const settings = engine.display._snapshotSettings();
  const fill = (history: FrameHistory, count: number) => {
    for (let i = 0; i < count; i++) {
      history.set(i, {index: i + 7, epoch: i, lightingRevision: i + 1, samples: i + 2, settings});
    }
  };
  const offline = new FrameHistory(frameInfoSlots(normalizeTemporalOptions({strength: 1, reflectionMotion: true})));
  fill(offline, 200);
  expect(() => offline.get(0)).toThrow(/Missing/);
  // At input 199, output 164 still needs the past stability tap at 148.
  expect(offline.epoch(148)).toBe(148);
  expect(offline.get(164).index).toBe(171);
  engine.dispose();
});
