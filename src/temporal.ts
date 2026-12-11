/// <reference types="@webgpu/types" preserve="true" />

import Engine from './Engine.js';
import type {DisplaySettings} from './Display.js';
import Render, {type Denoiser} from './Render.js';
import type Camera from './scene/Camera.js';
import {interactiveOIDNPriority, type OIDNFilterOptions} from './oidnOptions.js';
import {mat4} from './math.js';
import {cameraApertureRadius} from './renderer/cameraLens.js';
import {TemporalHistoryGPU} from './renderer/WGPUTemporalHistory.js';
import {TemporalPostGPU} from './renderer/WGPUTemporalPost.js';
import {DirectWindowGPU} from './renderer/WGPUTemporalWindow.js';
import type {InteractiveWindowOptions} from './renderer/temporalWindowShader.js';
import {createSparklePost} from './renderer/WGPUTemporalSparkle.js';
import {previewAtrousStorageBuffers} from './renderer/previewAtrousShader.js';
import {jitteredProjection, usesPreviewTaa} from './renderer/previewJitter.js';
import type {PreviewTaaGPU} from './renderer/WGPUPreviewTaa.js';
import type {PreviewAtrousGPU} from './renderer/WGPUPreviewAtrous.js';
import {createOIDNFilter, type OIDNFilter} from './oidn.js';
import {hasTemporalFrameGap, historyNeighbors, isTemporalCameraCut, readyThrough, temporalLatency} from './temporal/schedule.js';
import {hasEmissionStep} from './temporal/emission.js';
import {normalizeTemporalOptions, type NormalizedTemporalOptions} from './temporal/options.js';
import {nextTemporalMemoryPlan, planTemporalMemory, temporalDirectHistoryRadius, temporalGuideSlots, temporalHistorySlots, usesReflectionEndpointEligibility, usesInteractiveAlbedoHistory, usesTemporalGuideWindow, usesTemporalReflectionWindow, TEMPORAL_MAX_FINISHED, type TemporalMemoryPlan} from './temporal/memoryPlan.js';
export type {AtrousDenoiserOptions, TemporalDenoiserOptions, TemporalHistoryRadius, TemporalMode, TemporalSpatialDenoiser} from './temporal/options.js';
export {DEFAULT_ATROUS_OPTIONS} from './temporal/options.js';

const CAPTURE_AOVS = ['centerDepth', 'centerNormal', 'roughness', 'motion', 'id'] as const;
import {createComposePackWGSL,motionCoverageWGSL} from './renderer/temporalComposeShader.js';

export type TemporalPixelKind = 'denoised' | 'accumulated';
export interface TemporalPlan extends TemporalMemoryPlan {}

// A replay target owns its resolved accumulation even when another render draws.
const interactiveReplayInputs = new WeakMap<Render, GPUBuffer>();

function copyBuffer(device: GPUDevice, source: GPUBuffer, bytes: number, label: string) {
  const target = device.createBuffer({label, size: bytes,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST});
  const encoder = device.createCommandEncoder({label});
  encoder.copyBufferToBuffer(source, 0, target, 0, bytes);
  device.queue.submit([encoder.finish()]);
  return target;
}

function isOutOfMemory(error: unknown): boolean {
  if (typeof GPUOutOfMemoryError !== 'undefined' && error instanceof GPUOutOfMemoryError) return true;
  return typeof error === 'object' && error !== null &&
    ('name' in error && (error as {name?: string}).name === 'GPUOutOfMemoryError' ||
      'message' in error && /out of memory/i.test(String((error as {message?: unknown}).message)));
}

/** A borrowed finished animation frame. It remains valid until its drain/flush iterator advances. */
export class TemporalFrame {
  /** Push index within this denoiser, starting at zero. */
  readonly index!: number;
  /** Frame width in pixels. */
  readonly width!: number;
  /** Frame height in pixels. */
  readonly height!: number;
  /** @internal */ readonly _temporalFrame = true;
  private buffers!: Record<TemporalPixelKind, GPUBuffer>;
  private source!: {color: GPUBuffer; albedo: GPUBuffer; normal: GPUBuffer; baseline?: GPUBuffer; samples: number; settings: Required<DisplaySettings>};
  private displayLinear!: boolean;
  private encodedCodes!: boolean;
  private temporalCoverage!: boolean;
  private device!: GPUDevice;
  private presentation!: Render;
  private storageWidth!: number;
  private storageHeight!: number;
  private valid = true;

  /** @internal */
  constructor(device: GPUDevice, presentation: Render, index: number, storageWidth: number, storageHeight: number,
    buffers: Record<TemporalPixelKind, GPUBuffer>, source: TemporalFrame['source'], displayLinear: boolean, encodedCodes: boolean, temporalCoverage = false) {
    Object.assign(this, {device, presentation, index, width: presentation.width, height: presentation.height,
      storageWidth, storageHeight, buffers, source, displayLinear, encodedCodes, temporalCoverage});
  }

