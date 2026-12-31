import {CONTINUATION_BINDING, graphBins, graphBlock, graphSlot, graphCapacity, graphCounters, queueHeaderFields, WORKGROUP_SIZE} from '../continuationLayout.js';
import {materialBufferWgsl} from '../materialLayoutSchema.js';
import {queuedResults, resultSlot, terminalNames} from './queuedResults.js';
import {type GraphIR} from './ir.js';

// Both shaders address the same storage, including optional tangent frames
// and the smaller random state for volume paths.
interface QueueLayout {
    frames: boolean;
    volume: boolean;
    fields: string[];
}

function queue({frames, volume, fields}: QueueLayout) {
    return /* wgsl */ `
// Volume queues only use indexed Sobol samples. The hash counter is
// sufficient even after a scatter. Keep the surface record independent.
struct GraphHit {
  position: vec3f, material: i32,
  normal: vec3f, bx: f32,
  uv: vec4f,
  color: vec3f, roughness: f32,
  face: vec3f, distance: f32,
  shadow: vec3f, source: i32,
${volume ? '' : '  rng: vec4u,'}
  pixel: u32, counter: u32, triangle: i32, instance: i32,
  ${frames ? 'geomT: vec3f, by: f32, geomB: vec3f, layer: i32,' : 'by: f32, layer: i32,'}
  ${queuedResults(fields).members}
}
// The integrator can reconstruct the initial path without loading this state.
struct GraphPath {
  origin: vec3f, near: f32,
  direction: vec3f, order: i32,
  li: vec3f, alpha: f32,
  beta: vec3f, pdf: f32,
  albedo: vec3f, tr: f32,
  normal: vec3f, flags: u32,
}
struct GraphTail {
  shading: vec3f, firstIndex: u32,
  extra: vec3f, secondIndex: u32,
  meshTangent: vec3f, sampling: u32,
  vertexColor: vec3f, bounce: u32,
  origin: vec3f, maximum: f32,
  path: GraphPath,
}
struct GraphBlock {
  hits: array<GraphHit, ${graphBlock}>,
  tails: array<GraphTail, ${graphBlock}>,
}
struct GraphQueue { ${queueHeaderFields}
  ${graphCounters} blocks: array<GraphBlock>
}
@group(3) @binding(${CONTINUATION_BINDING}) var<storage, read_write> graphQ: GraphQueue;
// Keep the same ticket limit as the host and indirect dispatch, even when
// omitting tangent frames leaves room for extra records.
fn graphSlots() -> u32 {
  return min(arrayLength(&graphQ.blocks) * ${graphBlock}u, ${graphCapacity}u);
}
// Only indices circulate. Current and following waves have at most capacity
// tickets each, so the two live ranges never overlap. First hits own their slots.
fn graphLane(g: vec3u) -> u32 {
  return g.x * ${WORKGROUP_SIZE}u + g.y;
}
// The opposite half of the index ring is free until tracing resumes.
fn sortedTicket(lane: u32) -> u32 {
  return graphQ.first + graphSlots() + lane;
}
fn readGraphIndex(ticket: u32) -> u32 {
  let cap = graphSlots();
  let i = ticket % (cap * 2u);
  if (i < cap) { return ${graphSlot('i', 'tails')}.firstIndex; }
  return ${graphSlot('i-cap', 'tails')}.secondIndex;
}
fn graphIndex(ticket: u32) -> u32 {
  if (graphQ.first == 0u) { return ticket; }
  return readGraphIndex(ticket);
}
fn writeGraphIndex(ticket: u32, index: u32) {
  let cap = graphSlots();
  let i = ticket % (cap * 2u);
  if (i < cap) { ${graphSlot('i', 'tails')}.firstIndex = index; }
  else { ${graphSlot('i-cap', 'tails')}.secondIndex = index; }
}
`;
}
export function graphOrdering() {
    return /* wgsl */ `// Bins affect locality only. Programs sharing a bin still use their own IDs.
fn graphBin(index: u32) -> u32 {
  return u32(graphId(${graphSlot('index')}.material)) % ${graphBins}u;
}
@compute @workgroup_size(${WORKGROUP_SIZE},${WORKGROUP_SIZE},1)
fn countHits(@builtin(global_invocation_id) g: vec3u) {
  let ticket = graphQ.first + graphLane(g);
  if (ticket >= graphQ.attempted) { return; }
  let index = graphIndex(ticket);
  let bin = graphBin(index);
  let rank = atomicAdd(&graphQ.bins[bin], 1u);
  // Color is unused until graphPass. Both integers fit exactly in f32.
  ${graphSlot('index')}.color = vec3f(f32(rank), f32(bin), 0.);
}
@compute @workgroup_size(${WORKGROUP_SIZE},${WORKGROUP_SIZE},1)
fn orderHits(@builtin(global_invocation_id) g: vec3u) {
  let ticket = graphQ.first + graphLane(g);
  if (ticket >= graphQ.attempted) { return; }
  let index = graphIndex(ticket);
  let pair = vec2u(${graphSlot('index')}.color.xy);
  var offset = pair.x;
  for (var i = 0u; i < pair.y; i++) { offset += atomicLoad(&graphQ.bins[i]); }
  writeGraphIndex(sortedTicket(offset), index);
}
`;
}
// Fixed program indices follow the positive specialized IDs. The negative
// header address itself changes when an edit adds or removes parameter slots.
export function graphId(specialized: number) {
    return `fn graphId(material: i32) -> i32 {
  let id = i32(materialsBuffer[material]._padding1);
  if (id < 0) { return ${specialized} + i32(materialsBuffer[-id].normalMapScale.x); }
  return id;
}\n`;
}
export function deferredTrace(layout: QueueLayout, coat: boolean) {
    const {frames, volume} = layout;
    return queue(layout) + /* wgsl */ `
var<private> graphSuspended: bool;
var<private> graphFast: bool;
var<private> graphMiss: bool;
var<private> graphSave: u32;
var<private> graphMax: f32;
var<private> graphTr: f32;
var<private> graphEligible: bool;
var<private> graphAlbedo: vec3f;
var<private> graphNormal: vec3f;
var<private> graphLast: u32;
var<private> graphReady: bool;
fn sameBits(a:vec3f,b:vec3f) -> bool {
  return all(bitcast<vec3u>(a)==bitcast<vec3u>(b));
}
fn saveSurface(si:ptr<function,SurfaceInteraction>, layer:i32) -> bool {
  if (!(*si).hit) { return false; }
  let material = (*si).materialIndex;
  if (materialsBuffer[material]._padding1 == 0.0) { return false; }
  graphSuspended = true;
  let ticket = atomicAdd(&graphQ.count, 1u);
  let cap = graphSlots();
  if (ticket - graphQ.attempted >= cap) { atomicAdd(&graphQ.other,1u); return true; }
  var index = ticket;
  if (graphLast != 0u) {
    // This invocation has finished reading its previous hit and result.
    index = graphLast - 1u;
    writeGraphIndex(ticket, index);
    atomicAdd(&graphQ.repeated,1u);
  }
  graphSave = index + 1u;
  let h = &${graphSlot('index')};
  let tail = &${graphSlot('index', 'tails')};
  if (USE_NORMAL_MAPS) { (*tail).shading = (*si).normal; }${coat ? `
  if (USE_COAT_NORMAL_MAPS) { (*tail).extra = (*si).coatNormal; }` : ''}
  // Reject this sample if a pre-material frame, medium or mapped normal
  // cannot be represented by the compact layout. No tolerance or rounding.
  if ((!USE_NORMAL_MAPS && !sameBits((*si).normal, (*si).vertexNormal)) ||${coat ? ` (!USE_COAT_NORMAL_MAPS && !sameBits((*si).coatNormal, (*si).vertexNormal)) ||` : ''}${frames ? `
      !sameBits((*si).directionTangent, (*si).geometryTangent) ||
      !sameBits((*si).directionBitangent, (*si).geometryBitangent) ||` : ''}
      (*si).mediumType != 0 || bitcast<u32>((*si).mediumAnisotropy) != 0u ||
      !sameBits((*si).mediumExtinction,vec3f(0)) || !sameBits((*si).mediumScattering,vec3f(0))) {
    atomicAdd(&graphQ.mismatch,1u);
  }
  (*h).pixel = samplingPixel.x + samplingPixel.y * u32(rtUniform.outputSize.x);
  (*h).instance = (*si).instanceIndex; (*h).triangle = (*si).triangleIndex;
  ${volume ? '' : '(*h).rng = s0; '}(*h).counter = hashedCounter;
  (*h).material = material;
  (*h).position = (*si).position; (*h).normal = (*si).vertexNormal;
${frames ? '  (*h).geomT = (*si).geometryTangent; (*h).geomB = (*si).geometryBitangent;' : ''}
  (*h).uv = vec4f((*si).uv,(*si).uv1);
  (*h).distance = (*si).rayT; (*h).source = (*si).sourceOrder;
  (*h).face = (*si).faceNormal; (*h).shadow = (*si).shadowOffset;
  if (USE_TANGENT) { (*tail).meshTangent = (*si).tangent; }
  (*h).bx = (*si).barycentrics.x; (*h).by = (*si).barycentrics.y;
  if (USE_VERTEX_COLOR) { (*tail).vertexColor = (*si).vertexColor; }
${volume ? `  if (layer >= 0) {
    // volumePrimary runs before shading, guide setup or a medium transition.
    // main reconstructs the initial bounce and surface flags on resume.
    (*h).layer = layer;
  }` : ''}
  return true;
}
fn restoreSurface(si:ptr<function,SurfaceInteraction>) {
  let h = &${graphSlot('graphLast-1u')};
  let tail = &${graphSlot('graphLast-1u', 'tails')};
  (*si).hit = true;
  (*si).instanceIndex = (*h).instance; (*si).materialIndex = (*h).material;
  (*si).triangleIndex = (*h).triangle;
  (*si).position = (*h).position; (*si).vertexNormal = (*h).normal;
${frames ? '  (*si).geometryTangent = (*h).geomT; (*si).geometryBitangent = (*h).geomB;' : ''}
  (*si).uv = (*h).uv.xy; (*si).uv1 = (*h).uv.zw;
  (*si).normal = (*h).normal;
  if (USE_NORMAL_MAPS) { (*si).normal = (*tail).shading; }${coat ? `
  (*si).coatNormal = (*h).normal;
  if (USE_COAT_NORMAL_MAPS) { (*si).coatNormal = (*tail).extra; }` : ''}
  (*si).rayT = (*h).distance; (*si).sourceOrder = (*h).source;
  (*si).faceNormal = (*h).face; (*si).shadowOffset = (*h).shadow;
  if (USE_TANGENT) { (*si).tangent = (*tail).meshTangent; }${frames ? ' (*si).directionTangent = (*h).geomT; (*si).directionBitangent = (*h).geomB;' : ''}
  (*si).barycentrics = vec2f((*h).bx,(*h).by);
  (*si).vertexColor = vec3f(1.0);
  if (USE_VERTEX_COLOR) { (*si).vertexColor = (*tail).vertexColor; }
${volume ? `  // Secondary paths restore their counter along with the path state.
  if (!graphFast) {
    hashedCounter = (*h).counter;
  }` : ''}
  atomicAdd(&graphQ.fast,1u);
}
fn graphRequest(material: i32) -> u32 {
  let index = graphLast-1u;
  if (!graphReady || ${graphSlot('index')}.material != material) {
    atomicAdd(&graphQ.mismatch,1u); graphSuspended = true; return 0u;
  }
  graphReady = false;
  return index;
}
`;
}

