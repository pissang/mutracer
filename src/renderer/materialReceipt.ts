import type {GPUReadbackPool} from './GPUReadbackPool.js';
import {graphCapacity, graphReceiptBytes, WORKGROUP_SIZE} from './continuationLayout.js';

// Reduce tiles by priority. A fault in any tile outranks unfinished work.
export enum MaterialStatus { Empty, Single, Repeated, More, Invalid }
export interface MaterialReceipt { completed: number; status?: MaterialStatus; ready: Promise<void> }

function check(header: Uint32Array, singleWave: boolean) {
  const [count, resume, attempted, evaluated, overflow, resumed, first, repeated, restored, missed, lights, mismatch] = header;
  if (header.byteLength !== graphReceiptBytes || !resume || first > attempted || repeated > count ||
      attempted !== evaluated || attempted !== resumed || attempted !== restored ||
      overflow || missed || lights || mismatch) return MaterialStatus.Invalid;
  if (count === attempted) return repeated ? MaterialStatus.Repeated : count ? MaterialStatus.Single : MaterialStatus.Empty;
  // After one wave every outstanding ticket must be a repeat. Never
  // publish an incomplete sample, even if the first wave was valid.
  if (singleWave && !first && repeated > 0 && repeated <= attempted &&
      count === attempted + repeated) return MaterialStatus.More;
  return MaterialStatus.Invalid;
}

export function completeMaterialQueue(header: Uint32Array) {
  return check(header, false) !== MaterialStatus.Invalid;
}

// Subdivide the interleaved row grid before a fully covered tile can
// overflow. An adaptive tile is a whole workgroup, including its padding.
export function materialTileParts(width: number, height: number, columns: number, rows: number) {
  const tileWidth = Math.ceil(width / columns);
  const lines = Math.max(1, Math.floor(graphCapacity / tileWidth));
  const lanes = WORKGROUP_SIZE * WORKGROUP_SIZE;
  const groups = Math.ceil(width / WORKGROUP_SIZE) * Math.ceil(height / WORKGROUP_SIZE);
  return Math.max(1, Math.ceil(height / (rows * lines)), Math.ceil(groups / (rows * columns * Math.floor(graphCapacity / lanes))));
}

// A receipt is 48 bytes, aligned for both buffer copies and mapped ranges.
// Each tile still has its own header, but one map covers a group of submissions.
const headersPerReadback = 64;
export const materialReadbackBytes = graphReceiptBytes * headersPerReadback;

// Only idle buffers are shared. A target owns its tiles and sample count
// until it has checked the entire batch, including any partial final tile.
export class MaterialReadbacks {
  readonly receipts: MaterialReceipt[] = [];
  // Only speculate on an unpublished first batch. A later batch may
  // already have accumulated samples that cannot be rolled back.
  private history = MaterialStatus.Empty;
  private short = false;

  beginBatch(samples: number) {
    this.short = samples === 0 && this.history === MaterialStatus.Single;
  }

  get singleWave() { return this.short; }

  consume() {
    let completed = 0, status = MaterialStatus.Empty;
    for (const receipt of this.receipts) {
      if (receipt.status === undefined) return 'pending';
      completed += receipt.completed;
      status = Math.max(status, receipt.status);
    }
    this.receipts.length = 0;
    this.history = Math.max(this.history, status);
    return status === MaterialStatus.Invalid ? 'invalid' : status === MaterialStatus.More ? 'retry' : completed;
  }

  private active?: GPUBuffer;
  private count = 0;
  private completed = 0;

  constructor(private pool: GPUReadbackPool) {}

  reset() {
    // A failed encode may leave a partially populated buffer.
    if (this.active) this.pool.discard(this.active);
    this.active = undefined;
    this.count = this.completed = this.receipts.length = 0;
  }

  capture(encoder: GPUCommandEncoder, queue: GPUBuffer, last: boolean) {
    if (this.count === headersPerReadback) this.submitted();
    const buffer = this.active ??= this.pool.acquire();
    encoder.copyBufferToBuffer(queue, 0, buffer, this.count * graphReceiptBytes, graphReceiptBytes);
    this.count++;
    if (last) this.completed++;
  }

  // All copies in this buffer must have been submitted. Mapping during
  // encoding would end the buffer's availability to subsequent submissions.
  submitted() {
    const copy = this.active;
    if (!copy) return;
    const {count, completed, short} = this;
    this.active = undefined;
    this.count = this.completed = 0;
    const ready = copy.mapAsync(GPUMapMode.READ, 0, count * graphReceiptBytes).then(() => {
      const data = copy.getMappedRange(0, count * graphReceiptBytes);
      let status = MaterialStatus.Empty;
      for (let i = 0; i < count; i++) {
        const header = new Uint32Array(data, i * graphReceiptBytes, graphReceiptBytes / Uint32Array.BYTES_PER_ELEMENT);
        status = Math.max(status, check(header, short));
      }
      receipt.status = status;
      this.pool.release(copy);
    }).catch(() => { receipt.status = MaterialStatus.Invalid; this.pool.discard(copy); });
    const receipt: MaterialReceipt = {completed, ready};
    this.receipts.push(receipt);
  }
}

// A batch may have a separate receipt for every tile. Only the trace loop
// may publish the sample or replay it after checking every result.
export function pendingMaterialChecks(receipts: MaterialReceipt[]) {
  if (receipts.length === 1) return receipts[0].status === undefined ? receipts[0].ready : undefined;
  if (receipts.some(r => r.status === undefined)) return Promise.all(receipts.map(r => r.ready));
}
