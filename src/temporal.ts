/// <reference types="@webgpu/types" preserve="true" />

import Engine from './Engine.js';
import {FrameHistory, frameInfoSlots} from './temporal/frameHistory.js';
import Render from './Render.js';
import {runTemporalCustomDenoise} from './temporal/custom.js';
import {type OIDNFilterOptions} from './oidnOptions.js';
import {mat4} from './math.js';
import {cameraApertureRadius} from './renderer/cameraLens.js';
import {TemporalHistoryGPU} from './renderer/WGPUTemporalHistory.js';
import {TemporalStabilityGPU} from './renderer/WGPUTemporalStability.js';
import {TemporalPostGPU} from './renderer/WGPUTemporalPost.js';
import {DirectWindowGPU} from './renderer/WGPUTemporalWindow.js';
import {createSparklePost} from './renderer/WGPUTemporalSparkle.js';
import type {BufferFilter} from './renderer/oidnBufferFilter.js';
import {historyNeighbors, isTemporalCameraCut, readyThrough, temporalLatency} from './temporal/schedule.js';
import {TemporalReplay} from './temporal/replay.js';
import {continuesTemporalFrame, invalidateTemporalHistory, type PreviousTemporalFrame, type TemporalFrameMetadata} from './temporal/invalidation.js';
import {normalizeTemporalOptions, type NormalizedTemporalOptions, type TemporalWindowOverrides, type OfflineTemporalDenoiserOptions, type TemporalDenoiserOptions, type TemporalMode} from './temporal/options.js';
import {InteractiveTemporalDenoiser} from './temporal/interactive.js';
import type {InteractiveTemporalFrameOptions} from './temporal/interactiveModel.js';
import {autoReflectionMotion} from './temporal/reflectionAuto.js';
import {isOutOfMemory, nextTemporalMemoryPlan, planTemporalMemory, repacksPresentationInputs, temporalGuideSlots, temporalHistorySlots, usesReflectionEndpointEligibility, usesTemporalGuideWindow, TEMPORAL_MAX_FINISHED, type TemporalMemoryPlan} from './temporal/memoryPlan.js';
export type {InteractiveTemporalDenoiserOptions, OfflineTemporalDenoiserOptions, TemporalDenoiserBaseOptions, TemporalDenoiserOptions, TemporalHistoryRadius, TemporalMode, TemporalSpatialDenoiser} from './temporal/options.js';
import {TemporalFrame as OfflineTemporalFrame} from './temporal/frame.js';
import type {InteractiveTemporalFrame} from './temporal/interactiveFrame.js';
// Frames come only from denoise(), drain() and flush(); export the type so callers cannot construct one.
export type {TemporalPixelKind} from './temporal/frame.js';
export type {OfflineTemporalFrame, InteractiveTemporalFrame};
/** A borrowed result from either temporal mode. */
export type TemporalFrame = OfflineTemporalFrame | InteractiveTemporalFrame;
export type {InteractiveTemporalFrameOptions, InteractiveTemporalModel, TemporalModelGuide, TemporalModelInputs, TemporalUpscale} from './temporal/interactiveModel.js';

const CAPTURE_AOVS = ['centerDepth', 'centerNormal', 'roughness', 'motion', 'id'] as const;
import {motionCoverageWGSL} from './renderer/temporalComposeShader.js';
import {copyBuffer, PresentationPacker, retainedSource, type PresentationInputs} from './temporal/presentation.js';

export interface TemporalPlan extends TemporalMemoryPlan {
  /** True if the memory budget or device limits reduced a window or disabled reflection motion. */
  readonly reduced?: boolean;
}

