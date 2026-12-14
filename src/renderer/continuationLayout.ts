export type VolumeContinuation = 'compact' | 'count';
export const CONTINUATION_BINDING = 15;
// The producer and both dispatch stages bind the same header. The runtime
// array starts on the next 16-byte boundary; reflection checks that offset.
export const queueHeaderFields = /* wgsl */ `
  count: atomic<u32>, resume: u32, attempted: u32,
  medium: atomic<u32>, other: atomic<u32>, resumed: atomic<u32>,`;
export const CONTINUATION_HEADER_BYTES = 32;
export const CONTINUATION_BYTES = 128;
export const argsBytes = 3 * Uint32Array.BYTES_PER_ELEMENT;
const budget = 64 * 1024 * 1024;
export const continuationCapacity = Math.floor((budget - CONTINUATION_HEADER_BYTES - argsBytes) / CONTINUATION_BYTES);
export const bufferBytes = CONTINUATION_HEADER_BYTES + CONTINUATION_BYTES * continuationCapacity;

// Metal's guarded 8x4 entry covers a logical square in two rows of groups.
export function continuationDispatch(edge: number, rows = 1) {
  const lanes = edge * edge;
  return /* wgsl */ `
    struct Header {${queueHeaderFields} }
    @group(0) @binding(0) var<storage, read_write> q: Header;
    @group(0) @binding(1) var<storage, read_write> args: array<u32>;
    @compute @workgroup_size(1) fn reset() {
      atomicStore(&q.count, 0u);
      q.resume = 0u;
      atomicStore(&q.medium, 0u);
      atomicStore(&q.other, 0u);
      atomicStore(&q.resumed, 0u);
    }
    @compute @workgroup_size(1) fn prepare() {
      q.attempted = atomicLoad(&q.count);
      let valid = min(q.attempted, ${continuationCapacity}u);
      atomicStore(&q.count, valid);
      q.resume = 1u;
      args[0] = (valid + ${lanes - 1}u) / ${lanes}u;
      args[1] = ${rows}u; args[2] = 1;
    }`;
}
