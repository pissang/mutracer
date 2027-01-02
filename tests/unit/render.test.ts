import { afterEach, describe, expect, it, vi } from 'vitest';
import Render, {type RenderOptions} from '../../src/Render';
import { cameraFocalLength } from '../../src/renderer/cameraLens';
import { renderFixture } from '../helpers/renderPipeline';

function adaptiveFrames() {
  let id = 0; const frames = new Map<number, FrameRequestCallback>();
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {frames.set(++id, callback); return id;});
  vi.stubGlobal('cancelAnimationFrame', (key: number) => frames.delete(key));
  return () => {const pending = [...frames.values()]; frames.clear(); pending.forEach(callback => callback(performance.now()));};
}
afterEach(() => {vi.restoreAllMocks(); vi.unstubAllGlobals();});

describe('independent Render', () => {
  it('keeps fixed output exact and square when the backend rounds the target up', async () => {
    const {engine, camera, targets, operations} = renderFixture();
    const render = new Render(engine, {width: 1000, height: 390}); render.refine();
    const target = targets[0];
    target.getMemory = () => ({width: 1008, height: 400, bytes: 0});
    expect([render.width, render.height]).toEqual([1000, 390]);

    camera.fStop = 2.8;
    camera.position = [1, 0, 0]; engine.update(); render.refine();
    const traced = operations.filter(operation => operation.kind === 'draw').at(-1)!.camera!;
    const committed = engine._inputs.value!;
    const before = committed.getProjectionMatrix(1000 / 390), after = traced.getProjectionMatrix(1);
    expect(after[0]).toBeCloseTo(before[0] * 1000 / 1008, 5);
    expect(after[5]).toBeCloseTo(before[5] * 390 / 400, 5);
    expect(cameraFocalLength(traced)).toBeCloseTo(cameraFocalLength(committed), 5);

    // Each texel holds its own column and row, so the crop position is observable.
    const data = new Float32Array(1008 * 400 * 4);
    for (let y = 0; y < 400; y++) for (let x = 0; x < 1008; x++) data.set([x, y], (y * 1008 + x) * 4);
    target.readOutput = vi.fn(async () => ({width: 1008, height: 400, data}));
    const pixels = await render.readPixels('hdr');
    expect([pixels.width, pixels.height, pixels.data.length]).toEqual([1000, 390, 1000 * 390 * 4]);
    expect([...pixels.data.subarray(0, 2)]).toEqual([4, 5]);
    expect([...pixels.data.subarray(-4, -2)]).toEqual([1003, 394]);
    engine.dispose();
  });

  it('rejects regions without compatible, enclosing fixed dimensions', async () => {
    const {engine} = renderFixture();
    const region = {x: 5, y: 7, width: 9, height: 11};
    for (const options of [
      {region}, {width: 100, height: 100, resolutionScale: 1, region},
      {width: 100, height: 100, region: {...region, x: -1}},
      {width: 100, height: 100, region: {...region, y: 7.5}},
      {width: 100, height: 100, region: {...region, width: 96}},
      {width: 100, height: 100, region: {...region, height: 0}},
      {width: 100, height: 100, aovResolution: 'display', region},
      {width: 100, height: 100, adaptiveResolution: {targetFrameMs: 30, minScale: .5}, region},
      {width: 100, height: 100, caustics: {photonMapping: true}, region},
    ]) expect(() => new Render(engine, options as RenderOptions)).toThrow();
    const render = new Render(engine, {width: 100, height: 100, region});
    region.x = 0;
    expect(render.region!.x).toBe(5);
    await expect(render.converge({samples: 8, adaptiveSampling: {}})).rejects.toThrow('offline adaptive sampling');
    await expect(render._readOfflineGeometry()).rejects.toThrow('Offline geometry is not supported for render regions.');
    engine.dispose();
  });

  it('reads an off-center crop on the aligned full-frame grid', async () => {
    const {engine, targets} = renderFixture({backend: 'webgpu'});
    const region = {x: 51, y: 28, width: 10, height: 20};
    const render = new Render(engine, {width: 117, height: 89, region});
    render.refine();
    const target = targets[0];
    const width = 32, height = 64;
    const data = Float32Array.from({length: width * height * 4}, (_, i) => i);
    target.readOutput = vi.fn(async () => ({width, height, data}));
    const pixels = await render.readPixels('hdr');
    expect([pixels.width, pixels.height]).toEqual([10, 20]);
    expect([...pixels.data.subarray(0, 4)]).toEqual([4000, 4001, 4002, 4003]);
    expect([...pixels.data.subarray(-4)]).toEqual([6468, 6469, 6470, 6471]);
    engine.dispose();
  });

  it.each([false, true])('adapts from the whole tiled sample, including fallback rendering (%s)', fallback => {
    const frame = adaptiveFrames();
    let now = 0; const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
    const {engine} = renderFixture({tiles: 4, fits: false});
    const preview = new Render(engine, {maxSamples: 1, resolutionScale: .5, adaptiveResolution: {targetFrameMs: 20, minScale: .25}});
    const final = new Render(engine, {fallback: preview});
    const refine = () => fallback ? final.refine() : preview.refine();
    refine(); now = 20; refine(); now = 40; refine(); now = 60; refine();
    expect(preview.width).toBe(400);
    // Apply the completed measurement once on the next preview frame.
    frame(); preview.refine(); expect(preview.width).toBe(250);
    engine.dispose(); clock.mockRestore();
  });
  it('adapts a denoised preview before continuous camera edits restart it', async () => {
    const frame = adaptiveFrames();
    let now = 0; const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
    const {engine, camera} = renderFixture({tiles: 4});
    const preview = new Render(engine, {maxSamples: 1, resolutionScale: .5, adaptiveResolution: {targetFrameMs: 20, minScale: .25}, denoiser: {type: 'jnlm'}});
    preview.refine(); now = 20; preview.refine(); now = 40; preview.refine(); now = 60; preview.refine();
    await new Promise(resolve => setTimeout(resolve, 0));
    frame();
    camera.position = [1, 0, 0]; engine.update(); preview.refine();
    expect(preview.width).toBe(250);
    engine.dispose(); clock.mockRestore();
  });
  it('includes inference latency without resizing a preview while its filter is pending', async () => {
    const frame = adaptiveFrames();
    let now = 0; const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
    const {engine, camera, targets} = renderFixture();
    const preview = new Render(engine, {maxSamples: 1, resolutionScale: .5, adaptiveResolution: {targetFrameMs: 20, minScale: .25}, denoiser: {type: 'jnlm'}});
    preview.refine(); let complete!: (value: boolean) => void;
    vi.mocked(targets[0].performDenoise!).mockImplementation(() => new Promise(resolve => {complete = resolve;}));
    await new Promise(resolve => setTimeout(resolve, 0));
    now = 80; preview.refine(); expect(preview.width).toBe(400); expect(preview.denoising).toBe(true);
    complete(true); await new Promise(resolve => setTimeout(resolve, 0));
    frame();
    camera.position = [1, 0, 0]; engine.update(); preview.refine(); expect(preview.width).toBe(200);
    engine.dispose(); clock.mockRestore();
  });
  it('adapts below quarter resolution from display latency and restores quality gradually', () => {
    const frame = adaptiveFrames(); let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const {engine, camera} = renderFixture({frameTimeMs: 2});
    const preview = new Render(engine, {maxSamples: 1, resolutionScale: .5, adaptiveResolution: {targetFrameMs: 20, minScale: .0625}});
    preview.refine(); now = 320; frame();
    const next = (delay: number) => {camera.position = [now, 0, 0]; engine.update(); preview.refine(); now += delay; frame();};
    for (let i = 0; i < 3; i++) {next(5); expect(preview.width).toBe(100);}
    next(5); next(5); expect(preview.width).toBe(125);
    next(2000); next(5); expect(preview.width).toBe(50);
    engine.dispose();
  });
  it('filters a display stall but responds to sustained latency and a changed preview budget', () => {
    const frame = adaptiveFrames(); let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const {engine, camera} = renderFixture({frameTimeMs: 2});
    const render = new Render(engine, {maxSamples: 1, adaptiveResolution: {targetFrameMs: 20, minScale: .25}});
    const move = (delay: number) => {
      camera.position = [now, 0, 0]; engine.update(); render.refine();
      now += delay; frame();
      return render.width;
    };
    for (const delay of [20, 20, 20, 20, 20, 400, 20, 20, 20, 20, 20]) expect(move(delay)).toBe(800);
    for (let i = 0; i < 3; i++) move(80);
    expect(move(20)).toBe(400);
    for (let i = 0; i < 5; i++) move(20);
    render.adaptiveResolution = {targetFrameMs: 5, minScale: .25};
    move(20);
    expect(move(5)).toBe(200);
    render.adaptiveResolution = {targetFrameMs: 5, minScale: .75};
    expect(move(5)).toBe(600);
    engine.dispose();
  });
  it('honors an explicit adaptive minimum and cancels scheduled feedback on disposal', () => {
    const frame = adaptiveFrames(); let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const {engine} = renderFixture({frameTimeMs: 2});
    const preview = new Render(engine, {maxSamples: 1, resolutionScale: .5, adaptiveResolution: {targetFrameMs: 20, minScale: .25}});
    preview.refine(); now = 2000; frame(); preview.refine(); expect(preview.width).toBe(200);
    preview.dispose(); expect(() => frame()).not.toThrow(); engine.dispose();
  });
  it('keeps final and preview resolution independent on a full-size display', () => {
    const {engine} = renderFixture(); engine.display.setSize(800, 600);
    const preview = new Render(engine, {resolutionScale: .5});
    const final = new Render(engine, {resolutionScale: .25, fallback: preview});
    preview.refine(); final.refine();
    expect([preview.width, preview.height, final.width, final.height]).toEqual([400, 300, 200, 150]);
    final.resolutionScale = 1; final.refine(); preview.refine();
    expect([preview.width, preview.height, final.width, final.height]).toEqual([400, 300, 800, 600]);
    expect([engine.display.canvas.width, engine.display.canvas.height]).toEqual([800, 600]); engine.dispose();
  });
  it('accumulates three interleaved outputs and selects the requested read/present target', async () => {
    const {engine, targets, operations} = renderFixture();
    const a = new Render(engine), b = new Render(engine), c = new Render(engine, {width: 256, height: 256});
    a.refine(); b.refine(); c.refine(); a.refine(); b.refine(); a.refine();
    expect([a.samples, b.samples, c.samples]).toEqual([3, 2, 1]);
    expect((await a.readPixels()).data.slice(0, 2)).toEqual(new Float32Array([1, 3]));
    expect((await c.readPixels()).width).toBe(256);
    expect(engine.display.present(b)).toBe(b);
    expect(operations.filter(o => o.kind === 'present').map(o => o.id)).toEqual([targets[1].label]);
    c.dispose(); expect(targets[2].dispose).toHaveBeenCalledOnce();
    a.refine(); expect(a.samples).toBe(4); expect(() => c.refine()).toThrow('disposed');
    engine.dispose();
  });
  it.each(['webgpu'] as const)('publishes only complete tiled samples across repeated refines (%s)', backend => {
    const {engine, targets} = renderFixture({tiles: 3, backend}); const render = new Render(engine);
    render.refine(); render.refine(); expect(render.samples).toBe(0);
    expect(engine.display.present(render)).toBeUndefined();
    render.refine(); expect(render.samples).toBe(1); expect(engine.display.present(render)).toBe(render);
    render.refine(); render.refine(); expect(render.samples).toBe(1);
    expect(engine.display.present(render)).toBe(render);
    expect(targets[0].trace).toHaveBeenCalledTimes(5);
    render.refine(); expect(render.samples).toBe(2); engine.dispose();
  });
  it.each(['camera', 'scene'] as const)('discards unfinished tiles when committed %s inputs change', input => {
    const {engine, camera, targets} = renderFixture({tiles: 3}); const render = new Render(engine);
    render.refine(); render.refine();
    if (input === 'camera') camera.position = [2, 0, 0];
    else engine.scene = {meshes: [], lights: []};
    engine.update(); render.refine(); expect(render.samples).toBe(0);
    expect(engine.display.present(render)).toBeUndefined();
    render.refine(); expect(render.samples).toBe(0);
    render.refine(); expect(render.samples).toBe(1);
    expect(targets[0].restartSamples).toHaveBeenCalledTimes(2); engine.dispose();
  });
  it('uses committed camera state until update and restarts all renders afterwards', () => {
    const {engine, camera, targets, operations} = renderFixture(); const a = new Render(engine), b = new Render(engine);
    a.refine(); b.refine(); camera.position = [3, 0, 1]; a.refine();
    expect(a.samples).toBe(2); expect(operations.filter(o => o.kind === 'draw').at(-1)?.camera?.position).toEqual([0, 0, 0]);
    expect(engine.update()).toBe(true); expect([a.samples, b.samples]).toEqual([0, 0]);
    a.refine(); b.refine(); expect([a.samples, b.samples]).toEqual([1, 1]);
    expect(targets[0].restartSamples).toHaveBeenCalledTimes(2);
    expect(operations.filter(o => o.kind === 'draw').at(-1)?.camera?.position).toEqual([3, 0, 1]);
    expect(engine.update()).toBe(false); engine.dispose();
  });
  it('invalidates only the render whose image settings changed, including transmissive alpha', () => {
    const {engine, targets} = renderFixture(); const a = new Render(engine), b = new Render(engine);
    a.refine(); b.refine(); a.bounces = 8; a.refine(); b.refine(); expect([a.samples, b.samples]).toEqual([1, 2]);
    a.transmissiveOutputAlphaMin = .25; a.refine(); expect(a.samples).toBe(1);
    expect(targets[0].configure).toHaveBeenLastCalledWith(expect.objectContaining({transmissiveOutputAlphaMin: .25}));
    engine.display.toneMappingExposure = 2; engine.display.present(a); expect(a.samples).toBe(1);
    expect(targets[0].restartSamples).toHaveBeenCalledTimes(3); engine.dispose();
  });
  it('resizes scaled outputs and keeps fixed dimensions independent of the canvas', () => {
    const {engine} = renderFixture(); const a = new Render(engine, {resolutionScale: .5}), b = new Render(engine, {width: 256, height: 256});
    a.refine(); b.refine(); expect([a.width, a.height, b.width, b.height]).toEqual([400, 300, 256, 256]);
    engine.display.setSize(1024, 768); a.refine(); b.refine(); expect([a.width, a.height, b.width, b.height]).toEqual([512, 384, 256, 256]);
    expect([a.samples, b.samples]).toEqual([1, 2]); expect(() => {b.resolutionScale = .5;}).toThrow('Fixed-size');
    expect(() => new Render(engine, {width: 10} as never)).toThrow('width and height'); engine.dispose();
  });
  it('changes execution budgets without restarting accumulated input', () => {
    const {engine} = renderFixture(); const render = new Render(engine); render.refine();
    render.timeBudgetMs = 50; render.maxTiles = 1; render.batchSamples = true; render.refine();
    expect(render.samples).toBe(2); engine.dispose();
  });
  it('applies refine overrides for one call without mutating settings or restarting samples', () => {
    const {engine, targets} = renderFixture(); const render = new Render(engine); render.refine();
    const budget = vi.fn(); Object.assign(targets[0], {setRealtimeBatchBudget: budget});
    render.refine(undefined, {batchSamples: true, targetBatchTimeMs: 4});
    expect(targets[0].configure).toHaveBeenLastCalledWith(expect.objectContaining({batchSamples: true}));
    expect(budget).toHaveBeenLastCalledWith(4); expect(render.batchSamples).toBe(false);
    render.refine(); expect(render.samples).toBe(3);
    expect(targets[0].configure).toHaveBeenLastCalledWith(expect.objectContaining({batchSamples: false}));
    expect(budget).toHaveBeenLastCalledWith(Infinity); expect(targets[0].restartSamples).toHaveBeenCalledOnce();
    engine.dispose();
  });
  it('keeps allowMultipleSamplesPerFrame as a deprecated alias of batchSamples', () => {
    const {engine} = renderFixture(); const render = new Render(engine, {allowMultipleSamplesPerFrame: true});
    expect(render.batchSamples).toBe(true);
    render.allowMultipleSamplesPerFrame = false; expect(render.batchSamples).toBe(false);
    Object.assign(render, {allowMultipleSamplesPerFrame: true}); expect(render.batchSamples).toBe(true);
    expect(new Render(engine, {batchSamples: false, allowMultipleSamplesPerFrame: true}).batchSamples).toBe(false);
    engine.dispose();
  });
  it('defers resolving only for the refine call that requests it', () => {
    const {engine, targets} = renderFixture(); const render = new Render(engine); render.refine();
    const defer = vi.fn(); Object.assign(targets[0], {setRealtimeDeferPostProcess: defer});
    render.refine(undefined, {deferResolve: true}); expect(defer).toHaveBeenLastCalledWith(true); expect(render.samples).toBe(2);
    render.refine(); expect(defer).toHaveBeenLastCalledWith(false); engine.dispose();
  });
  it('exposes GPU sample timing only for a current, live render', () => {
    const {engine, camera, targets} = renderFixture(); const render = new Render(engine);
    expect(render._gpuSampleTimeMs).toBeUndefined(); render.refine();
    Object.assign(targets[0], {getRealtimeSampleTime: () => 2, getRealtimeTileTime: () => .5}); expect(render._gpuSampleTimeMs).toBe(2); expect(render.gpuTileTimeMs).toBe(.5);
    camera.position = [1, 0, 0]; engine.update(); expect(render._gpuSampleTimeMs).toBeUndefined(); expect(render.gpuTileTimeMs).toBeUndefined();
    render.refine(); expect(render._gpuSampleTimeMs).toBe(2);
    render.dispose(); expect(render._gpuSampleTimeMs).toBeUndefined(); expect(render.gpuTileTimeMs).toBeUndefined(); engine.dispose();
  });
  it('can await sampling capacity without submitting work and rejects waiting after disposal', async () => {
    const {engine, targets} = renderFixture(); const render = new Render(engine);
    expect(await render._whenReadyToRefine()).toBe(false); expect(targets).toHaveLength(0);
    render.refine(); let complete!: () => void;
    const pending = new Promise<boolean>(resolve => {complete = () => resolve(true);});
    Object.assign(targets[0], {whenTraceAvailable: () => pending});
    const ready = render._whenReadyToRefine(); expect(targets[0].trace).toHaveBeenCalledOnce();
    complete(); expect(await ready).toBe(true);
    Object.assign(targets[0], {whenTraceAvailable: () => Promise.resolve(false)});
    expect(await render._whenReadyToRefine()).toBe(false);
    render.dispose(); expect(() => render._whenReadyToRefine()).toThrow('disposed'); engine.dispose();
  });
  it('keeps the deprecated capacity and timing members working', async () => {
    const {engine, targets} = renderFixture(); const render = new Render(engine);
    render.refine();
    Object.assign(targets[0], {getRealtimeSampleTime: () => 2, whenTraceAvailable: () => Promise.resolve(true)});
    expect(render.gpuSampleTimeMs).toBe(2); expect(await render.whenReadyToRefine()).toBe(true);
    render.dispose(); expect(() => render.whenReadyToRefine()).toThrow('disposed'); engine.dispose();
  });


  it.each([0, -1, NaN, Infinity])('rejects an invalid realtime queue budget (%s) and restores subsequent calls', targetBatchTimeMs => {
    const {engine} = renderFixture(); const render = new Render(engine);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(render.refine(undefined, {targetBatchTimeMs})).toBe('error');
    expect(engine.lastError?.message).toContain('targetBatchTimeMs');
    expect(render.refine()).toBe('converging'); expect(engine.lastError).toBeUndefined(); engine.dispose();
  });
  it('uses independent restarts and terminal sample counts', () => {
    const {engine} = renderFixture(); const a = new Render(engine, {maxSamples: 2}), b = new Render(engine);
    expect(a.refine()).toBe('converging'); expect(a.refine()).toBe('finished'); expect(a.converged).toBe(true);
    b.refine(); a.restart(); expect(a.samples).toBe(0); expect(b.samples).toBe(1); a.refine(); expect(a.samples).toBe(1); engine.dispose();
  });
});

