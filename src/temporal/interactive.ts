import type Engine from '../Engine.js';
import type Render from '../Render.js';
import {invalidateTemporalHistory, type PreviousTemporalFrame} from './invalidation.js';
import {GUIDE_GROUP_SIZE, interactiveGuides, oidnJitter, VIEWPORT_IMAGES, type Jitter} from './interactiveGuides.js';
import {interactiveResolution, sameExtent, type InteractiveResolution} from './interactiveResolution.js';
import type {InteractiveTemporalFrameOptions, InteractiveTemporalModel} from './interactiveModel.js';
import {InteractiveTemporalFrame} from './interactiveFrame.js';
import {normalizeInteractiveOptions, type InteractiveTemporalDenoiserOptions} from './options.js';

/** @internal Owns the past-only OIDN workspace and the packed guides needed by it. */
export class InteractiveTemporalDenoiser {
  private readonly options;
  private attached?: Render;
  private detachRender?: () => void;
  private model?: InteractiveTemporalModel;
  private output?: GPUTexture;
  private coveredColor?: GPUTexture;
  private pipeline?: GPUComputePipeline;
  private buffers: GPUBuffer[] = [];
  private prepared?: InteractiveResolution;
  private previous?: {jitter: Jitter; frame: PreviousTemporalFrame};
  private frame?: InteractiveTemporalFrame;
  private index = 0;
  private busy = false;
  private disposed = false;

  constructor(private readonly engine: Engine, options: InteractiveTemporalDenoiserOptions) {
    this.options = normalizeInteractiveOptions(options);
  }

  attach(render: Render) {
    this.assertIdle();
    if (render.engine !== this.engine) throw new Error('Temporal denoiser and render must use the same engine.');
    if (this.attached) throw new Error('A temporal denoiser can attach to only one render at a time.');
    if (render.region) throw new Error('Interactive temporal denoising requires a full-frame render.');
    if (render.denoiser) throw new Error('Interactive temporal denoising requires a render without a spatial denoiser.');
    const detach = render._attachTemporal(['centerDepth', 'centerNormal', 'motion', 'roughness', 'diffuseAlbedo', 'specularAlbedo'],
      {jitter: true, viewportGuides: true});
    this.attached = render;
    this.detachRender = detach;
    return () => {
      if (this.attached !== render) return;
      this.assertIdle();
      this.detach();
    };
  }

  async prepare(render: Render, options: InteractiveTemporalFrameOptions = {}) {
    this.begin(render);
    try {
      await this.ensurePrepared(render, options);
    } catch (error) {
      this.clearHistory();
      this.discardPreparation();
      throw error;
    } finally { this.end(); }
  }

  async denoise(render: Render, options: InteractiveTemporalFrameOptions = {}) {
    this.begin(render);
    try {
      this.invalidateFrame();
      const metadata = render._temporalMetadata;
      if (!metadata.camera || !render.converged) throw new Error('Temporal denoise requires a completed Render.converge() call.');
      const resolution = await this.ensurePrepared(render, options);
      const device = this.engine.device!, model = this.model!, output = this.output!;
      const {cut, next} = invalidateTemporalHistory(this.previous?.frame, {...metadata, jittered: !!metadata.jitter,
        emissions: this.options.historyInvalidation === 'auto' ? this.engine._temporalEmissions : undefined},
        {mode: 'viewport', historyInvalidation: this.options.historyInvalidation, cutOnJitterChange: true});
      if (cut) this.clearHistory();
      const {jitter, correction} = oidnJitter(metadata.jitter ?? [0, 0], this.previous?.jitter);
      const [diffuseAlbedo, specularAlbedo, normal, roughness, depth, motion, params] = this.buffers;
      const pipeline = this.pipeline!, coveredColor = this.coveredColor!;
      await render._captureTemporal(async input => {
        if (!('records' in input)) throw new Error('Missing OIDN 3 guide records.');
        const {width, height, records, color, albedo} = input;
        if (!sameExtent(resolution.input, input)) throw new Error('Temporal render dimensions changed during capture.');
        const flatBackground = !!input.flatBackground;
        await checkedGPU(device, () => {
          const words = new Uint32Array(6);
          words.set([width, height]);
          new Float32Array(words.buffer, 8).set(correction);
          words[4] = Number(flatBackground);
          device.queue.writeBuffer(params, 0, words);
          const bindings = [records.center, records.accumulation, diffuseAlbedo, specularAlbedo, normal, roughness, depth, motion, params];
          const group = device.createBindGroup({layout: pipeline.getBindGroupLayout(0), entries: [
            ...bindings.map((buffer, binding) => ({binding, resource: {buffer}})),
            ...[color, albedo, coveredColor].map((tex, index) => ({binding: bindings.length + index, resource: tex.createView()}))]});
          const encoder = device.createCommandEncoder(), pass = encoder.beginComputePass();
          pass.setPipeline(pipeline); pass.setBindGroup(0, group);
          pass.dispatchWorkgroups(Math.ceil(width / GUIDE_GROUP_SIZE), Math.ceil(height / GUIDE_GROUP_SIZE));
          pass.end(); device.queue.submit([encoder.finish()]);
        });
        this.assertAlive();
        const guide = (data: GPUBuffer, channels: number) => ({data, width, height, channels, format: 'float32' as const});
        await model.denoise({color: flatBackground ? coveredColor : color,
          diffuseAlbedo: guide(diffuseAlbedo, 3), specularAlbedo: guide(specularAlbedo, 3),
          normal: guide(normal, 3), roughness: guide(roughness, 1), depth: guide(depth, 1), motion: guide(motion, 3)}, {jitter, output});
      }, metadata.frameSequence, true);
      this.assertAlive();
      if (this.engine.device !== device || !render._temporalMetadata.camera || render._temporalMetadata.frameSequence !== metadata.frameSequence) {
        throw new Error('Temporal render or device changed during denoising.');
      }
      this.previous = {jitter, frame: next};
      return this.frame = new InteractiveTemporalFrame(render, output, metadata.frameSequence, this.index++, resolution.frame);
    } catch (error) {
      this.clearHistory();
      if (!this.prepared) this.discardPreparation();
      throw error;
    } finally { this.end(); }
  }

