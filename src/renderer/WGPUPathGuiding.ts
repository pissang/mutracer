import {pathGuidingCellBytes, pathGuidingUpdateWgsl, type PathGuidingDistribution, type PathGuidingGrid, type PathGuidingNormalBuckets} from './wgsl/pathGuiding.wgsl.js';

import {radianceCacheCellBytes, radianceCacheUpdateWgsl} from './wgsl/radianceCache.wgsl.js';

import type Engine from '../Engine.js';
import type Render from '../Render.js';

export interface WGPUPathGuidingOptions {
  grid?: PathGuidingGrid;
  distribution?: PathGuidingDistribution;
  normalBuckets?: PathGuidingNormalBuckets;
  adaptive?: boolean;
  fixedTiltedAxis?: boolean;
  capacity?: number;
  retention?: number;
  bounces?: 1 | 2;
  probability?: number;
  fixedBin?: number;
  twoLevel?: boolean;
  cellSize?: number;
  /** Experimental: weight NEE and emitter hits against the BSDF density only. */
  bsdfMis?: boolean;
  /** Experimental: exclude emission found by the next vertex from training. */
  indirectTraining?: boolean;
  /** Experimental: scale the guide share by the diffuse lobe probability. */
  diffuseShare?: boolean;
  target?: boolean;
  kappaPrior?: number;
  candidates?: 2 | 4;
  radianceCache?: 1 | 2;
  cacheWarmup?: number;
  cacheJitter?: boolean;
  cacheSchedule?: number;
  cacheTail?: boolean;
  cacheSpread?: number;
  cacheMaxSamples?: number;
  cacheTrainDepth?: 2 | 3;
  cacheShortRay?: boolean;
  cacheProjected?: boolean;
  cacheCoarse?: boolean;
}

const DEFAULT_CAPACITY = 32768;
const MAX_CAPACITY = 65536;
const PROJECTED_CAPACITY = 262144;
const DEFAULT_DISTRIBUTION = 'vmf';
export const WGPU_TRACE_STORAGE_BUFFERS = 9;

export const internalPathGuiding = new WeakMap<Engine, WGPUPathGuidingOptions>();
export const internalRenderPathGuiding = new WeakMap<Render, WGPUPathGuidingOptions>();

export function pathGuidingFits(device: GPUDevice, storageBuffers: number, bytes: number) {
  const limits = device.limits;
  return limits.maxStorageBuffersPerShaderStage > storageBuffers &&
    bytes <= limits.maxStorageBufferBindingSize && bytes <= limits.maxBufferSize;
}

function pathGuidingCapacity(options: WGPUPathGuidingOptions) {
  if (options.fixedBin !== undefined) return 1;
  return options.capacity ?? (options.radianceCache && options.cacheProjected ? PROJECTED_CAPACITY : DEFAULT_CAPACITY);
}

function radianceParentCapacity(options: WGPUPathGuidingOptions, capacity: number) {
  return options.radianceCache && options.cacheCoarse ? Math.floor(capacity / 8) : 0;
}

export class WGPUPathGuiding {
  readonly buffer: GPUBuffer;
  readonly grid: PathGuidingGrid;
  readonly distribution: PathGuidingDistribution;
  readonly normalBuckets: PathGuidingNormalBuckets;
  readonly adaptive: boolean;
  readonly capacity: number;
  readonly coarseCapacity: number;
  readonly bounces: 1 | 2;
  readonly probability: number;
  readonly cellSize: number;
  readonly fixedBin?: number;
  readonly bsdfMis: boolean;
  readonly indirectTraining: boolean;
  readonly diffuseShare: boolean;
  readonly target: boolean;
  readonly kappaPrior: number;
  readonly candidates?: 2 | 4;
  readonly radianceCache?: 1 | 2;
  readonly cacheWarmup?: number;
  readonly cacheJitter: boolean;
  readonly cacheSchedule?: number;
  readonly cacheTail: boolean;
  readonly cacheSpread?: number;
  readonly cacheTrainDepth?: 2 | 3;
  readonly cacheShortRay: boolean;
  readonly cacheProjected: boolean;
  private resetPending = false;
  private readonly update?: {finalize: GPUComputePipeline; aggregate?: GPUComputePipeline; group: GPUBindGroup};

