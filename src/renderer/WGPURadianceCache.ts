import {
  RADIANCE_CACHE_CAPACITY, RADIANCE_CACHE_CELL_BYTES, RADIANCE_CACHE_UPDATE_WORKGROUP_SIZE,
  radianceCacheUpdateWgsl
} from './wgsl/radianceCache.wgsl.js';

const tableBytes = RADIANCE_CACHE_CAPACITY * RADIANCE_CACHE_CELL_BYTES;

// The atlas trace layout binds four scene buffers, analytic lights and four
// accumulation buffers. Bindless material metadata and reflected radiance each add one.
export function radianceCacheFits(limits: GPUSupportedLimits, bindless: boolean, reflectedRadiance: boolean) {
  return limits.maxStorageBuffersPerShaderStage >= 10 + Number(bindless) + Number(reflectedRadiance) &&
    limits.maxStorageBufferBindingSize >= tableBytes && limits.maxBufferSize >= tableBytes;
}

export interface RadianceCacheTable {
  readonly buffer: GPUBuffer;
  readonly updateGroup: GPUBindGroup;
  readonly key: string;
  readonly shared: boolean;
  users: number;
  needsClear: boolean;
  /** Scene scale the cells were learned at. */
  metersPerUnit: number;
}

/** Cache resources shared by the accumulation targets of one WebGPU engine. */
export class WGPURadianceCache {
  private readonly shared = new Map<string, RadianceCacheTable>();
  private readonly targets = new Map<object, RadianceCacheTable>();
  private idle?: RadianceCacheTable;
  private updatePipeline?: GPUComputePipeline;

  constructor(private readonly device: GPUDevice) {}

  select(target: object, key: string, shared: boolean) {
    const previous = this.targets.get(target);
    if (previous?.key === key && previous.shared === shared) return previous;
    let table = shared ? this.shared.get(key) : undefined;
    if (!table) {
      const {device} = this;
      const label = 'Radiance cache update';
      const pipeline = this.updatePipeline ??= device.createComputePipeline({
        label, layout: 'auto',
        compute: {module: device.createShaderModule({label, code: radianceCacheUpdateWgsl()}), entryPoint: 'updateRadianceCache'}
      });
      const buffer = device.createBuffer({
        label: 'Radiance cache cells', size: tableBytes, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
      });
      const updateGroup = device.createBindGroup({layout: pipeline.getBindGroupLayout(0), entries: [{binding: 0, resource: {buffer}}]});
      table = {buffer, updateGroup, key, shared, users: 0, needsClear: false, metersPerUnit: 1};
      if (shared) this.shared.set(key, table);
    }
    if (table === this.idle) this.idle = undefined;
    this.release(target);
    this.targets.set(target, table);
    table.users++;
    return table;
  }

  release(target: object) {
    const table = this.targets.get(target);
    if (!table) return;
    this.targets.delete(target);
    if (--table.users > 0) return;
    if (!table.shared) {
      table.buffer.destroy();
      return;
    }
    // Keep the last idle shared table warm for handoff to a new render. Bound
    // unused tables when callers cycle through compatibility settings.
    if (this.idle) {
      this.idle.buffer.destroy();
      this.shared.delete(this.idle.key);
    }
    this.idle = table;
  }

  invalidate() {
    for (const table of this.shared.values()) table.needsClear = true;
    for (const table of this.targets.values()) table.needsClear = true;
  }

  prepare(encoder: GPUCommandEncoder, table: RadianceCacheTable, metersPerUnit: number) {
    // Cells are sized in metres, so a new scene scale reinterprets every key.
    if (table.metersPerUnit !== metersPerUnit) {
      table.metersPerUnit = metersPerUnit;
      table.needsClear = true;
    }
    if (table.needsClear) {
      encoder.clearBuffer(table.buffer);
      table.needsClear = false;
    }
  }

  update(encoder: GPUCommandEncoder, table: RadianceCacheTable, querySet?: GPUQuerySet) {
    const pass = encoder.beginComputePass({
      label: 'Radiance cache update',
      ...(querySet ? {timestampWrites: {querySet, endOfPassWriteIndex: 1}} : {})
    });
    pass.setPipeline(this.updatePipeline!);
    pass.setBindGroup(0, table.updateGroup);
    pass.dispatchWorkgroups(RADIANCE_CACHE_CAPACITY / RADIANCE_CACHE_UPDATE_WORKGROUP_SIZE);
    pass.end();
  }

  dispose() {
    for (const table of this.shared.values()) table.buffer.destroy();
    for (const table of this.targets.values()) if (!table.shared) table.buffer.destroy();
    this.shared.clear();
    this.targets.clear();
    this.idle = undefined;
    this.updatePipeline = undefined;
  }
}
