import type {PreviewJitter} from './previewJitter.js';
import {createCaptureReflectionsWGSL} from './temporalReflectionShader.js';
import {reflectionEndpointShrinkSamples, reflectionEndpointSlotBytes} from './temporalReflectionLayout.js';
import type {TemporalCaptureInput, TemporalRecordCapture} from './accumulationTarget.js';
import {captureAovGuidesWGSL, captureAovRecordsWGSL, captureWGSL} from './temporalCaptureShader.js';
import {TemporalRevisionTable} from './temporalRevisionTable.js';
import {guideSnapshot, idSnapshot, temporalGuideFormat, temporalMaterialBytes, temporalMotionFormat, temporalMaterialFormat, temporalOverflowBuckets, temporalOverflowEntryBytes} from './temporalKernels.js';

interface CaptureMetadata {
  jitter?: PreviewJitter;
  viewProjection: ArrayLike<number>;
  projection: ArrayLike<number>;
  apertureRadius: number;
  focusDistance: number;
}

const readOnlyBuffer = {buffer: {type: 'read-only-storage'}} as const;
const captureUniform = {buffer: {type: 'uniform'}} as const;
const sampledTexture = {texture: {sampleType: 'unfilterable-float'}} as const;
const writeArrayTexture = (format: GPUTextureFormat) => ({storageTexture: {format, viewDimension: '2d-array'}} as const);

export class TemporalHistoryGPU {
  readonly bytes: number;
  readonly frames = new Map<number, number>();
  private readonly jitters = new Map<number, PreviewJitter>();
  private readonly resources = new Map<GPUBuffer | GPUTexture, number>();
  private readonly guideFrames = new Map<number, number>();
  private revisions!: TemporalRevisionTable;
  private capturePipeline!: GPUComputePipeline;
  private guidePipeline!: GPUComputePipeline;
  private idPipeline!: GPUComputePipeline;
  private reflectionPipeline?: GPUComputePipeline;
  reflections?: {radiance: GPUTexture; endpoint: GPUTexture; eligibility?: GPUBuffer};
  private eligibleReflectionPipeline?: GPUComputePipeline;
  private readonly eligibilitySlots = new Set<number>();
  private params!: GPUBuffer;
  surface!: GPUTexture;
  motion!: GPUTexture;
  material!: GPUTexture;
  id!: GPUTexture;
  raw!: GPUTexture;
  guides!: GPUTexture;
  meta!: GPUBuffer;
  overflow!: GPUBuffer;
  private customGuides?: {albedo: GPUBuffer; normal: GPUBuffer}[];
  private customCoverage?: GPUComputePipeline;

  static async create(device: GPUDevice, width: number, height: number, capacity: number,
    guideCapacity: number, custom: boolean, reflections = false, offAxis = false, endpointEligibility = false, useAovRecords = false) {
    const history = new TemporalHistoryGPU(device, width, height, capacity, guideCapacity, offAxis);
    try { await history.init(custom, reflections, endpointEligibility, useAovRecords); return history; }
    catch (error) { history.dispose(); throw error; }
  }

  private constructor(readonly device: GPUDevice, readonly width: number, readonly height: number,
    readonly capacity: number, readonly guideCapacity: number, private readonly offAxis: boolean) {
    this.bytes = width * height * 16;
  }

  private texture(label: string, layers: number, format: GPUTextureFormat = 'rgba16float') {
    const texture = this.device.createTexture({label, size: [this.width, this.height, layers], format,
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC});
    const bytesPerPixel = format === temporalMaterialFormat ? temporalMaterialBytes : format === 'rgba16float' || format === 'rg32uint' ? 8 : 16;
    this.resources.set(texture, this.width * this.height * layers * bytesPerPixel);
    return texture;
  }

  private buffer(label: string, size: number,
    usage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC) {
    const buffer = this.device.createBuffer({label, size, usage});
    this.resources.set(buffer, size);
    return buffer;
  }

