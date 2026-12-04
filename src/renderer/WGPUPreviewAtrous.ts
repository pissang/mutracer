import type {TemporalHistoryGPU} from './WGPUTemporalHistory.js';
import type {DirectWindowGPU} from './WGPUTemporalWindow.js';
import type {TemporalRecordCapture} from './accumulationTarget.js';
import {createPreviewAtrousClampWGSL, createPreviewAtrousIterationWGSL, createPreviewAtrousPrepareWGSL, createPreviewAtrousVarianceWGSL,
  packPreviewAtrousParams, previewAtrousCaptureWGSL, PREVIEW_ATROUS_PARAMS_WORDS} from './previewAtrousShader.js';

export interface PreviewAtrousSettings {
  iterations: number;
  strength: number;
  /** Filter the primary-hit specular share separately from the diffuse remainder. */
  specular: boolean;
}

/**
 * Edge-stopping à-trous filter for the interactive temporal window. It reads
 * the window's accumulated radiance, albedo history and luminance moments and
 * writes filtered scene-linear HDR. Nothing it writes feeds back into history.
 */
export class PreviewAtrousGPU {
  private readonly scratch: {illumination: [GPUBuffer, GPUBuffer]; geometry: GPUBuffer; normals: GPUBuffer; albedo: GPUBuffer; lobe?: GPUBuffer};
  private readonly params: GPUBuffer[] = [];
  private prepare!: GPUComputePipeline;
  private clamp!: GPUComputePipeline;
  private variance!: GPUComputePipeline;
  private iteration!: GPUComputePipeline;
  private capturePipeline?: GPUComputePipeline;
  private captured = -1;

  private constructor(private readonly history: TemporalHistoryGPU, private readonly window: DirectWindowGPU,
    private readonly settings: PreviewAtrousSettings) {
    const d = history.device, bytes = history.bytes;
    const create = (label: string, size = bytes) => d.createBuffer({label: 'Preview à-trous ' + label, size, usage: GPUBufferUsage.STORAGE});
    const signals = settings.specular ? 2 : 1;
    this.scratch = {illumination: [create('illumination A', bytes * signals), create('illumination B', bytes * signals)],
      geometry: create('geometry'), normals: create('normals'), albedo: create('albedo'),
      ...(settings.specular ? {lobe: create('specular reflectance')} : {})};
    // One uniform per pass so a single command buffer can carry every step.
    for (let i = 0; i < settings.iterations + 3; i++) {
      this.params.push(d.createBuffer({label: 'Preview à-trous parameters', size: PREVIEW_ATROUS_PARAMS_WORDS * 4,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST}));
    }
  }

  static async create(history: TemporalHistoryGPU, window: DirectWindowGPU, settings: PreviewAtrousSettings) {
    if (!window.albedoHistory || !window.moments || !window.recursiveHistory(0) || settings.specular !== !!window.specular) {
      throw new Error('The preview à-trous filter requires matching interactive albedo, moment and specular history.');
    }
    const filter = new PreviewAtrousGPU(history, window, settings);
    try {
      const d = history.device, split = settings.specular;
      const pipeline = (label: string, code: string) => d.createComputePipelineAsync({label, layout: 'auto',
        compute: {module: d.createShaderModule({label, code}), entryPoint: 'main'}});
      [filter.prepare, filter.clamp, filter.variance, filter.iteration, filter.capturePipeline] = await Promise.all([
        pipeline('Preview à-trous preparation', createPreviewAtrousPrepareWGSL(split)),
        pipeline('Preview à-trous history clamp', createPreviewAtrousClampWGSL(split)),
        pipeline('Preview à-trous variance', createPreviewAtrousVarianceWGSL(split)),
        pipeline('Preview à-trous iteration', createPreviewAtrousIterationWGSL(split)),
        split ? pipeline('Preview à-trous specular capture', previewAtrousCaptureWGSL) : undefined,
      ]);
      return filter;
    } catch (error) { filter.dispose(); throw error; }
  }

  private group(pipeline: GPUComputePipeline, resources: (GPUBuffer | GPUBufferBinding | GPUTexture)[]) {
    return this.history.device.createBindGroup({layout: pipeline.getBindGroupLayout(0), entries: resources.map((resource, binding) => ({binding,
      resource: resource instanceof GPUBuffer ? {buffer: resource} : resource instanceof GPUTexture ? resource.createView({dimension: '2d-array'}) : resource}))});
  }

  /** One bank of a window buffer, bound by offset. */
  private bank(source: {buffer: GPUBuffer; bankBytes: number}, bank: number): GPUBufferBinding {
    return {buffer: source.buffer, offset: bank * source.bankBytes, size: source.bankBytes};
  }

