import {graphReceiptBytes} from './continuationLayout.js';

export interface MaterialReceipt { last: boolean; valid?: boolean; ready: Promise<void> }

// Count includes overflow attempts. Attempted ends at the last prepared range,
// so a new enqueue in the final wave also rejects the sample.
export function completeMaterialQueue(header: Uint32Array) {
  const [count, resume, attempted, evaluated, overflow, resumed, first, repeated, restored, missed, lights, mismatch] = header;
  return header.byteLength === graphReceiptBytes && resume > 0 && first <= attempted && repeated <= count &&
    count === attempted && count === evaluated && count === resumed && count === restored &&
    !(overflow || missed || lights || mismatch);
}

// Snapshot before the next tile or resident target can reset the shared queue.
// mapAsync must follow submission. A failed read is never evidence of success.
export function captureMaterialQueue(device: GPUDevice, encoder: GPUCommandEncoder, queue: GPUBuffer, last: boolean) {
  const copy = device.createBuffer({size: graphReceiptBytes, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST});
  encoder.copyBufferToBuffer(queue, 0, copy, 0, graphReceiptBytes);
  return () => {
    const ready = copy.mapAsync(GPUMapMode.READ).then(() => {
      receipt.valid = completeMaterialQueue(new Uint32Array(copy.getMappedRange()));
    }).catch(() => { receipt.valid = false; }).finally(() => copy.destroy());
    const receipt: MaterialReceipt = {last, ready};
    return receipt;
  };
}

// A batch may have a separate receipt for every tile. Only the trace loop
// may publish the sample or replay it after checking every result.
export function pendingMaterialChecks(receipts: MaterialReceipt[]) {
  if (receipts.length === 1) return receipts[0].valid === undefined ? receipts[0].ready : undefined;
  if (receipts.some(r => r.valid === undefined)) return Promise.all(receipts.map(r => r.ready));
}