/** WebGPU temporal denoising for offline animation or zero-lookahead OIDN 3 rendering. */
export class TemporalDenoiser {
  /** Offline pushes before output can become drainable, or zero in interactive mode. A budget-reduced offline value becomes active after the first push. */
  get latency() { return this.interactive ? 0 : temporalLatency(this.activeOptions); }
  /** Active mode. Default offline. */
  readonly mode: TemporalMode;
  private readonly interactive?: InteractiveTemporalDenoiser;
  // Detail-retention experiments require bounded display codes.
  private get stabilizeHDR() {
    const {denoiser, highFrequencyRetention} = this.activeOptions;
    return !!this.stability && !highFrequencyRetention && denoiser?.type === 'oidn' && denoiser.hdr !== false;
  }
  private options!: NormalizedTemporalOptions;
  private readonly requested!: OfflineTemporalDenoiserOptions;
  private activeOptions!: NormalizedTemporalOptions;
  /** Offline effective allocation after budgeting; undefined until the first push or in interactive mode. */
  get plan(): TemporalPlan | undefined { return this._plan; }
  private _plan?: TemporalPlan;
  private engine: Engine;
  private attached?: Render;
  private detachRender?: () => void;
  private history?: TemporalHistoryGPU;
  private window?: DirectWindowGPU;
  private post?: TemporalPostGPU;
  private sparkle?: Awaited<ReturnType<typeof createSparklePost>>;
  private oidn?: BufferFilter;
  private frames = 0;
  private pushIndex = 0;
  private nextWindow = 0;
  private nextPost = 0;
  private stability?: TemporalStabilityGPU;
  private meshCapacity = 0;
  private nextOutput = 0;
  private finished: OfflineTemporalFrame[] = [];
  /** Set by dispose(): new work is rejected at once. */
  private disposed = false;
  private readonly lifetime = new AbortController();
  /** Set once the deferred dispose cleanup has run. */
  private released = false;
  /**
   * The public call holding the operation lock. `running` is false while a flush waits at a yielded frame; dispose
   * defers its cleanup only while it is true.
   */
  private operation?: {kind: 'push' | 'flush'; running: boolean};
  private deviceSignal?: AbortSignal;
  private deviceGeneration?: number;
  private previousFrame?: PreviousTemporalFrame;
  private warnedOffset = false;
  private warnedBudget = false;
  private accumulated = new Map<number, GPUBuffer>();
  private spatialOutputs = new Map<number, GPUBuffer>();
  private epoch = 0;
  private info!: FrameHistory;
  /** @internal Diagnostics for temporal history and cut tests. */
  get _frameHistory(): Pick<FrameHistory, 'size' | 'epoch'> { return this.info; }
  private materialRevisionFrames = new Map<number,Map<number,number>>();
  private customAovs = new Map<number, Partial<Record<import('./renderer/aov.js').AovKind, GPUBuffer>>>();
  private readonly replay = new TemporalReplay();
  private packer?: PresentationPacker;
  private motionCoveragePipeline?: GPUComputePipeline;
  private motionCoverageCounts?: GPUBuffer;
  private presentationInputs = new Map<number, PresentationInputs>();
  private sampleTileSize?: number;
  private pendingAdaptive?: OfflineTemporalFrame;
  private observeShort?: (index: number, image: GPUBuffer) => void;

  constructor(engine: Engine, options: TemporalDenoiserOptions = {}) {
    this.engine = engine;
    if (!options || typeof options !== 'object') throw new TypeError('Temporal denoiser options must be an object.');
    this.mode = options.mode ?? 'offline';
    if (options.mode === 'interactive') {
      this.interactive = new InteractiveTemporalDenoiser(engine, options);
      return;
    }
    this.requested = options;
    this.options = normalizeTemporalOptions(options);
    this.activeOptions = this.options;
    this.info = new FrameHistory(frameInfoSlots(this.options));
  }

  /** @internal Sets explicit offline windows for tests and experiments, before attaching. */
  _setWindows(windows: TemporalWindowOverrides,
    observe?: {short?: (index: number, image: GPUBuffer) => void}) {
    this.assertOffline();
    this.assertAlive();
    if (this.attached || this.history) throw new Error('Set temporal windows before attaching.');
    this.options = this.activeOptions = normalizeTemporalOptions(this.requested, windows);
    if (observe) this.observeShort = observe.short;
  }

  /** @internal Enables sample-count weighting for WebGPU offline capture. */
  _configureOfflineSampling({tileSize}: {tileSize: number}) {
    this.assertOffline();
    this.assertAlive();
    if (this.attached || this.history ||
      this.options.accumulateGuides || this.options.memoryBudget !== undefined ||
      (!Number.isSafeInteger(tileSize) || tileSize < 1)) {
      throw new Error('Offline sampling experiments require an unattached offline window without accumulated guides and the default memory budget.');
    }
    this.sampleTileSize = tileSize;
  }

  /** Attaches hidden capture AOVs to one render on the same engine and returns a detach function. Interactive mode requires a full frame without a spatial denoiser. */
  attach(render: Render) {
    if (this.interactive) return this.interactive.attach(render);
    this.assertAlive();
    if (render.engine !== this.engine) throw new Error('Temporal denoiser and render must use the same engine.');
    if (this.attached && this.attached !== render) throw new Error('A temporal denoiser can attach to only one render at a time.');
    if (this.attached === render) throw new Error('This render is already attached.');
    if (render.denoiser) console.warn('The attached render has its own denoiser; temporal capture ignores that result.');
    // 'auto' is decided once, before the first frame allocates history.
    if (this.options.reflectionMotionAuto && !this.history && !this.frames) {
      this.options = this.activeOptions = Object.freeze({...this.options, reflectionMotion: autoReflectionMotion(this.engine)});
    }
    const denoiser = this.activeOptions.denoiser;
    const custom = denoiser?.type === 'custom' ? denoiser.aovs ?? [] : [];
    const detach = render._attachTemporal([...new Set([...CAPTURE_AOVS, 'centerPosition' as const, ...custom])],
      {reflectionMotion: this.activeOptions.reflectionMotion, oidn: denoiser?.type === 'oidn'});
    this.attached = render;
    this.detachRender = () => {
      if (this.attached !== render) return;
      if (this.operation && this.operation.kind !== 'flush') throw new Error('Cannot detach while a temporal push is active.');
      detach(); this.attached = undefined; this.detachRender = undefined;
    };
    return this.detachRender;
  }

