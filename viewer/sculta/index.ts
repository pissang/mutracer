import wasm from './sculta.wasm?url';
import ModelWorker from './worker?worker';
import {meshBudget, type Job, type Mesh} from './mesh';

const maxWorkers = 4;
const maxTimeout = 30000;
const transform = ['x', 'y', 'z', 'rx', 'rz'] as const;
const fields = new Set(['id', 'script', ...transform]);

export interface BuildOptions {
  /** Number of workers, 1–4. Defaults to available cores minus one, clamped to this range. */
  size?: number;
  /** Minimum interval between intermediate batches in milliseconds (0–5000, default 65). */
  interval?: number;
  /** Time limit in milliseconds, including compilation. Default and maximum 30000. */
  timeout?: number;
  /** Optional cancellation in addition to the sketch lifetime. */
  signal?: AbortSignal;
  /** Called in completion order. The first and final batches are delivered immediately. */
  onBatch?(batch: Mesh[], elapsed: number, last: boolean): void;
}

function snapshot(jobs: Job[]) {
  if (!Array.isArray(jobs) || !jobs.length || jobs.length > 256) throw Error('Expected 1–256 Sculta jobs');
  const ids = new Set<number>();
  let length = 0;
  return jobs.map(source => {
    const job = {...source};
    if (Object.keys(job).some(k => !fields.has(k)) || !Number.isSafeInteger(job.id) || job.id < 0 || ids.has(job.id)
      || typeof job.script !== 'string' || !job.script.length || job.script.length > 65536 || (length += job.script.length) > 1048576
      || transform.some(key => job[key] !== undefined && !Number.isFinite(job[key])))
      throw Error('Invalid Sculta job');
    ids.add(job.id);
    return job;
  });
}

async function loadModule() {
  const response = await fetch(wasm);
  if (!response.ok) throw Error(`Sculta WASM download failed (HTTP ${response.status})`);
  if (response.headers.get('Content-Type')?.toLowerCase() === 'application/wasm'
      && typeof WebAssembly.compileStreaming === 'function')
    return WebAssembly.compileStreaming(response);
  return WebAssembly.compile(await response.arrayBuffer());
}

// Concurrent sketches can share compilation, never a mutable instance or a cancellation signal.
let compilation: Promise<WebAssembly.Module> | undefined;
function compile() {
  return compilation ??= loadModule().catch(error => {
    compilation = undefined;
    throw error;
  });
}

export async function buildSculta(input: Job[], lifetime: AbortSignal, {
  size = Math.min(maxWorkers, Math.max(1, (navigator.hardwareConcurrency || 2) - 1)),
  interval = 65, timeout = maxTimeout, signal, onBatch
}: BuildOptions = {}) {
  const active = signal ? AbortSignal.any([lifetime, signal]) : lifetime;
  active.throwIfAborted();
  if (!Number.isInteger(size) || size < 1 || size > maxWorkers ||
      !Number.isFinite(interval) || interval < 0 || interval > 5000 ||
      !Number.isFinite(timeout) || timeout <= 0 || timeout > maxTimeout)
    throw Error('Invalid Sculta build options');
  const jobs = snapshot(input);
  const results = new Map<number, Mesh>();
  const workers: Worker[] = [];
  const start = performance.now();
  let cursor = 0, remaining = meshBudget, last = -Infinity;
  let batch: Mesh[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;

  return new Promise<Map<number, Mesh>>((resolve, reject) => {
    const deadline = setTimeout(() => fail(Error('Sculta build timeout')), timeout);
    const cancel = () => fail(active.reason);
    active.addEventListener('abort', cancel, {once: true});

    function close() {
      closed = true;
      clearTimeout(deadline);
      clearTimeout(timer);
      active.removeEventListener('abort', cancel);
      for (const worker of workers) worker.terminate();
    }
    function fail(error: unknown) {
      close();
      reject(error);
    }
    function flush() {
      if (closed || !batch.length) return;
      clearTimeout(timer);
      timer = undefined;
      const done = results.size === jobs.length;
      last = performance.now();
      try {
        onBatch?.(batch, last - start, done);
        batch = [];
        if (done && !closed) {
          close();
          resolve(results);
        }
      } catch (error) { fail(error); }
    }
    function dispatch(worker: Worker, module?: WebAssembly.Module) {
      const job = jobs[cursor++];
      worker.onmessage = ({data}: MessageEvent<Mesh | {error: string}>) => {
        if (closed) return;
        try {
          if ('error' in data) throw Error(`Sculta mesh ${job.id}: ${data.error}`);
          if (data.id !== job.id) throw Error('Unexpected Sculta job ID');
          remaining -= data.parts[0].p.buffer.byteLength;
          if (remaining < 0) throw Error('Sculta mesh budget exceeded');
          results.set(job.id, data);
          batch.push(data);
          if (cursor < jobs.length) dispatch(worker);
          const delay = last + interval - performance.now();
          if (results.size === jobs.length || delay <= 0) flush();
          else timer ??= setTimeout(flush, delay);
        } catch (error) { fail(error); }
      };
      worker.postMessage({module, job});
    }

    compile().then(module => {
      if (closed) return;
      for (let i = 0; i < Math.min(size, jobs.length); i++) {
        const worker = new ModelWorker();
        workers.push(worker);
        worker.onerror = event => fail(Error(event.message || 'Sculta worker failed'));
        worker.onmessageerror = () => fail(Error('Invalid Sculta worker message'));
        dispatch(worker, module);
      }
    }).catch(fail);
  });
}
