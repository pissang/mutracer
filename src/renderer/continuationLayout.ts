import {stateMembers, type GraphStateLayout} from './materialGraph/guideState.js';
import {graphTerminals} from './materialGraph/ir.js';
import {queuedResults} from './materialGraph/queuedResults.js';
import {MAX_DENOISING_GUIDE_DEPTH, MAX_GUIDE_LAYERS} from './denoisingGuidePolicy.js';
import {PATH_EVENTS_PER_BOUNCE, MAX_PATH_EVENTS_WGPU} from './pathLimits.js';
export type VolumeContinuation = 'compact' | 'count';
export type PathContinuation = VolumeContinuation | 'paged' | 'surface' | 'probeSurface' | 'probeBox';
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
// The material layout determines how many complete blocks fit in a binding.
export const compactHitGraphStride = CONTINUATION_BYTES + 4 * 16;
export const compactGraphStride = CONTINUATION_BYTES + 7 * 16;
export const framedGraphStride = compactGraphStride + 16;
export function graphRecordBytes(frames: boolean, fields: string[], state: GraphStateLayout = {}) {
  const base = state.compactHit ? compactHitGraphStride : frames ? framedGraphStride : compactGraphStride;
  return base + queuedResults(fields, frames, !!state.compactHit).bytes + stateMembers(state).bytes;
}
export const graphStride = graphRecordBytes(true, graphTerminals, {
  guides: 'pair', viewport: true, lightTree: true, medium: true, shading: true, coatNormal: true, tangent: true, vertexColor: true
});
// The camera can hit a graph once more after its last scatter. A volume
// walk also has its own primary query. A sharp sheet can trace both guide
// lobes, each crossing up to the alpha layer limit at every depth.
export function materialWaveLimit(bounces: number, volume: boolean, opaque: boolean,
  guideWalk = false, alpha = false, events = MAX_PATH_EVENTS_WGPU) {
  const limit = Math.min(events, bounces * PATH_EVENTS_PER_BOUNCE);
  if (volume) {
    // volumePrimary skips null sheets before the path event budget begins.
    const camera = alpha ? events : 1;
    const waves = camera + (opaque ? Math.min(limit, bounces) : limit) + 1;
    return guideWalk ? waves * 2 : waves;
  }
  if (opaque) return Math.min(limit, bounces) + 2;
  const layers = alpha ? MAX_GUIDE_LAYERS : 1;
  return limit + 1 + (guideWalk ? 2 * MAX_DENOISING_GUIDE_DEPTH * layers : 0);
}
export const materialWaves = materialWaveLimit(MAX_PATH_EVENTS_WGPU, false, false, true, true);
// Keep the portable binding requirement independent of the scratch ceiling.
export const graphMiB = 128;
export const graphMaxMiB = 2048;
export const argsBytes = 3 * Uint32Array.BYTES_PER_ELEMENT;
// Group consecutive tickets so a camera hit only touches the dense hit array.
export const graphBlock = WORKGROUP_SIZE * WORKGROUP_SIZE;
export function graphSlotsForStride(stride: number, bytes: number = graphBytes): number {
  return Math.floor((bytes - graphHeader) / (stride * graphBlock)) * graphBlock;
}
export const graphCapacity = graphSlotsForStride(graphStride, graphMiB * 1024 * 1024 - argsBytes);
// Only an initial camera invocation can need a new slot. Subsequent
// waves append tickets but keep the original slot until the path finishes.
export function claimTicket(task: 'surface' | 'guide') {
  return `let ticket = atomicAdd(&graphQ.count, 1u);
  let cap = graphSlots();
  if (ticket - graphQ.attempted >= cap) { atomicAdd(&graphQ.other,1u); return${task === 'surface' ? ' true' : ''}; }`;
}
export function graphSlot(index: string, part: 'hits' | 'outputs' | 'tails' | 'guides' = 'hits') {
  return `graphQ.blocks[(${index}) / ${graphBlock}u].${part}[(${index}) % ${graphBlock}u]`;
}
export const graphBytes = graphHeader + graphCapacity * graphStride;

export const defaultMiB = 64;
const budget = defaultMiB * 1024 * 1024;
export const continuationCapacity = Math.floor((budget - CONTINUATION_HEADER_BYTES - argsBytes) / CONTINUATION_BYTES);
export const bufferBytes = CONTINUATION_HEADER_BYTES + CONTINUATION_BYTES * continuationCapacity;

// Alpha cutouts and shadow catchers can expose another queried surface.
export const QUERY_LAYERS = 32;
export function queryWaves(layered: boolean) { return layered ? QUERY_LAYERS : 1; }

// Native render passes share the path header and reset kernel with compute.
// Resume uses a packed raster independent of the original frame dimensions.
// The resume word starts at 1 for compute or the raster width for a draw.
// Each further nonempty graph wave increments it. Even an empty first
// wave must mark the indirect pass as a resume.
export const resumeWidth = 1024;
export const drawArgsBytes = 4 * Uint32Array.BYTES_PER_ELEMENT;
export function continuationDispatch(edge: number, includeDraw = false, graph = false, controlGroup = 0) {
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
      ${graph ? graphCounters + ' ' : ''}records: array<array<vec4u, ${(graph ? compactHitGraphStride : CONTINUATION_BYTES) / 16}>>
    }
    @group(${controlGroup}) @binding(0) var<storage, read_write> q: Header;
    @group(${controlGroup}) @binding(1) var<storage, read_write> args: array<u32>;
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
      q.resume = ${graph ? 'max(1u, q.resume + u32(valid != 0u))' : '1u'};
      args[0] = (valid + ${lanes - 1}u) / ${lanes}u;
      args[1] = 1u; args[2] = 1;
    }${includeDraw ? /* wgsl */ `
    @compute @workgroup_size(1) fn prepareDraw() {
      ${range}
      // Use the same enclosing viewport at every stride. Only live rows are drawn.
      let capacity = arrayLength(&q.records);
      let width = ${resumeWidth}u;
      q.resume = ${graph ? 'max(width, q.resume + u32(valid != 0u))' : 'width'};
      let rows = (valid + width - 1u) / width;
      let height = (capacity + width - 1u) / width;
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
