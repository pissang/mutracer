// A submission owns its buffer until mapping completes, even if a restart
// discards the pending sample. Receipts are required, timing is best effort.
export class GPUReadbackPool {
  private free: GPUBuffer[] = [];
  private buffers = new Set<GPUBuffer>();
  private disposed = false;

  constructor(private device: GPUDevice, private size: number) {}

  acquire(): GPUBuffer;
  acquire(limit: number): GPUBuffer | undefined;
  acquire(limit = Infinity) {
    const free = this.free.pop();
    if (free) return free;
    if (this.buffers.size >= limit) return;
    const buffer = this.device.createBuffer({size: this.size, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ});
    this.buffers.add(buffer);
    return buffer;
  }

  release(buffer: GPUBuffer) {
    if (this.disposed) return;
    if (buffer.mapState === 'mapped') buffer.unmap();
    this.free.push(buffer);
  }

  discard(buffer: GPUBuffer) {
    if (this.buffers.delete(buffer)) buffer.destroy();
  }

  getMemoryBytes() { return this.buffers.size * this.size; }

  dispose() {
    this.disposed = true;
    for (const buffer of this.buffers) buffer.destroy();
    this.buffers.clear();
    this.free.length = 0;
  }
}