  private dispatch(encoder: GPUCommandEncoder, pipeline: GPUComputePipeline, group: GPUBindGroup) {
    const pass = encoder.beginComputePass({label: 'Preview à-trous'});
    pass.setPipeline(pipeline); pass.setBindGroup(0, group);
    pass.dispatchWorkgroups(Math.ceil(this.history.width / 8), Math.ceil(this.history.height / 8)); pass.end();
  }

  /**
   * Normalizes the frame's specular radiance, reflectance and reflection hit
   * distance while the capture inputs are borrowed. Submits before returning.
   */
  captureSpecular(frame: number, input: TemporalRecordCapture) {
    if (!this.settings.specular) return;
    if (!input.specular) throw new Error('The specular preview filter requires captured reflected radiance.');
    const h = this.history, d = h.device;
    d.queue.writeBuffer(this.params[0], 0, packPreviewAtrousParams({width: h.width, height: h.height, slot: h.slot(frame), bank: 0,
      step: input.specular.samples, last: 0, maxStep: 0, strength: 0}));
    const encoder = d.createCommandEncoder({label: 'Preview à-trous specular capture'});
    // The color texture is a single-layer 2D view.
    const group = d.createBindGroup({layout: this.capturePipeline!.getBindGroupLayout(0), entries: [
      {binding: 0, resource: {buffer: this.params[0]}}, {binding: 1, resource: {buffer: input.records.center}},
      {binding: 2, resource: {buffer: input.records.accumulation}}, {binding: 3, resource: {buffer: input.specular.radiance}},
      {binding: 4, resource: {buffer: input.specular.albedo}}, {binding: 5, resource: input.color.createView()},
      {binding: 6, resource: this.bank(this.window.specular!, 2)}, {binding: 7, resource: {buffer: this.scratch.lobe!}},
    ]});
    this.dispatch(encoder, this.capturePipeline!, group);
    d.queue.submit([encoder.finish()]);
    this.captured = frame;
  }

  /** Filters frame `current` of the window into `output`, which receives RGBA float32 HDR. */
  filter(current: number, accumulated: GPUBuffer, output: GPUBuffer) {
    const h = this.history, d = h.device, w = this.window;
    const {iterations, strength, specular} = this.settings;
    if (specular && this.captured !== current) throw new Error('The specular preview filter is missing this frame\'s capture.');
    const bank = current % 2, slot = h.slot(current);
    const maxStep = 1 << (iterations - 1);
    const write = (index: number, step: number, last: boolean) => d.queue.writeBuffer(this.params[index], 0,
      packPreviewAtrousParams({width: h.width, height: h.height, slot, bank, step, last: Number(last), maxStep, strength}));
    const {illumination, geometry, normals, albedo, lobe} = this.scratch;
    const moments = this.bank(w.moments!, bank);
    const encoder = d.createCommandEncoder({label: 'Preview à-trous filter'});
    write(1, 0, false);
    this.dispatch(encoder, this.prepare, this.group(this.prepare, [this.params[1], accumulated, w.albedoHistory!, h.surface, h.motion,
      h.material, h.meta, illumination[0], geometry, normals, albedo, moments, ...(specular ? [this.bank(w.specular!, bank), lobe!] : [])]));
    // The clamp only needs the size, so it shares the preparation parameters.
    this.dispatch(encoder, this.clamp, this.group(this.clamp, [this.params[1], illumination[0], moments, geometry, normals, albedo,
      w.recursiveHistory(current)!, ...(specular ? [this.bank(w.specular!, bank), lobe!] : [])]));
    write(2, 0, false);
    this.dispatch(encoder, this.variance, this.group(this.variance, [this.params[2], illumination[0], illumination[1], geometry, normals, albedo, moments,
      ...(specular ? [lobe!] : [])]));
    let source = 1;
    for (let i = 0; i < iterations; i++) {
      const last = i === iterations - 1;
      write(i + 3, 1 << i, last);
      this.dispatch(encoder, this.iteration, this.group(this.iteration, [this.params[i + 3], illumination[source], illumination[1 - source],
        geometry, normals, albedo, accumulated, output, ...(specular ? [lobe!] : [])]));
      source = 1 - source;
    }
    d.queue.submit([encoder.finish()]);
  }

  dispose() {
    this.scratch.illumination.forEach(buffer => buffer.destroy());
    this.scratch.geometry.destroy(); this.scratch.normals.destroy(); this.scratch.albedo.destroy(); this.scratch.lobe?.destroy();
    this.params.forEach(buffer => buffer.destroy());
  }
}
