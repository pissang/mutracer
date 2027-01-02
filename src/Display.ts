import {exposureOptions, meterCPU, meterGPU, type AutoExposureOptions} from './renderer/exposure.js';
import {displayAovKind, validateAovDisplay, type AovIdComponent} from './renderer/aovDisplay.js';
export type {AovIdComponent} from './renderer/aovDisplay.js';
import {createCanvas} from './util/canvas.js';
import type Engine from './Engine.js';
import type Render from './Render.js';
import type {TemporalFrame} from './temporal/frame.js';
import type {InteractiveTemporalFrame} from './temporal/interactiveFrame.js';
import type {OutputCrop} from './renderer/rasterWindow.js';
import type { ToneMapping, DisplayChannel } from './renderer/RenderingPipeline.js';
import type { ColorRGB } from './types.js';
import { displaySettingsKey, displayFilterSettingsKey, applyDisplaySettings } from './settings/display.js';

type DisplayTemporalFrame = TemporalFrame | InteractiveTemporalFrame;

/** Display image channels. Default final. */
export type {DisplayChannel} from './renderer/RenderingPipeline.js';
/** Image encoding options for Display.toBlob. */
export interface BlobOptions {
  /** Browser image MIME type. Default image/png. */ type?: string;
  /** Encoder quality in 0–1. Default undefined uses the browser default. */ quality?: number;
}
/** Optional shared display settings; defaults match Display. */
export interface DisplaySettings extends DisplayFields {
  /** Automatic exposure relative to toneMappingExposure. Default undefined (off). */ autoExposure?: AutoExposureOptions;
}
export interface DisplayFields {
  /** SDR transform. Default agx, approximating Blender’s AgX sRGB view. */ toneMapping?: ToneMapping;
  /** AgX contrast around 18% gray with automatic saturation compensation. Clamped to 0.5–2. Default 1 (Base). */ agxContrast?: number;
  /** Linear exposure multiplier. Default 1. */ toneMappingExposure?: number;
  /** Contrast multiplier. Default 1. */ contrast?: number;
  /** Saturation multiplier. Default 1. */ saturation?: number;
  /** White balance temperature shift in -1–1. Default 0. */ temperature?: number;
  /** Green/magenta tint in -1–1. Default 0. */ tint?: number;
  /** Vignette strength in 0–1. Default 0. */ vignette?: number;
  /** Bloom intensity; 0 disables it. Default 0. */ bloomIntensity?: number;
  /** Bloom luminance threshold. Default 1. */ bloomThreshold?: number;
  /** Bloom radius in 0–1. Default 0.6. */ bloomRadius?: number;
  /** Extended-range WebGPU presentation. Default false. */ hdrOutputEnabled?: boolean;
  /** Display image channel. Default final. AOV channels require explicit Render.aovs. */ channel?: DisplayChannel;
  /** Finite float32 scene-unit depths mapped to black/white; 0 <= near < far. Default [0, 10]. */ aovDepthRange?: readonly [number, number];
  /** Finite positive float32 scene-unit half-range around the origin for position RGB. Default 1. */ aovPositionScale?: number;
  /** Finite positive float32 input-pixel displacement mapped to full motion brightness. Default 16. */ aovMotionScale?: number;
  /** Stable ID lane to colorize. Default object. */ aovIdComponent?: AovIdComponent;
  /** Linear shadow-catcher color. Default black. */ shadowCatcherColor?: ColorRGB;
  /** Shadow-catcher opacity multiplier. Default 1. */ shadowCatcherAlpha?: number;
}
/** Borrowed WebGPU images for one synchronous display pass. */
export interface PostProcessContext {
  /** Engine device; may change after recovery. */ device: GPUDevice;
  /** Record commands here; the library finishes and submits it. */ encoder: GPUCommandEncoder;
  /** Read-only composed display image, top row first; no additional color conversion. */ input: GPUTexture;
  /** Fully write this image. Same format as input; dimensions follow outputSize; supports render, storage and copy writes. */ output: GPUTexture;
  /** Actual render width; pass dimensions are input.width and output.width. */ width: number;
  /** Actual render height; pass dimensions are input.height and output.height. */ height: number;
  /** Selected complete render, including a selected fallback. */ render: Render;
}
/** Optional dimensions for a display pass. */
export interface PostProcessOptions {
  /** Output dimensions per invocation, bounded by maxTextureDimension2D. Default undefined preserves input size. Display is the current canvas size, including during export. */
  outputSize?: (input: {width: number; height: number}, display: {width: number; height: number}) => {width: number; height: number};
  /** @internal Selects the renders eligible for a viewer-owned display pass. */
  _appliesTo?: (render: Render) => boolean;
}
/** Synchronous display pass. Images and encoder are borrowed only during the call; do not retain or destroy them. */
export type PostProcess = (context: PostProcessContext) => void;
/** Canvas presentation and shared display settings; obtained from engine.display. */
export default class Display {
  /** Display canvas. Default the supplied Engine canvas, or a new canvas (OffscreenCanvas without document). */ readonly canvas: HTMLCanvasElement | OffscreenCanvas;
  /** SDR transform. Default agx, approximating Blender’s AgX sRGB view. */ toneMapping: ToneMapping = 'agx';
  /** AgX contrast around 18% gray with automatic saturation compensation. Clamped to 0.5–2. Default 1 (Base). */ agxContrast = 1;
  /** Linear exposure multiplier. Default 1. */ toneMappingExposure = 1;
  private _auto?: AutoExposureOptions;
  private _ev?: number;
  private _time?: number;
  private _pending?: Promise<number>;
  private _offline = false;

