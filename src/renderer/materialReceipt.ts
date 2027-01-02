import type {GPUReadbackPool} from './GPUReadbackPool.js';
import {materialWaves, graphCapacity, graphSlotsForStride, graphStride, graphReceiptBytes, WORKGROUP_SIZE} from './continuationLayout.js';

// Reduce tiles by priority. A fault in any tile outranks unfinished work.
export enum MaterialStatus { Empty, Single, Repeated, Overflow, More, Invalid }
export interface MaterialReceipt { completed: number; peak?: number; waves?: number; status?: MaterialStatus; ready: Promise<void> }

function check(header: Uint32Array, budget: number, sparseSlots = 0) {
  const [count, resume, attempted, evaluated, overflow, resumed, first, repeated, restored, missed, lights, mismatch] = header;
  if (header.byteLength !== graphReceiptBytes || !resume || resume > materialWaves || (budget && resume > budget)) return MaterialStatus.Invalid;
  // A saturated first wave stops before evaluation. Only that exact
  // receipt can be replayed with the conservative grid.
  if (sparseSlots && resume === 1 && overflow && count === sparseSlots + overflow && !attempted && !evaluated &&
      !resumed && !first && !repeated && !restored && !missed && !lights && !mismatch) return MaterialStatus.Overflow;
  if (first > attempted || repeated > count ||
      attempted !== evaluated || attempted !== resumed || attempted !== restored ||
      overflow || missed || lights || mismatch) return MaterialStatus.Invalid;
  // A nonempty wave after the first needs at least one repeat. Each
  // original ticket can be revisited at most once per subsequent wave.
  if (count === attempted) {
    if (resume - 1 > repeated || count > (count - repeated) * resume) return MaterialStatus.Invalid;
    return repeated ? MaterialStatus.Repeated : count ? MaterialStatus.Single : MaterialStatus.Empty;
  }
  // Only the last attempted wave can have produced outstanding tickets.
  // One path can produce at most one new ticket in a wave.
  if (budget && resume === budget && count > attempted && count - attempted <= attempted - first &&
      repeated < count && (budget === 1 ? !first && count === attempted + repeated :
        first > 0 && count - first <= repeated)) return MaterialStatus.More;
  return MaterialStatus.Invalid;
}

export function completeMaterialQueue(header: Uint32Array) {
  return check(header, 0) !== MaterialStatus.Invalid;
}

