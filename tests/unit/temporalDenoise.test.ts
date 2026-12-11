import {expect, it} from 'vitest';
import {Render} from '../../src/main';
import {TemporalDenoiser} from '../../src/temporal';
import {renderFixture} from '../helpers/renderPipeline';

it('rejects denoise() in offline mode, where output trails input', async () => {
  const {engine} = renderFixture();
  const render = new Render(engine);
  const temporal = new TemporalDenoiser(engine, {denoiser: null});
  temporal.attach(render);
  await expect(temporal.denoise(render)).rejects.toThrow(/only in interactive mode/);
  temporal.dispose(); render.dispose(); engine.dispose();
});

it('rejects new work after dispose and shares a pending preparation', async () => {
  const {engine} = renderFixture();
  const render = new Render(engine);
  const temporal = new TemporalDenoiser(engine, {mode: 'interactive', denoiser: null});
  temporal.attach(render);
  const preparation = temporal.prepare(render);
  expect(temporal.prepare(render)).toBe(preparation);
  await preparation.catch(() => {});
  temporal.dispose();
  expect(() => temporal.dispose()).not.toThrow();
  for (const work of [temporal.push(render), temporal.prepare(render), temporal.denoise(render),
    temporal.drain().next(), temporal.flush().next()]) await expect(work).rejects.toThrow(/disposed/);
  expect(() => temporal.attach(render)).toThrow(/disposed/);
  render.dispose(); engine.dispose();
});

it('gives the operation lock to the first call of a turn', async () => {
  const {engine} = renderFixture();
  const render = new Render(engine);
  const temporal = new TemporalDenoiser(engine, {mode: 'interactive', denoiser: null});
  temporal.attach(render);
  const first = (start: () => Promise<unknown>) => start().then(() => 'ok', (error: Error) => error.message);
  for (const [start, later] of [
    [() => temporal.denoise(render), () => temporal.push(render)],
    [() => temporal.push(render), () => temporal.denoise(render)],
    [() => temporal.denoise(render), () => temporal.prepare(render)],
    [() => temporal.denoise(render), () => temporal.flush().next()],
  ] as const) {
    const a = first(start);
    const b = first(later);
    expect(await b).toMatch(/A temporal push is already active/);
    expect(await a).not.toMatch(/already active/);
  }
  temporal.dispose(); render.dispose(); engine.dispose();
});