describe('fallback', () => {
  it('fills a stale fallback once when the first final sample will exceed the frame budget', () => {
    const {engine, targets} = renderFixture({tiles: 3, fits: false});
    const preview = new Render(engine), final = new Render(engine, {fallback: preview});
    final.refine(); final.refine(); final.refine();
    expect(targets[1].trace).toHaveBeenCalledTimes(3); expect(final.samples).toBe(1); expect(preview.samples).toBe(1);
    final.refine(); expect(targets[1].trace).toHaveBeenCalledTimes(3); engine.dispose();
  });
  it('does not refine a current fallback or one unnecessary for a fast final', () => {
    const {engine, targets} = renderFixture({fits: false});
    const preview = new Render(engine), final = new Render(engine, {fallback: preview});
    preview.refine(); final.refine(); expect(targets[0].trace).toHaveBeenCalledOnce(); engine.dispose();
    const f = renderFixture(); const p = new Render(f.engine), r = new Render(f.engine, {fallback: p}); r.refine();
    expect(p.samples).toBe(0); f.engine.dispose();
  });
  it('rejects chains, cycles and foreign-engine fallbacks at construction and mutation', () => {
    const {engine} = renderFixture(); const other = renderFixture();
    const a = new Render(engine), b = new Render(engine, {fallback: a});
    expect(() => new Render(engine, {fallback: b})).toThrow('fallback');
    expect(() => {a.fallback = new Render(engine);}).toThrow('Fallback renders');
    expect(() => {a.fallback = a;}).toThrow('Fallback');
    expect(() => new Render(engine, {fallback: new Render(other.engine)})).toThrow('same engine');
    engine.dispose(); other.engine.dispose();
  });
});

