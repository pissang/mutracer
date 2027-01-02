/** Shader compiler families with different compile-cost shapes. Chrome uses Metal
 * on macOS, D3D12 (DXC) on Windows and Vulkan elsewhere. */
export type GraphCompilerBackend = 'metal' | 'd3d12' | 'vulkan' | 'unknown';

/** Device compile speed `s` before this device's first cold kernel compile. `s` scales
 * the graph-free kernel, which compiles at the same per-KB cost on every backend in
 * reference units: Metal 1 (Apple M4 Max), D3D12 1.5 (RTX 4060 Laptop, windows-1),
 * unmeasured backends 2. Eager editing prefetch uses this prior before the first
 * graph-free kernel supplies a device measurement. */
export const GRAPH_COMPILE_SPEED_PRIORS: Readonly<Record<GraphCompilerBackend, number>> = {metal: 1, d3d12: 1.5, vulkan: 2, unknown: 2};

export function graphCompilerBackend(userAgent = typeof navigator === 'undefined' ? '' : navigator.userAgent): GraphCompilerBackend {
    if (/Windows/.test(userAgent)) return 'd3d12';
    if (/Macintosh|Mac OS X|iPhone|iPad/.test(userAgent)) return 'metal';
    if (/Linux|Android|CrOS/.test(userAgent)) return 'vulkan';
    return 'unknown';
}

/** The graph-free kernel compiles at ≈3.8 ms per KB on the reference platform
 * (248 KB in ≈0.95 s cold, P0). */
export const GRAPH_FREE_MS_PER_KB = 3.83;
const D3D12 = {interpreterMsPerKB: 300, interpreterFreeKB: 3.3};
// Use the more conservative estimate until the other backends are measured.
export const GRAPH_COMPILE_COEFFICIENTS = {
    metal: {interpreterMsPerKB: 48, interpreterFreeKB: 3.6},
    d3d12: D3D12, vulkan: D3D12, unknown: D3D12
};
/** Graph-free megakernel size used before the first kernel of this device compiles. */
export const GRAPH_FREE_DEFAULT_BYTES = 248_000;

/** Source composition of one ray-tracing kernel. */
export interface GraphCompileSource {
    /** Whole WGSL module. */
    totalBytes: number;
    /** Generated interpreter source; 0 without the interpreter. */
    interpreterBytes: number;
}
/** One `createComputePipelineAsync` of the ray-tracing kernel. */
export interface GraphCompileSample extends GraphCompileSource {
    /** Wall time around the pipeline request. */
    ms: number;
    /** Part of `ms` during which another pipeline compile was in flight. */
    overlapMs: number;
}
export type GraphCompileSampleKind = 'cold' | 'queued' | 'cache-hit' | 'overlapped';
export interface GraphCompileObservation extends GraphCompileSample {
    kind: GraphCompileSampleKind;
    /** Prediction for this source at `s` = 1 before this observation. */
    referenceMs: number;
    /** Observed / predicted (corrected ms / (s × reference ms)) before this observation. */
    ratio: number;
    /** Device speed factor after this observation. */
    speed: number;
}

/** A compile far below the prediction came from a driver or browser cache. */
const CACHE_HIT_RATIO = 0.25;
/** Overlapped time counted as queueing: on Metal two compiles run in parallel
 * and slow each other by ≈15 % (P2), a serializing driver would charge all of it. */
const QUEUE_SHARE = 0.5;
/** A sample mostly spent next to another compile says little about this one. */
const MAX_OVERLAP = 0.6;
const SPEED_RANGE: readonly [number, number] = [0.2, 20];

/** Estimate the cost of warming the editing interpreter from cold compiles
 * on the same GPU device. Fixed layouts do not participate in calibration. */
