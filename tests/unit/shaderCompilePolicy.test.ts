import {describe, expect, it} from 'vitest';
import {GRAPH_COMPILE_COEFFICIENTS, GRAPH_FREE_MS_PER_KB, GraphCompileCalibration, GraphCompileClock, graphCompilerBackend, nextGraphCompile} from '../../src/renderer/shaderCompilePolicy.js';

/** A graph-free kernel of 250 KB: ≈ 958 ms on the reference platform. */
const graphFree = (ms: number, overlapMs = 0) => ({totalBytes: 250 * 1024, interpreterBytes: 0, ms, overlapMs});
const reference = 250 * GRAPH_FREE_MS_PER_KB;

describe('graph compile calibration', () => {
    it('selects the compile shape and prior by backend, pessimistic when unmeasured', () => {
        expect(graphCompilerBackend('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/131')).toBe('metal');
        expect(graphCompilerBackend('Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131')).toBe('d3d12');
        expect(graphCompilerBackend('Mozilla/5.0 (X11; Linux x86_64) Chrome/131')).toBe('vulkan');
        const metal = new GraphCompileCalibration('metal'), d3d12 = new GraphCompileCalibration('d3d12');
        expect([metal.speed, d3d12.speed, new GraphCompileCalibration('unknown').speed]).toEqual([1, 1.5, 2]);
        // The graph-free kernel costs the same in reference units everywhere; graph code does not.
        const interpreter = {totalBytes: 260 * 1024, interpreterBytes: 10 * 1024};
        expect(d3d12.referenceMs(graphFree(0))).toBeCloseTo(metal.referenceMs(graphFree(0)));
        expect(d3d12.referenceMs(interpreter)).toBeGreaterThan(metal.referenceMs(interpreter));
        for (const backend of ['vulkan', 'unknown'] as const) {
            const c = GRAPH_COMPILE_COEFFICIENTS[backend];
            expect(c.interpreterMsPerKB).toBeGreaterThanOrEqual(GRAPH_COMPILE_COEFFICIENTS.d3d12.interpreterMsPerKB);
        }
    });

    it('learns the device speed from graph-free and interpreter compiles without changing the shape', () => {
        const calibration = new GraphCompileCalibration('d3d12');
        expect(calibration.observe(graphFree(2 * reference)).kind).toBe('cold');
        expect(calibration.speed).toBeCloseTo(2);
        // An interpreter variant 2.2× slower than the reference shape.
        const interpreter = {totalBytes: 260 * 1024, interpreterBytes: 10 * 1024};
        calibration.observe({...interpreter, ms: 2.2 * calibration.referenceMs(interpreter), overlapMs: 0});
        expect(calibration.speed).toBeGreaterThan(2);
        expect(calibration.speed).toBeLessThan(2.2);
        expect(calibration.predictMs(interpreter)).toBeCloseTo(calibration.speed * calibration.referenceMs(interpreter));
    });

    it('ignores driver cache hits', () => {
        const calibration = new GraphCompileCalibration('metal');
        const hit = calibration.observe(graphFree(50));
        expect(hit.kind).toBe('cache-hit');
        expect(calibration.speed).toBe(1);
        // A slow device's cache hit is judged against its own speed.
        const slow = new GraphCompileCalibration('unknown');
        expect(slow.observe(graphFree(400)).kind).toBe('cache-hit');
        expect(slow.speed).toBe(2);
    });

    it('corrects compiles queued behind another and skips mostly overlapped ones', () => {
        const queued = new GraphCompileCalibration('metal');
        // 400 ms of a 2.1 s compile overlapped: half of it counts as queueing.
        const sample = queued.observe(graphFree(2 * reference + 200, 400));
        expect(sample.kind).toBe('queued');
        expect(sample.ratio).toBeCloseTo(2);
        expect(queued.speed).toBeGreaterThan(1);
        expect(queued.speed).toBeLessThan(2);
        const overlapped = new GraphCompileCalibration('metal');
        expect(overlapped.observe(graphFree(3000, 2500)).kind).toBe('overlapped');
        expect(overlapped.speed).toBe(1);
    });

    it('measures the overlap of one compile with others', () => {
        const clock = new GraphCompileClock();
        const a = clock.start(0), b = clock.start(100);
        expect(clock.end(a, 1000)).toEqual({ms: 1000, overlapMs: 900});
        const c = clock.start(1200);
        expect(clock.end(b, 1500)).toEqual({ms: 1400, overlapMs: 900 + 300});
        expect(clock.end(c, 2000)).toEqual({ms: 800, overlapMs: 300});
        expect(clock.end(c, 2100)).toEqual({ms: 0, overlapMs: 0});
    });
});

describe('graph compile queue', () => {
    const job = (role: 'edit' | 'prefetch') => ({role});
    it('starts edits before background compiles and keeps a slot free for edits', () => {
        // A prefetch queued before an edit: the edit starts first.
        expect(nextGraphCompile([job('prefetch'), job('edit')], 0, 2, 1)).toBe(1);
        expect(nextGraphCompile([job('edit'), job('prefetch'), job('edit')], 0, 2, 1)).toBe(2);
        // Background work alone starts only into an idle compiler...
        expect(nextGraphCompile([job('prefetch')], 0, 2, 1)).toBe(0);
        expect(nextGraphCompile([job('prefetch')], 1, 2, 1)).toBe(-1);
        // ...so an edit arriving while a prefetch runs takes the reserved slot at once.
        expect(nextGraphCompile([job('edit')], 1, 2, 1)).toBe(0);
        expect(nextGraphCompile([job('edit')], 2, 2, 1)).toBe(-1);
        expect(nextGraphCompile([], 0, 2, 1)).toBe(-1);
    });
});
