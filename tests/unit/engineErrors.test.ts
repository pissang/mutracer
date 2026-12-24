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
it('reports adapter rejection', async () => {
  vi.stubGlobal('navigator', {gpu: {requestAdapter: vi.fn().mockRejectedValue(new Error('adapter unavailable'))}});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const engine = new Engine({canvas: canvas()});
  await expect(engine.init()).rejects.toThrow('adapter unavailable');
  expect(engine.lastError?.message).toBe('adapter unavailable');
  engine.dispose();
});
