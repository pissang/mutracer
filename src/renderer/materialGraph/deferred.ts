import {continuationRecord} from '../wgsl/chunks/continuation.wgsl.js';
import {CONTINUATION_BINDING, graphBins, graphCounters, queueHeaderFields, WORKGROUP_SIZE} from '../continuationLayout.js';
import {materialBufferWgsl} from '../materialLayoutSchema.js';
import {graphCategories, graphTerminals, type GraphIR} from './ir.js';

// One sample, RGB surface or analytic volume. Resume at the material boundary before any NEE draws.
// The driver must reject the sample on overflow, pending
// work after the last wave, or any unsupported hit recorded in the header.
const minDeferredNodes = 512;
const results = ['baseColor','specularRoughness','normal','coatWeight','coatNormal'];
// The surface kernel requires the full packed result shape. Light and shadow
// programs keep their own evaluator. Per-hit alias checks below reject any
// program that needs two different values in the same slot.
const packedResults = results.concat(['opacity', 'shadowOpacity', 'emissionColor', 'coatColor', 'emissionLuminance']);
export function supportsDeferredResults(used: string[]) {
    return used.length === packedResults.length && packedResults.every(name => used.includes(name));
}
const slots = ['color','roughness','shading','extra.x','shading'];
export function deferGraph(g: GraphIR) {
    if (g.nodes.length < minDeferredNodes * 5) return false;
    // A single output slot is lossless only for the very same IR edge.
    let shading = -1, coating = -1;
    for (let i=0; i<g.terminal.length; i+=3) {
        if (graphTerminals[g.terminal[i]] === 'normal') shading = i;
        if (graphTerminals[g.terminal[i]] === 'coatNormal') coating = i;
    }
    if (coating >= 0 && (shading < 0 || g.terminal[shading+1] !== g.terminal[coating+1] ||
        g.terminal[shading+2] !== g.terminal[coating+2])) return false;
    for (let i=0; i<g.terminal.length; i+=3)
        if (!results.includes(graphTerminals[g.terminal[i]])) return false;
    for (let i=0; i<g.nodes.length; i+=5)
        if (graphCategories[g.nodes[i]].includes('image')) return false;
    return true;
}
const queue = /* wgsl */ `
${continuationRecord}
struct GraphHit {
  // Keep kernel inputs together. A negative layer encodes -(depth+1).
  position: vec3f, material: i32,
  normal: vec3f, bx: f32,
  geomT: vec3f, by: f32,
  geomB: vec3f, layer: i32,
  uv: vec4f,
  color: vec3f, roughness: f32,
  shading: vec3f, firstIndex: u32,
  extra: vec3f, secondIndex: u32,
  face: vec3f, distance: f32,
  shadow: vec3f, source: i32,
  meshTangent: vec3f, sampling: u32,
  vertexColor: vec3f, bounce: u32,
  origin: vec3f, maximum: f32,
  path: Continuation,
}
struct GraphQueue { ${queueHeaderFields}
  ${graphCounters} paths: array<GraphHit>
}
@group(3) @binding(${CONTINUATION_BINDING}) var<storage, read_write> graphQ: GraphQueue;
// Only indices circulate. Current and following waves have at most capacity
// tickets each, so the two live ranges never overlap. First hits own their slots.
fn graphLane(g: vec3u) -> u32 {
  return g.x * ${WORKGROUP_SIZE}u + g.y;
}
// The opposite half of the index ring is free until tracing resumes.
fn sortedTicket(lane: u32) -> u32 {
  return graphQ.first + arrayLength(&graphQ.paths) + lane;
}
fn readGraphIndex(ticket: u32) -> u32 {
  let cap = arrayLength(&graphQ.paths);
  let i = ticket % (cap * 2u);
  if (i < cap) { return graphQ.paths[i].firstIndex; }
  return graphQ.paths[i-cap].secondIndex;
}
fn graphIndex(ticket: u32) -> u32 {
  if (graphQ.first == 0u) { return ticket; }
  return readGraphIndex(ticket);
}
fn writeGraphIndex(ticket: u32, index: u32) {
  let cap = arrayLength(&graphQ.paths);
  let i = ticket % (cap * 2u);
  if (i < cap) { graphQ.paths[i].firstIndex = index; }
  else { graphQ.paths[i-cap].secondIndex = index; }
}
`;
export function graphOrdering(lastId: number) {
    return /* wgsl */ `// Bins affect locality only. Programs sharing a bin still use their own IDs.
fn graphBin(index: u32) -> u32 {
  let id = i32(materialsBuffer[graphQ.paths[index].material]._padding1);
  if (id < 0) {
    return (${lastId}u + u32(materialsBuffer[-id].normalMapScale.x)) % ${graphBins}u;
  }
  return u32(id) % ${graphBins}u;
}
@compute @workgroup_size(${WORKGROUP_SIZE},${WORKGROUP_SIZE},1)
fn countHits(@builtin(global_invocation_id) g: vec3u) {
  let ticket = graphQ.first + graphLane(g);
  if (ticket >= graphQ.attempted) { return; }
  let index = graphIndex(ticket);
  let bin = graphBin(index);
  let rank = atomicAdd(&graphQ.bins[bin], 1u);
  // Color is unused until graphPass. Both integers fit exactly in f32.
  graphQ.paths[index].color = vec3f(f32(rank), f32(bin), 0.);
}
@compute @workgroup_size(${WORKGROUP_SIZE},${WORKGROUP_SIZE},1)
fn orderHits(@builtin(global_invocation_id) g: vec3u) {
  let ticket = graphQ.first + graphLane(g);
  if (ticket >= graphQ.attempted) { return; }
  let index = graphIndex(ticket);
  let pair = vec2u(graphQ.paths[index].color.xy);
  var offset = pair.x;
  for (var i = 0u; i < pair.y; i++) { offset += atomicLoad(&graphQ.bins[i]); }
  writeGraphIndex(sortedTicket(offset), index);
}
`;
}
// Fixed program indices follow the positive specialized IDs. The negative
// header address itself changes when an edit adds or removes parameter slots.
export function graphId(specialized: number | undefined) {
    return `fn graphId(material: i32) -> i32 {
  let id = i32(materialsBuffer[material]._padding1);
  ${specialized === undefined ? '' : `if (id < 0) { return ${specialized} + i32(materialsBuffer[-id].normalMapScale.x); }`}
  return id;
}\n`;
}
export function deferredTrace(volume: boolean, frames: boolean, coat: boolean) {
    return queue + /* wgsl */ `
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
  let id = graphId(material);
  if (id >= 0 && !isDeferred(id)) { return false; }
  graphSuspended = true;
  let ticket = atomicAdd(&graphQ.count, 1u);
  let cap = arrayLength(&graphQ.paths);
  if (ticket - graphQ.attempted >= cap) { atomicAdd(&graphQ.other,1u); return true; }
  var index = ticket;
  if (graphLast != 0u) {
    // This invocation has finished reading its previous hit and result.
    index = graphLast - 1u;
    writeGraphIndex(ticket, index);
    atomicAdd(&graphQ.repeated,1u);
  }
  graphSave = index + 1u;
  let h = &graphQ.paths[index];
  // Reject this sample if a pre-material frame, medium or mapped normal
  // cannot be represented by the compact layout. No tolerance or rounding.
  if (!sameBits((*si).normal, (*si).vertexNormal) ||${coat ? ' !sameBits((*si).coatNormal, (*si).vertexNormal) ||' : ''}${frames ? `
      !sameBits((*si).directionTangent, (*si).geometryTangent) ||
      !sameBits((*si).directionBitangent, (*si).geometryBitangent) ||` : ''}
      (*si).mediumType != 0 || bitcast<u32>((*si).mediumAnisotropy) != 0u ||
      !sameBits((*si).mediumExtinction,vec3f(0)) || !sameBits((*si).mediumScattering,vec3f(0))) {
    atomicAdd(&graphQ.mismatch,1u);
  }
  (*h).material = material;
  (*h).position = (*si).position; (*h).normal = (*si).vertexNormal;
${frames ? '  (*h).geomT = (*si).geometryTangent; (*h).geomB = (*si).geometryBitangent;' : ''}
  (*h).uv = vec4f((*si).uv,(*si).uv1);
  (*h).distance = (*si).rayT; (*h).source = (*si).sourceOrder;
  (*h).face = (*si).faceNormal; (*h).shadow = (*si).shadowOffset;
  (*h).meshTangent = (*si).tangent;
  (*h).bx = (*si).barycentrics.x; (*h).by = (*si).barycentrics.y; (*h).vertexColor = (*si).vertexColor;
  (*h).sampling = samplingBounce; (*h).bounce = bounceIndex;
${volume ? `  if (layer >= 0) {
    (*h).layer = layer;
    (*h).path.pixel = samplingPixel.x + samplingPixel.y * u32(rtUniform.outputSize.x);
    (*h).path.instance = (*si).instanceIndex; (*h).path.triangle = (*si).triangleIndex;
    (*h).path.rng = s0; (*h).path.counter = hashedCounter;
    (*h).path.flags = u32((*si).albedoSampled) | (u32((*si).volumeSuppressed)<<1u);
  }` : ''}
  return true;
}
fn restoreSurface(si:ptr<function,SurfaceInteraction>) {
  let h = &graphQ.paths[graphLast-1u];
  (*si).hit = true;
  (*si).instanceIndex = (*h).path.instance; (*si).materialIndex = (*h).material;
  (*si).triangleIndex = (*h).path.triangle;
  (*si).position = (*h).position; (*si).vertexNormal = (*h).normal;
${frames ? '  (*si).geometryTangent = (*h).geomT; (*si).geometryBitangent = (*h).geomB;' : ''}
  (*si).uv = (*h).uv.xy; (*si).uv1 = (*h).uv.zw;
  (*si).normal = (*h).normal;${coat ? ' (*si).coatNormal = (*h).normal;' : ''}
  (*si).rayT = (*h).distance; (*si).sourceOrder = (*h).source;
  (*si).faceNormal = (*h).face; (*si).shadowOffset = (*h).shadow;
  (*si).tangent = (*h).meshTangent;${frames ? ' (*si).directionTangent = (*h).geomT; (*si).directionBitangent = (*h).geomB;' : ''}
  (*si).barycentrics = vec2f((*h).bx,(*h).by); (*si).vertexColor = (*h).vertexColor;
${volume ? `  // Secondary paths already restore their flags and RNG from Continuation.
  if (!graphFast) {
    (*si).albedoSampled = ((*h).path.flags & 1u) != 0u;
    (*si).volumeSuppressed = ((*h).path.flags & 2u) != 0u;
    s0 = (*h).path.rng; hashedCounter = (*h).path.counter;
    samplingBounce = (*h).sampling; bounceIndex = (*h).bounce;
  }` : ''}
  atomicAdd(&graphQ.fast,1u);
}
fn graphRequest(id: i32, base: i32) -> u32 {
  let index = graphLast-1u;
  if (!graphReady || i32(materialsBuffer[graphQ.paths[index].material]._padding2)+2 != base || graphId(graphQ.paths[index].material) != id) {
    atomicAdd(&graphQ.mismatch,1u); graphSuspended = true; return 0u;
  }
  graphReady = false;
  return index;
}
`;
}
export const deferredResult = /* wgsl */ `fn graphResult(id: i32, base: i32) -> MXResult {
  var r: MXResult;
  if (graphMiss) { return r; }
  let index = graphRequest(id, base);
  if (graphSuspended) { return r; }
  let h = &graphQ.paths[index];
  r.baseColor = (*h).color; r.specularRoughness = (*h).roughness;
  r.normal = (*h).shading; r.coatNormal = (*h).shading;
  r.emissionColor = (*h).extra; r.coatWeight = (*h).extra.x;
  r.opacity = (*h).extra.y; r.shadowOpacity = (*h).extra.z;
  return r;
}\n`;