describe('converge selects one render', () => {
  it('uses a camera copy, preserves the engine camera and excludes other targets', async () => {
    const {engine, camera, targets, operations} = renderFixture(); const a = new Render(engine), b = new Render(engine);
    b.refine(); const exportCamera = camera.clone(); exportCamera.position = [8, 1, 2];
    const pending = a.converge({samples: 4, camera: exportCamera, sampleSequenceOffset: 19}); exportCamera.position = [9, 9, 9];
    expect(await a._whenReadyToRefine()).toBe(false);
    expect(() => a.refine()).toThrow('converge'); b.refine();
    const result = await pending; expect(result.samples).toBe(4); expect(a.samples).toBe(4); expect(b.samples).toBe(2);
    expect(engine.camera).toBe(camera); expect(camera.position).toEqual([0, 0, 0]);
    expect(operations.filter(o => o.kind === 'draw' && o.id === targets[1].label).every(o => o.camera?.position[0] === 8)).toBe(true);
    expect((await a.readPixels()).data.slice(0, 2)).toEqual(new Float32Array([2, 4]));
    a.refine(); expect(a.samples).toBe(1); expect(operations.filter(o => o.kind === 'draw').at(-1)?.camera?.position).toEqual([0, 0, 0]); engine.dispose();
  });
  it('resumes offline sampling on a trace receipt without polling or crediting it early', async () => {
    const {engine, targets} = renderFixture({tiles: 2});
    const render = new Render(engine);
    render.refine();
    const target = targets[0], waiting = Promise.withResolvers<void>(), ready = Promise.withResolvers<void>();
    target.pendingTraceChecks = () => { waiting.resolve(); return ready.promise; };
    const progress: number[] = [];
    vi.useFakeTimers();
    try {
      const run = render.converge({samples: 4, onProgress: p => progress.push(p.samples)});
      await waiting.promise;
      await vi.advanceTimersByTimeAsync(1);
      expect(progress).toEqual([0]);
      ready.resolve();
      await run;
      expect(progress).toEqual([0, 4]);
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); engine.dispose(); }
  });

  it('can abort or time out with a stalled receipt', async () => {
    const {engine, targets} = renderFixture({tiles: Infinity});
    const render = new Render(engine), controller = new AbortController();
    render.refine();
    const waiting = Promise.withResolvers<void>();
    targets[0].pendingTraceChecks = () => { waiting.resolve(); return new Promise(() => {}); };
    try {
      const run = render.converge({samples: 1, signal: controller.signal});
      await waiting.promise;
      controller.abort(new Error('stop sampling'));
      await expect(run).rejects.toThrow('stop sampling');
      await expect(render.converge({samples: 1, timeoutMs: 5})).rejects.toThrow('Timed out');
      expect(render.samples).toBe(0);
    } finally { engine.dispose(); }
  });

  it('allows queued temporal capture while public convergence waits for the GPU', async () => {
    const {engine} = renderFixture({backend: 'webgpu'});
    const render = new Render(engine, {maxSamples: 1});
    const detach = render._attachTemporal([]);
    const submitted = Promise.withResolvers<void>();
    const done = Promise.withResolvers<undefined>();
    const fence = vi.spyOn(engine.device!.queue, 'onSubmittedWorkDone').mockImplementation(() => {
      submitted.resolve();
      return done.promise;
    });
    try {
      await render._submitTemporalSamples(1, 7);
      expect(render.converged).toBe(true);
      expect(render._temporalMetadata.sampleSequenceOffset).toBe(7);
      expect(fence).not.toHaveBeenCalled();

      let completed = false;
      const publicConvergence = render.converge({samples: 1}).then(() => { completed = true; });
      await submitted.promise;
      expect(completed).toBe(false);
      done.resolve(undefined);
      await publicConvergence;
    } finally {
      done.resolve(undefined);
      detach();
      engine.dispose();
    }
  });

  it('rejects an engine input update and permits the other render to use it', async () => {
    const {engine, camera} = renderFixture(); const a = new Render(engine), b = new Render(engine);
    await expect(a.converge({samples: 4, onProgress: () => {camera.position = [3, 2, 1]; engine.update();}})).rejects.toThrow('inputs changed');
    expect(a.status).toBe('error'); b.refine(); expect(b.samples).toBe(1); engine.dispose();
  });

  it('honors abort and timeout', async () => {
    const {engine} = renderFixture(); const render = new Render(engine);
    const controller = new AbortController(); const reason = new Error('cancel'); controller.abort(reason);
    await expect(render.converge({samples: 4, signal: controller.signal})).rejects.toBe(reason);
    engine.dispose();
    const f = renderFixture({tiles: Infinity}); const r = new Render(f.engine);
    await expect(r.converge({samples: 1, timeoutMs: 1})).rejects.toThrow('Timed out');
    f.engine.dispose();
  });
  it('uses uniform samples when adaptive sampling is explicitly disabled', async () => {
    const {engine, targets} = renderFixture();
    const render = new Render(engine);
    const uniform = await render.converge({samples: 16});
    expect(await render.converge({samples: 16, adaptiveSampling: false})).toEqual(uniform);
    expect(targets[0].prepareOfflineAdaptiveSampling).not.toHaveBeenCalled();
    engine.dispose();
  });
  it.each([true, {fixedBudget: true, pilotSamples: 4}] as const)(
    'reuses fixed-budget beauty samples with stable ZSobol settings for %j', async adaptiveSampling => {
    const {engine, targets} = renderFixture();
    const render = new Render(engine, {width: 32, height: 16, samplingPattern: 'zsobol'});
    render.refine();
    const history = {width: 32, height: 16, tileSize: 8, columns: 4, rows: 2,
      meanLuminance: new Float32Array(8), variance: Float32Array.of(9, 0, 1, 0, 0, 4, 0, 1),
      sampleTargets: new Uint32Array(8)};
    const target = targets[0];
    vi.mocked(target.prepareOfflineAdaptiveSampling).mockResolvedValue({maximumTarget: 64, averageTarget: 64, history});
    const result = await render.converge({samples: 64, sampleSequenceOffset: 57, adaptiveSampling});
    expect(result).toMatchObject({pilotSamples: 48, averageSamplesPerPixel: 64, samples: 80, adaptiveSampling: true});
    expect(target.setVarianceMoments).not.toHaveBeenCalledWith(true);
    const batches = vi.mocked(target.setOfflineRenderOptions).mock.calls.filter(([v]) => v.samplesPerBatch);
    expect(batches).toHaveLength(10);
    expect(batches.every(([v]) => v.sampleSequenceOffset === 57)).toBe(true);
    expect(vi.mocked(target.configure).mock.calls.slice(-2).map(([v]) => v.maxSamples)).toEqual([80, 80]);
    expect(target.setAdaptiveSamplingTargets).toHaveBeenLastCalledWith(undefined);
    engine.dispose();
  });
  it('runs the pilot on this target with a disjoint final sequence', async () => {
    const {engine, targets} = renderFixture(); const render = new Render(engine); render.refine();
    const history = {width: 1, height: 1, tileSize: 1, columns: 1, rows: 1, meanLuminance: new Float32Array(1), variance: new Float32Array(1), sampleTargets: new Uint32Array(1)};
    vi.mocked(targets[0].prepareOfflineAdaptiveSampling).mockResolvedValue({maximumTarget: 3, averageTarget: 2, history});
    const result = await render.converge({samples: 8, adaptiveSampling: {pilotSamples: 2}, sampleSequenceOffset: 10});
    expect(result).toMatchObject({samples: 3, averageSamplesPerPixel: 2, pilotSamples: 2, adaptiveSampling: true});
    expect(targets[0].setOfflineRenderOptions).toHaveBeenCalledWith(expect.objectContaining({sampleSequenceOffset: 12})); engine.dispose();
  });
});


