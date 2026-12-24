import { afterEach, expect, it, vi } from 'vitest';
import Engine from '../../src/Engine';
import Render from '../../src/Render';
afterEach(() => {vi.unstubAllGlobals(); vi.restoreAllMocks();});
const canvas = () => Object.assign(new EventTarget(), {width: 1, height: 1}) as HTMLCanvasElement;
it('reports missing WebGPU and keeps render errors synchronous after rejection', async () => {
  vi.stubGlobal('navigator', {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const engine = new Engine({canvas: canvas()});
  const errors = vi.fn(); engine.on('error', errors);
  const first = engine.init(), second = engine.init();
  expect(first).toBe(second);
  await expect(first).rejects.toThrow('WebGPU is not available');
  expect(engine.backend).toBeUndefined();
  expect(new Render(engine).refine()).toBe('error');
  expect(errors).toHaveBeenCalledOnce();
  engine.dispose();
});
it('shares initialization when progress and error listeners call init and update', async () => {
  vi.stubGlobal('navigator', {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const engine = new Engine({canvas: canvas()});
  const reentered: ReturnType<Engine['init']>[] = [];
  const reenter = () => {
    const pending = engine.init();
    reentered.push(pending);
    void pending.catch(() => {});
    engine.update();
  };
  let starts = 0, failures = 0;
  engine.on('progress', ({stage, progress}) => {
    if (stage === 'device' && progress === 0 && ++starts === 1) reenter();
  });
  engine.on('error', () => {
    if (++failures === 1) reenter();
  });
  try {
    const first = engine.init();
    await expect(first).rejects.toThrow('WebGPU is not available');
    expect(starts).toBe(1);
    expect(failures).toBe(1);
    expect(reentered).toHaveLength(2);
    for (const pending of reentered) expect(pending).toBe(first);
    expect(engine.init()).toBe(first);
  } finally {engine.dispose();}
});
it('reports adapter rejection', async () => {
  vi.stubGlobal('navigator', {gpu: {requestAdapter: vi.fn().mockRejectedValue(new Error('adapter unavailable'))}});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const engine = new Engine({canvas: canvas()});
  await expect(engine.init()).rejects.toThrow('adapter unavailable');
  expect(engine.lastError?.message).toBe('adapter unavailable');
  engine.dispose();
});