export class GraphCompileCalibration {
    speed: number;
    /** Source size of the last graph-free kernel, for the cold base estimate. */
    graphFreeBytes = GRAPH_FREE_DEFAULT_BYTES;
    private cold = 0;
    constructor(readonly backend: GraphCompilerBackend) {
        this.speed = GRAPH_COMPILE_SPEED_PRIORS[backend];
    }
    referenceMs({totalBytes, interpreterBytes}: GraphCompileSource) {
        const {interpreterMsPerKB, interpreterFreeKB} = GRAPH_COMPILE_COEFFICIENTS[this.backend];
        return Math.max(totalBytes - interpreterBytes, 0) / 1024 * GRAPH_FREE_MS_PER_KB +
            interpreterMsPerKB * Math.max(0, interpreterBytes / 1024 - interpreterFreeKB);
    }
    predictMs(source: GraphCompileSource) { return this.speed * this.referenceMs(source); }
    observe(sample: GraphCompileSample, calibrate = true): GraphCompileObservation {
        if (calibrate && !sample.interpreterBytes) this.graphFreeBytes = sample.totalBytes;
        const referenceMs = Math.max(this.referenceMs(sample), 1);
        const corrected = sample.ms - QUEUE_SHARE * sample.overlapMs, ratio = corrected / (this.speed * referenceMs);
        let kind: GraphCompileSampleKind = sample.overlapMs > 0 ? 'queued' : 'cold';
        if (sample.overlapMs > MAX_OVERLAP * sample.ms) kind = 'overlapped';
        else if (ratio < CACHE_HIT_RATIO) kind = 'cache-hit';
        else if (calibrate) {
            // The first cold sample mostly replaces the prior; later ones average.
            const weight = Math.max(1 / (++this.cold), 0.3) * (kind === 'queued' ? 0.5 : 1);
            const log = Math.log(this.speed) + weight * Math.log(Math.max(ratio, 1e-3));
            this.speed = Math.min(Math.max(Math.exp(log), SPEED_RANGE[0]), SPEED_RANGE[1]);
        }
        return {...sample, kind, referenceMs, ratio, speed: this.speed};
    }
}

export type GraphCompileRole = 'edit' | 'prefetch';
/**
 * Index of the queued compile to start, or -1. The most recently queued edit first (a
 * dragged slider's last value is the one in use); background compiles only while
 * `reserved` slots stay free, so an edit never waits behind one in this queue (a
 * running WebGPU compile cannot be cancelled).
 */
export function nextGraphCompile(queue: readonly {role: GraphCompileRole}[], active: number, maxActive: number, reserved: number) {
    if (active >= maxActive) return -1;
    const edit = queue.findLastIndex(job => job.role === 'edit');
    if (edit >= 0) return edit;
    return active < maxActive - reserved ? queue.length - 1 : -1;
}

/** Compile intervals of one device: the overlap of a finished compile with others. */
export class GraphCompileClock {
    private running = new Map<number, number>();
    private finished: [number, number][] = [];
    private next = 0;
    start(now: number) { const id = this.next++; this.running.set(id, now); return id; }
    get inFlight() { return this.running.size; }
    /** Ends a compile; returns its duration and the time another compile was in flight. */
    end(id: number, now: number) {
        const start = this.running.get(id);
        if (start === undefined) return {ms: 0, overlapMs: 0};
        this.running.delete(id);
        const intervals: [number, number][] = [...this.finished.filter(([, e]) => e > start), ...[...this.running.values()].map(s => [s, now] as [number, number])];
        // Union of the other intervals clipped to this one.
        const clipped = intervals.map(([s, e]) => [Math.max(s, start), Math.min(e, now)] as [number, number]).filter(([s, e]) => e > s).sort((a, b) => a[0] - b[0]);
        let overlapMs = 0, until = start;
        for (const [s, e] of clipped) { if (e > until) { overlapMs += e - Math.max(s, until); until = e; } }
        this.finished.push([start, now]);
        if (this.finished.length > 16) this.finished.shift();
        return {ms: now - start, overlapMs};
    }
}
