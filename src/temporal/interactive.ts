import type Engine from '../Engine.js';
import type Render from '../Render.js';
import {VIEWPORT_AOVS} from '../renderer/aov.js';
import {hasTemporalFrameGap} from './schedule.js';
import {invalidateTemporalHistory, type PreviousTemporalFrame} from './invalidation.js';
import {GUIDE_GROUP_SIZE, interactiveGuides, oidnJitter, VIEWPORT_IMAGES, type Jitter} from './interactiveGuides.js';
import {interactiveResolution, sameExtent, type InteractiveResolution} from './interactiveResolution.js';
import type {TemporalFrameOptions, OIDNTemporalModel, TemporalModelInputs} from './interactiveModel.js';
import {historyDetail} from './historyDetail.js';
import {InteractiveTemporalFrame} from './interactiveFrame.js';
import {normalizeRealtimeOptions, type OIDNTemporalDenoiserOptions, type RealtimeTemporalDenoiserOptions} from './options.js';

const GUIDE_PARAM_WORDS = 8;

/** @internal Past-only GPU capture and reconstruction shared by OIDN and custom filters. */
export class RealtimeTemporalDenoiser {
  private readonly options;
  private attached?: Render;
  private detachRender?: () => void;
  private model?: OIDNTemporalModel;
  private device?: GPUDevice;
  private readonly lifetime = new AbortController();
  private output?: GPUTexture;
  private coveredColor?: GPUTexture;
  private pipeline?: GPUComputePipeline;
  private detailPipeline?: GPUComputePipeline;
  private detailHistory?: GPUBuffer;
  private buffers: GPUBuffer[] = [];
  private prepared?: InteractiveResolution;
  private previous?: {jitter: Jitter; frameSequence: number; custom?: PreviousTemporalFrame; detailFrames: number};
  private frame?: InteractiveTemporalFrame;
  private index = 0;
  private busy = false;
  private disposed = false;

  constructor(private readonly engine: Engine, options: RealtimeTemporalDenoiserOptions) {
    this.options = normalizeRealtimeOptions(options);
  }

  attach(render: Render) {
    this.assertIdle();
    if (render.engine !== this.engine) throw new Error('Temporal denoiser and render must use the same engine.');
    if (this.attached) throw new Error('A temporal denoiser can attach to only one render at a time.');
    if (render.region) throw new Error('Past-only temporal denoising requires a full-frame render.');
    if (render.denoiser) throw new Error('Past-only temporal denoising requires a render without a spatial denoiser.');
    if (this.options.type === 'custom') this.clearHistory();
    const detach = render._attachTemporal(VIEWPORT_AOVS,
      {jitter: true, viewportGuides: true, oidn: true});
    this.attached = render;
    this.detachRender = detach;
    return () => {
      if (this.attached !== render) return;
      this.assertIdle();
      this.detach();
    };
  }

  async prepare(render: Render, options: TemporalFrameOptions = {}) {
    this.begin(render);
    try {
      const signal = this.signal(options);
      await this.ensurePrepared(render, options, signal);
    } catch (error) {
      try { this.clearHistory(); } finally { this.discardPreparation(); }
      throw error;
    } finally { this.end(); }
  }

  get isOIDN() { return this.options.type === 'oidn'; }