  constructor(device: GPUDevice, options: WGPUPathGuidingOptions = {}) {
    this.radianceCache = options.radianceCache;
    this.cacheWarmup = options.cacheWarmup;
    this.cacheJitter = options.cacheJitter === true;
    this.cacheSchedule = options.cacheSchedule;
    this.cacheTail = options.cacheTail === true;
    this.cacheSpread = options.cacheSpread;
    this.cacheTrainDepth = this.cacheTail ? options.cacheTrainDepth : undefined;
    this.cacheShortRay = this.radianceCache !== undefined && options.cacheShortRay === true;
    this.cacheProjected = this.radianceCache !== undefined && options.cacheProjected === true;
    this.grid = options.grid ?? 6;
    this.distribution = options.distribution ?? DEFAULT_DISTRIBUTION;
    this.normalBuckets = options.normalBuckets ?? 26;
    this.adaptive = options.adaptive !== false;
    this.fixedBin = options.fixedBin;
    this.capacity = pathGuidingCapacity(options);
    this.bounces = options.bounces ?? 2;
    this.probability = options.probability ?? 0.65;
    this.cellSize = options.cellSize ?? 0.25;
    this.bsdfMis = !!options.bsdfMis;
    this.indirectTraining = !!options.indirectTraining;
    this.diffuseShare = !!options.diffuseShare;
    this.target = this.distribution === 'vmf' && !!options.target;
    if (this.distribution === 'vmf' && this.fixedBin === undefined &&
        (options.candidates === 2 || options.candidates === 4)) this.candidates = options.candidates;
    this.kappaPrior = this.target ? options.kappaPrior ?? 0 : 0;
    if (this.kappaPrior < 0 || !Number.isFinite(Math.fround(this.kappaPrior))) {
      throw new RangeError('Invalid path guiding distance prior.');
    }
    if (!(this.cellSize > 0 && Number.isFinite(this.cellSize))) throw new RangeError('Invalid path guiding cell size.');
    if (!(this.probability > 0 && this.probability < 1)) throw new RangeError('Invalid path guiding probability.');
    if (!Number.isInteger(this.capacity) || this.capacity <= 0 ||
        this.capacity > (this.cacheProjected ? PROJECTED_CAPACITY : MAX_CAPACITY) || (this.capacity & (this.capacity - 1)) !== 0) {
      throw new RangeError('Path guiding capacity must be a power of two within the supported range.');
    }
    const parents = radianceParentCapacity(options, this.capacity);
    this.coarseCapacity = this.radianceCache ? parents :
      this.fixedBin === undefined && options.twoLevel !== false ? Math.floor(this.capacity / 8) : 0;
    const retention = options.retention ?? 0.88;
    if (!(retention >= 0 && retention < 1)) throw new RangeError('Invalid path guiding retention.');
    this.buffer = device.createBuffer({
      label: this.radianceCache ? 'Radiance cache cells' : 'Path guiding cells',
      size: (this.capacity + parents) * (this.radianceCache ? radianceCacheCellBytes :
        pathGuidingCellBytes(this.grid, this.distribution, this.target)),
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST
    });
    if (this.fixedBin !== undefined) {
      const bins = this.grid * this.grid;
      if (!Number.isInteger(this.fixedBin) || this.fixedBin < 0 || this.fixedBin >= bins) {
        this.buffer.destroy();
        throw new RangeError('Invalid fixed path guiding bin.');
      }
      const data = new ArrayBuffer(pathGuidingCellBytes(this.grid, this.distribution, this.target));
      const words = new Uint32Array(data);
      const floats = new Float32Array(data);
      // +Z uses ternary digits (1, 1, 2), and +X/+Z uses (2, 1, 2).
      words[2] = options.fixedTiltedAxis ? 24 : 23;
      if (this.distribution === 'vmf') {
        words[8] = 0x42003b00; // R = 0.875 with mass 3 and mean +Z
        const second = this.target ? 11 : 9;
        words[second] = 0x4000; // mean halfway between +X and +Z
        words[second + 1] = 0x3c003a00; // R = 0.75 with mass 1
        if (this.target) {
          words[9] = 0x00000800; // +4 world units in X and Z from the test frame center
          words[10] = 0x7fff0800;
          words[second + 2] = 0x0000fc00; // -2 world units in X, +3 in Z
          words[second + 3] = 0x7fff0600;
          words[4] = 24;
        }
        device.queue.writeBuffer(this.buffer, 0, data);
        return;
      }
      floats[6] = bins + 9;
      const means = 10;
      const oneWithCount = 0x3c003c00;
      words.fill(oneWithCount, means, means + bins);
      words[means + this.fixedBin] = 0x3c004900; // mean of 10, count of 1
      floats.fill(this.grid, means + bins, means + bins + this.grid);
      floats[means + bins + Math.floor(this.fixedBin / this.grid)] += 9;
      device.queue.writeBuffer(this.buffer, 0, data);
    } else {
      const code = this.radianceCache ? radianceCacheUpdateWgsl(this.normalBuckets, retention, options.cacheMaxSamples, this.coarseCapacity) :
        pathGuidingUpdateWgsl(this.grid, retention, this.coarseCapacity, this.normalBuckets, this.distribution, this.target);
      const label = this.radianceCache ? 'Radiance cache update' : 'Path guiding update';
      const module = device.createShaderModule({label, code});
      const groupLayout = device.createBindGroupLayout({entries: [
        {binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: {type: 'storage'}}
      ]});
      const layout = device.createPipelineLayout({bindGroupLayouts: [groupLayout]});
      const finalize = device.createComputePipeline({
        label, layout, compute: {module, entryPoint: 'updateGuide'}
      });
      const aggregate = !this.radianceCache && this.coarseCapacity ? device.createComputePipeline({
        label: 'Path guiding aggregation', layout, compute: {module, entryPoint: 'aggregateGuide'}
      }) : undefined;
      const group = device.createBindGroup({layout: groupLayout, entries: [
        {binding: 0, resource: {buffer: this.buffer}}
      ]});
      this.update = {finalize, aggregate, group};
    }
  }

