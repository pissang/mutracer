/** Times trace dispatches and complete GPU training intervals for the A/B captures. */
export function openPGLGpuClock(device: GPUDevice) {
  if (!device.features.has('timestamp-query')) throw new Error('The GPU adapter has no timestamp queries');
  const capacity = 1024;
  const querySet = device.createQuerySet({type: 'timestamp', count: capacity});
  const resolve = device.createBuffer({size: 8 * capacity,
    usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC});
  const readback = device.createBuffer({size: 16 * capacity, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST});
  const beginComputePass = GPUCommandEncoder.prototype.beginComputePass;
  const resolveQuerySet = GPUCommandEncoder.prototype.resolveQuerySet;
  let ownCount = 0, externalCount = 0;
  let labels: {label: string; index: number}[] | undefined;
  const external = new WeakMap<GPUCommandEncoder, {source: GPUComputePassTimestampWrites; index: number}>();

  GPUCommandEncoder.prototype.beginComputePass = function (descriptor) {
    const label = descriptor?.label;
    if (!labels || !label || !['Path trace', 'OpenPGL begin', 'OpenPGL fit'].includes(label)) {
      return beginComputePass.call(this, descriptor);
    }
    const timestamps = descriptor?.timestampWrites;
    const index = timestamps ? capacity + externalCount : ownCount;
    if (timestamps) externalCount += 2; else ownCount += 2;
    if (Math.max(ownCount, externalCount) > capacity) throw new RangeError('OpenPGL GPU clock is full');
    labels.push({label, index});
    if (timestamps) {
      external.set(this, {source: timestamps, index});
      return beginComputePass.call(this, descriptor);
    }
    return beginComputePass.call(this, {...descriptor,
      timestampWrites: {querySet, beginningOfPassWriteIndex: index, endOfPassWriteIndex: index + 1}});
  };
  GPUCommandEncoder.prototype.resolveQuerySet = function (source, first, count, destination, offset) {
    resolveQuerySet.call(this, source, first, count, destination, offset);
    const entry = external.get(this);
    if (!entry || source !== entry.source.querySet) return;
    const start = entry.source.beginningOfPassWriteIndex, end = entry.source.endOfPassWriteIndex;
    if (start === undefined || end === undefined || start < first || end >= first + count) return;
    this.copyBufferToBuffer(destination, offset + 8 * (start - first), readback, 8 * entry.index, 8);
    this.copyBufferToBuffer(destination, offset + 8 * (end - first), readback, 8 * (entry.index + 1), 8);
  };

  return {
    start() { ownCount = externalCount = 0; labels = []; },
    async finish() {
      const sampled = labels ?? [];
      labels = undefined;
      const encoder = device.createCommandEncoder();
      if (ownCount) {
        encoder.resolveQuerySet(querySet, 0, ownCount, resolve, 0);
        encoder.copyBufferToBuffer(resolve, 0, readback, 0, 8 * ownCount);
      }
      device.queue.submit([encoder.finish()]);
      await readback.mapAsync(GPUMapMode.READ);
      const stamps = new BigUint64Array(readback.getMappedRange());
      let trace = 0n, training = 0n, start = 0n;
      for (const {label, index} of sampled) {
        const a = stamps[index], b = stamps[index + 1];
        if (label === 'Path trace') trace += b - a;
        if (label === 'OpenPGL begin') start = a;
        if (label === 'OpenPGL fit' && start) {
          training += b - start;
          start = 0n;
        }
      }
      readback.unmap();
      return {gpuMs: Number(trace + training) / 1e6, traceMs: Number(trace) / 1e6, trainingMs: Number(training) / 1e6};
    },
    dispose() {
      GPUCommandEncoder.prototype.beginComputePass = beginComputePass;
      GPUCommandEncoder.prototype.resolveQuerySet = resolveQuerySet;
      readback.destroy();
      resolve.destroy();
      querySet.destroy();
    }
  };
}