  /** Interactive mode. Optionally prepares the model and buffers for an attached render without advancing history. */
  async prepare(render: Render, options: InteractiveTemporalFrameOptions = {}) {
    return this.requireInteractive().prepare(render, options);
  }

  /** Interactive mode. Filters a completed convergence. The result is borrowed until the next scene or camera commit, convergence, denoise call, size change, detach or disposal. Default output scale 1. */
  async denoise(render: Render, options: InteractiveTemporalFrameOptions = {}) {
    return this.requireInteractive().denoise(render, options);
  }

  /** Interactive mode. Clears temporal history before the next frame, keeping prepared model resources. */
  reset() { this.requireInteractive().reset(); }

  private requireInteractive() {
    if (!this.interactive) throw new Error('This operation requires interactive temporal mode.');
    return this.interactive;
  }

  private assertOffline() {
    if (this.interactive) throw new Error('This operation requires offline temporal mode.');
  }

  /**
   * Captures the current accumulation from a completed Render.converge() call.
   * Resolves after its GPU capture has been submitted.
   */
  async push(render: Render) {
    this.assertOffline();
    const end = this.beginOperation('push');
    try { await this.pushLocked(render); } finally { end(); }
  }

  private async pushLocked(render: Render) {
    await this.engine.init();
    this.assertAlive();
    if (this.engine.backend !== 'webgpu' || !this.engine.device) throw new Error('Temporal denoising requires WebGPU.');
    this.checkDevice();
    if (render !== this.attached) throw new Error('Temporal push requires the attached render.');
    if (!render.converged) throw new Error('Temporal push requires a converged render.');
    if (this.finished.length >= TEMPORAL_MAX_FINISHED) throw new Error('Too many finished temporal frames are waiting; drain output before pushing.');
    this.replay.checkSize(render.width, render.height, this.frames > 0);
    const metadata = render._temporalMetadata;
    if (!metadata.camera) throw new Error('Temporal push requires a completed converge call.');
    const needsTiles = this.sampleTileSize !== undefined;
    if (needsTiles !== !!metadata.sampleTiles) throw new Error('The render and temporal window must use the same offline sampling mode.');
    // Capture includes the spatial context discarded by presentation.
    const captureWidth = metadata.captureWidth ?? render.width;
    const captureHeight = metadata.captureHeight ?? render.height;
    const auto = this.activeOptions.historyInvalidation === 'auto';
    const revisionEntries = auto ? this.engine._temporalMaterialRevisionEntries : [];
    const current: TemporalFrameMetadata = {frameSequence: metadata.frameSequence, scene: metadata.scene,
      sceneRevision: metadata.sceneRevision, lightingRevision: metadata.lightingRevision,
      sampleSequenceOffset: metadata.sampleSequenceOffset, jittered: false,
      emissions: auto ? this.engine._temporalEmissions : undefined};
    await this.ensureResources(captureWidth, captureHeight, revisionEntries.length, metadata.samples);
    this.assertAlive();
    if (captureWidth !== this.history!.width || captureHeight !== this.history!.height) {
      throw new Error('Temporal frame dimensions changed within a shot.');
    }
    await this.replay.ensure(render, metadata.camera);
    this.assertAlive();
    const direct = metadata as typeof metadata & {projection?: number[]; viewProjection?: number[]; apertureRadius?: number; focusDistance?: number};
    const targetCamera = metadata.targetCamera ?? metadata.camera;
    const frame = this.frames, sampleCount = metadata.samples;
    if (metadata.sampleTiles) this.window!.setSampleTiles(frame, metadata.sampleTiles);
    const settings = this.engine.display._snapshotSettings(this.engine.display.toneMappingExposure);
    const exposure = this.engine.display._captureExposure(false);
    await render._captureTemporal(async input => {
      if (input.width !== captureWidth || input.height !== captureHeight) {
        throw new Error('Temporal render dimensions changed during capture.');
      }
      const projection = direct.projection ?? targetCamera.getProjectionMatrix(input.width / input.height);
      const view = mat4.create();
      mat4.invert(view, targetCamera.transform);
      const viewProjection = direct.viewProjection ?? mat4.mul(mat4.create(), projection, view);
      const captureMeta = {viewProjection, projection,
        apertureRadius: direct.apertureRadius ?? cameraApertureRadius(targetCamera),
        focusDistance: direct.focusDistance ?? targetCamera.focusDistance};
      if ('records' in input) throw new Error('Offline temporal capture requires resolved AOVs.');
      const aovs = input.aovs!;
      if (this.activeOptions.denoiser?.type === 'custom') for (const kind of this.activeOptions.denoiser.aovs ?? []) {
        if (!aovs[kind]) throw new Error(`Temporal capture is missing custom denoiser AOV ${kind}.`);
      }
      await this.history!.capture(frame, captureMeta,
        {color: input.color, albedo: input.albedo, normal: input.normal, centerDepth: aovs.centerDepth!,
        centerNormal: aovs.centerNormal!, roughness: aovs.roughness!, motion: aovs.motion!, id: aovs.id!},
        revisionEntries, input.reflection, input.centerRecords);
      if (auto && aovs.centerPosition && this.activeOptions.historyRadius.max > 0 &&
          continuesTemporalFrame(this.previousFrame, current) && this.info.epoch(frame - 1) === this.epoch &&
          await this.cameraCutCoverage(frame, aovs.centerPosition)) this.epoch++;
      if (this.activeOptions.denoiser?.type === 'custom' && this.activeOptions.denoiser.aovs?.length) {
        const copies: Partial<Record<import('./renderer/aov.js').AovKind, GPUBuffer>> = {};
        const encoder = this.engine.device!.createCommandEncoder({label: 'Temporal custom denoiser AOV capture'});
        for (const kind of this.activeOptions.denoiser.aovs) {
          const source = aovs[kind];
          if (!source) throw new Error(`Temporal capture is missing custom denoiser AOV ${kind}.`);
          const copy = this.engine.device!.createBuffer({label: `Temporal custom ${kind} AOV`, size: source.size,
            usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST});
          encoder.copyBufferToBuffer(source, 0, copy, 0, source.size); copies[kind] = copy;
        }
        this.engine.device!.queue.submit([encoder.finish()]); this.customAovs.set(frame, copies);
      }
      this.stability?.record(frame, this.engine._temporalScene!, projection, view);
    }, metadata.frameSequence);
    const invalidation = invalidateTemporalHistory(this.previousFrame, current, this.activeOptions);
    if (invalidation.cut) this.epoch++;
    this.previousFrame = invalidation.next;
    let lightingRevision = invalidation.next.lightingRevision;
    if (this.stability) {
      const same = this.stability.lights.add(this.engine._temporalScene!.lights, invalidation.next.lightingRevision,
        current.emissions!, invalidation.next.emissionRevision, this.epoch);
      if (same) lightingRevision = this.info.lightingRevision(frame - 1);
    }
    if (invalidation.repeatedOffset && !this.warnedOffset) {
      this.warnedOffset = true; console.warn('Consecutive temporal frames use the same sampleSequenceOffset; correlated noise will not average out.');
    }
    if(this.activeOptions.postRadius>0)this.materialRevisionFrames.set(frame,new Map(revisionEntries));
    this.frames++;
    const background = metadata.scene?.background;
    const flatBackground = Array.isArray(background) && background[3] >= .99999;
    this.info.set(frame, {index: this.pushIndex++, samples: sampleCount, settings, auto: exposure, epoch: this.epoch, lightingRevision, flatBackground},
      !!this.post && !!this.oidn && !this.stabilizeHDR);
    this.assertAlive();
    await this.process(false);
  }

