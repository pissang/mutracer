/// <reference types="@webgpu/types" preserve="true" />

import type Engine from './Engine.js';
import type Render from './Render.js';
import {BuiltinTemporalDenoiser, type TemporalPlan} from './temporal/builtin.js';
import {RealtimeTemporalDenoiser} from './temporal/interactive.js';
import type {BuiltinTemporalDenoiserOptions, TemporalDenoiserOptions, TemporalDenoiserType, TemporalWindowOverrides} from './temporal/options.js';
import type {TemporalFrameOptions} from './temporal/interactiveModel.js';
import type {TemporalFrame as BuiltinTemporalFrame} from './temporal/frame.js';
import type {InteractiveTemporalFrame} from './temporal/interactiveFrame.js';

export type {BuiltinTemporalDenoiserOptions, OIDNTemporalDenoiserOptions, CustomTemporalDenoiserOptions,
  TemporalDenoiserBaseOptions, TemporalDenoiserOptions, TemporalDenoiserType, TemporalHistoryRadius, TemporalSpatialDenoiser} from './temporal/options.js';
export type {OIDNTemporalModel, CustomTemporalFilter, CustomTemporalPrepareContext, CustomTemporalContext,
  TemporalModelGuide, TemporalModelInputs, TemporalUpscale} from './temporal/interactiveModel.js';
export type {TemporalPixelKind} from './temporal/frame.js';
export type {BuiltinTemporalFrame, InteractiveTemporalFrame, TemporalPlan};
/** A borrowed result from a temporal denoiser. */
export type TemporalFrame = BuiltinTemporalFrame | InteractiveTemporalFrame;

type Implementation = BuiltinTemporalDenoiser | RealtimeTemporalDenoiser;
type OptionsFor<T extends TemporalDenoiserType> = T extends 'builtin' ? BuiltinTemporalDenoiserOptions : Extract<TemporalDenoiserOptions, {type: T}>;
type TailFrame<T extends TemporalDenoiserType> = T extends 'builtin' ? BuiltinTemporalFrame : never;
type PushResult<T extends TemporalDenoiserType> = T extends 'builtin' ? BuiltinTemporalFrame | undefined : InteractiveTemporalFrame;

/** Options fixed for a sequence. Builtin always outputs at the render resolution. */
export type TemporalSequenceOptions<T extends TemporalDenoiserType = TemporalDenoiserType> =
  Pick<TemporalFrameOptions, 'signal'> & (T extends 'builtin' ? {
    upscale?: never;
    /** Positive safe integer bounding all pushes across cuts. Default unknown. Short sequences can use less GPU memory. */
    frameCount?: number;
  } : Pick<TemporalFrameOptions, 'upscale'> & {frameCount?: never}) &
  (T extends 'oidn' ? {
    /** Extra independently sampled inputs at the initial pose before returning frame zero. Integer 0–64, default 8. */
    warmupFrames?: number;
  } : {warmupFrames?: never});

/** WebGPU temporal denoising. Builtin uses a bidirectional window, OIDN and custom produce one output per input. */
export class TemporalDenoiser<T extends TemporalDenoiserType = 'builtin'> {
  /** Selected implementation. Default 'builtin'. */
  readonly type: T;
  private readonly implementation: Implementation;
  private disposed = false;
  private sequence?: TemporalSequence<T>;

  constructor(engine: Engine, ...args: [options: TemporalDenoiserOptions & {type: T}] | [options: OptionsFor<T>] |
    (T extends 'builtin' ? [options?: BuiltinTemporalDenoiserOptions] : never)) {
    const options: TemporalDenoiserOptions = args[0] === undefined ? {} : args[0];
    if (!options || typeof options !== 'object') throw new TypeError('Temporal denoiser options must be an object.');
    this.type = (options.type ?? 'builtin') as T;
    this.implementation = options.type === 'oidn' || options.type === 'custom'
      ? new RealtimeTemporalDenoiser(engine, options) : new BuiltinTemporalDenoiser(engine, options);
  }

