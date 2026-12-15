// Run reports matching the native CLI's: `start`, `device`, `traversal`,
// `progress` and `summary`. Each is a JSON line on stdout and a readable
// `mutracer:` line on stderr. The native worker prints the readable device and
// traversal lines itself and sends their records in protocol replies.
import {createRequire} from 'node:module';
import {availableParallelism} from 'node:os';

// Resolved at run time from both src/ and the bundled dist/.
const pkg = createRequire(import.meta.url)('../package.json');

/** Shortest gap between progress reports, so short runs report none. */
const progressInterval = 5000;

/** Readable duration: `850 ms`, `12.3 s`, `4m 05s` or `1h 02m`. */
export function duration(ms) {
  const seconds = Math.max(0, ms / 1000);
  if (seconds < 1) return `${Math.round(ms)} ms`;
  if (seconds < 60) return `${seconds.toFixed(1)} s`;
  if (seconds < 3600) {
    const s = Math.round(seconds);
    return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`;
  }
  const m = Math.round(seconds / 60);
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`;
}

const count = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const print = text => process.stderr.write(`mutracer: ${text}\n`);

export class Report {
  #write;
  #run;

  constructor(write) {
    this.#write = write;
  }

  /** Writes an event and records it for the summary. */
  emit(record) {
    this.#observe(record);
    this.#write(record);
    if (record.event === 'frame' || record.event === 'reused') this.#progress();
  }

  /** Reports the command, its inputs and the host before any work starts. */
  start(command, shot, output, now = performance.now()) {
    const env = Object.fromEntries(Object.entries(process.env)
      .filter(([key]) => key.startsWith('MUTRACER_') || key.startsWith('NVIDIA_')).sort());
    const host = {os: process.platform, arch: process.arch, cpus: availableParallelism(), node: process.version};
    this.#write({event: 'start', command, version: pkg.version, shot, output, host, env});
    print(`${command} ${shot} -> ${output} (mutracer-node ${pkg.version}, node ${host.node}, ` +
      `${host.os} ${host.arch}, ${host.cpus} CPUs)`);
    this.#run = {command, output, started: now, last: now, frames: command === 'still' ? 1 : undefined,
      rendered: 0, reused: 0, timed: 0, renderMs: 0, retries: 0, warnings: 0};
  }

  /** Sets the number of frames the run writes. */
  frames(total) {
    if (this.#run) this.#run.frames = total;
  }

  #observe(record) {
    const run = this.#run;
    if (!run) return;
    switch (record.event) {
    case 'frame':
      run.rendered++;
      if (typeof record.elapsedMs === 'number') {
        run.timed++;
        run.renderMs += record.elapsedMs;
      }
      break;
    case 'reused': run.reused++; break;
    case 'warning': run.warnings++; break;
    case 'retry': run.retries++; break;
    case 'device': run.adapter = record.adapter?.name; break;
    case 'traversal': run.traversal = record.traversal; break;
    }
  }

  #progress(now = performance.now()) {
    const run = this.#run;
    if (!run?.frames || now - run.last < progressInterval) return;
    run.last = now;
    const done = Math.min(run.frames, run.rendered + run.reused);
    const fraction = done / run.frames;
    const elapsedMs = now - run.started;
    const etaMs = fraction > 0 ? elapsedMs * (1 - fraction) / fraction : null;
    const percent = Math.round(fraction * 1000) / 10;
    this.#write({event: 'progress', percent, framesDone: done, framesTotal: run.frames, elapsedMs, etaMs});
    print(`${percent}%: ${done}/${run.frames} frames, ${duration(elapsedMs)} elapsed` +
      (etaMs === null ? '' : `, about ${duration(etaMs)} left`));
  }

  /** Reports the outcome of a started run, with `error` when it failed. */
  finish(error, now = performance.now()) {
    const run = this.#run;
    if (!run) return;
    this.#run = undefined;
    const elapsedMs = now - run.started;
    const msPerFrame = run.timed ? run.renderMs / run.timed : null;
    const failure = error && {code: error.code ?? 2, message: error.message};
    const total = run.frames ?? null;
    this.#write({event: 'summary', ok: !error, command: run.command, output: run.output, elapsedMs,
      frames: {total, rendered: run.rendered, reused: run.reused}, renderMs: run.renderMs, msPerFrame,
      adapter: run.adapter ?? null, traversal: run.traversal ?? null, retries: run.retries,
      warnings: run.warnings, error: failure ?? null});
    let text = failure ?
      `${run.command} failed after ${duration(elapsedMs)} with code ${failure.code}: ${failure.message}` :
      `${run.command} finished in ${duration(elapsedMs)}: ${run.rendered + run.reused}/${total ?? '?'} frames ` +
      `(${run.rendered} rendered, ${run.reused} reused)`;
    if (msPerFrame !== null) text += `, ${duration(msPerFrame)} per frame`;
    if (run.adapter) text += ` on ${run.adapter}`;
    if (run.traversal) text += ` (${run.traversal} traversal)`;
    if (run.retries) text += `, ${count(run.retries, 'retry', 'retries')}`;
    if (run.warnings) text += `, ${count(run.warnings, 'warning', 'warnings')}`;
    if (!failure) text += ` -> ${run.output}`;
    print(text);
  }
}
