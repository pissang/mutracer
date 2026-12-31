import {graphTerminals} from './materialGraph/ir.js';
import {queuedResults} from './materialGraph/queuedResults.js';
export {PATH_EVENTS_PER_BOUNCE} from './pathLimits.js';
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
export const graphReceiptBytes = CONTINUATION_HEADER_BYTES + 16;
export const graphBins = 32;
export const graphHeader = graphReceiptBytes + graphBins * Uint32Array.BYTES_PER_ELEMENT;
export const graphCounters = `first: u32, repeated: atomic<u32>, fast: atomic<u32>,
      misses: atomic<u32>, lights: atomic<u32>, mismatch: atomic<u32>,
      bins: array<atomic<u32>, ${graphBins}>,`;
// Reserve the full stride on both hosts so changes to frame requirements
// never resize a live queue. The dispatch kernels read only the header.
export const compactGraphStride = CONTINUATION_BYTES + 12 * 16;
export const framedGraphStride = compactGraphStride + 16;
export const graphStride = framedGraphStride + queuedResults(graphTerminals).bytes;
export const materialWaves = 24;
export const graphMiB = 128;
export const argsBytes = 3 * Uint32Array.BYTES_PER_ELEMENT;
// Group consecutive tickets so a camera hit only touches the dense hit array.
export const graphBlock = WORKGROUP_SIZE * WORKGROUP_SIZE;
export const graphCapacity = Math.floor((graphMiB * 1024 * 1024 - graphHeader - argsBytes) / (graphStride * graphBlock)) * graphBlock;
export function graphSlot(index: string, part: 'hits' | 'tails' = 'hits') {
  return `graphQ.blocks[(${index}) / ${graphBlock}u].${part}[(${index}) % ${graphBlock}u]`;
}
export const graphBytes = graphHeader + graphCapacity * graphStride;
export const defaultMiB = 64;
const budget = defaultMiB * 1024 * 1024;
export const continuationCapacity = Math.floor((budget - CONTINUATION_HEADER_BYTES - argsBytes) / CONTINUATION_BYTES);
export const bufferBytes = CONTINUATION_HEADER_BYTES + CONTINUATION_BYTES * continuationCapacity;

// Native render passes share the path header and reset kernel with compute.
// Resume uses a packed raster independent of the original frame dimensions.
export const resumeWidth = 1024;
export const drawArgsBytes = 4 * Uint32Array.BYTES_PER_ELEMENT;
export function continuationDispatch(edge: number, includeDraw = false, graph = false) {
  const lanes = edge * edge;
  const computeOffset = drawArgsBytes / Uint32Array.BYTES_PER_ELEMENT;
  // Tickets are cumulative. A path can enqueue at most once per wave.
  const range = graph ? `q.first = q.attempted;
      // An overflow leaves holes in the ticket stream. Stop this sample before reading them.
      q.attempted = select(q.first, atomicLoad(&q.count), atomicLoad(&q.other) == 0u);
      let valid = q.attempted - q.first;` : `q.attempted = atomicLoad(&q.count);
      let valid = min(q.attempted, arrayLength(&q.records));
      atomicStore(&q.count, valid);`;
  return /* wgsl */ `
    struct Header {${queueHeaderFields}
      ${graph ? graphCounters + ' ' : ''}records: array<array<vec4u, ${(graph ? graphStride : CONTINUATION_BYTES) / 16}>>
    }
    @group(0) @binding(0) var<storage, read_write> q: Header;
    @group(0) @binding(1) var<storage, read_write> args: array<u32>;
    @compute @workgroup_size(${graph ? graphBins : 1}) fn reset(@builtin(local_invocation_index) lane: u32) {${graph ? `
      atomicStore(&q.bins[lane], 0u);
      if (lane != 0u) { return; }` : ''}
      atomicStore(&q.count, 0u);
      q.resume = 0u;${graph ? `
      q.first = 0u;
      q.attempted = 0u;
      atomicStore(&q.repeated, 0u);
      atomicStore(&q.fast, 0u);
      atomicStore(&q.misses, 0u);
      atomicStore(&q.lights, 0u);
      atomicStore(&q.mismatch, 0u);` : ''}
      atomicStore(&q.medium, 0u);
      atomicStore(&q.other, 0u);
      atomicStore(&q.resumed, 0u);
    }
    @compute @workgroup_size(1) fn prepare() {
      ${range}
      q.resume = 1u;
      args[0] = (valid + ${lanes - 1}u) / ${lanes}u;
      args[1] = 1u; args[2] = 1;
    }${includeDraw ? /* wgsl */ `
    @compute @workgroup_size(1) fn prepareDraw() {
      ${range}
      let capacity = arrayLength(&q.records);
      q.resume = ${resumeWidth}u;
      let rows = (valid + q.resume - 1u) / q.resume;
      let height = (capacity + q.resume - 1u) / q.resume;
      // The vertex shader needs both heights to clip a single quad. Pack
      // them in firstVertex, leaving the indirect firstInstance at zero.
      args[0] = 6u;
      args[1] = min(1u, valid);
      args[2] = ((height << 16u) | rows) * 6u;
      args[3] = 0u;${graph ? `
      // The material pass consumes consecutive sorted hits, independently of the resume raster.
      args[${computeOffset}] = (valid + ${lanes - 1}u) / ${lanes}u;
      args[${computeOffset + 1}] = 1u;
      args[${computeOffset + 2}] = 1u;` : ''}
    }` : ''}`;
}