  /** Reads RGBA float32 pixels. Default `'denoised'`. */
  async readPixels(kind: TemporalPixelKind = 'denoised') {
    if (!this.valid) throw new Error('This temporal frame is no longer borrowed.');
    if (kind !== 'denoised' && kind !== 'accumulated') throw new Error(`Unknown temporal pixel kind ${kind}.`);
    const bytes = this.storageWidth * this.storageHeight * 16;
    const staging = this.device.createBuffer({size: bytes, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ});
    try {
      const encoder = this.device.createCommandEncoder({label: 'Temporal frame readback'});
      encoder.copyBufferToBuffer(this.buffers[kind], 0, staging, 0, bytes);
      this.device.queue.submit([encoder.finish()]);
      await staging.mapAsync(GPUMapMode.READ);
      const data = new Float32Array(staging.getMappedRange().slice(0));
      if (kind === 'denoised' && this.encodedCodes) {
        for (let i = 0; i < data.length; i += 4) {
          for (let channel = 0; channel < 3; channel++) {
            const encoded = Math.max(0, Math.min(1, data[i + channel] / 255));
            data[i + channel] = encoded <= 0.04045 ? encoded / 12.92 : ((encoded + 0.055) / 1.055) ** 2.4;
          }
          data[i + 3] = 1;
        }
      }
      return this.presentation._cropOutput({width: this.storageWidth, height: this.storageHeight, data});
    } finally { staging.destroy(); }
  }

  /** @internal */ _buffer(kind: TemporalPixelKind) {
    if (!this.valid) throw new Error('This temporal frame is no longer borrowed.');
    return this.buffers[kind];
  }
  /** @internal */ _withPresentation<T>(callback: (render: Render) => T): T {
    if (!this.valid) throw new Error('This temporal frame is no longer borrowed.');
    // Captured buffers include padding even when the exported image is cropped.
    const display = this.presentation.engine.display;
    const changed = JSON.stringify(display._snapshotSettings()) !== JSON.stringify(this.source.settings);
    const reuse = !changed && interactiveReplayInputs.get(this.presentation) === this.source.color;
    let baseline: GPUBuffer | undefined;
    if (!reuse) {
      interactiveReplayInputs.delete(this.presentation);
      const composed = display._withSettings(this.source.settings, () =>
        this.presentation._composeExternalDenoiseInput({width: this.storageWidth, height: this.storageHeight,
          samples: this.source.samples, color: this.source.color, albedo: this.source.albedo, normal: this.source.normal}));
      if (changed && this.displayLinear) baseline = this.source.baseline ?? composed.color;
    }
    display._configure(this.presentation);
    this.presentation._setExternalDenoisedOutput(this.buffers.denoised, this.displayLinear, this.encodedCodes, baseline, reuse, this.temporalCoverage);
    return callback(this.presentation);
  }
  /** @internal */ _release() {
    if (!this.valid) return;
    this.valid = false;
    this.buffers.denoised.destroy(); this.buffers.accumulated.destroy();
    this.source.color.destroy(); this.source.albedo.destroy(); this.source.normal.destroy();
    this.source.baseline?.destroy();
  }
}

/** GPU temporal history, spatial denoising and stabilisation for animation renders. */
export class TemporalDenoiser {
  /** Number of pushes before an output can become drainable. A budget-reduced value becomes active after the first push. */
  get latency() { return temporalLatency(this.activeOptions); }
  /** The interactive à-trous filter captures specular radiance through the reflection outputs. */
  private get usesSpecularSplit() {
    return this.options.denoiser?.type === 'atrous' && this.options.denoiser.specular !== false;
  }
  private get useAovRecords() {
    return this.options.mode === 'interactive' && this.options.denoiser?.type !== 'custom';
  }
  private readonly options: NormalizedTemporalOptions;
  private activeOptions: NormalizedTemporalOptions;
  /** Effective allocation after budgeting; undefined until the first push. */
  get plan(): TemporalPlan | undefined { return this._plan; }
  private _plan?: TemporalPlan;
  private engine: Engine;
  private attached?: Render;
  private detachRender?: () => void;
  private history?: TemporalHistoryGPU;
  private window?: DirectWindowGPU;
  private post?: TemporalPostGPU;
  private sparkle?: Awaited<ReturnType<typeof createSparklePost>>;
  private oidn?: OIDNFilter;
  private atrous?: PreviewAtrousGPU;
  private taa?: PreviewTaaGPU;
  private frames = 0;
  private pushIndex = 0;
  private nextWindow = 0;
  private nextOutput = 0;
  private finished: TemporalFrame[] = [];
  private disposed = false;
  private flushing = false;
  private pushing = false;
  private deviceLost = false;
  private deviceGeneration?: number;
  private watchedDevice?: GPUDevice;
  private previousOffset?: number;
  private previousJittered?: boolean;
  private previousFrameSequence?: number;
  private previousScene?: Engine['scene'];
  private previousCameraSource?: Engine['camera'];
  private previousSceneRevision?: number;
  private warnedOffset = false;
  private warnedBudget = false;
  private accumulated = new Map<number, GPUBuffer>();
  private spatialOutputs = new Map<number, GPUBuffer>();
  private epoch = 0;
  private epochs: number[] = [];
  private lightingRevisions: number[] = [];
  private previousEmissions?: Engine['_temporalEmissions'];
  private emissionRevision = 0;
  private materialRevisionFrames = new Map<number,Map<number,number>>();
  private globalIndices: number[] = [];
  private sampleCounts: number[] = [];
  private flatBackground = false;
  private displaySettings: Required<DisplaySettings>[] = [];
  private customAovs = new Map<number, Partial<Record<import('./renderer/aov.js').AovKind, GPUBuffer>>>();
  private replay?: Render;
  private composePipeline?: GPUComputePipeline;
  private motionCoveragePipeline?: GPUComputePipeline;
  private motionCoverageCounts?: GPUBuffer;
  private composeParams?: GPUBuffer;
  private presentationInputs = new Map<number, {color: GPUBuffer; albedo: GPUBuffer; normal: GPUBuffer}>();
  private sampleTileSize?: number;
  private interactiveWindowOptions?: InteractiveWindowOptions;
  /** @internal Marks spatial denoising and preview TAA in a timing batch. */
  _onSpatialStage?: (stage: 'denoise' | 'temporal') => void;

