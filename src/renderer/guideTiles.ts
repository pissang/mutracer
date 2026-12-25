import {GUIDE_OFFSET_BINDING, guideTaskVectors, viewportRecordVectors} from './guideLayout.js';

export const taskBytes = guideTaskVectors * 16;
const maxTasks = 640 * 640;

// Even with reflection capture, the combined output fits whenever the larger
// shadow-catcher target fits and at least two scratch regions would fit.
export function canStoreGuides(limits: GPUSupportedLimits) {
  return Math.min(limits?.maxBufferSize, limits?.maxStorageBufferBindingSize) >= 2 * maxTasks * taskBytes;
}

export function guideBytes(width: number, height: number, edge: number) {
  const groups = Math.ceil(width / edge) * Math.ceil(height / edge);
  return taskBytes * Math.min(groups * edge * edge, maxTasks);
}

// The viewport projects history directly. Its otherwise unused previous-center
// binding reads the same two-vector records, without a copy or a new binding.
export function guideRecordBinding(buffer: GPUBuffer, pixels: number): GPUBufferBinding {
  const offset = pixels * 16;
  return {buffer, offset, size: offset * viewportRecordVectors};
}

export class GuideTiles {
  readonly buffer?: GPUBuffer;
  private readonly capacity: number;
  private readonly tiles = new Map<string, {offset: GPUBuffer; group?: GPUBindGroup}>();
  private layout?: GPUBindGroupLayout;
  private entries: GPUBindGroupEntry[] = [];

  constructor(private device: GPUDevice, width: number, height: number, private edge: number, shared: boolean) {
    const size = guideBytes(width, height, edge);
    this.capacity = size / (taskBytes * edge * edge);
    if (!shared) this.buffer = device.createBuffer({label: 'Pending glass guides', usage: GPUBufferUsage.STORAGE, size});
  }

  get buffers() { return [...(this.buffer ? [this.buffer] : []), ...Array.from(this.tiles.values(), tile => tile.offset)]; }

  bind(descriptor: GPUBindGroupDescriptor) {
    this.layout = descriptor.layout;
    this.entries = Array.from(descriptor.entries);
    for (const tile of this.tiles.values()) tile.group = undefined;
    return this.group(0, 0);
  }

  private group(x: number, y: number) {
    const key = x + ',' + y;
    let tile = this.tiles.get(key);
    if (!tile) {
      const offset = this.device.createBuffer({label: 'Guide tile offset', size: 8, usage: GPUBufferUsage.UNIFORM, mappedAtCreation: true});
      new Uint32Array(offset.getMappedRange()).set([x * this.edge, y * this.edge]);
      offset.unmap();
      this.tiles.set(key, tile = {offset});
    }
    return tile.group ??= this.device.createBindGroup({layout: this.layout!, entries: [
      ...this.entries, {binding: GUIDE_OFFSET_BINDING, resource: {buffer: tile.offset}}
    ]});
  }

  dispatch(pass: GPUComputePassEncoder, main: GPUComputePipeline, guide: GPUComputePipeline,
    groups: GPUBindGroup[], width: number, height: number) {
    if (!width || !height) return;
    const across = Math.ceil(width / this.edge), down = Math.ceil(height / this.edge);
    const capacity = this.capacity;
    const columns = Math.min(across, capacity), rows = Math.floor(capacity / columns);
    for (let i = 0; i < 3; i++) pass.setBindGroup(i, groups[i]);
    for (let y = 0; y < down; y += rows) for (let x = 0; x < across; x += columns) {
      pass.setBindGroup(3, this.group(x, y));
      const w = Math.min(across - x, columns), h = Math.min(down - y, rows);
      pass.setPipeline(main);
      pass.dispatchWorkgroups(w, h);
      pass.setPipeline(guide);
      pass.dispatchWorkgroups(w, h);
    }
  }
}