  /** @internal Apply the offset associated with a delayed image. */
  _frameExposure(ev: number) {
    this._ev=ev;
    this._offline=true;
    this._pending=undefined;
  }
  /** Automatic exposure. Default undefined (off). Assign {} for center weighting. */
  get autoExposure() { return this._auto; }
  set autoExposure(value: AutoExposureOptions | undefined) {
    if (value) exposureOptions(value);
    this._auto=value;
    if (!value) this.resetExposure();
  }
  /** Current linear multiplier including the automatic offset. */
  get actualExposure() { return this.toneMappingExposure * 2 ** (this._ev ?? 0); }
  /** Initialize from the next complete frame after a cut. Resumes wall-clock adaptation. */
  resetExposure() {
    this._pending=undefined;
    this._time=this._ev=undefined;
    this._offline=false;
  }
  /** Meter before presenting or exporting an offline frame. Pass its timeline time in seconds. A rewind resets adaptation. */
  async updateExposure(frame: Render, time: number): Promise<number> {
    if (!Number.isFinite(time)) throw new RangeError('Expected finite frame time.');
    if (!this._auto) return this.actualExposure;
    if (!this._offline || time < (this._time ?? time)) this.resetExposure();
    this._offline=true;
    if (this._pending) await this._pending;
    return this._meter(frame,time);
  }
  private async _meter(render: Render, time: number) {
    if (render._engine!==this.engine) throw new Error('Render belongs to another engine.');
    if (!this._auto || !render._output?.presentationComplete) return this.actualExposure;
    const o=exposureOptions(this._auto);
    const previous=time<(this._time??time)?undefined:this._ev, dt=Math.max(0,time-(this._time??time));
    this._time=time;
    if (previous!==undefined && o.locked) return this.actualExposure;
    const target=render._output;
    target.activate();
    const focus=o.focus && render.aovs.includes('depth') && render.aovSamplesRendered>0;
    const distance=this.engine._inputs.value?.focusDistance;
    const image=target.getMeterTexture?.();
    const {width,height}=target.getMemory();
    const reading=image && this.engine.device
      ? meterGPU(this.engine.device,image,width,height,o,previous,dt,focus?render.getAovTexture('depth'):undefined,distance)
      : Promise.all([render.readPixels('hdr'),focus?render.readPixels('depth'):undefined])
        .then(([hdr,depth])=>meterCPU(hdr,o,previous,dt,depth?.width===hdr.width && depth.height===hdr.height?depth.data:undefined,distance));
    const task=reading.then(ev=>{
      if (this._pending===task) this._ev=ev;
      return this.actualExposure;
    });
    this._pending=task;
    try { return await task; } finally { if (this._pending===task) this._pending=undefined; }
  }
  /** Contrast multiplier. Default 1. */ contrast = 1;
  /** Saturation multiplier. Default 1. */ saturation = 1;
  /** White balance temperature shift in -1–1. Default 0. */ temperature = 0;
  /** Green/magenta tint in -1–1. Default 0. */ tint = 0;
  /** Vignette strength in 0–1. Default 0. */ vignette = 0;
  /** Bloom intensity; 0 disables it. Default 0. */ bloomIntensity = 0;
  /** Bloom luminance threshold. Default 1. */ bloomThreshold = 1;
  /** Bloom radius in 0–1. Default 0.6. */ bloomRadius = 0.6;
  /** Extended-range WebGPU presentation. Default false. */ hdrOutputEnabled = false;
  /** Display image channel. Default final. AOV channels require explicit Render.aovs. */ channel: DisplayChannel = 'final';
  /** Finite float32 scene-unit depths mapped to black/white; 0 <= near < far. Default [0, 10]. */ aovDepthRange: readonly [number, number] = [0, 10];
  /** Finite positive float32 scene-unit half-range around the origin for position RGB. Default 1. */ aovPositionScale = 1;
  /** Finite positive float32 input-pixel displacement mapped to full motion brightness. Default 16. */ aovMotionScale = 16;
  /** Stable ID lane to colorize. Default object. */ aovIdComponent: AovIdComponent = 'object';
  /** Linear shadow-catcher color. Default black. */ shadowCatcherColor: ColorRGB = [0, 0, 0];
  /** Shadow-catcher opacity multiplier. Default 1. */ shadowCatcherAlpha = 1;
  private constructor(private readonly engine: Engine, canvas: HTMLCanvasElement | OffscreenCanvas) { this.canvas = canvas; }
  /** @internal */ static _create(engine: Engine, canvas: HTMLCanvasElement | OffscreenCanvas) { return new Display(engine, canvas); }
  /** @internal Snapshot the point and timestamp before a temporal window delays composition. */
  _captureExposure(interactive: boolean) {
    if (!this._auto) return;
    return {...exposureOptions(this._auto), time:this._auto.time ?? (interactive ? performance.now()/1000 : undefined)};
  }
  /** @internal */ _snapshotSettings(toneMappingExposure = this.actualExposure): Required<DisplayFields> {
    return {agxContrast:this.agxContrast,
      toneMapping:this.toneMapping,toneMappingExposure,contrast:this.contrast,saturation:this.saturation,
      temperature:this.temperature,tint:this.tint,vignette:this.vignette,bloomIntensity:this.bloomIntensity,bloomThreshold:this.bloomThreshold,
      bloomRadius:this.bloomRadius,hdrOutputEnabled:this.hdrOutputEnabled,channel:this.channel,aovDepthRange:[...this.aovDepthRange],
      aovPositionScale:this.aovPositionScale,aovMotionScale:this.aovMotionScale,aovIdComponent:this.aovIdComponent,
      shadowCatcherColor:[...this.shadowCatcherColor],shadowCatcherAlpha:this.shadowCatcherAlpha};
  }
  /** @internal */ _withSettings<T>(settings: Required<DisplayFields>, callback: () => T): T {
    const restore=this._snapshotSettings(this.toneMappingExposure);
    const offset=this._ev;
    this._ev=undefined;
    Object.assign(this,settings);
    try{return callback();}finally{Object.assign(this,restore);this._ev=offset;}
  }
  /** Resizes the drawing buffer; scale-based renders resize at their next refine. */
  setSize(width: number, height: number) {
    if (!Number.isFinite(width) || !Number.isFinite(height) || width < 1 || height < 1) throw new Error('Display dimensions must be positive.');
    width = Math.round(width); height = Math.round(height);
    if (this.canvas.width !== width) this.canvas.width = width;
    if (this.canvas.height !== height) this.canvas.height = height;
  }
  private readonly _filterSettings = new WeakMap<Render, string>();
  private readonly settings = new WeakMap<Render, string>();
  /** @internal */ _configure(render: Render) {
    if (render._engine !== this.engine) throw new Error('Render belongs to another engine.');
    const target = render._output;
    if (!target) return;
    const kind = displayAovKind(this.channel);
    if (!kind && !['final','normal','albedo','shadow','shadowCatcher'].includes(this.channel)) throw new RangeError('Unknown display channel');
    if (kind && !render.aovs.includes(kind)) throw new Error(`AOV ${kind} is not enabled on the selected render`);
    validateAovDisplay({depthRange: this.aovDepthRange, positionScale: this.aovPositionScale, motionScale: this.aovMotionScale, idComponent: this.aovIdComponent});
    const key = displaySettingsKey(this);
    const filterKey = displayFilterSettingsKey(this);
    const previous = this.settings.get(render);
    if (previous !== key) {
      this.settings.set(render, key);
      if (previous !== undefined && this._filterSettings.get(render) !== filterKey) render._displayChanged();
      this._filterSettings.set(render, filterKey);
    }
    target.activate();
    applyDisplaySettings(this, target);
  }
  private readonly _postProcesses: {pass: PostProcess; options: PostProcessOptions}[] = [];
  /** @internal Observes successful canvas submissions. */
  _onPresent?: (render: Render | DisplayTemporalFrame) => void;
  /** Registers a display pass in order and returns an idempotent removal function. Default no passes. Runs after composition on every present/toBlob, without tracing or invalidating denoising. A thrown error discards the whole chain, presents the original image and emits engine error. */
  addPostProcess(pass: PostProcess, options: PostProcessOptions = {}): () => void {
    const entry = {pass, options: {...options}};
    this._postProcesses.push(entry);
    return () => { const index = this._postProcesses.indexOf(entry); if (index >= 0) this._postProcesses.splice(index, 1); };
  }
  private compose(render: Render, exporting = false, outputCrop?: OutputCrop) {
    if (render._engine !== this.engine) throw new Error('Render belongs to another engine.');
    const target = render._output;
    if (!target) return;
    const kind = displayAovKind(this.channel);
    if (!kind && !target.presentationComplete) return;
    if (kind && !render.aovs.includes(kind)) throw new Error(`AOV ${kind} is not enabled on the selected render`);
    if (kind && target.aovReady && !target.aovReady(kind)) return;
    this._configure(render);
    target.drawPostProcess();
    if (!exporting && this._auto && !this._offline && !this._pending && this.channel==='final')
      void this._meter(render,this._auto.time ?? performance.now()/1000).catch(error=>this.engine._notifyError(error));
    try {
      const passes = this._postProcesses.filter(entry => entry.options._appliesTo?.(render) !== false);
      target.applyPostProcesses?.(passes.map(entry => entry.pass), render, passes.map(entry => entry.options), outputCrop ?? (exporting ? render._exportCrop : render._regionCrop));
    } catch (error) {
      // Preserve the pre-chain export crop even when a callback or size fails.
      target.applyPostProcesses?.([], render, [], outputCrop ?? (exporting ? render._exportCrop : render._regionCrop));
      this.engine._notifyError(error);
    }
    return target;
  }
  /** Presents a complete image or fallback, or a borrowed temporal frame on the final channel. Keeps fallback visible until the first intermediate filter finishes. Does not trace. */
  present(render: Render): Render | undefined;
  present<T extends DisplayTemporalFrame>(render: T): T | undefined;
  present(render: Render | DisplayTemporalFrame): Render | DisplayTemporalFrame | undefined;
  present(render: Render | DisplayTemporalFrame): Render | DisplayTemporalFrame | undefined {
    if ('_temporalFrame' in render) {
      if (this.channel !== 'final') throw new Error('AOV display channels do not accept temporal frames.');
      // Each temporal frame checks its borrowing lifetime and supplies its presentation target.
      const shown = render._withPresentation((presentation, crop?: OutputCrop) => {
        const target = this.compose(presentation, false, crop);
        if (target) this.engine._present(target);
        return !!target;
      });
      if (!shown) return;
      this._onPresent?.(render);
      return render;
    }
    if (render._engine !== this.engine) throw new Error('Render belongs to another engine.');
    const ready = this.channel === 'final' && render.fallback ? render._presentable : render._completeFor(this.channel);
    const fallback = render.fallback;
    const selected = ready ? render : fallback && (this.channel === 'final' ? fallback._presentable : fallback._completeFor(this.channel)) ? fallback : undefined;
    if (!selected) return;
    const target = this.compose(selected);
    if (!target) return;
    this.engine._present(target);
    this._onPresent?.(selected);
    return selected;
  }
  /** @internal Snapshots the most recently presented SDR pixels. */
  _readPresentedSDR() {
    return this.engine._readPresentedImage()?.then(image => presentationImageData(image));
  }