  /** Yields every currently finished frame in order. */
  async *drain(): AsyncGenerator<OfflineTemporalFrame, void, undefined> {
    this.assertOffline();
    this.assertAlive();
    while (this.finished.length) {
      const frame = this.finished.shift()!;
      try { yield frame; } finally { frame._release(); }
    }
  }

  /** Finishes the shot with truncated future windows, yields it, then resets history. */
  async *flush(): AsyncGenerator<OfflineTemporalFrame, void, undefined> {
    this.assertOffline();
    const end = this.beginOperation('flush');
    const operation = this.operation!;
    operation.running = false;
    try {
      while (this.finished.length || this.pendingAdaptive || this.nextOutput < this.frames) {
        if (!this.finished.length) {
          operation.running = true;
          try { await this.process(true); } finally { operation.running = false; this.settle(); }
          this.assertAlive();
        }
        if (!this.finished.length) throw new Error('Temporal flush made no progress.');
        yield* this.drain();
        this.assertAlive();
      }
      this.resetShot();
    } finally { end(); }
  }

  /** Marks a history boundary before the next frame. Offline pending output remains drainable. Interactive mode clears its history and keeps the model prepared. */
  cut() { if (this.interactive) return this.interactive.reset(); this.assertAlive(); this.epoch++; }

  /**
   * Rejects new work at once and releases the GPU history, the spatial denoiser and every frame the denoiser still
   * owns. An active push or flush step stops at its next checkpoint
   * and the release completes when it settles. Safe at any time and to repeat.
   */
  dispose() {
    if (this.interactive) return this.interactive.dispose();
    this.disposed = true;
    this.lifetime.abort(new Error('Temporal denoiser is disposed.'));
    this.settle();
  }

  /**
   * Takes the operation lock synchronously, before the caller's first await, so a later call in the same turn is the
   * one that throws. The returned function releases it and completes a deferred dispose.
   */
  private beginOperation(kind: 'push' | 'flush') {
    this.assertAlive();
    if (this.operation) {
      throw new Error(this.operation.kind === 'flush' ? 'A temporal flush is already active.' : 'A temporal push is already active.');
    }
    const operation = {kind, running: true};
    this.operation = operation;
    return () => { if (this.operation === operation) this.operation = undefined; this.settle(); };
  }