  /** Start an independent sequence before the first convergence. Only one sequence can use a render or denoiser at a time. */
  begin(render: Render, options: TemporalSequenceOptions<T> = {}): TemporalSequence<T> {
    this.assertAvailable();
    return this.sequence = TemporalSequence._begin<T>(this.implementation, render, options, () => {
      this.sequence = undefined;
      return this.disposed;
    });
  }

  /** Cancel the active sequence and release owned resources after active work settles. Safe to repeat. */
  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    if (this.sequence) this.sequence.dispose();
    else this.implementation.dispose();
  }

  /** @internal Explicit builtin windows for research examples. */
  _setWindows(windows: TemporalWindowOverrides, observe?: {short?: (index: number, image: GPUBuffer) => void}) {
    this.assertAvailable();
    if (!(this.implementation instanceof BuiltinTemporalDenoiser)) throw new Error('Explicit windows require builtin temporal denoising.');
    this.implementation._setWindows(windows, observe);
  }

  /** @internal Enables sample-count weighting for WebGPU offline capture. */
  _configureOfflineSampling(options: {tileSize: number}) {
    this.assertAvailable();
    if (!(this.implementation instanceof BuiltinTemporalDenoiser)) throw new Error('Offline sampling requires builtin temporal denoising.');
    this.implementation._configureOfflineSampling(options);
  }

  private assertAlive() { if (this.disposed) throw new Error('Temporal denoiser is disposed.'); }
  private assertAvailable() { this.assertAlive(); if (this.sequence) throw new Error('A temporal animation sequence is already active.'); }
}

/** One ordered stream of converged inputs. Finish with flush() or cancel with dispose(). */
export class TemporalSequence<T extends TemporalDenoiserType = TemporalDenoiserType> {
  private readonly lifetime = new AbortController();
  private readonly options: TemporalFrameOptions;
  private readonly signal: AbortSignal;
  private consumed: number;
  private current?: TemporalFrame;
  private busy = false;
  private flushing = false;
  private closed = false;

  /** @internal */
  static _begin<T extends TemporalDenoiserType>(filter: Implementation, render: Render,
    options: TemporalSequenceOptions<T>, releaseOwner: () => boolean) {
    if (filter instanceof BuiltinTemporalDenoiser && options.upscale !== undefined) {
      throw new Error('Builtin temporal denoising does not support upscale.');
    }
    const {frameCount} = options;
    if (frameCount !== undefined && (!(filter instanceof BuiltinTemporalDenoiser) || !Number.isSafeInteger(frameCount) || frameCount < 1)) {
      throw new RangeError('frameCount requires builtin temporal denoising and a positive safe integer.');
    }
    const oidn = filter instanceof RealtimeTemporalDenoiser && filter.isOIDN;
    const warmupFrames = options.warmupFrames ?? (oidn ? 8 : 0);
    if (!Number.isInteger(warmupFrames) || warmupFrames < 0 || warmupFrames > 64 || (!oidn && options.warmupFrames !== undefined)) {
      throw new RangeError('warmupFrames requires OIDN temporal denoising and an integer from 0 through 64.');
    }
    options.signal?.throwIfAborted();
    const detach = filter.attach(render);
    try {
      if (filter instanceof BuiltinTemporalDenoiser) filter.beginSequence(frameCount);
      else filter.beginSequence();
      options.signal?.throwIfAborted();
      return new TemporalSequence<T>(filter, render, options, warmupFrames, () => {
        if (releaseOwner()) filter.dispose();
        else {
          try { if (filter instanceof BuiltinTemporalDenoiser) filter.discard(); }
          finally { detach(); }
        }
      });
    } catch (error) { detach(); throw error; }
  }

