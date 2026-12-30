export type VolumeContinuation = 'compact' | 'count';
export type PathContinuation = VolumeContinuation | 'surface' | 'probeSurface' | 'probeBox';
// Leave enough work after the split to amortize the indirect dispatch.
export function supportsSurfaceDepth(bounces: number) { return bounces >= 6; }
export const WORKGROUP_SIZE = 8;
export const surveyLanes = 32;
export const probeGroups = 2048;
export const probeMasks = {LIVE: 0, ELIGIBLE: 1, MEDIUM: 2, TAIL: 3};
export const probeWords = Object.keys(probeMasks).length;
export const CONTINUATION_BINDING = 15;
// The producer and both dispatch stages bind the same header. The runtime
// array starts on the next 16-byte boundary; reflection checks that offset.
export const queueHeaderFields = /* wgsl */ `
  count: atomic<u32>, resume: u32, attempted: u32,
  medium: atomic<u32>, other: atomic<u32>, resumed: atomic<u32>,`;
export const CONTINUATION_HEADER_BYTES = 32;
export const CONTINUATION_BYTES = 128;
export const argsBytes = 3 * Uint32Array.BYTES_PER_ELEMENT;
export const defaultMiB = 64;
const budget = defaultMiB * 1024 * 1024;
export const continuationCapacity = Math.floor((budget - CONTINUATION_HEADER_BYTES - argsBytes) / CONTINUATION_BYTES);
export const bufferBytes = CONTINUATION_HEADER_BYTES + CONTINUATION_BYTES * continuationCapacity;

// Native render passes share the path header and reset kernel with compute.
// Resume uses a packed raster independent of the original frame dimensions.
export const resumeWidth = 1024;
export const drawArgsBytes = 4 * Uint32Array.BYTES_PER_ELEMENT;
export function continuationDispatch(edge: number, includeDraw = false) {
  const lanes = edge * edge;
  return /* wgsl */ `
    struct Header {${queueHeaderFields}
      records: array<array<vec4u, ${CONTINUATION_BYTES / 16}>>
    }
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
      let valid = min(q.attempted, arrayLength(&q.records));
      atomicStore(&q.count, valid);
      q.resume = 1u;
      args[0] = (valid + ${lanes - 1}u) / ${lanes}u;
      args[1] = 1u; args[2] = 1;
    }${includeDraw ? /* wgsl */ `
    @compute @workgroup_size(1) fn prepareDraw() {
      q.attempted = atomicLoad(&q.count);
      let capacity = arrayLength(&q.records);
      let valid = min(q.attempted, capacity);
      atomicStore(&q.count, valid);
      q.resume = ${resumeWidth}u;
      let rows = (valid + q.resume - 1u) / q.resume;
      let height = (capacity + q.resume - 1u) / q.resume;
      // The vertex shader needs both heights to clip a single quad. Pack
      // them in firstVertex, leaving the indirect firstInstance at zero.
      args[0] = 6u;
      args[1] = min(1u, valid);
      args[2] = ((height << 16u) | rows) * 6u;
      args[3] = 0u;
    }` : ''}`;
}
