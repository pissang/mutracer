export type GpuFrameStage = 'render' | 'temporal' | 'denoise' | 'present';

export interface GpuFrameTiming {
  totalMs: number;
  pathTraceMs?: number;
  temporalMs?: number;
  denoiseMs?: number;
  presentMs?: number;
}

const PASS_LIMIT = 2048;
const COPIED_LIMIT = 128;
const SLOT_LIMIT = 3;
const PAIR_BYTES = 16;
const OWN_BYTES = PASS_LIMIT * PAIR_BYTES;
const READ_OWN_OFFSET = COPIED_LIMIT * PAIR_BYTES;
const LABEL = 'Viewer frame timing';

interface Slot {
  query: GPUQuerySet;
  resolved: GPUBuffer;
  read: GPUBuffer;
  busy: boolean;
}

interface Pass {
  stage: GpuFrameStage;
  pathTrace: boolean;
}

interface Batch {
  stage: GpuFrameStage;
  slot?: Slot;
  own: Pass[];
  copied: Pass[];
  expectedCopies: number;
  incomplete: boolean;
  resolvedPasses?: number;
}

interface ExistingPass extends Pass {
  query: GPUQuerySet;
  begin: number;
  end: number;
}

/** Timestamps the viewer's submitted passes, including those encoded by OIDN. */
export class FrameGpuTimer {
  private readonly slots: Slot[] = [];
  private batch?: Batch;
  private disposed = false;
  private readonly originalDescriptor: PropertyDescriptor | undefined;
  private readonly createEncoder: GPUDevice['createCommandEncoder'];

  constructor(private readonly device: GPUDevice) {
    this.originalDescriptor = Object.getOwnPropertyDescriptor(device, 'createCommandEncoder');
    this.createEncoder = device.createCommandEncoder;
    device.createCommandEncoder = this.instrumentEncoder;
  }

  private instrumentEncoder = (descriptor?: GPUCommandEncoderDescriptor) => {
    const encoder = this.createEncoder.call(this.device, descriptor);
    const batch = this.batch;
    if (!batch || descriptor?.label === 'Depth query') return encoder;
    const beginCompute = encoder.beginComputePass;
    const beginRender = encoder.beginRenderPass;
    const resolve = encoder.resolveQuerySet;
    let existing: ExistingPass[] | undefined;
    let splitPass: Omit<ExistingPass, 'end'> | undefined;
    const timestamp = (pass?: GPUComputePassDescriptor) => {
      if (this.batch !== batch || batch.incomplete) return;
      const stage = batch.stage;
      const pathTrace = pass?.label === 'Path trace';
      const writes = pass?.timestampWrites;
      if (writes) {
        const {querySet: query, beginningOfPassWriteIndex: begin, endOfPassWriteIndex: end} = writes;
        // The radiance cache closes the tracer's timing interval in a second pass.
        if (begin !== undefined && end === undefined && !splitPass) {
          splitPass = {query, begin, stage, pathTrace};
          batch.expectedCopies++;
        } else if (begin === undefined && end !== undefined && splitPass?.query === query) {
          (existing ??= []).push({...splitPass, end});
          splitPass = undefined;
        } else if (begin !== undefined && end !== undefined) {
          (existing ??= []).push({query, begin, end, stage, pathTrace});
          batch.expectedCopies++;
        } else batch.incomplete = true;
        return;
      }
      const slot = this.getSlot(batch);
      if (!slot || batch.own.length >= PASS_LIMIT) {
        batch.incomplete = true;
        return;
      }
      const i = batch.own.length * 2;
      batch.own.push({stage, pathTrace});
      return {querySet: slot.query, beginningOfPassWriteIndex: i, endOfPassWriteIndex: i + 1};
    };
    encoder.beginComputePass = (pass) => {
      const timestampWrites = timestamp(pass);
      return beginCompute.call(encoder, timestampWrites ? {...pass, timestampWrites} : pass);
    };
    encoder.beginRenderPass = (pass) => {
      const timestampWrites = timestamp(pass);
      return beginRender.call(encoder, timestampWrites ? {...pass, timestampWrites} : pass);
    };
    // The tracer already timestamps its passes. Copy the resolved pairs in
    // the same encoder, leaving its adaptive timing and readback untouched.
    encoder.resolveQuerySet = (query, first, count, destination, offset) => {
      resolve.call(encoder, query, first, count, destination, offset);
      if (this.batch !== batch || batch.incomplete || !existing) return;
      for (const pass of existing) {
        if (pass.query !== query || pass.begin < first || pass.end >= first + count) continue;
        const slot = this.getSlot(batch);
        if (!slot || batch.copied.length >= COPIED_LIMIT || !(destination.usage & GPUBufferUsage.COPY_SRC)) {
          batch.incomplete = true;
          return;
        }
        const output = batch.copied.length * PAIR_BYTES;
        batch.copied.push(pass);
        if (pass.end === pass.begin + 1) {
          encoder.copyBufferToBuffer(destination, offset + (pass.begin - first) * 8, slot.read, output, PAIR_BYTES);
        } else {
          encoder.copyBufferToBuffer(destination, offset + (pass.begin - first) * 8, slot.read, output, 8);
          encoder.copyBufferToBuffer(destination, offset + (pass.end - first) * 8, slot.read, output + 8, 8);
        }
      }
    };
    if (batch.stage === 'present' && descriptor?.label === 'Canvas presentation') {
      const finish = encoder.finish;
      encoder.finish = (descriptor) => {
        // Resolve in the canvas submission to keep timing off the submit path
        // between consecutive temporal frames.
        if (this.batch === batch && batch.slot && batch.own.length && !batch.incomplete) {
          this.resolvePasses(encoder, batch.slot, batch.own.length);
          batch.resolvedPasses = batch.own.length;
        }
        return finish.call(encoder, descriptor);
      };
    }
    return encoder;
  };

