import {captureReflectionsWGSL, createCaptureReflectionsWGSL} from './temporalReflectionShader.js';
import type {TemporalCaptureInput} from './accumulationTarget.js';
import {captureWGSL} from './temporalCaptureShader.js';
import {TemporalRevisionTable} from './temporalRevisionTable.js';
import {idSnapshot, snapshot, temporalMaterialBytes, temporalMaterialFormat, temporalOverflowBuckets, temporalOverflowEntryBytes} from './temporalKernels.js';

interface CaptureMetadata {
  viewProjection: ArrayLike<number>;
  projection: ArrayLike<number>;
  apertureRadius: number;
  focusDistance: number;
}

export class TemporalHistoryGPU {
  readonly bytes: number;
  readonly frames = new Map<number, number>();
  private readonly resources = new Map<GPUBuffer | GPUTexture, number>();
  private readonly guideFrames = new Map<number, number>();
  private revisions!: TemporalRevisionTable;
  private capturePipeline!: GPUComputePipeline;
  private guidePipeline!: GPUComputePipeline;
  private idPipeline!: GPUComputePipeline;
  private reflectionPipeline?: GPUComputePipeline;
  reflections?: {radiance: GPUTexture; endpoint: GPUTexture};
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

  static async create(device: GPUDevice, width: number, height: number, capacity: number,
    guideCapacity: number, custom: boolean, reflections = false, offAxis = false) {
    const history = new TemporalHistoryGPU(device, width, height, capacity, guideCapacity);
    try { await history.init(custom, reflections, offAxis); return history; }
    catch (error) { history.dispose(); throw error; }
  }

  private constructor(readonly device: GPUDevice, readonly width: number, readonly height: number,
    readonly capacity: number, readonly guideCapacity: number) {
    this.bytes = width * height * 16;
  }

  private texture(label: string, layers: number, format: GPUTextureFormat = 'rgba16float') {
    const texture = this.device.createTexture({label, size: [this.width, this.height, layers], format,
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC});
    const bytesPerPixel = format === temporalMaterialFormat ? temporalMaterialBytes : format === 'rgba16float' ? 8 : 16;
    this.resources.set(texture, this.width * this.height * layers * bytesPerPixel);
    return texture;
  }

  private buffer(label: string, size: number,
    usage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC) {
    const buffer = this.device.createBuffer({label, size, usage});
    this.resources.set(buffer, size);
    return buffer;
  }