describe('converge batches', () => {
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });
  it('scopes square-root roulette to one offline render', async () => {
    const {engine, targets} = renderFixture();
    const render = new Render(engine);
    await render.converge({samples: 4, roulette: 'sqrt'});
    await render.converge({samples: 4});
    const calls = vi.mocked(targets[0].setOfflineRenderOptions).mock.calls;
    expect(calls.map(([options]) => options.sqrtRoulette)).toEqual([true, undefined, undefined, undefined]);
    engine.dispose();
  });
  it('runs deterministic fixed-spp batches without animation-frame waits', async () => {
    const raf = vi.fn(() => {throw new Error('Unexpected animation-frame wait');});
    vi.stubGlobal('requestAnimationFrame', raf);
    const {engine, targets} = renderFixture(); const render = new Render(engine);
    expect(await render.converge({samples: 12, samplesPerBatch: 4, sampleSequenceOffset: 37})).toEqual({
      samples: 12, averageSamplesPerPixel: 12, pilotSamples: 0, adaptiveSampling: false,
    });
    expect(targets[0].trace).toHaveBeenCalledTimes(3);
    expect(targets[0].setOfflineRenderOptions).toHaveBeenNthCalledWith(1, {samplesPerBatch: 4, deferPostProcess: true, sampleSequenceOffset: 37});
    expect(targets[0].setOfflineRenderOptions).toHaveBeenLastCalledWith({samplesPerBatch: 0, deferPostProcess: false, sampleSequenceOffset: 0});
    expect(raf).not.toHaveBeenCalled(); engine.dispose();
  });
  it.each([[undefined, 0], [0, 3], [100, 1], [500, 0]] as const)('throttles intermediate resolves at previewIntervalMs=%s', async (previewIntervalMs, resolves) => {
    let clock = 0; vi.spyOn(performance, 'now').mockImplementation(() => clock);
    const {engine, targets} = renderFixture(); const render = new Render(engine);
    vi.spyOn(engine.device!.queue, 'onSubmittedWorkDone').mockImplementation(async () => {clock += 60;});
    await render.converge({samples: 16, samplesPerBatch: 4, previewIntervalMs});
    expect(targets[0].drawPostProcess).toHaveBeenCalledTimes(resolves);
    expect(targets[0].present).not.toHaveBeenCalled(); engine.dispose();
  });
  it('includes the GPU receipt wait in the offline batch time', async () => {
    let clock = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => clock);
    const {engine, targets} = renderFixture({tiles: 2});
    const render = new Render(engine);
    render.refine();
    const target = targets[0];
    target.pendingTraceChecks = () => Promise.resolve().then(() => {clock += 80;});
    await render.converge({samples: 3, samplesPerBatch: 8, targetBatchTimeMs: 30});
    expect(vi.mocked(target.setOfflineRenderOptions).mock.calls.map(([o]) => o.samplesPerBatch)).toEqual([1,1,1,1,1,1,0]);
    engine.dispose();
  });
  it('adapts WebGPU batch size from measured queue completion time', async () => {
    let clock = 0; vi.spyOn(performance, 'now').mockImplementation(() => clock);
    const {engine, targets} = renderFixture(); const render = new Render(engine);
    const durations = [5, 10, 80, 20];
    vi.spyOn(engine.device!.queue, 'onSubmittedWorkDone').mockImplementation(async () => {clock += durations.shift() ?? 0;});
    await render.converge({samples: 9, samplesPerBatch: 8, targetBatchTimeMs: 30});
    expect(vi.mocked(targets[0].setOfflineRenderOptions).mock.calls.map(([options]) => options.samplesPerBatch)).toEqual([1, 2, 4, 2, 0]);
    engine.dispose();
  });
  it('uses GPU-generated adaptive targets without full pilot readback', async () => {
    const {engine, targets} = renderFixture(); const render = new Render(engine); render.refine();
    const history = {width: 1, height: 1, tileSize: 1, columns: 1, rows: 1,
      meanLuminance: new Float32Array([.5]), variance: new Float32Array([.01]), sampleTargets: new Uint32Array([18])};
    vi.mocked(targets[0].prepareOfflineAdaptiveSampling).mockResolvedValue({maximumTarget: 18, averageTarget: 12.5, history});
    expect(await render.converge({samples: 32, samplesPerBatch: 8, sampleSequenceOffset: 100, adaptiveSampling: {pilotSamples: 4, tileSize: 8}})).toEqual({
      samples: 18, averageSamplesPerPixel: 12.5, pilotSamples: 4, varianceHistory: history, adaptiveSampling: true,
    });
    expect(targets[0].prepareOfflineAdaptiveSampling).toHaveBeenCalledWith({pilotSamples: 4, tileSize: 8, maxSamples: 32});
    expect(targets[0].setVarianceMoments).toHaveBeenCalledWith(true);
    expect(targets[0].setOfflineRenderOptions).toHaveBeenCalledWith({samplesPerBatch: 8, deferPostProcess: true, sampleSequenceOffset: 104});
    expect(targets[0].readOutput).not.toHaveBeenCalled(); engine.dispose();
  });
});
