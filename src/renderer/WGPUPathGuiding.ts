import type Engine from '../Engine.js';
import {
  GUIDE_FIELD_BYTES, GUIDE_FIELD_STRIDE, GUIDE_DEFAULT_CAPACITY, GUIDE_SAMPLE_HEADER_BYTES, GUIDE_TRACE_RECORD_LIMIT,
  guidePoolCapacity, guideSampleHeader, packGuideField, type GuideFieldSnapshot
} from './pathGuiding/layout.js';
import {
  DEFAULT_GUIDE_SURFACE_SAMPLING, DEFAULT_GUIDE_TRAINING_SAMPLES, DEFAULT_GUIDE_TRAINING_UPDATE_INTERVAL
} from './pathGuiding/options.js';
import type {GuideShaderOptions} from './pathGuiding/config.js';
import {GuideRetention} from './pathGuiding/Retention.js';
import {GUIDE_DISPATCH_WIDTH} from './pathGuiding/spatial.wgsl.js';
import {GuideTrainer, guideSampleBufferBytes, type GuideTrainerOptions} from './pathGuiding/Trainer.js';

export interface PathGuidingOptions extends Omit<GuideTrainerOptions, 'volume'>, Partial<GuideShaderOptions> {
  fixedField?: GuideFieldSnapshot;
  probability?: number;
  trainingSamples?: number;
  trainingUpdateInterval?: number;
  trainingBatchSamples?: number;
  /** Evidence capture is encoded before the input batch is released. */
  captureBatch?: (encoder: GPUCommandEncoder, buffer: GPUBuffer, offset: number, bytes: number) => void;
}

export const internalPathGuiding = new WeakMap<Engine, PathGuidingOptions>();

export class WGPUPathGuiding {
  readonly probability: number;
  readonly recording: boolean;
  readonly shader: GuideShaderOptions;
  readonly ready: Promise<void>;
  private readonly buffers: GPUBuffer[];
  private readonly trainer?: GuideTrainer;
  private readonly groups: GPUBindGroup[] = [];
  private readonly volumeTrainer?: GuideTrainer;
  private readonly volumeGroups: GPUBindGroup[] = [];
  private readonly fieldBytes: number;
  private readonly sampleBytes: number;
  private readonly retention?: GuideRetention;
  private readonly retentionGroups: GPUBindGroup[] = [];
  private readonly trainingSamples: number;
  private readonly updateInterval: number;
  private readonly firstInterval: number;
  private trainedSamples = 0;
  private front = 0;
  private samplesUntilFit: number;
  private interval: number;
  private reset = false;
  private encodedFit = false;
  private encodedReset = false;
  private encodedCompleteSample = false;
  private available = false;

  static create(device: GPUDevice, options: PathGuidingOptions) {
    const capacity = options.capacity ?? GUIDE_DEFAULT_CAPACITY;
    const volume = options.volume !== false;
    const uniformOverflow = options.uniformOverflow ?? true;
    const sampleBytes = options.fixedField ? 0 : guideSampleBufferBytes(capacity, uniformOverflow, volume);
    const fieldBytes = sampleBytes ? GUIDE_FIELD_STRIDE * (options.volume === false ? 1 : 2) : GUIDE_FIELD_BYTES;
    const bindingBytes = fieldBytes + sampleBytes;
    if (device.limits.maxStorageBuffersPerShaderStage < 10 ||
        device.limits.maxStorageBufferBindingSize < bindingBytes ||
        device.limits.maxBufferSize < bindingBytes ||
        (sampleBytes && (device.limits.maxComputeWorkgroupStorageSize < 16384 ||
          device.limits.maxComputeWorkgroupSizeX < 256 ||
          device.limits.maxComputeInvocationsPerWorkgroup < 256 ||
          device.limits.maxComputeWorkgroupsPerDimension < GUIDE_DISPATCH_WIDTH))) return undefined;
    return new WGPUPathGuiding(device, options, sampleBytes, fieldBytes);
  }

