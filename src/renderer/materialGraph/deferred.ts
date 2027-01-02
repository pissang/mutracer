import {claimTicket, CONTINUATION_BINDING, graphBins, graphBlock, graphSlot, graphCounters, queueHeaderFields, WORKGROUP_SIZE} from '../continuationLayout.js';
import {guideStorage} from '../wgsl/chunks/queuedGuides.wgsl.js';
import {needsTailOriginRow, stateMembers, type GraphStateLayout} from './guideState.js';
import {compactGraphPassDecls, compactGraphPassLoad, graphGeometryNeeds, type CompactVertexConfig} from './compactHit.js';
import {materialBufferWgsl} from '../materialLayoutSchema.js';
import {queuedResults, resultSlot, terminalNames} from './queuedResults.js';
import {LANES} from './bytecode.js';
import {type GraphIR} from './ir.js';

// Both shaders address the same storage, including optional tangent frames.
export interface QueueLayout extends GraphStateLayout {
    splitPair?: boolean;
    compactVertex?: CompactVertexConfig;
    frames: boolean;
    volume: boolean;
    fields: string[];
}

export function queue(layout: QueueLayout) {
    const {frames, fields} = layout;
    const state = stateMembers(layout);
    return /* wgsl */ `
// Material queues use indexed Sobol samples. Only variable-length draws
// advance a counter that needs to survive suspension.
// Keep frequent writes contiguous even when a graph only changes roughness.
struct GraphOutput { color: vec3f, roughness: f32, }
struct GraphHit {
${layout.compactHit ? `  position: vec3f, material: i32,
  bx: f32, by: f32, distance: f32, source: i32,
  pixel: u32, counter: u32, triangle: i32, instance: i32,
  layer: i32, bz: f32,
  ${queuedResults(fields, frames, true).members}` : `  position: vec3f, material: i32,
  normal: vec3f, bx: f32,
  uv: vec4f,
  face: vec3f, distance: f32,
  shadow: vec3f, source: i32,
  pixel: u32, counter: u32, triangle: i32, instance: i32,
  ${frames ? 'geomT: vec3f, by: f32, geomB: vec3f, layer: i32,' : 'by: f32, layer: i32,'}
  ${queuedResults(fields, frames).members}
  ${state.hitFields}`}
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
${layout.guides === 'volume' ? `struct GraphReplay {
  radiance: vec4f, shadow: vec2f, counter: u32, flags: u32,
}` : ''}
struct GraphTail {
  ${state.frame}
  ${needsTailOriginRow(layout) ? 'origin: vec3f, maximum: f32,\n  ' : ''}${state.members}
  path: GraphPath,
}
${layout.guides === 'pair' ? guideStorage(layout.viewport !== false) : ''}
struct GraphBlock {
  hits: array<GraphHit, ${graphBlock}>,
  outputs: array<GraphOutput, ${graphBlock}>,
  tails: array<GraphTail, ${graphBlock}>,
  ${layout.guides === 'pair' ? `guides: array<GraphGuide, ${graphBlock}>,` : ''}
}
struct GraphQueue { ${queueHeaderFields}
  ${graphCounters} blocks: array<GraphBlock>
}
@group(3) @binding(${CONTINUATION_BINDING}) var<storage, read_write> graphQ: GraphQueue;
fn graphSlots() -> u32 {
  return arrayLength(&graphQ.blocks) * ${graphBlock}u;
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
export function graphOrdering(splitPair = false) {
    return /* wgsl */ `// Bins affect locality only. Programs sharing a bin still use their own IDs.
fn graphBin(index: u32) -> u32 {${splitPair ? `
  if (${graphSlot('index')}.layer == 0) { return 0u; }` : ''}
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
  ${graphSlot('index', 'outputs')}.color = vec3f(f32(rank), f32(bin), 0.);
}
@compute @workgroup_size(${WORKGROUP_SIZE},${WORKGROUP_SIZE},1)
fn orderHits(@builtin(global_invocation_id) g: vec3u) {
  let ticket = graphQ.first + graphLane(g);
  if (ticket >= graphQ.attempted) { return; }
  let index = graphIndex(ticket);
  let pair = vec2u(${graphSlot('index', 'outputs')}.color.xy);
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
  ${claimTicket('surface')}
  var index = ticket;
  if (graphLast != 0u) {
    // This invocation has finished reading its previous hit and result.
    index = graphLast - 1u;
    writeGraphIndex(ticket, index);
    atomicAdd(&graphQ.repeated,1u);
  }
  graphSave = index + 1u;
  let h = &${graphSlot('index')};
  ${layout.medium ? `let tail = &${graphSlot('index', 'tails')};` : ''}
${layout.compactHit ? `  ${layout.medium ? `(*tail).mediumType = (*si).mediumType;
  (*tail).extinction = (*si).mediumExtinction;
  (*tail).scattering = (*si).mediumScattering;
  (*tail).anisotropy = (*si).mediumAnisotropy;` : `if ((*si).mediumType != 0 || bitcast<u32>((*si).mediumAnisotropy) != 0u ||
      !sameBits((*si).mediumExtinction,vec3f(0)) || !sameBits((*si).mediumScattering,vec3f(0))) {
    atomicAdd(&graphQ.mismatch,1u);
  }`}
  (*h).pixel = rasterIndex;
  (*h).instance = (*si).instanceIndex; (*h).triangle = (*si).triangleIndex;
  (*h).counter = hashedCounter;
  (*h).material = material;
  (*h).position = (*si).position;
  (*h).bx = (*si).barycentrics.x; (*h).by = (*si).barycentrics.y;
  (*h).bz = (*si).barycentricZ;
  (*h).distance = (*si).rayT; (*h).source = (*si).sourceOrder;` : `  ${layout.shading ? 'if (USE_NORMAL_MAPS) { (*h).shading = (*si).normal; }' : ''}${coat ? `
  ${layout.coatNormal ? 'if (USE_COAT_NORMAL_MAPS) { (*h).extra = (*si).coatNormal; }' : ''}` : ''}
  // Reject a hit if a compact frame or medium cannot be reconstructed exactly.
  ${layout.medium ? `(*tail).mediumType = (*si).mediumType;
  (*tail).extinction = (*si).mediumExtinction;
  (*tail).scattering = (*si).mediumScattering;
  (*tail).anisotropy = (*si).mediumAnisotropy;` : ''}
  if ((!USE_NORMAL_MAPS && !sameBits((*si).normal, (*si).vertexNormal)) ||${coat ? ` (!USE_COAT_NORMAL_MAPS && !sameBits((*si).coatNormal, (*si).vertexNormal)) ||` : ''}${frames ? `
      !sameBits((*si).directionTangent, (*si).geometryTangent) ||
      !sameBits((*si).directionBitangent, (*si).geometryBitangent) ||` : ''}
      ${layout.medium ? 'false' : `(*si).mediumType != 0 || bitcast<u32>((*si).mediumAnisotropy) != 0u ||
      !sameBits((*si).mediumExtinction,vec3f(0)) || !sameBits((*si).mediumScattering,vec3f(0))`}) {
    atomicAdd(&graphQ.mismatch,1u);
  }
  (*h).pixel = rasterIndex;
  (*h).instance = (*si).instanceIndex; (*h).triangle = (*si).triangleIndex;
  (*h).counter = hashedCounter;
  (*h).material = material;
  (*h).position = (*si).position; (*h).normal = (*si).vertexNormal;
${frames ? '  (*h).geomT = (*si).geometryTangent; (*h).geomB = (*si).geometryBitangent;' : ''}
  (*h).uv = vec4f((*si).uv,(*si).uv1);
  (*h).distance = (*si).rayT; (*h).source = (*si).sourceOrder;
  (*h).face = (*si).faceNormal; (*h).shadow = (*si).shadowOffset;
  ${layout.tangent ? 'if (USE_TANGENT) { (*h).meshTangent = (*si).tangent; }' : ''}
  (*h).bx = (*si).barycentrics.x; (*h).by = (*si).barycentrics.y;
  ${layout.vertexColor ? 'if (USE_VERTEX_COLOR) { (*h).vertexColor = (*si).vertexColor; }' : ''}`}
${volume ? `  if (layer >= 0) {
    // Camera layers precede shading, guide setup and medium transitions.
    // main reconstructs the initial bounce and surface flags on resume.
    (*h).layer = layer;
  }` : ''}
  return true;
}
fn restoreSurface(si:ptr<function,SurfaceInteraction>, ray: Ray) {
  let h = &${graphSlot('graphLast-1u')};
  ${layout.medium ? `let tail = &${graphSlot('graphLast-1u', 'tails')};` : ''}
  (*si).hit = true;${layout.medium ? `
  (*si).mediumType = (*tail).mediumType;
  (*si).mediumExtinction = (*tail).extinction;
  (*si).mediumScattering = (*tail).scattering;
  (*si).mediumAnisotropy = (*tail).anisotropy;` : ''}
${layout.compactHit ? `  intersectScene(ray, si, 0, false, false, false);` : `  (*si).instanceIndex = (*h).instance; (*si).materialIndex = (*h).material;
  (*si).triangleIndex = (*h).triangle;
  (*si).position = (*h).position; (*si).vertexNormal = (*h).normal;
${frames ? '  (*si).geometryTangent = (*h).geomT; (*si).geometryBitangent = (*h).geomB;' : ''}
  (*si).uv = (*h).uv.xy; (*si).uv1 = (*h).uv.zw;
  (*si).normal = (*h).normal;
  ${layout.shading ? 'if (USE_NORMAL_MAPS) { (*si).normal = (*h).shading; }' : ''}${coat ? `
  (*si).coatNormal = (*h).normal;
  ${layout.coatNormal ? 'if (USE_COAT_NORMAL_MAPS) { (*si).coatNormal = (*h).extra; }' : ''}` : ''}
  (*si).rayT = (*h).distance; (*si).sourceOrder = (*h).source;
  (*si).faceNormal = (*h).face; (*si).shadowOffset = (*h).shadow;
  ${layout.tangent ? 'if (USE_TANGENT) { (*si).tangent = (*h).meshTangent; }' : ''}${frames ? ' (*si).directionTangent = (*h).geomT; (*si).directionBitangent = (*h).geomB;' : ''}
  (*si).barycentrics = vec2f((*h).bx,(*h).by);
  (*si).vertexColor = vec3f(1.0);
  ${layout.vertexColor ? 'if (USE_VERTEX_COLOR) { (*si).vertexColor = (*h).vertexColor; }' : ''}`}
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

export function queueGeometry(structures: readonly GraphIR[], layout: QueueLayout) {
    const needs = layout.compactHit ? structures.map(g => graphGeometryNeeds(g, layout.frames)) : [];
    const union = {uv: needs.some(n => n.uv), normal: needs.some(n => n.normal), frame: needs.some(n => n.frame)};
    const compactDecls = compactGraphPassDecls(union, layout.compactVertex ?? {compactVertices: true}, layout.frames);
    return {needs, union, compactDecls};
}

export function storeResults(g: GraphIR) {
    const output = graphSlot('index', 'outputs');
    return terminalNames(g).map(field => `${resultSlot(field, '(*h)', output)} = r.${field};`).join(' ');
}

export function deferredModule(helpers: string, functions: string, structures: GraphIR[], layout: QueueLayout, direct: boolean, open = false) {
    const {frames} = layout;
    const compact = !!layout.compactHit;
    const {needs, compactDecls} = queueGeometry(structures, layout);
    const position = compact
        ? '(mx_l2w_m * vec4f((*h).position, 1.0)).xyz' : '(*h).position';
    const tangents = compact ? 'mx_gt,mx_gb' : frames ? 'normalize((*h).geomT),normalize((*h).geomB)' : 'vec3f(1,0,0),vec3f(0,1,0)';
    return /* wgsl */ `
${materialBufferWgsl()}
@group(0) @binding(1) var<storage, read> instancesBuffer: array<vec4f>;
@group(0) @binding(3) var<storage, read> materialsBuffer: array<MaterialBuffer>;
${compactDecls}${queue(layout)}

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
${layout.splitPair ? `  // A new guide already carries all its inputs.
  if ((*h).layer == 0) { atomicAdd(&graphQ.medium, 1u); return; }
` : ''}  let id = graphId((*h).material);
  let base = i32(materialsBuffer[(*h).material]._padding2)+2;
  let instance = (*h).instance;
${open ? `  let program = -i32(materialsBuffer[(*h).material]._padding1);
  let header = materialsBuffer[program].color;
  let ctx = MXContext((*h).uv.xy, (*h).uv.zw, (*h).position, instance, (*h).normal, ${tangents});
  var r: MXResult;
  mx_run((program + 1) * ${LANES}, i32(header.x + header.y), base, ctx, i32(header.x), &r);
  ${layout.fields.map(name => resultSlot(name, '(*h)', graphSlot('index', 'outputs')) + ' = r.' + name + ';').join('\n  ')}` :
`  if (id <= 0 || id > ${structures.length}) { atomicAdd(&graphQ.mismatch, 1u); return; }
  let mx_w2l_m = mx_w2l(instance);
  let mx_l2w_m = mx_l2w(instance);
${structures.map((graph, i) => `  if (id == ${i + 1}) {
${compact ? compactGraphPassLoad(needs[i], layout.compactVertex) + '\n' : ''}    let r = mx_eval_${i + 1}(base,${compact ? `mx_uv,mx_uv1,${position},mx_n` : '(*h).uv.xy,(*h).uv.zw,(*h).position,(*h).normal'},${tangents},mx_w2l_m,mx_l2w_m,MXResult());
    ${storeResults(graph)}
  }`).join('\n')}`}
  atomicAdd(&graphQ.medium, 1u);
}
`;
}