  /** Completes a requested dispose once no push or flush step is running. */
  private settle() {
    if (!this.disposed || this.released || this.operation?.running) return;
    this.released = true; this.detachRender?.();
    for (const frame of this.finished) frame._release(); this.finished.length = 0;
    this.resetShot();
    this.deviceSignal = undefined;
  }

  private assertAlive() { if (this.disposed) throw new Error('Temporal denoiser is disposed.'); }
  private checkDevice() {
    if (this.deviceSignal?.aborted || this.deviceGeneration !== undefined && this.engine._deviceGeneration !== this.deviceGeneration) {
      throw new Error('The WebGPU device was lost; create a new temporal denoiser.');
    }
  }
  private revisionMaterialCapacity = 0;
  private async ensureResources(width: number, height: number, materialCount: number, samples: number) {
    const endpointEligibility = usesReflectionEndpointEligibility(this.activeOptions, samples);
    const meshCount = this.options.stabilizationRadius ? this.engine._temporalScene?.meshes.length ?? 0 : 0;
    if (this.history) {
      if (this.stability && meshCount > this.meshCapacity) {
        const bytes = this._plan!.bytes + 8 * (meshCount - this.meshCapacity);
        const limits = this.history.device.limits;
        if (bytes > (this.options.memoryBudget ?? Infinity) || meshCount * 8 > Math.min(limits.maxBufferSize, limits.maxStorageBufferBindingSize)) {
          throw new RangeError('Temporal memory budget or device limits cannot fit stationary mesh entries.');
        }
        this._plan = Object.freeze({...this._plan!, bytes});
        this.meshCapacity = meshCount;
      }
      const nextCapacity=Math.max(1,materialCount);
      if(nextCapacity>this.revisionMaterialCapacity){
        const delta=nextCapacity-this.revisionMaterialCapacity;
        const postSlots=this.activeOptions.postRadius*2+1;
        const extra=delta*8+(this.activeOptions.postRadius>0?delta*postSlots*4:0);
        if(this.options.memoryBudget!==undefined && (this._plan?.bytes??0)+extra>this.options.memoryBudget){
          throw new RangeError(`Temporal memory budget cannot fit material revision entries (${(this._plan?.bytes??0)+extra} bytes).`);
        }
        this._plan=Object.freeze({...this._plan!,bytes:this._plan!.bytes+extra});
        this.revisionMaterialCapacity=nextCapacity;
        await this.post?.ensureMaterialCapacity(materialCount);
      }
      if (endpointEligibility && !this.history.reflections?.eligibility) {
        const extra = this.history.endpointEligibilityBytes;
        const bytes = this._plan!.bytes + extra;
        const {maxBufferSize, maxStorageBufferBindingSize} = this.history.device.limits;
        if (extra > Math.min(maxBufferSize, maxStorageBufferBindingSize) ||
            (this.options.memoryBudget !== undefined && bytes > this.options.memoryBudget)) {
          throw new RangeError(`Temporal memory budget or device limits cannot fit reflection endpoint eligibility (${bytes} bytes).`);
        }
        await this.window!.enableEndpointEligibility();
        await this.history.enableEndpointEligibility();
        this._plan = Object.freeze({...this._plan!, bytes});
      }
      return;
    }
    const device = this.engine.device!;
    this.checkDevice();
    this.deviceGeneration ??= this.engine._deviceGeneration;
    this.deviceSignal ??= this.engine._denoiseDeviceSignal;
    const options = {...this.options, _meshCount: meshCount};
    this.meshCapacity = Math.max(1, meshCount);
    let candidate = planTemporalMemory(width, height, options, device.limits, materialCount, samples);
    let retried = false;
    for (;;) {
      this.activeOptions = Object.freeze({...options, stabilizationRadius: candidate.stabilizationRadius, historyRadius: candidate.historyRadius, postRadius: candidate.postRadius, reflectionMotion: candidate.reflectionMotion});
      device.pushErrorScope('out-of-memory');
      let allocationError: unknown;
      try { await this.allocateResources(width, height, materialCount, endpointEligibility); }
      catch (error) { allocationError = error; }
      let scopedError: GPUError | null;
      try { scopedError = await device.popErrorScope(); }
      catch (error) { this.releaseResources(); this.activeOptions = this.options; throw error; }
      const error = scopedError ?? allocationError;
      if (!error) {
        const reduced = candidate.historyRadius.min !== this.options.historyRadius.min ||
          candidate.historyRadius.max !== this.options.historyRadius.max || candidate.postRadius !== this.options.postRadius ||
          candidate.stabilizationRadius !== this.options.stabilizationRadius || candidate.reflectionMotion !== this.options.reflectionMotion;
        this._plan = Object.freeze({...candidate, reduced, bytes: candidate.bytes + this.window!.experimentBytes});
        this.info = new FrameHistory(frameInfoSlots(this.activeOptions));
        this.revisionMaterialCapacity = Math.max(1, materialCount);
        if (!this.warnedBudget && reduced) {
          this.warnedBudget = true;
          console.warn(`Temporal memory plan reduced to history ${candidate.historyRadius.min}–${candidate.historyRadius.max}, post ${candidate.postRadius}, stabilization ${candidate.stabilizationRadius ?? 0}, reflection motion ${candidate.reflectionMotion ? 'on' : 'off'} (${candidate.bytes} bytes).`);
        }
        return;
      }
      this.releaseResources();
      if ((!scopedError && !isOutOfMemory(error)) || retried) { this.activeOptions = this.options; throw error; }
      const next = nextTemporalMemoryPlan(width, height, options, candidate, device.limits, materialCount, samples);
      if (!next) { this.activeOptions = this.options; throw error; }
      retried = true; candidate = next;
    }
  }