  start() {
    this.batch ??= {stage: 'render', own: [], copied: [], expectedCopies: 0, incomplete: false};
  }

  stage(stage: GpuFrameStage) {
    if (this.batch) this.batch.stage = stage;
  }

  discard() {
    if (this.batch?.slot) this.batch.slot.busy = false;
    this.batch = undefined;
  }

  finish(): Promise<GpuFrameTiming | undefined> | undefined {
    const batch = this.batch;
    this.batch = undefined;
    const slot = batch?.slot;
    if (!batch || !slot) return;
    if (batch.incomplete || batch.copied.length !== batch.expectedCopies) {
      slot.busy = false;
      return;
    }
    const bytes = batch.own.length * PAIR_BYTES;
    if (bytes && batch.resolvedPasses !== batch.own.length) {
      const encoder = this.createEncoder.call(this.device, {label: LABEL});
      this.resolvePasses(encoder, slot, batch.own.length);
      this.device.queue.submit([encoder.finish()]);
    }
    return this.read(slot, batch, bytes ? READ_OWN_OFFSET + bytes : batch.copied.length * PAIR_BYTES);
  }

  private resolvePasses(encoder: GPUCommandEncoder, slot: Slot, passCount: number) {
    encoder.resolveQuerySet(slot.query, 0, passCount * 2, slot.resolved, 0);
    encoder.copyBufferToBuffer(slot.resolved, 0, slot.read, READ_OWN_OFFSET, passCount * PAIR_BYTES);
  }

  private async read(slot: Slot, batch: Batch, size: number): Promise<GpuFrameTiming | undefined> {
    try {
      await slot.read.mapAsync(GPUMapMode.READ, 0, size);
      if (this.disposed) return;
      const values = new BigUint64Array(slot.read.getMappedRange(0, size));
      const intervals: (Pass & {start: number; end: number})[] = [];
      const collect = (passes: Pass[], offset: number) => {
        for (const pass of passes) {
          const start = values[offset++], end = values[offset++];
          if (start === 0n || end < start) return false;
          intervals.push({stage: pass.stage, pathTrace: pass.pathTrace, start: Number(start), end: Number(end)});
        }
        return true;
      };
      if (!collect(batch.copied, 0) || !collect(batch.own, READ_OWN_OFFSET / 8)) return;
      const result: GpuFrameTiming = {totalMs: 0};
      const ends: Partial<Record<keyof GpuFrameTiming, number>> = {};
      // Drivers can overlap passes or report several passes within the same
      // timestamp range. Count that range once in each displayed duration.
      intervals.sort((a, b) => a.start - b.start);
      const add = (key: keyof GpuFrameTiming, start: number, end: number) => {
        const previousEnd = ends[key] ?? 0;
        result[key] = (result[key] ?? 0) + Math.max(0, end - Math.max(start, previousEnd)) / 1e6;
        ends[key] = Math.max(end, previousEnd);
      };
      for (const {stage, pathTrace, start, end} of intervals) {
        add('totalMs', start, end);
        if (pathTrace) add('pathTraceMs', start, end);
        if (stage === 'temporal') add('temporalMs', start, end);
        if (stage === 'denoise') add('denoiseMs', start, end);
        if (stage === 'present') add('presentMs', start, end);
      }
      return result;
    } catch {
      // A lost device or cancelled readback leaves this frame without GPU data.
    } finally {
      if (slot.read.mapState === 'mapped') slot.read.unmap();
      slot.busy = false;
    }
  }

  private getSlot(batch: Batch) {
    if (batch.slot) return batch.slot;
    let slot = this.slots.find(slot => !slot.busy);
    if (!slot && this.slots.length < SLOT_LIMIT) {
      slot = {
        query: this.device.createQuerySet({label: LABEL, type: 'timestamp', count: PASS_LIMIT * 2}),
        resolved: this.device.createBuffer({label: LABEL, size: OWN_BYTES, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC}),
        read: this.device.createBuffer({label: LABEL, size: READ_OWN_OFFSET + OWN_BYTES, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST}),
        busy: false,
      };
      this.slots.push(slot);
    }
    if (slot) slot.busy = true;
    return batch.slot = slot;
  }

  dispose() {
    this.disposed = true;
    this.discard();
    if (this.device.createCommandEncoder === this.instrumentEncoder) {
      if (this.originalDescriptor) Object.defineProperty(this.device, 'createCommandEncoder', this.originalDescriptor);
      else Reflect.deleteProperty(this.device, 'createCommandEncoder');
    }
    for (const {query, resolved, read} of this.slots) {
      query.destroy();
      resolved.destroy();
      read.destroy();
    }
    this.slots.length = 0;
  }
}