  constructor(engine: Engine, options: import('./temporal/options.js').TemporalDenoiserOptions = {}) {
    this.engine = engine;
    this.options = normalizeTemporalOptions(options);
    this.activeOptions = this.options;
  }

  /** @internal Enables sample-count weighting for WebGPU offline capture. */
  _configureOfflineSampling({tileSize}: {tileSize: number}) {
    this.assertAlive();
    if (this.attached || this.history || this.options.mode !== 'offline' ||
      this.options.accumulateGuides || this.options.memoryBudget !== undefined ||
      (!Number.isSafeInteger(tileSize) || tileSize < 1)) {
      throw new Error('Offline sampling experiments require an unattached offline window without accumulated guides and the default memory budget.');
    }
    this.sampleTileSize = tileSize;
  }

  /** Attaches hidden capture AOVs to one render and returns a detach function. */
  attach(render: Render) {
    this.assertAlive();
    if (render.engine !== this.engine) throw new Error('Temporal denoiser and render must use the same engine.');
    if (this.attached && this.attached !== render) throw new Error('A temporal denoiser can attach to only one render at a time.');
    if (this.attached === render) throw new Error('This render is already attached.');
    if (this.options.taa && render.region) throw new Error('Preview TAA requires a full-frame render.');
    if (render.denoiser) console.warn('The attached render has its own denoiser; temporal capture ignores that result.');
    const split = this.usesSpecularSplit;
    const custom = this.activeOptions.denoiser?.type === 'custom' ? this.activeOptions.denoiser.aovs ?? []
      : split ? ['specularAlbedo' as const] : [];
    const coverage = this.options.mode === 'offline' ? ['centerPosition' as const] : [];
    const guided = this.activeOptions.denoiser?.type === 'oidn' || this.activeOptions.denoiser?.type === 'atrous';
    const detach = render._attachTemporal([...new Set([...CAPTURE_AOVS, ...coverage, ...custom])],
      usesTemporalReflectionWindow(this.activeOptions) || split, guided, this.options.taa);
    if (this.options.taa && this.frames) this.epoch++;
    this.attached = render;
    this.detachRender = () => {
      if (this.attached !== render) return;
      if (this.pushing) throw new Error('Cannot detach while a temporal push is active.');
      detach(); this.attached = undefined; this.detachRender = undefined;
    };
    return this.detachRender;
  }

  /** @internal Prepares the viewer's full-frame history and spatial denoiser without capturing a frame. */
  async _prepareInteractive(render: Render, options?: InteractiveWindowOptions) {
    this.assertAlive();
    if (this.options.mode !== 'interactive' || render !== this.attached || render.region ||
        this.pushing || this.flushing || this.history || this.engine.backend !== 'webgpu' || !this.engine.device) {
      throw new Error('Interactive preparation requires a new, attached full-frame WebGPU render.');
    }
    this.interactiveWindowOptions = options;
    this.pushing = true;
    try {
      const {width, height} = render._temporalCaptureSize();
      // Compile the render's sampling shaders as well, so the first push does not wait on them.
      const compile = async () => { while (!this.disposed && render._compileSampling()) await new Promise(resolve => setTimeout(resolve, 16)); };
      await Promise.all([this.ensureResources(width, height, this.engine._temporalMaterialRevisionEntries.length, render.maxSamples), compile()]);
      // A camera move during preparation leaves the replay to the first push.
      if (!this.replay) await this.createReplay(render).catch(() => {});
    } finally {
      this.pushing = false;
    }
  }