  private constructor(device: GPUDevice, private readonly options: PathGuidingOptions,
    sampleBytes: number, fieldBytes: number) {
    this.probability = options.probability ?? 0.5;
    if (!(this.probability >= 0 && this.probability < 1)) {
      throw new RangeError('Path guiding probability must be in [0, 1).');
    }
    this.recording = !options.fixedField;
    this.trainingSamples = options.trainingSamples ?? DEFAULT_GUIDE_TRAINING_SAMPLES;
    this.updateInterval = options.trainingUpdateInterval ?? DEFAULT_GUIDE_TRAINING_UPDATE_INTERVAL;
    const firstBatch = this.updateInterval || 1;
    this.firstInterval = this.trainingSamples > 0 ? Math.min(firstBatch, this.trainingSamples) : firstBatch;
    this.interval = this.samplesUntilFit = this.firstInterval;
    this.shader = {
      surfaceSampling: options.surfaceSampling ?? DEFAULT_GUIDE_SURFACE_SAMPLING,
      glossy: options.glossy ?? this.recording,
      roughnessThreshold: options.roughnessThreshold ?? 0.05,
      volume: this.recording && options.volume !== false,
      guidedRR: options.guidedRR ?? false,
      incomingRadianceRIS: options.incomingRadianceRIS ?? false,
      adaptiveAlpha: options.adaptiveAlpha ?? false,
      firstBounceOnly: options.firstBounceOnly ?? false,
      cosineProduct: options.cosineProduct ?? true,
      minSurfaceComponentWeight: options.minSurfaceComponentWeight ?? 0,
      minGuideSamplesPerLeaf: options.minGuideSamplesPerLeaf ?? 0,
      minGuideIterations: options.minGuideIterations ?? 0,
      uniformOverflow: this.recording && (options.uniformOverflow ?? true)
    };
    this.fieldBytes = fieldBytes;
    this.sampleBytes = sampleBytes;
    this.buffers = Array.from({length: this.recording ? 2 : 1}, (_, index) => device.createBuffer({
      label: 'OpenPGL field ' + index, size: fieldBytes + sampleBytes,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST
    }));
    if (options.fixedField) {
      device.queue.writeBuffer(this.buffer, 0, packGuideField(options.fixedField));
      this.ready = Promise.resolve();
      return;
    }
    for (const buffer of this.buffers) {
      device.queue.writeBuffer(buffer, fieldBytes + guideSampleHeader.offsets.recording, new Uint32Array([1]));
    }
    const capacity = options.capacity ?? GUIDE_DEFAULT_CAPACITY;
    if (this.shader.uniformOverflow) {
      this.retention = new GuideRetention(device, capacity, this.shader.volume);
      this.retentionGroups = this.buffers.map(buffer =>
        this.retention!.bind({buffer, offset: fieldBytes, size: sampleBytes}));
    }
    const settings = {...options,
      capacity: this.retention ? guidePoolCapacity(capacity, this.shader.volume) : capacity};
    const trainer = this.trainer = new GuideTrainer(device, {...settings, volume: false});
    const bindings = (target: GuideTrainer, offset: number) => this.buffers.map((input, index) => target.bind({
      field: {buffer: this.buffers[1 - index], offset},
      samples: {buffer: input, offset: fieldBytes, size: this.sampleBytes}
    }));
    this.groups = bindings(trainer, 0);
    if (this.shader.volume) {
      this.volumeTrainer = new GuideTrainer(device, {...settings, volume: true});
      this.volumeGroups = bindings(this.volumeTrainer, GUIDE_FIELD_STRIDE);
    }
    this.ready = Promise.all([trainer.ready, this.volumeTrainer?.ready, this.retention?.ready]).then(() => { this.available = true; });
    void this.ready.catch(() => {});
  }

  get buffer() { return this.buffers[this.front]; }

  get hasTrainingLimit() { return this.recording && this.trainingSamples > 0; }

