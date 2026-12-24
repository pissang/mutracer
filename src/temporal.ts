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
export type {TemporalFrameOptions, OIDNTemporalModel, CustomTemporalFilter, CustomTemporalPrepareContext, CustomTemporalContext,
  TemporalModelGuide, TemporalModelInputs, TemporalUpscale} from './temporal/interactiveModel.js';
export type {TemporalPixelKind} from './temporal/frame.js';
export type {BuiltinTemporalFrame, InteractiveTemporalFrame, TemporalPlan};
/** A borrowed result from a temporal denoiser. */
export type TemporalFrame = BuiltinTemporalFrame | InteractiveTemporalFrame;

type RealtimeType = 'oidn' | 'custom';
type OptionsFor<T extends TemporalDenoiserType> = T extends 'builtin' ? BuiltinTemporalDenoiserOptions : Extract<TemporalDenoiserOptions, {type: T}>;
type FrameFor<T extends TemporalDenoiserType> = T extends 'builtin' ? BuiltinTemporalFrame : InteractiveTemporalFrame;

/** Render and filter one complete animation in order with automatic attachment and tail handling. */
export type TemporalDenoiseFramesOptions<T extends TemporalDenoiserType = TemporalDenoiserType> = {
  /** Number of input frames, a non-negative integer. Required. */
  frameCount: number;
  /** Commit the scene and camera, then await render.converge() for the indexed frame. Required. */
  renderFrame(index: number, signal: AbortSignal): void | Promise<void>;
  /** Cancellation signal, default none. The callback receives a signal including disposal. */
  signal?: AbortSignal;
} & (T extends 'builtin' ? {upscale?: never} : Pick<TemporalFrameOptions, 'upscale'>);

interface Sequence {
  busy: boolean;
  current?: TemporalFrame;
}

/** WebGPU temporal denoising. Builtin uses a bidirectional window, OIDN and custom produce one output per input. */
export class TemporalDenoiser<T extends TemporalDenoiserType = 'builtin'> {
  /** Selected implementation. Default 'builtin'. */
  readonly type: T;
  private readonly implementation: BuiltinTemporalDenoiser | RealtimeTemporalDenoiser;
  private readonly lifetime = new AbortController();
  private disposed = false;
  private sequence?: Sequence;

  constructor(engine: Engine, ...args: [options: TemporalDenoiserOptions & {type: T}] | [options: OptionsFor<T>] |
    (T extends 'builtin' ? [options?: BuiltinTemporalDenoiserOptions] : never)) {
    const options: TemporalDenoiserOptions = args[0] === undefined ? {} : args[0];
    if (!options || typeof options !== 'object') throw new TypeError('Temporal denoiser options must be an object.');
    this.type = (options.type ?? 'builtin') as T;
    this.implementation = options.type === 'oidn' || options.type === 'custom'
      ? new RealtimeTemporalDenoiser(engine, options) : new BuiltinTemporalDenoiser(engine, options);
  }

  /** Future input frames needed before an output is available. Zero for OIDN and custom. */
  get latency() { return this.implementation instanceof BuiltinTemporalDenoiser ? this.implementation.latency : 0; }
  /** Actual builtin allocation after the first frame, or undefined until then and for OIDN/custom. */
  get plan(): TemporalPlan | undefined {
    return this.implementation instanceof BuiltinTemporalDenoiser ? this.implementation.plan : undefined;
  }

  /** OIDN/custom only. Attach a full-frame render on the same engine for manual single-frame denoising. Returns a detach function. */
  attach(this: TemporalDenoiser<RealtimeType>, render: Render) {
    this.assertAvailable();
    return this.realtime().attach(render);
  }

  /** OIDN/custom only. Optional warmup for an attached render. Default reconstruction scale 1. */
  async prepare(this: TemporalDenoiser<RealtimeType>, render: Render, options: TemporalFrameOptions = {}) {
    this.assertAvailable();
    return this.realtime().prepare(render, options);
  }