  static create(device: GPUDevice, options: WGPUPathGuidingOptions, bindless: boolean) {
    const capacity = pathGuidingCapacity(options);
    const bytes = (capacity + radianceParentCapacity(options, capacity)) *
      (options.radianceCache ? radianceCacheCellBytes :
        pathGuidingCellBytes(options.grid ?? 6, options.distribution ?? DEFAULT_DISTRIBUTION, options.target));
    return pathGuidingFits(device, WGPU_TRACE_STORAGE_BUFFERS + Number(bindless), bytes)
      ? new WGPUPathGuiding(device, options) : undefined;
  }

  encodeUpdate(encoder: GPUCommandEncoder) {
    if (!this.update) return;
    const {aggregate, finalize, group} = this.update;
    if (aggregate) {
      const pass = encoder.beginComputePass({label: 'Path guiding aggregation'});
      pass.setPipeline(aggregate);
      pass.setBindGroup(0, group);
      pass.dispatchWorkgroups(Math.ceil((this.capacity - this.coarseCapacity) / 64));
      pass.end();
    }
    const pass = encoder.beginComputePass({label: finalize.label});
    pass.setPipeline(finalize);
    pass.setBindGroup(0, group);
    const cells = this.capacity + (this.radianceCache ? this.coarseCapacity : 0);
    pass.dispatchWorkgroups(Math.ceil(cells / 64));
    pass.end();
  }

  invalidate() {
    if (this.update) this.resetPending = true;
  }

  encodePendingReset(encoder: GPUCommandEncoder) {
    if (this.resetPending) this.encodeReset(encoder);
  }

  encodeReset(encoder: GPUCommandEncoder) {
    if (!this.update) return;
    this.resetPending = false;
    encoder.clearBuffer(this.buffer);
  }

  dispose() {
    this.buffer.destroy();
  }
}