  async denoise(render: Render, options: TemporalFrameOptions = {}, publish = true) {
    this.begin(render);
    try {
      const signal = this.signal(options);
      signal.throwIfAborted();
      this.invalidateFrame();
      const metadata = render._temporalMetadata;
      if (!metadata.camera || !metadata.samples) throw new Error('Temporal denoise requires a completed Render.converge() call.');
      const {resolution, detailPipeline} = await this.ensurePrepared(render, options, signal, metadata.samples);
      const device = this.engine.device!, output = this.output!;
      const custom = this.advanceHistory(metadata);
      const {jitter, correction} = oidnJitter(metadata.jitter ?? [0, 0], this.previous?.jitter);
      const [diffuseAlbedo, specularAlbedo, normal, roughness, depth, motion, params] = this.buffers;
      const pipeline = this.pipeline!, coveredColor = this.coveredColor!;
      const historyFrames = this.previous?.detailFrames ?? 0;
      const buffers = this.buffers.map(buffer => ({buffer}));
      await render._captureTemporal(async input => {
        if (!('records' in input)) throw new Error('Missing temporal guide records.');
        const {width, height, records, color, albedo} = input;
        if (!sameExtent(resolution.input, input)) throw new Error('Temporal render dimensions changed during capture.');
        const flatBackground = !!input.flatBackground;
        await checkedGPU(device, () => {
          const words = new Uint32Array(GUIDE_PARAM_WORDS);
          words.set([width, height]);
          new Float32Array(words.buffer, 8).set(correction);
          const backgroundMotion = this.options.type === 'oidn' && !!this.previous;
          words.set([Number(flatBackground), metadata.samples, historyFrames, Number(backgroundMotion)], 4);
          device.queue.writeBuffer(params, 0, words);
          dispatch(device, pipeline, width, height, [{buffer: records.center}, records.material, ...buffers,
            color.createView(), albedo.createView(), coveredColor.createView(), input.normal.createView()]);
        });
        this.assertAlive();
        signal.throwIfAborted();
        const guide = (data: GPUBuffer, channels: number) => ({data, width, height, channels, format: 'float32' as const});
        const images: TemporalModelInputs = {color: flatBackground ? coveredColor : color,
          diffuseAlbedo: guide(diffuseAlbedo, 3), specularAlbedo: guide(specularAlbedo, 3),
          normal: guide(normal, 3), roughness: guide(roughness, 1), depth: guide(depth, 1), motion: guide(motion, 3)};
        if (this.options.type === 'oidn') await this.model!.denoise(images, {jitter, output, signal});
        else await this.options.denoiser.denoise(images, {device, inputSize: resolution.input, outputSize: resolution.output, jitter, output, signal});
        // The model has consumed its input. Reuse the coverage texture for the final 1:1 image.
        if (detailPipeline) {
          this.detailHistory = await checkedGPU(device, () => {
            const buffer = this.detailHistory ?? device.createBuffer({label: 'OIDN 3 material history',
              size: width * height * 8, usage: GPUBufferUsage.STORAGE});
            dispatch(device, detailPipeline, width, height, [output.createView(), coveredColor.createView(), ...buffers, {buffer}]);
            return buffer;
          });
        }
      }, metadata.frameSequence, true);
      this.assertAlive();
      signal.throwIfAborted();
      if (this.engine.device !== device || !render._temporalMetadata.camera || render._temporalMetadata.frameSequence !== metadata.frameSequence) {
        throw new Error('Temporal render or device changed during denoising.');
      }
      this.previous = {jitter, frameSequence: metadata.frameSequence, custom, detailFrames: detailPipeline ? historyFrames + 1 : 0};
      if (publish) return this.frame = new InteractiveTemporalFrame(render, detailPipeline ? coveredColor : output, metadata.frameSequence, this.index++, resolution.frame);
    } catch (error) {
      try { this.clearHistory(); } finally { if (!this.prepared) this.discardPreparation(); }
      throw error;
    } finally { this.end(); }
  }

  /** Known camera or scene cut. Existing borrowed output remains valid. */
  reset() { this.assertIdle(); this.clearHistory(); }