  private async init(custom: boolean, reflections: boolean, offAxis: boolean) {
    const d = this.device;
    this.surface = this.texture('Temporal surface history', this.capacity * 2);
    this.motion = this.texture('Temporal motion and surface flags', this.capacity, 'rgba32float');
    this.material = this.texture('Temporal surface materials', this.capacity, temporalMaterialFormat);
    this.id = this.texture('Temporal IDs and material revisions', this.capacity, 'rgba32uint');
    this.raw = this.texture('Temporal HDR history', this.capacity);
    this.guides = this.texture('Temporal spatial guides', this.guideCapacity * 2);
    this.meta = this.buffer('Temporal cameras', this.capacity * 80);
    this.overflow = this.buffer('Temporal HDR overflow', this.capacity * temporalOverflowBuckets * temporalOverflowEntryBytes);
    this.params = this.buffer('Temporal capture parameters', 32, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
    this.revisions = new TemporalRevisionTable(d, 'Temporal material revision table');
    if (custom) {
      this.customGuides = Array.from({length: this.guideCapacity}, () => ({
        albedo: this.buffer('Temporal custom albedo guide', this.bytes),
        normal: this.buffer('Temporal custom normal guide', this.bytes),
      }));
    }
    const createPipeline = async (label: string, code: string) => {
      const module = d.createShaderModule({label, code});
      return d.createComputePipelineAsync({label, layout: 'auto', compute: {module, entryPoint: 'main'}});
    };
    this.capturePipeline = await createPipeline('Temporal history capture', captureWGSL);
    this.guidePipeline = await createPipeline('Temporal guide capture', snapshot);
    this.idPipeline = await createPipeline('Temporal ID capture', idSnapshot);
    if (reflections) {
      this.reflections = {
        radiance: this.texture('Temporal reflected radiance', this.capacity),
        endpoint: this.texture('Temporal reflection endpoints and motion', this.capacity, 'rgba32uint')
      };
      this.reflectionPipeline = await createPipeline('Temporal reflection capture',
        offAxis ? createCaptureReflectionsWGSL(false, true) : captureReflectionsWGSL);
    }
  }

  slot(frame: number) { return frame % this.capacity; }
  guideSlot(frame: number) { return frame % this.guideCapacity; }

  async capture(frame: number, meta: CaptureMetadata, buffers: Record<string, GPUBuffer>,
    revisionEntries: readonly (readonly [number, number])[] = [], reflection?: TemporalCaptureInput['reflection'], centerRecords?: GPUBuffer) {
    const d = this.device;
    if (this.reflections && !reflection) throw new Error('Temporal capture is missing reflection inputs.');
    const slot = this.slot(frame), guideSlot = this.guideSlot(frame);
    const encoder = d.createCommandEncoder({label: 'Clear temporal overflow and copy custom guides'});
    const overflowBytes = temporalOverflowBuckets * temporalOverflowEntryBytes;
    encoder.clearBuffer(this.overflow, slot * overflowBytes, overflowBytes);
    const custom = this.customGuides?.[guideSlot];
    if (custom) {
      encoder.copyBufferToBuffer(buffers.albedo, 0, custom.albedo, 0, this.bytes);
      encoder.copyBufferToBuffer(buffers.normal, 0, custom.normal, 0, this.bytes);
    }
    d.queue.submit([encoder.finish()]);

    this.dispatch(this.capturePipeline, [slot, Number(!!centerRecords)],
      [centerRecords ?? buffers.centerDepth, buffers.centerNormal, buffers.roughness, buffers.albedo, buffers.color,
        buffers.motion, this.surface, this.raw, this.motion, this.overflow, this.material]);
    d.queue.writeBuffer(this.meta, slot * 80, new Float32Array([
      ...Array.from(meta.viewProjection), this.height * meta.projection[5] * 0.5, meta.apertureRadius, meta.focusDistance, 0,
    ]));
    if (this.reflections && reflection) {
      this.dispatch(this.reflectionPipeline!, [slot, reflection.samples],
        [reflection.radiance, reflection.albedo, reflection.records, buffers.color,
          this.reflections.radiance, this.reflections.endpoint, this.meta]);
    }
    const revisionTable = await this.revisions.write(revisionEntries);
    this.dispatch(this.idPipeline, [slot, 0, 0, 0, 0, revisionEntries.length], [buffers.id, revisionTable, this.id]);
    this.dispatch(this.guidePipeline, [guideSlot * 2, 0, 0, 0], [buffers.albedo, this.guides]);
    this.dispatch(this.guidePipeline, [guideSlot * 2 + 1, 0, 0, 0], [buffers.normal, this.guides]);
    this.frames.set(slot, frame);
    this.guideFrames.set(guideSlot, frame);
  }

  getCustomGuides(frame: number) {
    const slot = this.guideSlot(frame);
    if (!this.customGuides || this.guideFrames.get(slot) !== frame) throw new Error('Missing custom guides for frame ' + frame);
    return this.customGuides[slot];
  }

  private dispatch(pipeline: GPUComputePipeline, params: number[], resources: (GPUBuffer | GPUTexture)[]) {
    const d = this.device;
    d.queue.writeBuffer(this.params, 0, new Uint32Array([this.width, this.height, ...params]));
    const group = d.createBindGroup({layout: pipeline.getBindGroupLayout(0), entries: [this.params, ...resources]
      .map((value, binding) => ({binding, resource: value instanceof GPUBuffer ? {buffer: value} : value.createView({dimension: '2d-array'})}))});
    const encoder = d.createCommandEncoder();
    const pass = encoder.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, group);
    pass.dispatchWorkgroups(Math.ceil(this.width / 8), Math.ceil(this.height / 8));
    pass.end();
    d.queue.submit([encoder.finish()]);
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
