import type WGPURayTracePass from './WGPURayTracePass.js';
import type {MaterialReadbacks} from './materialReceipt.js';
import type {ScratchPool} from './ScratchPool.js';
import {WGPUScratchBuffer} from './WGPUScratchBuffer.js';

export interface TileRow {buffer: GPUBuffer; offset: number}

// queue.writeBuffer precedes the whole submission. Upload the initial
// uniforms once, then advance scaleOffset.w between the interleaved rows
// with ordered copies. Each pass still resets and verifies its own queue.
export function encodeTraceTiles(
  device: GPUDevice, scratch: ScratchPool, encoder: GPUCommandEncoder,
  trace: WGPURayTracePass, readbacks: MaterialReadbacks, tiles: [number, number],
  x: number, y: number, step: number, count: number, clear: boolean, last: boolean,
  sample: number, querySet?: GPUQuerySet
) {
  let buffer: GPUBuffer | undefined;
  if (count > 1) {
    const rows = new Float32Array(count - 1);
    for (let i = 1; i < count; i++) rows[i - 1] = y + i * step;
    buffer = scratch.get('trace rows', () => new WGPUScratchBuffer(device, 'Trace tile rows')).get(rows.byteLength);
    device.queue.writeBuffer(buffer, 0, rows);
  }
  const queue = trace.materialQueue;
  let caustics = 0;
  for (let i = 0; i < count; i++) {
    trace.setSampleTiles(tiles[0], tiles[1], x, y + step * i);
    caustics |= trace.createPass(encoder, clear && i === 0, tiles, i === 0 && querySet ? {querySet} : undefined,
      sample, readbacks.waveBudget, i && buffer ? {buffer, offset: (i - 1) * Float32Array.BYTES_PER_ELEMENT} : undefined);
    if (queue) readbacks.capture(encoder, queue, last && i === count - 1);
  }
  return caustics;
}