  /**
   * Captures the current accumulation from a completed Render.converge() call.
   * Resolves after its GPU capture has been submitted.
   */
  async push(render: Render) {
    this.assertAlive();
    if (this.flushing) throw new Error('Cannot push while flush is active.');
    if (this.pushing) throw new Error('A temporal push is already active.');
    this.pushing = true;
    try {
      await this.engine.init();
      if (this.engine.backend !== 'webgpu' || !this.engine.device) throw new Error('Temporal denoising requires WebGPU.');
      if (this.deviceLost || (this.deviceGeneration !== undefined && this.engine._deviceGeneration !== this.deviceGeneration)) throw new Error('The WebGPU device was lost; create a new temporal denoiser.');
      if (render !== this.attached) throw new Error('Temporal push requires the attached render.');
      if (this.options.taa && render.region) throw new Error('Preview TAA requires a full-frame render.');
      if (!render.converged) throw new Error('Temporal push requires a converged render.');
      if (this.finished.length >= TEMPORAL_MAX_FINISHED) throw new Error('Too many finished temporal frames are waiting; drain output before pushing.');
      if (this.replay && !this.frames && (render.width !== this.replay.width || render.height !== this.replay.height)) { this.replay.dispose(); this.replay = undefined; }
      if (this.replay && (render.width !== this.replay.width || render.height !== this.replay.height)) {
        throw new Error('Temporal frame dimensions changed within a shot.');
      }
      const metadata = render._temporalMetadata;
      if (!metadata.camera) throw new Error('Temporal push requires a completed converge call.');
      const needsTiles = this.sampleTileSize !== undefined;
      if (needsTiles !== !!metadata.sampleTiles) throw new Error('The render and temporal window must use the same offline sampling mode.');
      // Capture includes the spatial context discarded by presentation.
      const captureWidth = metadata.captureWidth ?? render.width;
      const captureHeight = metadata.captureHeight ?? render.height;
      const auto = this.activeOptions.historyInvalidation === 'auto';
      const offline = this.activeOptions.mode === 'offline';
      const revisionEntries = auto ? this.engine._temporalMaterialRevisionEntries : [];
      const trackEmission = auto && (offline || !!this.interactiveWindowOptions?._movingHistoryWeight);
      const emissions = trackEmission ? this.engine._temporalEmissions : undefined;
      await this.ensureResources(captureWidth, captureHeight, revisionEntries.length, metadata.samples);
      if (captureWidth !== this.history!.width || captureHeight !== this.history!.height) {
        throw new Error('Temporal frame dimensions changed within a shot.');
      }
      if (!this.replay) await this.createReplay(render, metadata.camera);
      const direct = metadata as typeof metadata & {projection?: number[]; viewProjection?: number[]; apertureRadius?: number; focusDistance?: number};
      const targetCamera = metadata.targetCamera ?? metadata.camera;
      if (this.taa && usesPreviewTaa(metadata.samples) && !metadata.jitter) throw new Error('Converge the attached render before capturing a TAA frame.');
      const frame = this.frames;
      if (metadata.sampleTiles) this.window!.setSampleTiles(frame, metadata.sampleTiles);
      const sampleCount = metadata.samples;
      const settings = this.engine.display._snapshotSettings();
      await render._captureTemporal(async input => {
        if (input.width !== captureWidth || input.height !== captureHeight) {
          throw new Error('Temporal render dimensions changed during capture.');
        }
        const baseProjection = direct.projection ?? targetCamera.getProjectionMatrix(metadata.jitter ? metadata.aspect : input.width / input.height);
        const projection = metadata.jitter ? jitteredProjection(baseProjection, metadata.jitter, input.width, input.height) : baseProjection;
        const view = mat4.create();
        mat4.invert(view, targetCamera.transform);
        const viewProjection = direct.viewProjection ?? mat4.mul(mat4.create(), projection, view);
        const captureMeta = {viewProjection, projection, jitter: metadata.jitter,
          apertureRadius: direct.apertureRadius ?? cameraApertureRadius(targetCamera),
          focusDistance: direct.focusDistance ?? targetCamera.focusDistance};
        if ('records' in input) {
          this.history!.captureAovRecords(frame, captureMeta, input, revisionEntries);
          this.atrous?.captureSpecular(frame, input);
          return;
        }
        const aovs = input.aovs!;
        if (this.activeOptions.denoiser?.type === 'custom') for (const kind of this.activeOptions.denoiser.aovs ?? []) {
          if (!aovs[kind]) throw new Error(`Temporal capture is missing custom denoiser AOV ${kind}.`);
        }
        await this.history!.capture(frame, captureMeta,
          {color: input.color, albedo: input.albedo, normal: input.normal, centerDepth: aovs.centerDepth!,
          centerNormal: aovs.centerNormal!, roughness: aovs.roughness!, motion: aovs.motion!, id: aovs.id!},
          revisionEntries, input.reflection, input.centerRecords);
        if (auto && this.activeOptions.mode === 'offline' && aovs.centerPosition && frame > 0 && this.activeOptions.historyRadius.max > 0 &&
            this.previousFrameSequence === metadata.frameSequence - 1 && this.previousSceneRevision === metadata.sceneRevision &&
            this.previousScene === metadata.scene && this.previousCameraSource === metadata.cameraSource &&
            this.epochs[frame - 1] === this.epoch &&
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
      }, metadata.frameSequence, this.useAovRecords);
      const jittered = !!metadata.jitter;
      if (this.taa && this.previousJittered !== undefined && this.previousJittered !== jittered) this.epoch++;
      this.previousJittered = jittered;
      if (hasTemporalFrameGap(this.previousFrameSequence, metadata.frameSequence)) this.epoch++;
      if (auto && this.previousScene !== undefined && metadata.scene !== this.previousScene) this.epoch++;
      if (auto && this.previousSceneRevision !== undefined && metadata.sceneRevision !== this.previousSceneRevision) this.epoch++;
      const emissionStep = emissions && this.previousEmissions && hasEmissionStep(this.previousEmissions, emissions);
      if (auto && !offline && frame > 0 &&
          (this.lightingRevisions[frame - 1] !== metadata.lightingRevision || emissionStep)) this.epoch++;
      if (emissions) {
        if (offline && emissionStep) this.emissionRevision++;
        this.previousEmissions = emissions;
      }
      this.lightingRevisions[frame] = auto ? metadata.lightingRevision + this.emissionRevision : 0;
      if (auto && this.previousCameraSource !== undefined && metadata.cameraSource !== this.previousCameraSource) this.epoch++;
      if (this.previousOffset === metadata.sampleSequenceOffset && !this.warnedOffset) {
        this.warnedOffset = true; console.warn('Consecutive temporal frames use the same sampleSequenceOffset; correlated noise will not average out.');
      }
      this.previousOffset = metadata.sampleSequenceOffset;
      if(this.activeOptions.postRadius>0)this.materialRevisionFrames.set(frame,new Map(revisionEntries));
      this.frames++;
      this.globalIndices[frame] = this.pushIndex;
      this.pushIndex++;
      this.previousFrameSequence = metadata.frameSequence;
      this.previousScene = metadata.scene;
      this.previousCameraSource = metadata.cameraSource;
      this.previousSceneRevision = metadata.sceneRevision;
      this.epochs[frame] = this.epoch;
      this.sampleCounts[frame] = sampleCount;
      this.displaySettings[frame] = settings;
      const background = metadata.scene?.background;
      this.flatBackground = Array.isArray(background) && background[3] >= .99999;
      await this.process(false);
    } finally { this.pushing = false; }
  }

  /** Yields every currently finished frame in order. */
  async *drain(): AsyncGenerator<TemporalFrame> {
    this.assertAlive();
    while (this.finished.length) {
      const frame = this.finished.shift()!;
      try { yield frame; } finally { frame._release(); }
    }
  }

  /** Finishes the shot with truncated future windows, yields it, then resets history. */
  async *flush(): AsyncGenerator<TemporalFrame> {
    this.assertAlive();
    if (this.pushing) throw new Error('Cannot flush while a push is active.');
    this.flushing = true;
    try {
      while (this.finished.length || this.nextOutput < this.frames) {
        if (!this.finished.length) await this.process(true);
        if (!this.finished.length) throw new Error('Temporal flush made no progress.');
        yield* this.drain();
      }
      this.resetShot();
    } finally { this.flushing = false; }
  }

  /** Marks a history boundary before the next push. Pending output remains drainable. */
  cut() { this.assertAlive(); this.epoch++; }

  /** Releases GPU history and the spatial denoiser. Safe to repeat. */
  dispose() {
    if (this.disposed) return;
    this.disposed = true; this.detachRender?.();
    for (const frame of this.finished) frame._release(); this.finished.length = 0;
    for (const buffer of this.accumulated.values()) buffer.destroy(); this.accumulated.clear();
    for (const buffer of this.spatialOutputs.values()) buffer.destroy(); this.spatialOutputs.clear();
    for (const input of this.presentationInputs.values()) for (const buffer of Object.values(input)) buffer.destroy();
    this.presentationInputs.clear();
    for (const aovs of this.customAovs.values()) for (const buffer of Object.values(aovs)) buffer?.destroy(); this.customAovs.clear();
    this.releaseResources(); this.replay?.dispose(); this.replay = undefined;
  }

  /** Creates the presentation target; one converged sample readies its composition. */
  private async createReplay(render: Render, camera?: Camera) {
    const replay = render._createTemporalReplay();
    try { await replay.converge({samples: 1, camera}); this.replay = replay; } catch (error) { replay.dispose(); throw error; }
  }
  private assertAlive() { if (this.disposed) throw new Error('Temporal denoiser is disposed.'); }
  private revisionMaterialCapacity = 0;
  private async ensureResources(width: number, height: number, materialCount: number, samples: number) {
    const endpointEligibility = usesReflectionEndpointEligibility(this.activeOptions, samples);
    if (this.history) {
      const nextCapacity=Math.max(1,materialCount);
      if(nextCapacity>this.revisionMaterialCapacity){
        const delta=nextCapacity-this.revisionMaterialCapacity;
        const postSlots=this.activeOptions.mode==='offline'?this.activeOptions.postRadius*2+1:this.activeOptions.postRadius+1;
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
    if (this.deviceGeneration !== undefined && this.engine._deviceGeneration !== this.deviceGeneration) {
      this.deviceLost = true;
      throw new Error('The WebGPU device was lost; create a new temporal denoiser.');
    }
    this.deviceGeneration ??= this.engine._deviceGeneration;
    if (this.watchedDevice !== device) {
      this.watchedDevice = device;
      void device.lost.then(() => { this.deviceLost = true; });
    }
    if (this.options.denoiser?.type === 'atrous') {
      // The filter demodulates by the albedo history and needs the luminance moments.
      this.interactiveWindowOptions = {...this.interactiveWindowOptions,
        _guideHistory: this.interactiveWindowOptions?._guideHistory ?? {stationary: 16, moving: 4}, _moments: true,
        _specular: this.usesSpecularSplit, _jittered: this.options.taa};
    }
    const options = this.interactiveWindowOptions?._guideHistory
      ? {...this.options, _accumulateInteractiveAlbedo: true} : this.options;
    let candidate = planTemporalMemory(width, height, options, device.limits, materialCount, samples);
    let retried = false;
    for (;;) {
      this.activeOptions = Object.freeze({...options, historyRadius: candidate.historyRadius, postRadius: candidate.postRadius});
      device.pushErrorScope('out-of-memory');
      let allocationError: unknown;
      try { await this.allocateResources(width, height, materialCount, endpointEligibility); }
      catch (error) { allocationError = error; }
      let scopedError: GPUError | null;
      try { scopedError = await device.popErrorScope(); }
      catch (error) { this.releaseResources(); this.activeOptions = this.options; throw error; }
      const error = scopedError ?? allocationError;
      if (!error) {
        this._plan = Object.freeze({...candidate, bytes: candidate.bytes + this.window!.experimentBytes});
        this.revisionMaterialCapacity=Math.max(1,materialCount);
        if (!this.warnedBudget && (candidate.historyRadius.min !== this.options.historyRadius.min ||
          candidate.historyRadius.max !== this.options.historyRadius.max || candidate.postRadius !== this.options.postRadius)) {
          this.warnedBudget = true;
          console.warn(`Temporal memory plan reduced to history ${candidate.historyRadius.min}–${candidate.historyRadius.max}, post ${candidate.postRadius} (${candidate.bytes} bytes).`);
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
    const {historyRadius, denoiser, mode} = this.activeOptions;
    const accumulateGuides = usesTemporalGuideWindow(this.activeOptions);
    const interactiveAlbedo = usesInteractiveAlbedoHistory(this.activeOptions);
    const windowOptions = this.interactiveWindowOptions;
    const interactiveOptions = interactiveAlbedo ? windowOptions : windowOptions && {...windowOptions, _guideHistory: undefined};
    const reflections = usesTemporalReflectionWindow(this.activeOptions);
    const offAxis = !!this.attached?._temporalMetadata.projection;
    if (denoiser?.type === 'atrous') {
      const required = previewAtrousStorageBuffers(denoiser.specular !== false);
      if (device.limits.maxStorageBuffersPerShaderStage < required) {
        throw new Error(`The atrous temporal denoiser${denoiser.specular !== false ? ' with specular' : ''} requires ${required} storage buffers per shader stage.`);
      }
    }
    this.history = await TemporalHistoryGPU.create(device, width, height, temporalHistorySlots(this.activeOptions),
      temporalGuideSlots(this.activeOptions), denoiser?.type === 'custom', reflections, offAxis, endpointEligibility, this.useAovRecords);
    // The selected mixed window stays enabled when the post sparkle pass is disabled.
    this.window = await DirectWindowGPU.create(this.history, historyRadius.min !== historyRadius.max,
      accumulateGuides, this.sampleTileSize, offAxis, mode === 'interactive', historyRadius.max, interactiveOptions);
    if (this.activeOptions.postRadius > 0) {
      const postSlots = this.activeOptions.mode === 'offline' ? this.activeOptions.postRadius * 2 + 1 : this.activeOptions.postRadius + 1;
      this.post = await TemporalPostGPU.create(this.history, postSlots, materialCount);
      if (this.activeOptions.stabilizeSparkle) this.sparkle = await createSparklePost(device, reflections);
    }
    if (this.activeOptions.denoiser?.type === 'atrous') {
      const {PreviewAtrousGPU} = await import('./renderer/WGPUPreviewAtrous.js');
      const {iterations, strength, specular} = this.activeOptions.denoiser;
      this.atrous = await PreviewAtrousGPU.create(this.history, this.window, {iterations: iterations!, strength: strength!, specular: specular!});
    }
    if (this.activeOptions.taa) {
      const {PreviewTaaGPU} = await import('./renderer/WGPUPreviewTaa.js');
      this.taa = await PreviewTaaGPU.create(this.history);
    }
    if (this.activeOptions.denoiser?.type === 'oidn') {
      const {type: _type, ...oidnOptions} = this.activeOptions.denoiser;
      this.oidn = await createOIDNFilter(this.engine, oidnOptions as OIDNFilterOptions);
    }
    const module = device.createShaderModule({label: 'Temporal composition pack', code: createComposePackWGSL(accumulateGuides, interactiveAlbedo)});
    this.composePipeline = await device.createComputePipelineAsync({layout: 'auto', compute: {module, entryPoint: 'main'}});
    if (mode === 'offline') {
      const motionModule = device.createShaderModule({label: 'Temporal motion coverage', code: motionCoverageWGSL});
      this.motionCoveragePipeline = await device.createComputePipelineAsync({layout: 'auto', compute: {module: motionModule, entryPoint: 'main'}});
      this.motionCoverageCounts = device.createBuffer({label: 'Temporal motion coverage counts', size: Math.ceil(width * height / 64) * 4,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST});
    }
    this.composeParams = device.createBuffer({size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST});
  }

  private async spatial(frame: number, accumulated: GPUBuffer) {
    const device = this.engine.device!, bytes = this.history!.bytes;
    const output = device.createBuffer({label: 'Temporal spatial output', size: bytes,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST});
    if (this.oidn) {
      const settings = this.activeOptions.denoiser;
      const sceneLinear = settings?.type === 'oidn' && settings.hdr !== false;
      const input = this.composeForOIDN(frame, sceneLinear);
      const size = {width: this.history!.width, height: this.history!.height};
      const filterOptions = this.activeOptions.mode === 'interactive' && settings?.type === 'oidn'
        ? {priority: interactiveOIDNPriority(settings)} : undefined;
      if (sceneLinear) {
        const filtered = device.createBuffer({label: 'Temporal OIDN HDR output', size: bytes,
          usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST});
        try {
          await this.oidn.denoise({...size, ...input, output: filtered}, filterOptions);
          this.engine.display._withSettings(this.displaySettings[frame], () =>
            this.replay!._composeExternalHDRDenoisedOutput(filtered, input.color, output));
        } finally {
          filtered.destroy();
        }
      } else {
        await this.oidn.denoise({...size, ...input, output}, filterOptions);
      }
    }
    else if (this.atrous) {
      this.atrous.filter(frame, accumulated, output);
    }
    else if (this.activeOptions.denoiser?.type === 'custom') {
      const guides = this.history!.getCustomGuides(frame);
      const denoiser = this.activeOptions.denoiser.denoiser as Denoiser;
      await this.engine._prepareCustomDenoiser(denoiser, this.history!.width, this.history!.height);
      const controller = new AbortController();
      try {
        await denoiser.denoise({device, width: this.history!.width, height: this.history!.height,
          color: accumulated, albedo: guides.albedo, normal: guides.normal, output, aovs: this.customAovs.get(frame)},
          {signal: controller.signal, schedule: 'converged'});
      } finally {
        const aovs = this.customAovs.get(frame); if (aovs) { for (const buffer of Object.values(aovs)) buffer?.destroy(); this.customAovs.delete(frame); }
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
    const device = this.engine.device!, history = this.history!;
    const usage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC;
    const create = (name: string) => device.createBuffer({label: 'Temporal presentation ' + name, size: history.bytes, usage});
    const buffers = {color: create('color'), albedo: create('albedo'), normal: create('normal')};
    this.presentationInputs.set(frame, buffers);
    const samples = this.sampleCounts[frame];
    const window = this.window!;
    const guideSlot = window.albedoHistory ? frame % 2 : history.guideSlot(frame);
    device.queue.writeBuffer(this.composeParams!, 0, new Uint32Array([history.width, history.height, samples, guideSlot]));
    const values = [this.composeParams!, accumulated, history.guides,
      buffers.color, buffers.albedo, buffers.normal];
    const guides = window.guides;
    if (guides) values.push(guides.albedo, guides.normal);
    if (window.albedoHistory) values.push(window.albedoHistory);
    const group = device.createBindGroup({layout: this.composePipeline!.getBindGroupLayout(0), entries: values.map((value, binding) => ({binding,
      resource: value instanceof GPUBuffer ? {buffer: value} : value.createView({dimension: '2d-array'})}))});
    const encoder = device.createCommandEncoder({label: 'Temporal composition pack'}), pass = encoder.beginComputePass();
    pass.setPipeline(this.composePipeline!); pass.setBindGroup(0, group);
    pass.dispatchWorkgroups(Math.ceil(history.width / 8), Math.ceil(history.height / 8)); pass.end();
    device.queue.submit([encoder.finish()]);
  }

  private composeForOIDN(frame: number, sceneLinear: boolean) {
    const buffers = this.presentationInputs.get(frame)!;
    const samples = this.sampleCounts[frame];
    const input = this.engine.display._withSettings(this.displaySettings[frame], () =>
      this.replay!._composeExternalDenoiseInput({width: this.history!.width, height: this.history!.height, samples, ...buffers}, sceneLinear));
    if (this.activeOptions.mode === 'interactive') interactiveReplayInputs.set(this.replay!, buffers.color);
    return input;
  }

  private async process(flush: boolean) {
    if (!this.history) return;
    const historyReady = readyThrough(this.frames, {...this.activeOptions, postRadius: 0}, flush);
    while (this.nextWindow <= historyReady) {
      // Flush finishes one frame per step, so the tail is paced like the stream.
      if (flush && this.finished.length) return;
      const i = this.nextWindow++;
      const radius = this.activeOptions.historyRadius.max;
      const neighbors = historyNeighbors(i, this.frames, this.activeOptions, temporalDirectHistoryRadius(this.activeOptions)).filter(j => this.epochs[j] === this.epochs[i]);
      const {mode, historyInvalidation, historyRadius} = this.activeOptions;
      const window = this.window!, epoch = this.epochs[i];
      const inspect = mode === 'interactive' && historyInvalidation === 'auto' && neighbors[0] === i - 1;
      const output = await window.filter(i, neighbors, mode === 'offline', historyRadius.min, radius, this.lightingRevisions,
        inspect ? (surfaces, accepted) => {
          if (this.window === window && this.epoch === epoch && isTemporalCameraCut(surfaces, accepted)) this.epoch++;
        } : undefined);
      const device = this.engine.device!;
      this.accumulated.set(i, copyBuffer(device, output, this.history.bytes, 'Temporal accumulated history'));
      this.packExternal(i, output);
      if (this.activeOptions.denoiser) this._onSpatialStage?.('denoise');
      let denoised = await this.spatial(i, output);
      const antialias = this.taa && usesPreviewTaa(this.sampleCounts[i]);
      if (antialias) {
        const resolved = device.createBuffer({label: 'Temporal antialiased output', size: this.history.bytes,
          usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST});
        try {
          this.taa!.resolve(i, epoch, this.sampleCounts[i], denoised, resolved, window.rejects, inspect, this.flatBackground);
        } catch (error) { resolved.destroy(); throw error; }
        finally { denoised.destroy(); }
        denoised = resolved;
      }
      this._onSpatialStage?.('temporal');
      if (!this.post) this.spatialOutputs.set(i, denoised);
      else {
        // The existing image matcher and sparkle filter operate on display color.
        try {
          if (this.taa) {
            const packed = this.presentationInputs.get(i)!;
            const composed = device.createBuffer({label: 'Temporal TAA display input', size: this.history.bytes,
              usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST});
            try {
              this.engine.display._withSettings(this.displaySettings[i], () => {
                const input = this.replay!._composeExternalDenoiseInput({width: this.history!.width, height: this.history!.height,
                  samples: this.sampleCounts[i], ...packed}, true);
                this.replay!._composeExternalHDRDenoisedOutput(denoised, input.color, composed, !!antialias);
              });
              await this.post.setDisplayBuffer(i, composed);
            } finally { composed.destroy(); }
          } else await this.post.setDisplayBuffer(i, denoised);
        } finally { denoised.destroy(); }
      }
      await this.publishReady(this.activeOptions.mode === 'interactive' ? this.nextWindow - 1 : this.nextWindow - 1 - this.activeOptions.postRadius);
    }
    if (flush) await this.publishReady(this.nextWindow - 1);
  }

  private async publishReady(outputReady: number) {
    while (this.nextOutput <= outputReady) {
      if (this.flushing && this.finished.length) return;
      if (this.finished.length >= TEMPORAL_MAX_FINISHED) {
        throw new Error('Too many finished temporal frames are waiting; drain output before pushing.');
      }
      const i = this.nextOutput++;
      // Post stabilization compares spatially filtered images without a lighting confidence test.
      const neighbors = historyNeighbors(i, this.nextWindow, {...this.activeOptions, historyRadius: {min: this.activeOptions.postRadius, max: this.activeOptions.postRadius}}, this.activeOptions.postRadius)
        .filter(j => this.epochs[j] === this.epochs[i] && this.lightingRevisions[j] === this.lightingRevisions[i]);
      const bytes = this.history!.bytes, device = this.engine.device!;
      let denoised: GPUBuffer;
      if (!this.post) { denoised = this.spatialOutputs.get(i)!; this.spatialOutputs.delete(i); }
      else {
        const currentRevisions=this.materialRevisionFrames.get(i)??new Map<number,number>();
        const changedByFrame=new Map<number,readonly number[]>();
        for(const j of neighbors){
          const previous=this.materialRevisionFrames.get(j)??new Map<number,number>();
          const changed=[...currentRevisions].filter(([id,revision])=>previous.get(id)!==revision).map(([id])=>id);
          changedByFrame.set(j,changed);
        }
        await this.post.filter(i, neighbors, false, undefined, changedByFrame); this.sparkle?.filter(this.post, i, neighbors);
        denoised = copyBuffer(device, this.post.output, bytes, 'Temporal finished output');
      }
      const packed = this.presentationInputs.get(i)!;
      const source = {...packed, samples: this.sampleCounts[i], settings: this.displaySettings[i], baseline: undefined as GPUBuffer | undefined};
      if (this.activeOptions.mode === 'offline' && this.activeOptions.denoiser?.type === 'oidn') {
        const composed=this.engine.display._withSettings(source.settings,()=>this.replay!._composeExternalDenoiseInput({
          width:this.history!.width,height:this.history!.height,samples:source.samples,color:source.color,albedo:source.albedo,normal:source.normal}));
        source.baseline=copyBuffer(device,composed.color,bytes,'Temporal captured presentation baseline');
      }
      this.finished.push(new TemporalFrame(device, this.replay!, this.globalIndices[i], this.history!.width, this.history!.height, {
        denoised,
        accumulated: this.accumulated.get(i)!
      },source,this.activeOptions.denoiser?.type === 'oidn' || !!(this.taa && this.post), this.activeOptions.postRadius > 0, !!(this.taa && !this.post && usesPreviewTaa(source.samples))));
      this.accumulated.delete(i);
      this.presentationInputs.delete(i);
      this.materialRevisionFrames.delete(i-this.activeOptions.postRadius);
    }
  }

  private resetShot() {
    this.previousJittered = undefined;
    this.previousEmissions = undefined;
    this.emissionRevision = 0;
    this.frames = this.nextWindow = this.nextOutput = this.epoch = 0; this.epochs.length = 0; this.lightingRevisions.length = 0; this.materialRevisionFrames.clear(); this.globalIndices.length = 0; this.sampleCounts.length = 0; this.displaySettings.length = 0; this.previousOffset = undefined; this.previousFrameSequence = undefined; this.previousScene = undefined; this.previousCameraSource = undefined; this.previousSceneRevision = undefined;
    for (const buffer of this.accumulated.values()) buffer.destroy(); this.accumulated.clear();
    for (const buffer of this.spatialOutputs.values()) buffer.destroy(); this.spatialOutputs.clear();
    for (const input of this.presentationInputs.values()) for (const buffer of Object.values(input)) buffer.destroy();
    this.presentationInputs.clear();
    for (const aovs of this.customAovs.values()) for (const buffer of Object.values(aovs)) buffer?.destroy(); this.customAovs.clear();
    this.releaseResources();
    this.replay?.dispose(); this.replay = undefined;
    this.activeOptions = this.options;
  }

  private releaseResources() {
    this.sparkle?.dispose(); this.sparkle = undefined;
    this.oidn?.dispose(); this.oidn = undefined;
    this.taa?.dispose(); this.taa = undefined;
    this.atrous?.dispose(); this.atrous = undefined;
    this.history?.dispose(); this.history = undefined;
    this.window?.dispose(); this.window = undefined;
    this.post?.dispose(); this.post = undefined;
    this.composeParams?.destroy(); this.composeParams = undefined;
    this.composePipeline = undefined;
    this.motionCoveragePipeline = undefined; this.motionCoverageCounts?.destroy(); this.motionCoverageCounts = undefined;
    this._plan = undefined;
    this.revisionMaterialCapacity=0;
  }
}
