import {
  GUIDE_FIELD_BYTES, GUIDE_MAX_COMPONENTS, GUIDE_MAX_DEPTH, GUIDE_MAX_REGIONS, GUIDE_DEFAULT_CAPACITY, GUIDE_SAMPLE_BYTES, GUIDE_SAMPLE_SPILL,
  GUIDE_SAMPLE_HEADER_BYTES, GUIDE_SAMPLES_PER_LEAF, guidePoolCapacity
} from './layout.js';
import {guideDirectionalSource} from './directional.wgsl.js';
import {GUIDE_MERGE_DISPATCH, GUIDE_SORT_DISPATCH, GUIDE_SORT_TILE, GUIDE_THREADS,
  guideSpatialSource, guideSpatialWorkspace} from './spatial.wgsl.js';

const INDIRECT_BYTES = 16;
const spatialEntries = {
  begin: 'direct', bounds: 'samples', root: 'direct', clearBuckets: 'blocks',
  assign: 'samples', scanBlocks: 'blocks', scanSums: 'single', scatter: 'samples',
  prepareLargeSort: 'direct', sortLargeTiles: 'sortTiles', mergeLargeTiles: 'merge',
  reduceLargeTiles: 'sortTiles',
  orderAndReduce: 'leaves', orderAndReduceSerial: 'leaves',
  split: 'direct', commitPositions: 'commit', selectFit: 'direct', fit: 'leaves'
} as const;
type SpatialEntry = keyof typeof spatialEntries;
type TrainerBindings = {field: GPUBufferBinding; samples: GPUBufferBinding};
export interface GuideTrainerOptions {
  capacity?: number;
  maxSamplesPerLeaf?: number;
  maxSplitRounds?: number;
  volume?: boolean;
  emIterations?: number;
  maxComponents?: number;
}

export class GuideTrainer {
  readonly ready: Promise<void>;
  private readonly workspace: GPUBuffer;
  private readonly dispatch: GPUBuffer;
  private readonly layout: GPUBindGroupLayout;
  private readonly dispatchGroup: GPUBindGroup;
  private readonly merge: {buffer: GPUBuffer; group: GPUBindGroup; levels: number; stride: number} | undefined;
  private readonly pipelines = new Map<SpatialEntry, GPUComputePipeline>();
  private readonly rounds: number;

  constructor(private readonly device: GPUDevice, options: GuideTrainerOptions = {}) {
    const capacity = options.capacity ?? GUIDE_DEFAULT_CAPACITY;
    const maxSamplesPerLeaf = options.maxSamplesPerLeaf ?? GUIDE_SAMPLES_PER_LEAF;
    const workspace = guideSpatialWorkspace(capacity);
    const {mergeLevels} = workspace;
    this.rounds = options.maxSplitRounds ?? GUIDE_MAX_DEPTH;
    this.workspace = device.createBuffer({
      label: 'OpenPGL spatial workspace',
      size: workspace.bytes,
      usage: GPUBufferUsage.STORAGE
    });
    this.dispatch = device.createBuffer({
      label: 'OpenPGL indirect dispatch',
      size: (GUIDE_MERGE_DISPATCH + mergeLevels) * INDIRECT_BYTES,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT
    });
    const storage = (binding: number): GPUBindGroupLayoutEntry => ({
      binding, visibility: GPUShaderStage.COMPUTE, buffer: {type: 'storage'}
    });
    this.layout = device.createBindGroupLayout({entries: [storage(0), storage(1), storage(2)]});
    const indirect = device.createBindGroupLayout({entries: [storage(0)]});
    this.dispatchGroup = device.createBindGroup({
      layout: indirect, entries: [{binding: 0, resource: {buffer: this.dispatch}}]
    });
    const ordinaryLayout = device.createPipelineLayout({bindGroupLayouts: [this.layout]});
    const dispatchLayout = device.createPipelineLayout({bindGroupLayouts: [this.layout, indirect]});
    const mergeParams = device.createBindGroupLayout({entries: [{
      binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: {type: 'uniform', hasDynamicOffset: true, minBindingSize: 4}
    }]});
    const mergeLayout = device.createPipelineLayout({bindGroupLayouts: [this.layout, mergeParams]});
    if (mergeLevels > 0) {
      const stride = device.limits.minUniformBufferOffsetAlignment;
      const buffer = device.createBuffer({
        label: 'OpenPGL merge spans', size: mergeLevels * stride, usage: GPUBufferUsage.UNIFORM, mappedAtCreation: true
      });
      const spans = new Uint32Array(buffer.getMappedRange());
      for (let level = 0; level < mergeLevels; level++) spans[level * stride / 4] = GUIDE_SORT_TILE << (level + 1);
      buffer.unmap();
      const group = device.createBindGroup({layout: mergeParams, entries: [{binding: 1, resource: {buffer, size: 4}}]});
      this.merge = {buffer, group, levels: mergeLevels, stride};
    }
    const spatial = device.createShaderModule({label: 'OpenPGL spatial training', code: guideSpatialSource(capacity)});
    const directional = device.createShaderModule({label: 'OpenPGL directional training', code: guideDirectionalSource(capacity)});
    this.ready = Promise.all([spatial.getCompilationInfo(), directional.getCompilationInfo()]).then(async infos => {
      const errors = infos.flatMap(info => info.messages.filter(message => message.type === 'error'));
      if (errors.length) throw new Error(errors.map(error => error.message).join('\n'));
      await Promise.all((Object.keys(spatialEntries) as SpatialEntry[]).map(async entryPoint => {
        if (!this.merge && ['prepareLargeSort', 'sortLargeTiles', 'mergeLargeTiles', 'reduceLargeTiles', 'orderAndReduce'].includes(entryPoint)) return;
        const constants: Record<string, number> | undefined = entryPoint === 'split' ? {
          MAX_SAMPLES_PER_LEAF: maxSamplesPerLeaf,
          MAX_SPLIT_ROUNDS: this.rounds
        } : entryPoint === 'bounds' || entryPoint === 'assign' ? {
          TRAIN_VOLUME: Number(!!options.volume)
        } : entryPoint === 'fit' ? {
          // OpenPGL derives the directional update thresholds from the spatial leaf threshold.
          MIN_SAMPLES_FOR_SPLITTING: Math.floor(maxSamplesPerLeaf / 8),
          MIN_SAMPLES_FOR_MERGING: Math.floor(maxSamplesPerLeaf / 4),
          TRAIN_VOLUME: Number(!!options.volume),
          MAX_COMPONENTS: options.maxComponents ?? GUIDE_MAX_COMPONENTS,
          ...(options.emIterations === undefined ? {} : {EM_ITERATIONS: options.emIterations})
        } : undefined;
        const pipeline = await device.createComputePipelineAsync({
          label: 'OpenPGL ' + entryPoint,
          layout: spatialEntries[entryPoint] === 'direct' ? dispatchLayout :
            spatialEntries[entryPoint] === 'merge' ? mergeLayout : ordinaryLayout,
          compute: {module: entryPoint === 'fit' ? directional : spatial, entryPoint, constants}
        });
        this.pipelines.set(entryPoint, pipeline);
      }));
    });
  }