  get isTraining() {
    return this.recording && (this.reset || !this.hasTrainingLimit || this.trainedSamples < this.trainingSamples);
  }

  get bytes() {
    return this.buffers.reduce((sum, buffer) => sum + buffer.size, 0) +
      (this.trainer?.bytes ?? 0) + (this.volumeTrainer?.bytes ?? 0) + (this.retention?.bytes ?? 0);
  }

  invalidate() {
    if (this.recording) this.reset = true;
  }

  beginTrace(encoder: GPUCommandEncoder) {
    this.encodedFit = false;
    this.encodedCompleteSample = false;
    this.encodedReset = this.reset;
    if (this.retention && this.isTraining) {
      encoder.clearBuffer(this.buffer, this.fieldBytes + guideSampleHeader.offsets.traceChunk, 4);
    }
    if (!this.encodedReset) return;
    for (const buffer of this.buffers) {
      encoder.clearBuffer(buffer, 0, this.fieldBytes);
      this.clearSamples(encoder, buffer);
    }
  }

  groupsPerChunk(workgroupSize: number, events: number, alphaBranches: boolean) {
    if (!this.retention || !this.isTraining) return 0;
    return Math.floor(GUIDE_TRACE_RECORD_LIMIT / (workgroupSize ** 2 * Math.max(events, 1) * (alphaBranches ? 2 : 1)));
  }

  retainSamples(pass: GPUComputePassEncoder) {
    this.retention?.encodeInPass(pass, this.retentionGroups[this.front]);
  }

  encodeTraining(encoder: GPUCommandEncoder, completeSample: boolean, hasMedium: boolean) {
    const trainer = this.trainer;
    if (!trainer || !this.available || !completeSample || !this.isTraining) return;
    this.encodedCompleteSample = true;
    if ((this.encodedReset ? this.firstInterval : this.samplesUntilFit) > 1) return;
    const source = this.buffer, destination = this.buffers[1 - this.front];
    this.retention?.encode(encoder, this.retentionGroups[this.front], true);
    encoder.copyBufferToBuffer(source, 0, destination, 0, this.fieldBytes);
    this.options.captureBatch?.(encoder, source, this.fieldBytes, this.sampleBytes);
    // A fresh field puts the entire batch in one leaf. Established fields
    // already distribute their work across leaves, so use the shorter schedule.
    const coldFit = this.encodedReset || this.trainedSamples < this.firstInterval;
    trainer.encode(encoder, this.groups[this.front], undefined, coldFit);
    if (hasMedium) this.volumeTrainer?.encode(encoder, this.volumeGroups[this.front], undefined, coldFit);
    this.clearSamples(encoder, source);
    this.encodedFit = true;
  }

  submitted() {
    if (this.encodedReset) {
      this.reset = false;
      this.trainedSamples = 0;
      this.interval = this.samplesUntilFit = this.firstInterval;
      this.encodedReset = false;
    }
    if (this.encodedCompleteSample) {
      this.trainedSamples++;
      this.samplesUntilFit--;
      this.encodedCompleteSample = false;
    }
    if (!this.encodedFit) return;
    this.front = 1 - this.front;
    this.interval = this.updateInterval || Math.min(this.interval * 2, this.options.trainingBatchSamples ?? 32);
    this.samplesUntilFit = this.hasTrainingLimit
      ? Math.min(this.interval, this.trainingSamples - this.trainedSamples)
      : this.interval;
    this.encodedFit = false;
  }

  private clearSamples(encoder: GPUCommandEncoder, buffer: GPUBuffer) {
    encoder.clearBuffer(buffer, this.fieldBytes, 4);
    const start = guideSampleHeader.offsets.traceChunk;
    encoder.clearBuffer(buffer, this.fieldBytes + start, GUIDE_SAMPLE_HEADER_BYTES - start);
  }

  dispose() {
    this.retention?.dispose();
    this.trainer?.dispose();
    this.volumeTrainer?.dispose();
    for (const buffer of this.buffers) buffer.destroy();
  }
}