function storeResults(g: GraphIR) {
    let code = '';
    for (let i=0; i<g.terminal.length; i+=3) {
        const field = graphTerminals[g.terminal[i]];
        code += `(*h).${slots[results.indexOf(field)]} = r.${field}; `;
    }
    return code;
}

export function requestFunction(g: GraphIR, id: number) {
    let load = '';
    for (let i=0;i<g.terminal.length;i+=3) {
        const field = graphTerminals[g.terminal[i]];
        load += `    result.${field} = graphQ.paths[index].${slots[results.indexOf(field)]};\n`;
    }
    return `fn mx_request_${id}(base:i32,uv:vec2f,uv1:vec2f,p:vec3f,n:vec3f,t:vec3f,b:vec3f,instance:i32,initial:MXResult)->MXResult {
  var result = initial;
  if (graphMiss) { return initial; }
  let index = graphRequest(${id}, base);
  if (!graphSuspended) {
${load}  }
  return result;
}
`;
}
export function deferredModule(helpers: string, functions: string, ids: number[], bit: (name: string) => string, lanes: number, structures: GraphIR[], options: {interpreted: boolean; direct: boolean; frames: boolean}) {
    const {interpreted, direct, frames} = options;
    const tangents = frames ? 'normalize((*h).geomT),normalize((*h).geomB)' : 'vec3f(1,0,0),vec3f(0,1,0)';
    return /* wgsl */ `
${materialBufferWgsl()}
@group(0) @binding(1) var<storage, read> instancesBuffer: array<vec4f>;
@group(0) @binding(3) var<storage, read> materialsBuffer: array<MaterialBuffer>;
${queue}

${helpers}
${functions}
@compute @workgroup_size(${WORKGROUP_SIZE},${WORKGROUP_SIZE},1)
fn graphPass(@builtin(global_invocation_id) g: vec3u) {
  let lane = graphLane(g);
  if (graphQ.first + lane >= graphQ.attempted) { return; }
${direct ? '  let index = graphIndex(graphQ.first + lane);' : `  let index = readGraphIndex(sortedTicket(lane));`}
  // Resume reads this range even for the first, implicitly indexed wave.
  // The opposite half can then be reused for new tickets.
  writeGraphIndex(graphQ.first + lane, index);
  let h = &graphQ.paths[index];
  let id = graphId((*h).material);
  let base = i32(materialsBuffer[(*h).material]._padding2)+2;
  if (id >= 0 && !(${ids.map(i=>`id == ${i}`).join(' || ') || 'false'})) { atomicAdd(&graphQ.mismatch, 1u); return; }
  let instance = (*h).path.instance;
  var r: MXResult;
${interpreted ? `  if(id < 0) {
    // The ordinary opacity entry immediately follows the surface entry.
    // Only shadow rays need to evaluate coverage in the tracing kernel.
    let lengths = vec2i(materialsBuffer[-id].color.xy);
    mx_run((1-id)*${lanes},lengths.x + lengths.y,base,MXContext((*h).uv.xy,(*h).uv.zw,(*h).position,instance,(*h).normal,normalize((*h).geomT),normalize((*h).geomB)),lengths.x,&r);
  }` : ''}
  ${ids.map(id=>`if (id == ${id}) { r = mx_eval_${id}(base,(*h).uv.xy,(*h).uv.zw,(*h).position,(*h).normal,${tangents},mx_w2l(instance),mx_l2w(instance),r); }`).join('\n  ')}
  // Packed members keep every component in f32. Only mutually exclusive
  // terminals may share storage. Fail closed if the actual program disagrees.
${interpreted ? `  var extra = vec3f(r.coatWeight, r.opacity, r.shadowOpacity);
  if (id < 0) {
    let header = materialsBuffer[-id];
    let mask = u32(header.matType) | (u32(header.roughness) << 16u);
    if ((mask & ${bit('emissionColor')}) != 0u) {
      if ((mask & (${bit('coatWeight')} | ${bit('opacity')} | ${bit('shadowOpacity')})) != 0u) { atomicAdd(&graphQ.mismatch,1u); }
      extra = r.emissionColor;
    }
    if ((mask & (${bit('coatColor')} | ${bit('emissionLuminance')})) != 0u ||
        ((mask & ${bit('coatNormal')}) != 0u && any(bitcast<vec3u>(r.normal) != bitcast<vec3u>(r.coatNormal)))) {
      atomicAdd(&graphQ.mismatch,1u);
    }
  }
  (*h).color = r.baseColor; (*h).roughness = r.specularRoughness;
  (*h).shading = r.normal; (*h).extra = extra;
` : ids.map(id => `  if (id == ${id}) { ${storeResults(structures[id-1])} }`).join('\n')}
  atomicAdd(&graphQ.medium, 1u);
}
`;
}