  get bytes() { return this.workspace.size + this.dispatch.size + (this.merge?.buffer.size ?? 0); }

  bind({field, samples}: TrainerBindings) {
    return this.device.createBindGroup({layout: this.layout, entries: [
      {binding: 0, resource: {...field, size: GUIDE_FIELD_BYTES}},
      {binding: 1, resource: samples},
      {binding: 2, resource: {buffer: this.workspace}}
    ]});
  }

  encode(encoder: GPUCommandEncoder, group: GPUBindGroup, fitTiming?: GPUComputePassTimestampWrites, coldFit = true) {
    const execute = (entries: readonly SpatialEntry[], writesDispatch = false) => {
      const pass = encoder.beginComputePass({label: 'OpenPGL ' + entries[0],
        timestampWrites: entries[0] === 'fit' ? fitTiming : undefined});
      pass.setBindGroup(0, group);
      if (writesDispatch) pass.setBindGroup(1, this.dispatchGroup);
      for (const entry of entries) {
        const pipeline = this.pipelines.get(entry);
        if (!pipeline) throw new Error('OpenPGL trainer was submitted before it was ready.');
        pass.setPipeline(pipeline);
        switch (spatialEntries[entry]) {
          case 'direct': pass.dispatchWorkgroups(1); break;
          case 'commit': pass.dispatchWorkgroups(GUIDE_MAX_REGIONS / GUIDE_THREADS); break;
          case 'samples': pass.dispatchWorkgroupsIndirect(this.dispatch, 0); break;
          case 'leaves': pass.dispatchWorkgroupsIndirect(this.dispatch, INDIRECT_BYTES); break;
          case 'blocks': pass.dispatchWorkgroupsIndirect(this.dispatch, 2 * INDIRECT_BYTES); break;
          case 'single': pass.dispatchWorkgroupsIndirect(this.dispatch, 3 * INDIRECT_BYTES); break;
          case 'sortTiles': pass.dispatchWorkgroupsIndirect(this.dispatch, GUIDE_SORT_DISPATCH * INDIRECT_BYTES); break;
          case 'merge': {
            const merge = this.merge!;
            for (let level = 0; level < merge.levels; level++) {
              pass.setBindGroup(1, merge.group, [level * merge.stride]);
              pass.dispatchWorkgroupsIndirect(this.dispatch, (GUIDE_MERGE_DISPATCH + level) * INDIRECT_BYTES);
            }
            break;
          }
        }
      }
      pass.end();
    };
    execute(['begin'], true);
    execute(['bounds']);
    execute(['root'], true);
    for (let round = 0; round <= this.rounds; round++) {
      if (coldFit && this.merge) {
        execute(['clearBuckets', 'assign', 'scanBlocks', 'scanSums', 'scatter']);
        execute(['prepareLargeSort'], true);
        execute(['sortLargeTiles', 'mergeLargeTiles', 'reduceLargeTiles', 'orderAndReduce']);
      } else {
        execute(['clearBuckets', 'assign', 'scanBlocks', 'scanSums', 'scatter', 'orderAndReduceSerial']);
      }
      if (round < this.rounds) execute(['split'], true);
    }
    execute(['commitPositions']);
    execute(['selectFit'], true);
    execute(['fit']);
  }

  dispose() {
    this.workspace.destroy();
    this.dispatch.destroy();
    this.merge?.buffer.destroy();
  }
}

export function guideSampleBufferBytes(capacity = GUIDE_DEFAULT_CAPACITY, uniformOverflow = false, volume = false) {
  const records = uniformOverflow ? guidePoolCapacity(capacity, volume) + GUIDE_SAMPLE_SPILL : capacity;
  return GUIDE_SAMPLE_HEADER_BYTES + records * GUIDE_SAMPLE_BYTES;
}