  private async allocateResources(width: number, height: number, materialCount: number, endpointEligibility: boolean) {
    const device = this.engine.device!;
    const {historyRadius, denoiser, reflectionMotion} = this.activeOptions;
    const accumulateGuides = usesTemporalGuideWindow(this.activeOptions);
    const offAxis = !!this.attached?._temporalMetadata.projection;
    this.history = await TemporalHistoryGPU.create(device, width, height, temporalHistorySlots(this.activeOptions),
      temporalGuideSlots(this.activeOptions), denoiser?.type === 'custom', reflectionMotion, offAxis, endpointEligibility);
    // The selected mixed window stays enabled when the post sparkle pass is disabled.
    this.window = await DirectWindowGPU.create(this.history, historyRadius.min !== historyRadius.max,
      accumulateGuides, this.sampleTileSize, offAxis, !!this.activeOptions.stabilizationRadius);
    if (this.activeOptions.postRadius > 0) {
      const postSlots = this.activeOptions.postRadius * 2 + 1;
      const radius = this.activeOptions.stabilizationRadius;
      this.post = await TemporalPostGPU.create(this.history, postSlots, materialCount, !!radius);
      if (radius) this.stability = await TemporalStabilityGPU.create(this.history, radius,
        this.activeOptions.highFrequencyRetention, this.post.stabilityScratch());
      if (this.activeOptions.stabilizeSparkle) this.sparkle = await createSparklePost(device, reflectionMotion);
    }
    if (this.activeOptions.denoiser?.type === 'oidn') {
      const {type: _type, ...oidnOptions} = this.activeOptions.denoiser;
      const {createBufferFilter} = await import('./renderer/oidnBufferFilter.js');
      this.oidn = await createBufferFilter(this.engine, oidnOptions as OIDNFilterOptions);
      if (historyRadius.max) await this.window.enableOIDNExchange();
    }
    this.packer = await PresentationPacker.create(device, width, height, accumulateGuides);
    const motionModule = device.createShaderModule({label: 'Temporal motion coverage', code: motionCoverageWGSL});
    this.motionCoveragePipeline = await device.createComputePipelineAsync({layout: 'auto', compute: {module: motionModule, entryPoint: 'main'}});
    this.motionCoverageCounts = device.createBuffer({label: 'Temporal motion coverage counts', size: Math.ceil(width * height / 64) * 4,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST});
  }

  private async spatialOIDN(oidn: BufferFilter, frame: number, neighbors: readonly number[], output: GPUBuffer) {
    const device = this.engine.device!, bytes = this.history!.bytes, settings = this.activeOptions.denoiser;
    const sceneLinear = settings?.type === 'oidn' && settings.hdr !== false;
    const size = {width: this.history!.width, height: this.history!.height};
    const buffers = this.presentationInputs.get(frame)!, info = this.info.get(frame);
    if (info.auto && !sceneLinear) await this.info.meter(frame, device, this.accumulated.get(frame)!, size);
    const input = this.engine.display._withSettings(info.settings, () =>
      this.replay.target._composeExternalDenoiseInput({...size, samples: info.samples, ...buffers}, sceneLinear));
    const prepare = this.window!.prepareOIDNColor(frame, neighbors, input.color, output);
    const filtered = sceneLinear && !this.stabilizeHDR ? device.createBuffer({label: 'Temporal OIDN HDR output', size: bytes,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST}) : output;
    try {
      await oidn.denoise({...size, ...input, output: filtered}, undefined, prepare);
      if (info.auto && filtered !== output) await this.info.meter(frame, device, filtered, size);
      if (filtered !== output) this.engine.display._withSettings(info.settings, () =>
        this.replay.target._composeExternalHDRDenoisedOutput(filtered, input.color, output));
    } finally {
      if (filtered !== output) filtered.destroy();
    }
  }