  /** Encodes the display chain at its final dimensions (default render or temporal frame dimensions), cropping before display passes. Leaves the display canvas unchanged. */
  async toBlob(render: Render | DisplayTemporalFrame, options: BlobOptions = {}): Promise<Blob> {
    if ('_temporalFrame' in render) {
      if (this.channel !== 'final') throw new Error('AOV display channels do not accept temporal frames.');
      return render._withPresentation((presentation, crop?: OutputCrop) => this.encode(presentation, options, crop));
    }
    return this.encode(render, options);
  }
  private async encode(render: Render, options: BlobOptions, crop?: OutputCrop): Promise<Blob> {
    if (this._auto && !this._offline && this.channel==='final') {
      if (this._pending) await this._pending;
      await this._meter(render,this._auto.time ?? performance.now()/1000);
    }
    const target = this.compose(render, true, crop);
    if (!target) throw new Error('Render has no complete image.');
    const image = await target.readPresentation();
    const canvas = createCanvas(image.width, image.height, 'convertToBlob' in this.canvas);
    const context = canvas.getContext('2d') as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null;
    if (!context) throw new Error('The image encoding context is not available.');
    context.putImageData(presentationImageData(image), 0, 0);
    if ('convertToBlob' in canvas) return canvas.convertToBlob({type: options.type ?? 'image/png', quality: options.quality});
    return new Promise((resolve, reject) => canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error('The image could not be encoded')), options.type ?? 'image/png', options.quality));
  }
}

function presentationImageData(image: {width: number; height: number; data: Float32Array}) {
  const bytes = new Uint8ClampedArray(image.data.length);
  for (let i = 0; i < bytes.length; i++) bytes[i] = Math.round(Math.min(1, Math.max(0, image.data[i])) * 255);
  return new ImageData(bytes, image.width, image.height);
}