  /** Known camera or scene cut. Existing borrowed output remains valid. */
  reset() { this.assertIdle(); this.clearHistory(); }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.invalidateFrame();
    if (!this.busy) this.release();
  }

  private async ensurePrepared(render: Render, options: InteractiveTemporalFrameOptions) {
    await this.engine.init();
    this.assertAlive();
    const device = this.engine.device;
    if (this.engine.backend !== 'webgpu' || !device) throw new Error('Interactive temporal denoising requires WebGPU.');
    if (this.model && this.model.getDevice() !== device) this.releaseModel();
    const resolution = interactiveResolution(render, options.upscale);
    if (this.prepared && sameExtent(this.prepared.input, resolution.input) &&
        sameExtent(this.prepared.output, resolution.output) && sameExtent(this.prepared.frame, resolution.frame)) return resolution;
    this.invalidateFrame();
    if (this.previous) this.clearHistory();
    this.prepared = undefined;
    if (!this.model) await this.loadModel(device);
    this.pipeline ??= await device.createComputePipelineAsync({label: 'MuTracer OIDN 3 guides', layout: 'auto',
      compute: {module: device.createShaderModule({code: interactiveGuides}), entryPoint: 'main'}});
    this.assertAlive();
    const {input, output} = resolution;
    await checkedGPU(device, () => {
      if (!sameExtent(this.coveredColor, input)) {
        this.releaseGuides();
        for (const [name, channels] of VIEWPORT_IMAGES) {
          this.buffers.push(device.createBuffer({label: `OIDN 3 ${name}`, size: input.width * input.height * channels * 4,
            usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC}));
        }
        this.buffers.push(device.createBuffer({size: 24, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST}));
        this.coveredColor = device.createTexture({label: 'OIDN 3 color and coverage', size: input, format: 'rgba32float',
          usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING});
      }
      if (!sameExtent(this.output, output)) {
        this.output?.destroy();
        this.output = device.createTexture({label: 'OIDN 3 reconstruction', size: output, format: 'rgba32float',
          usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC});
      }
    });
    this.assertAlive();
    await this.model!.prepareForImage(input.width, input.height, {upscale: output});
    this.assertAlive();
    this.prepared = resolution;
    return resolution;
  }

  private async loadModel(device: GPUDevice) {
    const source = this.options.model;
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
    if (render.denoiser) throw new Error('Interactive temporal denoising requires a render without a spatial denoiser.');
    this.busy = true;
  }
  private end() { this.busy = false; if (this.disposed) this.release(); }
  private invalidateFrame() { this.frame?._release(); this.frame = undefined; }
  private clearHistory() { this.previous = undefined; this.model?.reset(); }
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
    this.discardPreparation(); this.pipeline = undefined;
    this.model?.dispose(); this.model = undefined;
  }
  private release() { this.detach(); this.releaseModel(); }
  private releaseGuides() {
    this.coveredColor?.destroy(); this.coveredColor = undefined;
    for (const buffer of this.buffers) buffer.destroy();
    this.buffers = [];
  }
}

async function checkedGPU(device: GPUDevice, encode: () => void) {
  device.pushErrorScope('out-of-memory'); device.pushErrorScope('validation');
  try { encode(); }
  finally {
    const errors = await Promise.all([device.popErrorScope(), device.popErrorScope()]);
    const error = errors.find(Boolean);
    if (error) throw new Error(error.message);
  }
}