  private async spatial(frame: number, accumulated: GPUBuffer, neighbors: readonly number[]) {
    const device = this.engine.device!, bytes = this.history!.bytes;
    const output = device.createBuffer({label: 'Temporal spatial output', size: bytes,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST});
    if (this.oidn) {
      try {
        await this.spatialOIDN(this.oidn, frame, neighbors, output);
      } catch (error) {
        output.destroy();
        throw error;
      }
    }
    else if (this.activeOptions.denoiser?.type === 'custom') {
      const history = this.history!, aovs = this.customAovs.get(frame);
      try {
        await runTemporalCustomDenoise(this.engine, this.activeOptions.denoiser.denoiser, {
          device, width: history.width, height: history.height, color: accumulated,
          ...history.getCustomGuides(frame), output, aovs
        }, this.lifetime.signal);
        history.restoreCustomCoverage(accumulated, output);
      } catch (error) {
        output.destroy();
        throw error;
      } finally {
        if (aovs) { for (const buffer of Object.values(aovs)) buffer?.destroy(); this.customAovs.delete(frame); }
      }
    } else {
      const encoder = device.createCommandEncoder(); encoder.copyBufferToBuffer(accumulated, 0, output, 0, bytes); device.queue.submit([encoder.finish()]);
    }
    return output;
  }

  private async cameraCutCoverage(frame: number, position: GPUBuffer) {
    const device = this.engine.device!, counts = this.motionCoverageCounts!;
    const readback = device.createBuffer({label: 'Temporal motion coverage readback', size: counts.size,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ});
    try {
      const group = device.createBindGroup({layout: this.motionCoveragePipeline!.getBindGroupLayout(0), entries: [
        {binding: 0, resource: {buffer: position}}, {binding: 1, resource: {buffer: counts}}
      ]});
      const encoder = device.createCommandEncoder({label: 'Temporal motion coverage reduction'});
      encoder.clearBuffer(counts); const pass = encoder.beginComputePass();
      pass.setPipeline(this.motionCoveragePipeline!); pass.setBindGroup(0, group);
      pass.dispatchWorkgroups(Math.ceil(position.size / 16 / 64)); pass.end();
      encoder.copyBufferToBuffer(counts, 0, readback, 0, counts.size); device.queue.submit([encoder.finish()]);
      await readback.mapAsync(GPUMapMode.READ);
      const partial = new Uint32Array(readback.getMappedRange().slice(0));
      let surfaces = 0; for (const count of partial) surfaces += count;
      readback.unmap();
      if (surfaces === 0) return true;
      this.engine.device!.queue.writeBuffer(this.window!.rejects, 0, new Uint32Array(16));
      await this.window!.dispatch(frame, frame - 1, true, 1,
        this.activeOptions.historyRadius.min, this.activeOptions.historyRadius.max, false);
      const validation = new Uint32Array(await this.window!.read(this.window!.rejects, 64));
      const accepted = validation[0];
      return isTemporalCameraCut(surfaces, accepted);
    } finally { if (readback.mapState === 'mapped') readback.unmap(); readback.destroy(); }
  }

  private packExternal(frame: number, accumulated: GPUBuffer) {
    const history = this.history!, window = this.window!, packer = this.packer!;
    const guideSlot = history.guideSlot(frame);
    const extra = window.guides ? [window.guides.albedo, window.guides.normal] : [];
    const buffers = packer.pack(accumulated, history.guides, guideSlot, this.info.get(frame).samples, extra, packer.create('Temporal presentation'));
    this.presentationInputs.set(frame, buffers);
  }

  private async process(flush: boolean) {
    if (!this.history) return;
    const historyReady = readyThrough(this.frames, {...this.activeOptions, postRadius: 0, stabilizationRadius: 0}, flush);
    while (this.nextWindow <= historyReady && !this.disposed) {
      // Flush finishes one frame per step, so the tail is paced like the stream.
      if (flush && this.finished.length) return;
      const i = this.nextWindow++;
      const {historyRadius} = this.activeOptions;
      const neighbors = historyNeighbors(i, this.frames, historyRadius.max).filter(j => this.info.epoch(j) === this.info.epoch(i));
      const output = await this.window!.filter(i, neighbors, true, historyRadius.min, historyRadius.max, this.info.lightingRevision,
        this.stability ? (a, b) => this.stability!.lights.weight(a, b) : undefined, !!this.oidn);
      const device = this.engine.device!;
      this.accumulated.set(i, copyBuffer(device, output, this.history.bytes, 'Temporal accumulated history'));
      this.packExternal(i, output);
      const denoised = await this.spatial(i, output, neighbors);
      if (!this.post) this.spatialOutputs.set(i, denoised);
      else {
        try {
          if (this.stabilizeHDR) {
            await this.post.setInput(i, denoised, 'scene', this.presentationInputs.get(i)!.albedo, this.info.get(i).samples);
          } else await this.post.setInput(i, denoised, this.oidn ? 'display' : 'scene');
        } finally { denoised.destroy(); }
      }
      if (repacksPresentationInputs(this.activeOptions)) { for (const buffer of Object.values(this.presentationInputs.get(i)!)) buffer.destroy(); this.presentationInputs.delete(i); }
      await this.publishReady(this.nextWindow - 1 - this.activeOptions.postRadius);
    }
    if (flush) await this.publishReady(this.nextWindow - 1, true);
  }