  private constructor(private readonly implementation: Implementation, private readonly render: Render,
    options: TemporalFrameOptions, private readonly warmupFrames: number, private readonly detach: () => void) {
    this.consumed = render._temporalMetadata.frameSequence;
    this.signal = options.signal ? AbortSignal.any([options.signal, this.lifetime.signal]) : this.lifetime.signal;
    const scale = options.upscale;
    this.options = {upscale: typeof scale === 'object' ? {...scale} : scale, signal: this.signal};
    this.signal.addEventListener('abort', this.close, {once: true});
  }

  /** Future inputs needed per output. Zero for OIDN and custom. Builtin may reduce latency after its first push. */
  get latency() { return this.implementation instanceof BuiltinTemporalDenoiser ? this.implementation.latency : 0; }
  /** Effective builtin allocation after the first push, otherwise undefined. */
  get plan(): TemporalPlan | undefined {
    return this.implementation instanceof BuiltinTemporalDenoiser ? this.implementation.plan : undefined;
  }

  /** Optionally prepare OIDN/custom GPU resources. Builtin allocates on the first push. */
  async prepare() {
    this.check();
    if (this.implementation instanceof RealtimeTemporalDenoiser) {
      this.busy = true;
      try { await this.implementation.prepare(this.render, this.options); this.signal.throwIfAborted(); }
      finally { this.settle(); }
    }
  }

  /** Consume the latest new convergence. Builtin returns undefined while waiting for future inputs.
   * Use each borrowed output before the next scene update, convergence, push, flush or disposal. */
  async push(): Promise<PushResult<T>> {
    this.check();
    const {frameSequence, camera, samples} = this.render._temporalMetadata;
    if (this.consumed === frameSequence) throw new Error('Temporal push requires a new completed Render.converge() call.');
    this.busy = true;
    try {
      this.current?._release();
      const filter = this.implementation;
      if (filter instanceof BuiltinTemporalDenoiser) {
        await filter.push(this.render);
        this.current = filter.take();
      } else {
        if (!this.current && this.warmupFrames && camera && samples) {
          for (let i = 0; i < this.warmupFrames; i++) {
            await filter.denoise(this.render, this.options, false);
            await this.render.converge({samples, camera, signal: this.signal});
          }
        }
        this.current = await filter.denoise(this.render, this.options);
      }
      this.signal.throwIfAborted();
      this.consumed = this.render._temporalMetadata.frameSequence;
      return this.current as PushResult<T>;
    } catch (error) { this.dispose(); throw error; }
    finally { this.settle(); }
  }

  /** Mark a cut before the next input. Pending outputs, indices and the sample sequence are preserved. */
  reset() { this.check(); this.implementation.reset(); }

  /** Yield remaining builtin frames in order and close the sequence. OIDN/custom have no tail.
   * Consume each frame before advancing. Breaking the loop discards remaining frames. */
  async *flush(): AsyncGenerator<TailFrame<T>, void, undefined> {
    this.check();
    this.flushing = true;
    try {
      while (this.implementation instanceof BuiltinTemporalDenoiser) {
        this.signal.throwIfAborted();
        this.current?._release();
        this.busy = true;
        try { this.current = await this.implementation.flushNext(); }
        finally { this.settle(); }
        this.signal.throwIfAborted();
        if (!this.current) return;
        yield this.current as TailFrame<T>;
      }
    } finally { this.dispose(); }
  }

  /** Discard pending frames and release the render once outstanding work settles. Safe to repeat. */
  dispose() { this.lifetime.abort(new Error('Temporal sequence is disposed.')); }

  private check() {
    this.signal.throwIfAborted();
    if (this.busy || this.flushing) throw new Error('A temporal operation is already active.');
  }

  private settle() {
    this.busy = false;
    if (this.signal.aborted) this.close();
  }

  private readonly close = () => {
    if (this.busy || this.closed) return;
    this.closed = true;
    this.current?._release();
    this.detach();
  };
}