  beginSequence() { this.assertIdle(); this.index = 0; }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.lifetime.abort(new Error('Temporal denoiser is disposed.'));
    this.invalidateFrame();
    if (!this.busy) this.release();
  }

  private advanceHistory(metadata: Render['_temporalMetadata']) {
    if (this.options.type === 'oidn') {
      // Motion points to the previous rendered frame. Scene edits and changes
      // in sampling jitter are handled by OIDN's per-pixel reprojection.
      if (this.previous && hasTemporalFrameGap(this.previous.frameSequence, metadata.frameSequence)) this.clearHistory();
      return;
    }
    const {historyInvalidation} = this.options;
    const {cut, next} = invalidateTemporalHistory(this.previous?.custom, {...metadata, jittered: !!metadata.jitter,
      emissions: historyInvalidation === 'auto' ? this.engine._temporalEmissions : undefined},
      {mode: 'custom', historyInvalidation});
    if (cut) this.clearHistory();
    return next;
  }

  private async ensurePrepared(render: Render, options: TemporalFrameOptions, signal: AbortSignal, samples = render.maxSamples) {
    signal.throwIfAborted();
    await this.engine.init();
    this.assertAlive();
    const device = this.engine.device;
    if (this.engine.backend !== 'webgpu' || !device) throw new Error('Past-only temporal denoising requires WebGPU.');
    if (this.device && this.device !== device) { this.clearHistory(); this.releaseModel(); }
    this.device = device;
    const resolution = interactiveResolution(render, options.upscale);
    const {input, output} = resolution;
    const needsDetail = this.options.type === 'oidn' && samples > 1 && sameExtent(input, output);
    if (needsDetail && !this.detailPipeline) {
      this.detailPipeline = await device.createComputePipelineAsync({label: 'OIDN 3 material detail', layout: 'auto',
        compute: {module: device.createShaderModule({code: historyDetail}), entryPoint: 'main'}});
      this.assertAlive();
      signal.throwIfAborted();
    }
    if (!needsDetail && this.detailHistory) this.releaseDetailHistory();
    const detailPipeline = needsDetail ? this.detailPipeline : undefined;
    if (this.prepared && sameExtent(this.prepared.input, input) && sameExtent(this.prepared.output, output) &&
        sameExtent(this.prepared.frame, resolution.frame)) return {resolution, detailPipeline};
    this.invalidateFrame();
    if (this.previous) this.clearHistory();
    this.prepared = undefined;
    if (this.options.type === 'oidn' && !this.model) await this.loadModel(device, this.options.model);
    this.pipeline ??= await device.createComputePipelineAsync({label: 'MuTracer OIDN 3 guides', layout: 'auto',
      compute: {module: device.createShaderModule({code: interactiveGuides}), entryPoint: 'main'}});
    this.assertAlive();
    signal.throwIfAborted();
    await checkedGPU(device, () => {
      if (!sameExtent(this.coveredColor, input)) {
        this.releaseGuides();
        for (const [name, channels] of VIEWPORT_IMAGES) {
          this.buffers.push(device.createBuffer({label: `OIDN 3 ${name}`, size: input.width * input.height * channels * 4,
            usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC}));
        }
        this.buffers.push(device.createBuffer({size: GUIDE_PARAM_WORDS * Uint32Array.BYTES_PER_ELEMENT, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST}));
        this.coveredColor = device.createTexture({label: 'OIDN 3 color and coverage', size: input, format: 'rgba32float',
          usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC});
      }
      if (!sameExtent(this.output, output)) {
        this.output?.destroy();
        this.output = device.createTexture({label: 'OIDN 3 reconstruction', size: output, format: 'rgba32float',
          usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC | GPUTextureUsage.COPY_DST});
      }
    });
    this.assertAlive();
    signal.throwIfAborted();
    if (this.options.type === 'oidn') await this.model!.prepareForImage(input.width, input.height, {upscale: output});
    else await this.options.denoiser.prepare?.({device, inputSize: input, outputSize: output, signal});
    this.assertAlive();
    signal.throwIfAborted();
    this.prepared = resolution;
    return {resolution, detailPipeline};
  }

  private async loadModel(device: GPUDevice, source: OIDNTemporalDenoiserOptions['model']) {
    if (typeof source !== 'function' && source.getDevice() !== device) throw new Error('OIDN 3 model belongs to a different WebGPU device.');
    this.model = typeof source === 'function' ? await source(device) : source.createInstance();
    this.assertAlive();
    if (this.model.getDevice() !== device) {
      this.releaseModel();
      throw new Error('OIDN 3 model belongs to a different WebGPU device.');
    }
  }

  private assertAlive() { if (this.disposed) throw new Error('Temporal denoiser is disposed.'); }
  private assertIdle() { this.assertAlive(); if (this.busy) throw new Error('An interactive temporal operation is already active.'); }
  private begin(render: Render) {
    this.assertIdle();
    if (render !== this.attached) throw new Error('Temporal denoise requires the attached render.');
    if (render.denoiser) throw new Error('Past-only temporal denoising requires a render without a spatial denoiser.');
    this.busy = true;
  }
  private end() { this.busy = false; if (this.disposed) this.release(); }
  private invalidateFrame() { this.frame?._release(); this.frame = undefined; }
  private clearHistory() {
    this.previous = undefined;
    if (this.options.type === 'custom') this.options.denoiser.reset();
    else this.model?.reset();
  }
  private signal(options: TemporalFrameOptions) {
    return options.signal ? AbortSignal.any([options.signal, this.lifetime.signal]) : this.lifetime.signal;
  }
  private detach() {
    this.invalidateFrame();
    this.detachRender?.(); this.detachRender = undefined; this.attached = undefined;
    this.clearHistory();
  }
  private discardPreparation() {
    this.invalidateFrame();
    this.prepared = undefined;
    this.previous = undefined;
    this.output?.destroy(); this.output = undefined;
    this.releaseGuides();
  }
  private releaseModel() {
    this.discardPreparation(); this.pipeline = undefined; this.detailPipeline = undefined; this.device = undefined;
    this.model?.dispose(); this.model = undefined;
  }
  private release() { try { this.detach(); } finally { this.releaseModel(); } }
  private releaseDetailHistory() {
    this.detailHistory?.destroy(); this.detailHistory = undefined;
    if (this.previous) this.previous.detailFrames = 0;
  }
  private releaseGuides() {
    this.releaseDetailHistory();
    this.coveredColor?.destroy(); this.coveredColor = undefined;
    for (const buffer of this.buffers) buffer.destroy();
    this.buffers = [];
  }
}

function dispatch(device: GPUDevice, pipeline: GPUComputePipeline, width: number, height: number, bindings: GPUBindingResource[]) {
  const group = device.createBindGroup({layout: pipeline.getBindGroupLayout(0),
    entries: bindings.map((resource, binding) => ({binding, resource}))});
  const encoder = device.createCommandEncoder(), pass = encoder.beginComputePass();
  pass.setPipeline(pipeline); pass.setBindGroup(0, group);
  pass.dispatchWorkgroups(Math.ceil(width / GUIDE_GROUP_SIZE), Math.ceil(height / GUIDE_GROUP_SIZE));
  pass.end(); device.queue.submit([encoder.finish()]);
}

async function checkedGPU<T>(device: GPUDevice, encode: () => T) {
  device.pushErrorScope('out-of-memory'); device.pushErrorScope('validation');
  try { return encode(); }
  finally {
    const errors = await Promise.all([device.popErrorScope(), device.popErrorScope()]);
    const error = errors.find(Boolean);
    if (error) throw new Error(error.message);
  }
}
