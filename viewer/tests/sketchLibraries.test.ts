import { afterEach, expect, it, vi } from 'vitest';
import { createSketchLibraries } from '../src/engine/sketchLibraries';

afterEach(() => vi.unstubAllGlobals());

it('only fetches approved libraries that the sketch declares', async () => {
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  const load = createSketchLibraries(vi.fn());
  expect(await load()).toEqual({});
  expect(await load([])).toEqual({});
  for (const bad of ['rapier', null, ['rapier-soft'], ['rapier', 'https://example.org/x'], ['constructor']])
    await expect(load(bad)).rejects.toThrow(/requires/);
  expect(fetch).not.toHaveBeenCalled();
});

it('shares one initialized module across concurrent loads and records CLI dependencies', async () => {
  const fetch = vi.fn().mockResolvedValue(new Response('test'));
  vi.stubGlobal('fetch', fetch);
  const init = vi.fn(), read = vi.fn(async () => ({ init }));
  const load = createSketchLibraries(read), assets = new Map();
  const [a, b] = await Promise.all([load(['rapier']), load(['rapier'], assets)]);
  expect(a.RAPIER).toBe(b.RAPIER);
  expect(init).toHaveBeenCalledOnce();
  expect(fetch).toHaveBeenCalledOnce();
  expect(read).toHaveBeenCalledOnce();
  expect(assets.size).toBe(1);
  const [[path, integrity]] = assets;
  expect(path).toBe('@dimforge/rapier3d-compat@0.21.0/dist/rapier.mjs');
  expect(integrity).toMatch(/^sha256-/);
  expect(fetch).toHaveBeenCalledWith('https://cdn.jsdelivr.net/npm/' + path, expect.objectContaining({ integrity }));
});

it('retries after failure and checks the same integrity on the fallback CDN', async () => {
  const fetch = vi.fn().mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce(new Response(null, {status: 503}))
    .mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(new Response('test'));
  vi.stubGlobal('fetch', fetch);
  const load = createSketchLibraries(async () => ({ init: vi.fn() }));
  await expect(load(['rapier'])).rejects.toThrow(/Rapier/);
  expect((await load(['rapier'])).RAPIER).toBeDefined();
  expect(fetch.mock.calls[3][0]).toMatch(/^https:\/\/unpkg.com\//);
  expect(fetch.mock.calls[3][1].integrity).toBe(fetch.mock.calls[0][1].integrity);
});
