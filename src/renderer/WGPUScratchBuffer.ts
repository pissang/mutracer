/** Engine-owned scratch storage. Submit each use before overwriting its contents. */
export class WGPUScratchBuffer {
  private buffer?: GPUBuffer;
  constructor(private readonly device: GPUDevice, private readonly label = 'Shared inference input') {}
  get(bytes: number, exact = false) {
    if (!this.buffer || (exact ? this.buffer.size !== bytes : this.buffer.size < bytes)) {
      const previous = this.buffer;
      this.buffer = this.device.createBuffer({label: this.label, size: bytes,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC});
      if (previous) void this.device.queue.onSubmittedWorkDone().catch(() => {}).then(() => previous.destroy());
    }
    return this.buffer;
  }
  getMemoryBytes() {return this.buffer?.size ?? 0;}
  dispose() {this.buffer?.destroy();}
}