  /** OIDN/custom only. Filter a converged attached render; the result is borrowed until the next input commit, convergence, denoise, size change, detach or disposal. Default scale 1. */
  async denoise(this: TemporalDenoiser<RealtimeType>, render: Render, options: TemporalFrameOptions = {}) {
    this.assertAvailable();
    return this.realtime().denoise(render, options);
  }

  /** Render a sequence starting at index zero. Yields each output in order, including the builtin window's tail. The current frame is borrowed until the iterator advances or is closed. */
  async *denoiseFrames(render: Render, options: TemporalDenoiseFramesOptions<T>): AsyncGenerator<FrameFor<T>, void, undefined> {
    this.assertAvailable();
    if (!Number.isSafeInteger(options.frameCount) || options.frameCount < 0 || typeof options.renderFrame !== 'function') {
      throw new TypeError('denoiseFrames requires a non-negative integer frameCount and renderFrame callback.');
    }
    const builtin = this.implementation instanceof BuiltinTemporalDenoiser;
    if (builtin && options.upscale !== undefined) throw new Error('Builtin temporal denoising does not support upscale.');
    const signal = options.signal ? AbortSignal.any([options.signal, this.lifetime.signal]) : this.lifetime.signal;
    signal.throwIfAborted();
    if (!options.frameCount) return;
    const implementation = this.implementation;
    const detach = implementation.attach(render);
    const state: Sequence = {busy: true};
    this.sequence = state;
    try {
      implementation.beginSequence();
      for (let index = 0; index < options.frameCount; index++) {
        signal.throwIfAborted();
        await options.renderFrame(index, signal);
        signal.throwIfAborted();
        if (implementation instanceof BuiltinTemporalDenoiser) {
          await implementation.push(render);
          signal.throwIfAborted();
          yield* this.borrow(implementation.drain(), state, signal);
        } else {
          const frame = await implementation.denoise(render, {upscale: options.upscale, signal});
          yield* this.borrow([frame], state, signal);
        }
      }
      signal.throwIfAborted();
      if (implementation instanceof BuiltinTemporalDenoiser) yield* this.borrow(implementation.flush(), state, signal);
    } finally {
      try {
        if (this.disposed) implementation.dispose();
        else {
          try { if (implementation instanceof BuiltinTemporalDenoiser) implementation.discard(); }
          finally { detach(); }
        }
      } finally { this.sequence = undefined; }
    }
  }

  /** Mark a cut before the next frame. Builtin preserves pending outputs from the earlier shot; OIDN/custom clear history and retain prepared resources. */
  reset() { this.assertAlive(); this.implementation.reset(); }

  /** Rejects new work, cancels the active sequence and releases owned GPU resources after active work settles. Safe to repeat. */
  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.lifetime.abort(new Error('Temporal denoiser is disposed.'));
    if (!this.sequence?.busy) {
      this.sequence?.current?._release();
      this.implementation.dispose();
    }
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

  private async *borrow(frames: AsyncIterable<TemporalFrame> | Iterable<TemporalFrame>, state: Sequence, signal: AbortSignal): AsyncGenerator<FrameFor<T>, void, undefined> {
    for await (const frame of frames) {
      signal.throwIfAborted();
      state.current = frame;
      state.busy = false;
      try { yield frame as FrameFor<T>; }
      finally { frame._release(); state.current = undefined; state.busy = true; }
      signal.throwIfAborted();
    }
  }

  private realtime() {
    if (!(this.implementation instanceof RealtimeTemporalDenoiser)) throw new Error('Single-frame denoising requires type oidn or custom.');
    return this.implementation;
  }
  private assertAlive() { if (this.disposed) throw new Error('Temporal denoiser is disposed.'); }
  private assertAvailable() { this.assertAlive(); if (this.sequence) throw new Error('A temporal animation sequence is already active.'); }
}