function storeResults(g: GraphIR) {
    return terminalNames(g).map(field => `(*h).${resultSlot(field)} = r.${field};`).join(' ');
}

export function deferredModule(helpers: string, functions: string, structures: GraphIR[], layout: QueueLayout, direct: boolean) {
    const {frames} = layout;
    const tangents = frames ? 'normalize((*h).geomT),normalize((*h).geomB)' : 'vec3f(1,0,0),vec3f(0,1,0)';
    return /* wgsl */ `
${materialBufferWgsl()}
@group(0) @binding(1) var<storage, read> instancesBuffer: array<vec4f>;
@group(0) @binding(3) var<storage, read> materialsBuffer: array<MaterialBuffer>;
${queue(layout)}

${helpers}
${functions}
@compute @workgroup_size(${WORKGROUP_SIZE},${WORKGROUP_SIZE},1)
fn graphPass(@builtin(global_invocation_id) g: vec3u) {
  let lane = graphLane(g);${direct ? '' : `
  // Only orderHits consumes the histogram. Even a partial final group
  // launches enough lanes to clear all bins for the following wave.
  if (lane < ${graphBins}u) { atomicStore(&graphQ.bins[lane], 0u); }`}
  if (graphQ.first + lane >= graphQ.attempted) { return; }
${direct ? '  let index = graphIndex(graphQ.first + lane);' : `  let index = readGraphIndex(sortedTicket(lane));`}
  // Sorting is local to evaluation. Resume keeps the original ticket
  // order, including implicit first-wave indices. Results stay in place.
  let h = &${graphSlot('index')};
  let id = graphId((*h).material);
  let base = i32(materialsBuffer[(*h).material]._padding2)+2;
  if (id <= 0 || id > ${structures.length}) { atomicAdd(&graphQ.mismatch, 1u); return; }
  let instance = (*h).instance;
${structures.map((graph, i) => `  if (id == ${i + 1}) {
    let r = mx_eval_${i + 1}(base,(*h).uv.xy,(*h).uv.zw,(*h).position,(*h).normal,${tangents},mx_w2l(instance),mx_l2w(instance),MXResult());
    ${storeResults(graph)}
  }`).join('\n')}
  atomicAdd(&graphQ.medium, 1u);
}
`;
}