// Subdivide the interleaved row grid before a fully covered tile can
// overflow. An adaptive tile is a whole workgroup, including its padding.
export function materialTileParts(width: number, height: number, columns: number, rows: number, slots = graphCapacity) {
  const tileWidth = Math.ceil(width / columns);
  const lines = Math.max(1, Math.floor(slots / tileWidth));
  const lanes = WORKGROUP_SIZE * WORKGROUP_SIZE;
  const groups = Math.ceil(width / WORKGROUP_SIZE) * Math.ceil(height / WORKGROUP_SIZE);
  return Math.max(1, Math.ceil(height / (rows * lines)), Math.ceil(groups / (rows * columns * Math.floor(slots / lanes))));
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
  private budget = 0;
  private waves = 0;
  private peak = 0;
  private lastPeak = 0;
  private partialPeak = 0;
  private replayable = false;
  private sparseSlots = 0;
  private scale = 1;
  private transmission = false;

  beginBatch(samples: number, varyingPairs = false, transmission = false) {
    // A newly transparent surface can expose a much deeper graph walk.
    // Measure it once before speculating with the opaque frame's budget.
    if (transmission && !this.transmission) {
      this.history = MaterialStatus.Empty;
      this.waves = 0;
    }
    this.transmission = transmission;
    this.sparseSlots = 0;
    this.replayable = samples === 0;
    // Zero requests the full path bound, including on retry. A new jitter
    // can send both guide branches back to a graph even at one sample per
    // frame. Allow one revisit per branch, as for a multi-sample batch.
    this.budget = 0;
    if (!this.replayable || this.history === MaterialStatus.More) return;
    if (this.history === MaterialStatus.Single) this.budget = varyingPairs || this.transmission ? 3 : 1;
    else if (this.waves > 1) this.budget = this.waves + 1;
  }

  tileParts(width: number, height: number, columns: number, rows: number, stride = graphStride, bytes?: number) {
    const slots = graphSlotsForStride(stride, bytes);
    const parts = materialTileParts(width, height, columns, rows, slots);
    // A partially covered image may still need several full queues. Use
    // the busiest tile to size the grid, just as for a single sparse tile.
    const tiles = columns * rows;
    const selected = this.replayable && this.peak ? Math.min(parts, Math.ceil(this.peak / (slots * tiles))) : parts;
    const sparseSlots = selected < parts ? slots : 0;
    const scale = selected * tiles;
    // Each previous tile was submitted before the next tile's grid is
    // selected. Only share a mapping between compatible receipt headers.
    if (this.scale !== scale || this.sparseSlots !== sparseSlots) this.submitted();
    this.scale = scale;
    this.sparseSlots = sparseSlots;
    return selected;
  }

  get waveBudget() { return this.budget; }

  private batch?: Promise<void>;

  // Keep the identity through settlement so the loop can distinguish a
  // delayed callback from the current batch, even on the same target.
  pendingBatch(includePartial = false) {
    if (!this.receipts.length || (!includePartial && !this.receipts.some(receipt => receipt.completed > 0))) return undefined;
    return this.batch ??= this.receipts.length === 1 ? this.receipts[0].ready :
      Promise.all(this.receipts.map(receipt => receipt.ready)).then(() => {});
  }

  consume() {
    let peak = 0, completed = 0, status = MaterialStatus.Empty, waves = 0;
    for (const receipt of this.receipts) {
      if (receipt.status === undefined) return 'pending';
      completed += receipt.completed;
      waves = Math.max(waves, receipt.waves ?? 0);
      peak = Math.max(peak, receipt.peak ?? 0);
      status = Math.max(status, receipt.status);
    }
    this.batch = undefined;
    this.receipts.length = 0;
    this.observePeak(peak, completed > 0 && status <= MaterialStatus.Repeated);
    // A full first wave says nothing about the repeat budget.
    if (status === MaterialStatus.Overflow) return 'retry';
    this.waves = Math.max(this.waves, waves);
    if (this.history === MaterialStatus.More) this.history = MaterialStatus.Repeated;
    this.history = Math.max(this.history, status);
    return status === MaterialStatus.Invalid ? 'invalid' : status === MaterialStatus.More ? 'retry' : completed;
  }

  private observePeak(peak: number, complete: boolean) {
    this.partialPeak = Math.max(this.partialPeak, peak);
    if (!complete) {
      this.peak = Math.max(this.peak, peak);
      return;
    }
    // Keep two observations so alternating views retain the larger grid.
    // On a push-in, leave room for two increments: projected area can
    // accelerate, and an overflow would replay the entire unpublished batch.
    const growth = this.lastPeak ? Math.max(0, this.partialPeak - this.lastPeak) : 0;
    this.peak = Math.max(this.lastPeak, this.partialPeak + 2 * growth);
    this.lastPeak = this.partialPeak;
    this.partialPeak = 0;
  }

  private active?: GPUBuffer;
  private count = 0;
  private completed = 0;

  constructor(private pool: GPUReadbackPool) {}

  reset() {
    this.batch = undefined;
    this.partialPeak = 0;
    // A failed encode may leave a partially populated buffer.
    if (this.active) this.pool.discard(this.active);
    this.active = undefined;
    this.count = this.completed = this.receipts.length = 0;
  }

  // Never map a buffer containing copies in an unfinished encoder.
  groupSize(remaining: number) {
    if (this.count === headersPerReadback) this.submitted();
    return Math.min(remaining, headersPerReadback - this.count);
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
    const {count, completed, budget, sparseSlots, scale} = this;
    this.active = undefined;
    this.count = this.completed = 0;
    const ready = copy.mapAsync(GPUMapMode.READ, 0, count * graphReceiptBytes).then(() => {
      const data = copy.getMappedRange(0, count * graphReceiptBytes);
      let peak = 0, status = MaterialStatus.Empty;
      for (let i = 0; i < count; i++) {
        const header = new Uint32Array(data, i * graphReceiptBytes, graphReceiptBytes / Uint32Array.BYTES_PER_ELEMENT);
        const tile = check(header, budget, sparseSlots);
        status = Math.max(status, tile);
        receipt.waves = Math.max(receipt.waves ?? 0, header[1]);
        // Repeats reuse the first slot. An overflow invalidates the coverage
        // estimate even when a different tile also needs more waves.
        peak = tile === MaterialStatus.Overflow ? Infinity : Math.max(peak, (header[0] - header[7]) * scale);
      }
      receipt.peak = peak;
      receipt.status = status;
      this.pool.release(copy);
    }).catch(() => { receipt.status = MaterialStatus.Invalid; this.pool.discard(copy); });
    const receipt: MaterialReceipt = {completed, ready};
    this.batch = undefined;
    this.receipts.push(receipt);
  }
}

// A batch may have a separate receipt for every tile. Only the trace loop
// may publish the sample or replay it after checking every result.
export function pendingMaterialChecks(receipts: MaterialReceipt[]) {
  if (receipts.length === 1) return receipts[0].status === undefined ? receipts[0].ready : undefined;
  if (receipts.some(r => r.status === undefined)) return Promise.all(receipts.map(r => r.ready));
}