  private createPipeline(label: string, code: string, bindings?: Omit<GPUBindGroupLayoutEntry, 'binding' | 'visibility'>[]) {
    const module = this.device.createShaderModule({label, code});
    const layout = bindings ? this.device.createPipelineLayout({bindGroupLayouts: [
      this.device.createBindGroupLayout({entries: bindings.map((entry, binding) => ({
        ...entry, binding, visibility: GPUShaderStage.COMPUTE,
      }))}),
    ]}) : 'auto';
    return this.device.createComputePipelineAsync({label, layout, compute: {module, entryPoint: 'main'}});
  }

  private async init(custom: boolean, reflections: boolean, endpointEligibility: boolean, useAovRecords: boolean) {
    const d = this.device;
    this.surface = this.texture('Temporal surface history', this.capacity);
    this.motion = this.texture('Temporal motion and surface flags', this.capacity, temporalMotionFormat);
    this.material = this.texture('Temporal surface materials', this.capacity, temporalMaterialFormat);
    this.id = this.texture('Temporal IDs and material revisions', this.capacity, 'rgba32uint');
    this.raw = this.texture('Temporal HDR history', this.capacity);
    this.guides = this.texture('Temporal spatial guides', this.guideCapacity, temporalGuideFormat);
    this.meta = this.buffer('Temporal cameras', this.capacity * 80);
    this.overflow = this.buffer('Temporal HDR overflow', this.capacity * temporalOverflowBuckets * temporalOverflowEntryBytes);
    this.params = this.buffer('Temporal capture parameters', 32, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
    this.revisions = new TemporalRevisionTable(d, 'Temporal material revision table');
    if (custom) {
      this.customCoverage = await this.createPipeline('Temporal custom coverage', /* wgsl */ `
        @group(0) @binding(0) var<uniform> size: vec2u;
        @group(0) @binding(1) var<storage,read> original: array<vec4f>;
        @group(0) @binding(2) var<storage,read_write> filtered: array<vec4f>;
        @compute @workgroup_size(8,8) fn main(@builtin(global_invocation_id) g: vec3u) {
          if (any(g.xy >= size)) { return; }
          let i = g.y * size.x + g.x;
          filtered[i].a = original[i].a;
        }`);
      this.customGuides = Array.from({length: this.guideCapacity}, () => ({
        albedo: this.buffer('Temporal custom albedo guide', this.bytes),
        normal: this.buffer('Temporal custom normal guide', this.bytes),
      }));
    }
    if (useAovRecords) {
      [this.capturePipeline, this.guidePipeline] = await Promise.all([
        this.createPipeline('Temporal AOV record capture', captureAovRecordsWGSL, [
          captureUniform, readOnlyBuffer, readOnlyBuffer, sampledTexture, sampledTexture,
          writeArrayTexture('rgba16float'), writeArrayTexture('rgba16float'), writeArrayTexture(temporalMotionFormat),
          {buffer: {type: 'storage'}}, writeArrayTexture(temporalMaterialFormat),
        ]),
        this.createPipeline('Temporal AOV identity and guide capture', captureAovGuidesWGSL, [
          captureUniform, readOnlyBuffer, readOnlyBuffer, sampledTexture, sampledTexture,
          writeArrayTexture('rgba32uint'), writeArrayTexture(temporalGuideFormat),
        ]),
      ]);
    } else {
      this.capturePipeline = await this.createPipeline('Temporal history capture', captureWGSL);
      this.guidePipeline = await this.createPipeline('Temporal guide capture', guideSnapshot);
      this.idPipeline = await this.createPipeline('Temporal ID capture', idSnapshot);
    }
    if (reflections) {
      this.reflections = {
        radiance: this.texture('Temporal reflected radiance', this.capacity),
        endpoint: this.texture('Temporal reflection endpoints and motion', this.capacity, 'rgba32uint')
      };
      this.reflectionPipeline = await this.createPipeline('Temporal reflection capture',
        createCaptureReflectionsWGSL(false, this.offAxis, false, true));
      if (endpointEligibility) await this.enableEndpointEligibility();
    }
  }

  get endpointEligibilityBytes() { return reflectionEndpointSlotBytes(this.width * this.height) * this.capacity; }

  async enableEndpointEligibility() {
    const reflections = this.reflections;
    if (!reflections || reflections.eligibility) return;
    const pipeline = await this.createPipeline('Temporal reflection capture with endpoint eligibility',
      createCaptureReflectionsWGSL(false, this.offAxis, true));
    const device = this.device;
    device.pushErrorScope('out-of-memory');
    const label = 'Temporal reflection endpoint eligibility';
    const usage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC;
    let eligibility: GPUBuffer | undefined;
    try {
      eligibility = device.createBuffer({label, size: this.endpointEligibilityBytes, usage});
    } finally {
      const error = await device.popErrorScope();
      if (error) { eligibility?.destroy(); throw error; }
    }
    if (!eligibility) return;
    this.resources.set(eligibility, this.endpointEligibilityBytes);
    reflections.eligibility = eligibility;
    this.eligibleReflectionPipeline = pipeline;
  }

  hasEndpointEligibility(frame: number) { return this.eligibilitySlots.has(this.slot(frame)); }

  slot(frame: number) { return frame % this.capacity; }
  guideSlot(frame: number) { return frame % this.guideCapacity; }
  jitter(frame: number): PreviewJitter | undefined { return this.jitters.get(this.slot(frame)); }

  /** The jitter contribution to backward motion, in top-left raster coordinates. */
  jitterMotion(current: number, source: number): PreviewJitter {
    const from = this.jitter(current), to = this.jitter(source);
    return from && to ? [from[0] - to[0], to[1] - from[1]] : [0, 0];
  }

  captureAovRecords(frame: number, meta: CaptureMetadata, input: TemporalRecordCapture,
    revisionEntries: readonly (readonly [number, number])[]) {
    const {queue} = this.device;
    const slot = this.slot(frame), guideSlot = this.guideSlot(frame);
    const {center, accumulation, samples} = input.records;
    const revisionTable = this.revisions.write(revisionEntries);
    queue.writeBuffer(this.params, 0, new Uint32Array([this.width, this.height, slot, samples, guideSlot, revisionEntries.length]));
    const encoder = this.device.createCommandEncoder({label: 'Temporal AOV capture'});
    const overflowBytes = temporalOverflowBuckets * temporalOverflowEntryBytes;
    encoder.clearBuffer(this.overflow, slot * overflowBytes, overflowBytes);
    const albedo = input.albedo.createView();
    const arrayView = (texture: GPUTexture) => texture.createView({dimension: '2d-array'});
    this.encode(encoder, this.capturePipeline,
      [center, accumulation, albedo, input.color.createView(), arrayView(this.surface), arrayView(this.raw),
        arrayView(this.motion), this.overflow, arrayView(this.material)]);
    this.encode(encoder, this.guidePipeline, [
      center, revisionTable, albedo, input.normal.createView(), arrayView(this.id), arrayView(this.guides),
    ]);
    queue.submit([encoder.finish()]);
    this.writeCamera(meta, slot);
    if (meta.jitter) this.jitters.set(slot, meta.jitter);
    else this.jitters.delete(slot);
    this.frames.set(slot, frame);
    this.guideFrames.set(guideSlot, frame);
  }

  async capture(frame: number, meta: CaptureMetadata, buffers: Record<string, GPUBuffer>,
    revisionEntries: readonly (readonly [number, number])[] = [], reflection?: TemporalCaptureInput['reflection'], centerRecords?: GPUBuffer) {
    const d = this.device;
    if (this.reflections && !reflection) throw new Error('Temporal capture is missing reflection inputs.');
    const slot = this.slot(frame), guideSlot = this.guideSlot(frame);
    const eligibility = (reflection?.samples ?? 0) > reflectionEndpointShrinkSamples ? this.reflections?.eligibility : undefined;
    const encoder = d.createCommandEncoder({label: 'Clear temporal overflow and copy custom guides'});
    const overflowBytes = temporalOverflowBuckets * temporalOverflowEntryBytes;
    encoder.clearBuffer(this.overflow, slot * overflowBytes, overflowBytes);
    if (eligibility) {
      const stride = reflectionEndpointSlotBytes(this.width * this.height);
      encoder.clearBuffer(eligibility, slot * stride, stride);
    }
    const custom = this.customGuides?.[guideSlot];
    if (custom) {
      encoder.copyBufferToBuffer(buffers.albedo, 0, custom.albedo, 0, this.bytes);
      encoder.copyBufferToBuffer(buffers.normal, 0, custom.normal, 0, this.bytes);
    }
    d.queue.submit([encoder.finish()]);

    this.dispatch(this.capturePipeline, [slot, Number(!!centerRecords), Number(!!reflection)],
      [centerRecords ?? buffers.centerDepth, buffers.centerNormal, buffers.roughness, buffers.albedo, buffers.color,
        buffers.motion, this.surface, this.raw, this.motion, this.overflow, this.material]);
    this.writeCamera(meta, slot, eligibility ? reflection!.samples : 0);
    if (this.reflections && reflection) {
      this.dispatch(eligibility ? this.eligibleReflectionPipeline! : this.reflectionPipeline!, [slot, reflection.samples],
        [reflection.radiance, reflection.albedo, reflection.records, buffers.color,
          this.reflections.radiance, this.reflections.endpoint, this.meta, ...(eligibility ? [eligibility] : [])]);
    }
    const revisionTable = this.revisions.write(revisionEntries);
    this.dispatch(this.idPipeline, [slot, 0, 0, 0, 0, revisionEntries.length], [buffers.id, revisionTable, this.id, buffers.motion]);
    this.dispatch(this.guidePipeline, [guideSlot, 0, 0, 0], [buffers.albedo, buffers.normal, this.guides]);
    if (eligibility) this.eligibilitySlots.add(slot);
    else this.eligibilitySlots.delete(slot);
    this.frames.set(slot, frame);
    this.guideFrames.set(guideSlot, frame);
  }

  getCustomGuides(frame: number) {
    const slot = this.guideSlot(frame);
    if (!this.customGuides || this.guideFrames.get(slot) !== frame) throw new Error('Missing custom guides for frame ' + frame);
    return this.customGuides[slot];
  }

  restoreCustomCoverage(original: GPUBuffer, filtered: GPUBuffer) {
    this.dispatch(this.customCoverage!, [], [original, filtered]);
  }

  private dispatch(pipeline: GPUComputePipeline, params: number[], resources: (GPUBuffer | GPUTexture)[]) {
    const d = this.device;
    d.queue.writeBuffer(this.params, 0, new Uint32Array([this.width, this.height, ...params]));
    const encoder = d.createCommandEncoder();
    this.encode(encoder, pipeline, resources.map(value =>
      value instanceof GPUBuffer ? value : value.createView({dimension: '2d-array'})));
    d.queue.submit([encoder.finish()]);
  }

  private encode(encoder: GPUCommandEncoder, pipeline: GPUComputePipeline, resources: (GPUBuffer | GPUTextureView)[]) {
    const d = this.device;
    const group = d.createBindGroup({layout: pipeline.getBindGroupLayout(0), entries: [this.params, ...resources]
      .map((value, binding) => ({binding, resource: value instanceof GPUBuffer ? {buffer: value} : value}))});
    const pass = encoder.beginComputePass({label: pipeline.label});
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, group);
    pass.dispatchWorkgroups(Math.ceil(this.width / 8), Math.ceil(this.height / 8));
    pass.end();
  }

  private writeCamera(meta: CaptureMetadata, slot: number, reflectionSamples = 0) {
    this.device.queue.writeBuffer(this.meta, slot * 80, new Float32Array([
      ...Array.from(meta.viewProjection), this.height * meta.projection[5] * 0.5,
      meta.apertureRadius, meta.focusDistance, reflectionSamples,
    ]));
  }

  memory() {
    return {total: [...this.resources.values()].reduce((sum, bytes) => sum + bytes, 0) + this.revisions.buffer.size};
  }

  dispose() {
    this.revisions?.dispose();
    for (const resource of this.resources.keys()) resource.destroy();
    this.resources.clear();
  }
}