  private async publishReady(postReady: number, end = false) {
    const {postRadius} = this.activeOptions;
    const radius = this.stability?.radius ?? 0;
    while (this.nextPost <= postReady || (end && this.nextOutput < this.nextPost)) {
      if (this.operation?.kind === 'flush' && this.finished.length) return;
      if (this.finished.length >= TEMPORAL_MAX_FINISHED) throw new Error('Too many finished temporal frames are waiting; drain output before pushing.');
      const bytes = this.history!.bytes, device = this.engine.device!;
      if (this.nextPost <= postReady) {
        const j = this.nextPost++;
        if (this.post) {
          const candidates = historyNeighbors(j, this.nextWindow, postRadius)
            .filter(k => this.info.canReusePost(k, j));
          const stable = await this.post.reconstruct(j, candidates, this.materialRevisionFrames, this.info.lightingRevision, this.stability?.lights);
          this.sparkle?.filter(this.post, j, stable);
          if (this.stability) {
            this.observeShort?.(j, this.post.output);
            this.stability.store(j, this.post.output);
          }
          this.materialRevisionFrames.delete(j - postRadius);
        }
      }
      // A short shot may reach flush before even one full window exists.
      // Store all available future taps before releasing its first frame.
      if (this.nextOutput + radius >= this.nextPost && (!end || this.nextPost <= postReady)) continue;
      const i = this.nextOutput++;
      const denoised = this.stability ? this.stability.filter(i, this.nextPost, this.info, this.stabilizeHDR, this.replay.target._exportCrop,
        this.pendingAdaptive?._buffer('denoised'))
        : this.post ? copyBuffer(device, this.post.output, bytes, 'Temporal finished output') : this.spatialOutputs.get(i)!;
      this.spatialOutputs.delete(i);
      const packed = this.presentationInputs.get(i), {samples, settings, index, flatBackground} = this.info.get(i);
      const source = packed ? retainedSource(packed, samples, settings)
        : this.packer!.repackedSource(this.accumulated.get(i)!, this.history!.guides, this.history!.guideSlot(i), samples, settings);
      if (this.info.get(i).auto && (this.stabilizeHDR || !this.oidn)) await this.info.meter(i, device, denoised, this.history!);
      if (this.stabilizeHDR) this.packer!.composeStabilized(this.replay.target, source, denoised, !!flatBackground);
      const frame = new OfflineTemporalFrame(device, this.replay.target, index, this.history!.width, this.history!.height, {
        denoised,
        accumulated: this.accumulated.get(i)!
      }, source, this.activeOptions.denoiser?.type === 'oidn',
      this.activeOptions.postRadius > 0 && !this.stabilizeHDR, this.info.get(i).ev);
      // Snapshot the presentation guide before its slot wraps. Only delay
      // publication, never gathering or the post/stability ring cursors.
      if (this.stability?.adaptive) {
        if (this.pendingAdaptive) this.finished.push(this.pendingAdaptive);
        this.pendingAdaptive = frame;
      } else this.finished.push(frame);
      this.accumulated.delete(i);
      this.presentationInputs.delete(i);
    }
    if (end && this.pendingAdaptive && !this.finished.length) {
      this.stability!.flushAdaptive(this.pendingAdaptive._buffer('denoised'));
      this.finished.push(this.pendingAdaptive);
      this.pendingAdaptive = undefined;
    }
  }

  private resetShot() {
    this.pendingAdaptive?._release(); this.pendingAdaptive = undefined;
    this.previousFrame = undefined;
    this.frames = this.nextWindow = this.nextPost = this.nextOutput = this.epoch = 0;
    this.info.clear();
    this.materialRevisionFrames.clear();
    for (const buffer of this.accumulated.values()) buffer.destroy(); this.accumulated.clear();
    for (const buffer of this.spatialOutputs.values()) buffer.destroy(); this.spatialOutputs.clear();
    for (const input of this.presentationInputs.values()) for (const buffer of Object.values(input)) buffer.destroy();
    this.presentationInputs.clear();
    for (const aovs of this.customAovs.values()) for (const buffer of Object.values(aovs)) buffer?.destroy(); this.customAovs.clear();
    this.releaseResources();
    this.replay.dispose();
    this.activeOptions = this.options;
  }

  private releaseResources() {
    this.sparkle?.dispose(); this.sparkle = undefined;
    this.oidn?.dispose(); this.oidn = undefined;
    this.history?.dispose(); this.history = undefined;
    this.window?.dispose(); this.window = undefined;
    this.stability?.dispose(); this.stability = undefined;
    this.post?.dispose(); this.post = undefined;
    this.packer?.release(); this.packer = undefined;
    this.motionCoveragePipeline = undefined; this.motionCoverageCounts?.destroy(); this.motionCoverageCounts = undefined;
    this._plan = undefined;
    this.revisionMaterialCapacity=0;
  }
}
