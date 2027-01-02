import { expect, it, vi } from 'vitest';
import * as THREE from 'three';
import { setupSketch, loaders } from '../src/engine/sketchModule';
import { describeModel } from '../src/engine/describeModel';
import { disposeScene } from '../src/engine/disposeScene';

const load = loaders('https://example.org/', new AbortController().signal);
const output = {};
const frame = () => {};
type Context = Parameters<Parameters<typeof setupSketch>[0]['setup']>[0];

it('publishes only explicit changes and keeps mesh identity across out-of-order additions and texture updates', async () => {
  const scene = new THREE.Scene();
  const box = new THREE.Mesh(new THREE.BoxGeometry());
  scene.add(box);
  let context!: Context;
  const model = await setupSketch({ output, frame, setup(ctx) {
    context = ctx;
    return {scene, camera: new THREE.PerspectiveCamera()};
  } }, 'test', load);
  const snapshot = vi.fn(() => describeModel(model));
  model.sketch!.updates!(snapshot);
  expect(describeModel(model).sceneInfo).toEqual({ meshes: 1, materials: 1, triangles: 12 });
  model.sketch!.evaluate(0);
  expect(snapshot).not.toHaveBeenCalled();
  const plane = new THREE.Mesh(new THREE.PlaneGeometry(), box.material);
  scene.add(plane);
  context.changed();
  plane.material = box.material.clone();
  plane.material.map = new THREE.Texture();
  context.changed();
  const [second, third] = snapshot.mock.results.map(result => result.value);
  expect(second.sceneInfo).toEqual({ meshes: 2, materials: 1, triangles: 14 });
  expect(third.sceneInfo).toEqual({ meshes: 2, materials: 2, triangles: 14 });
  expect(third.tree[0].children.map((n: { id: string }) => n.id)).toEqual([box.uuid, plane.uuid]);
  model.revoke();
  expect(context.signal.aborted).toBe(true);
  context.changed();
  context.fail(Error('late'));
  expect(snapshot).toHaveBeenCalledTimes(2);
  disposeScene(scene);
});

it('stops producers on failure, retaining the first batch and reporting once', async () => {
  let context!: Context;
  const scene = new THREE.Scene();
  const model = await setupSketch({ output, frame, setup(ctx) {
    context = ctx;
    return {scene, camera: new THREE.PerspectiveCamera()};
  } }, 'test', load);
  const listener = vi.fn();
  model.sketch!.updates!(listener);
  const error = Error('batch failed');
  context.fail(error);
  context.changed();
  context.fail(error);
  expect(context.signal.reason).toBe(error);
  expect(listener).toHaveBeenCalledOnce();
  expect(listener).toHaveBeenCalledWith(error);
  expect(model.root).toBe(scene);
});

it('aborts before the first batch and releases late shared resources exactly once', async () => {
  const parent = new AbortController();
  const scene = new THREE.Scene(), map = new THREE.Texture(), material = new THREE.MeshBasicMaterial({map});
  const geometry = new THREE.BoxGeometry();
  const disposed = [map, material, geometry].map(value => vi.spyOn(value, 'dispose'));
  scene.add(new THREE.Mesh(geometry, material), new THREE.Mesh(geometry, material));
  let signal!: AbortSignal;
  const pending = setupSketch({ output, frame, async setup(ctx) {
    signal = ctx.signal;
    return {scene, camera: new THREE.PerspectiveCamera()};
  } }, 'test', load, parent.signal);
  parent.abort();
  expect(signal.aborted).toBe(true);
  await expect(pending).rejects.toMatchObject({name: 'AbortError'});
  for (const release of disposed) expect(release).toHaveBeenCalledOnce();
});

it('reports sketch setup and optional interactions without waiting for background assets', async () => {
  const stages = vi.fn(), assets = vi.fn();
  const pending: Promise<THREE.Texture>[] = [];
  const reads: ((response: Response) => void)[] = [];
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(() => new Promise(resolve => reads.push(resolve)));
  const loader = new THREE.TextureLoader();
  vi.spyOn(loader, 'loadAsync').mockResolvedValue(new THREE.Texture());
  try {
    const model = await setupSketch({ output, frame, setup({load}) {
      pending.push(load.texture('a', loader), load.texture('b', loader));
      return {scene: new THREE.Scene(), camera: new THREE.PerspectiveCamera()};
    }, behavior: () => ({}) }, 'test', signal => loaders('https://example.org/', signal, assets), undefined, undefined, stages);
    expect(stages.mock.calls.flat()).toEqual(['setup', 'behavior']);
    expect(assets).toHaveBeenLastCalledWith({completed: 0, total: 2});
    reads[1](new Response('b'));
    await pending[1];
    expect(assets).toHaveBeenLastCalledWith({completed: 1, total: 2});
    reads[0](new Response('a'));
    await pending[0];
    expect(assets).toHaveBeenLastCalledWith({completed: 2, total: 2});
    model.revoke();
    expect(assets).toHaveBeenLastCalledWith(null);
  } finally { fetch.mockRestore(); }
});

it('cancels pending loader requests when a progressive sketch fails', async () => {
  let context!: Context;
  const assets = vi.fn();
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation((_url, options) =>
    new Promise((_resolve, reject) => options!.signal!.addEventListener('abort', () => reject(options!.signal!.reason))));
  try {
    const model = await setupSketch({output, frame, setup(ctx) {
      context = ctx;
      return {scene: new THREE.Scene(), camera: new THREE.PerspectiveCamera()};
    }}, 'test', signal => loaders('https://example.org/', signal, assets));
    const pending = context.load.texture('later');
    context.fail(Error('batch failed'));
    await expect(pending).rejects.toThrow('batch failed');
    expect(assets.mock.calls.flat()).toEqual([{completed: 0, total: 1}, null]);
    model.revoke();
  } finally { fetch.mockRestore(); }
});

it('limits progress to setup and switches back to automatic stages', async () => {
  let context!: Context;
  const report = vi.fn();
  const model = await setupSketch({ output, frame, async setup(ctx) {
    context = ctx;
    await ctx.progress(-1);
    await ctx.progress(0.375, '  Building walls  ');
    await ctx.progress(NaN);
    await ctx.progress(2, ' ');
    return {scene: new THREE.Scene(), camera: new THREE.PerspectiveCamera()};
  }, async behavior() {
    await context.progress(0.5, 'late');
    return {};
  } }, 'test', load, undefined, undefined, report);
  await context.progress(0.75);
  expect(report.mock.calls).toEqual([
    ['setup'], ['setup', 0, 1, undefined], ['setup', 0.375, 1, 'Building walls'],
    ['setup', 1, 1, undefined], ['behavior']
  ]);
  model.revoke();
});

it('ignores setup reports after cancellation', async () => {
  const parent = new AbortController(), report = vi.fn();
  await expect(setupSketch({output, frame, async setup({progress}) {
    parent.abort();
    await progress(0.5);
    return {scene: new THREE.Scene(), camera: new THREE.PerspectiveCamera()};
  }}, 'test', load, parent.signal, undefined, report)).rejects.toMatchObject({name: 'AbortError'});
  expect(report.mock.calls).toEqual([['setup']]);
});
