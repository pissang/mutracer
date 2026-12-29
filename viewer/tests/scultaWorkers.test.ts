import {afterEach, beforeEach, expect, it, vi} from 'vitest';
import {meshBudget, type Job, type Mesh} from '../sculta/mesh';

const jobs = Array.from({length: 5}, (_, id) => ({id, script: 'piece = box(1,1,1)'}));
const binary = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]);
const kernel = new WebAssembly.Module(binary);
const workers: TestWorker[] = [];

class TestWorker {
  messages: {job: Job, module?: WebAssembly.Module}[] = [];
  onmessage!: (event: {data: Mesh}) => void;
  terminate = vi.fn();

  constructor() { workers.push(this); }
  postMessage(message: typeof this.messages[number]) { this.messages.push(message); }
  finish(bytes = 64) {
    const {job} = this.messages.at(-1)!;
    const p = new Float32Array(new ArrayBuffer(bytes), 0, 3);
    const part = {group: 0, p, n: new Float32Array(p.buffer, 12, 3), i: new Uint32Array(p.buffer, 24, 3)};
    this.onmessage({data: {id: job.id, parts: [part]}});
  }
}

vi.mock('../sculta/worker?worker', () => ({default: TestWorker}));

let build: typeof import('../sculta').buildSculta;
let lifetime: AbortController;
beforeEach(async () => {
  vi.resetModules();
  build = (await import('../sculta')).buildSculta;
  lifetime = new AbortController();
  vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout', 'performance']});
  vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
    new Response(binary, {headers: {'Content-Type': 'application/wasm'}}));
  vi.spyOn(WebAssembly, 'compileStreaming').mockResolvedValue(kernel);
  vi.spyOn(WebAssembly, 'compile').mockResolvedValue(kernel);
});

afterEach(() => {
  lifetime.abort();
  workers.length = 0;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it('reuses idle workers and flushes first, throttled and final batches in completion order', async () => {
  const batches: [number[], number, boolean][] = [];
  const result = build(jobs, lifetime.signal, {
    size: 2, interval: 50,
    onBatch: (meshes, ms, last) => batches.push([meshes.map(mesh => mesh.id), ms, last])
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(WebAssembly.compileStreaming).toHaveBeenCalledOnce();
  expect(WebAssembly.compile).not.toHaveBeenCalled();
  expect(workers.map(w => w.messages)).toEqual(jobs.slice(0, 2).map(job => [{job, module: kernel}]));
  const [a, b] = workers;
  b.finish();
  expect(b.messages[1]).toEqual({job: jobs[2], module: undefined});
  expect(batches).toEqual([[[1], 0, false]]);
  vi.advanceTimersByTime(10);
  a.finish();
  b.finish();
  vi.advanceTimersByTime(39);
  expect(batches).toHaveLength(1);
  vi.advanceTimersByTime(1);
  expect(batches[1]).toEqual([[0, 2], 50, false]);
  vi.advanceTimersByTime(1);
  b.finish();
  a.finish();
  expect(batches[2]).toEqual([[4, 3], 51, true]);
  expect([...(await result).keys()]).toEqual([1, 0, 2, 4, 3]);
  for (const worker of workers) expect(worker.terminate).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

it.each(['application/octet-stream', null])('compiles downloaded bytes once for MIME %s', async mime => {
  vi.mocked(fetch).mockResolvedValueOnce(new Response(binary, {headers: mime ? {'Content-Type': mime} : {}}));
  const result = build(jobs.slice(0, 1), lifetime.signal, {size: 4});
  await vi.advanceTimersByTimeAsync(0);
  expect(fetch).toHaveBeenCalledOnce();
  expect(WebAssembly.compileStreaming).not.toHaveBeenCalled();
  expect(WebAssembly.compile).toHaveBeenCalledWith(binary.buffer);
  expect(workers).toHaveLength(1);
  workers[0].finish();
  expect((await result).size).toBe(1);
});

it('allows retry after a failed download without compiling the error page', async () => {
  vi.mocked(fetch).mockResolvedValueOnce(new Response('not found', {status: 404}));
  await expect(build(jobs, lifetime.signal, {size: 1})).rejects.toThrow(/HTTP 404/);
  expect(WebAssembly.compile).not.toHaveBeenCalled();
  const retry = build(jobs.slice(0, 1), lifetime.signal, {size: 1});
  await vi.advanceTimersByTimeAsync(0);
  workers[0].finish();
  await retry;
  expect(fetch).toHaveBeenCalledTimes(2);
});

it('times out one caller during shared compilation without starting its workers', async () => {
  const pending = Promise.withResolvers<WebAssembly.Module>();
  vi.mocked(WebAssembly.compileStreaming).mockReturnValueOnce(pending.promise);
  const expired = build(jobs, lifetime.signal, {size: 2, timeout: 10});
  const live = build(jobs.slice(0, 1), lifetime.signal, {size: 1});
  vi.advanceTimersByTime(10);
  await expect(expired).rejects.toThrow(/timeout/);
  expect(workers).toHaveLength(0);
  pending.resolve(kernel);
  await vi.advanceTimersByTimeAsync(0);
  expect(fetch).toHaveBeenCalledOnce();
  expect(workers).toHaveLength(1);
  workers[0].finish();
  expect((await live).size).toBe(1);
});

it('accepts the exact shared mesh budget and rejects the next result across workers', async () => {
  const onBatch = vi.fn();
  const result = build(jobs, lifetime.signal, {size: 2, interval: 0, onBatch});
  await vi.advanceTimersByTimeAsync(0);
  workers[0].finish(meshBudget / 2);
  workers[1].finish(meshBudget / 2);
  expect(onBatch).toHaveBeenCalledTimes(2);
  workers[0].finish();
  await expect(result).rejects.toThrow(/mesh budget exceeded/);
  expect(onBatch).toHaveBeenCalledTimes(2);
  for (const worker of workers) expect(worker.terminate).toHaveBeenCalledOnce();
});

it.each(['timeout', 'signal', 'lifetime'])('discards queued and late batches on %s', async reason => {
  const controller = new AbortController();
  const onBatch = vi.fn();
  const result = build(jobs, lifetime.signal, {size: 2, interval: 50, timeout: 20, signal: controller.signal, onBatch});
  await vi.advanceTimersByTimeAsync(0);
  workers[0].finish();
  workers[1].finish();
  if (reason === 'timeout') vi.advanceTimersByTime(20);
  else (reason === 'signal' ? controller : lifetime).abort();
  await expect(result).rejects.toThrow(reason === 'timeout' ? /timeout/ : /abort/i);
  for (const worker of workers) {
    expect(worker.terminate).toHaveBeenCalledOnce();
    worker.finish();
  }
  expect(vi.getTimerCount()).toBe(0);
  expect(onBatch).toHaveBeenCalledOnce();
});
