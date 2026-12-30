import {continuationRecord} from '../wgsl/chunks/continuation.wgsl.js';
import {CONTINUATION_BINDING, graphCounters, queueHeaderFields, WORKGROUP_SIZE} from '../continuationLayout.js';
import {materialBufferWgsl} from '../materialLayoutSchema.js';
import {graphCategories, graphTerminals, type GraphIR} from './ir.js';

// One sample, analytic volume. Resume at the material boundary before any NEE draws.
// Diagnostic only. The driver must reject the sample on overflow, pending
// work after the last wave, or any unsupported hit recorded in the header.
const minDeferredNodes = 512;
const results = ['baseColor','specularRoughness','normal','coatWeight','coatNormal'];
const slots = ['color','roughness','shading','coat','shading'];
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
  shading: vec3f, coat: f32,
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
`;
export const deferredTrace = queue + /* wgsl */ `
var<private> graphSuspended: bool;
var<private> graphFast: bool;
var<private> graphLight: bool;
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
  let id = i32(materialsBuffer[material]._padding1);
  if (!isDeferred(id)) { return false; }
  graphSuspended = true;
  let index = atomicAdd(&graphQ.count, 1u);
  if (index >= arrayLength(&graphQ.paths)) { atomicAdd(&graphQ.other,1u); return true; }
  if (graphLast != 0u) { atomicAdd(&graphQ.repeated,1u); }
  graphSave = index + 1u;
  let h = &graphQ.paths[index];
  // Reject this sample if a pre-material frame, medium or mapped normal
  // cannot be represented by the compact layout. No tolerance or rounding.
  if (!sameBits((*si).normal, (*si).vertexNormal) || !sameBits((*si).coatNormal, (*si).vertexNormal) ||
      !sameBits((*si).directionTangent, (*si).geometryTangent) ||
      !sameBits((*si).directionBitangent, (*si).geometryBitangent) ||
      (*si).mediumType != 0 || bitcast<u32>((*si).mediumAnisotropy) != 0u ||
      !sameBits((*si).mediumExtinction,vec3f(0)) || !sameBits((*si).mediumScattering,vec3f(0))) {
    atomicAdd(&graphQ.mismatch,1u);
  }
  (*h).material = material;
  (*h).position = (*si).position; (*h).normal = (*si).vertexNormal;
  (*h).geomT = (*si).geometryTangent; (*h).geomB = (*si).geometryBitangent;
  (*h).uv = vec4f((*si).uv,(*si).uv1);
  (*h).distance = (*si).rayT; (*h).source = (*si).sourceOrder;
  (*h).face = (*si).faceNormal; (*h).shadow = (*si).shadowOffset;
  (*h).meshTangent = (*si).tangent;
  (*h).bx = (*si).barycentrics.x; (*h).by = (*si).barycentrics.y; (*h).vertexColor = (*si).vertexColor;
  (*h).sampling = samplingBounce; (*h).bounce = bounceIndex;
  if (layer >= 0) {
    (*h).layer = layer;
    (*h).path.pixel = samplingPixel.x + samplingPixel.y * u32(rtUniform.outputSize.x);
    (*h).path.instance = (*si).instanceIndex; (*h).path.triangle = (*si).triangleIndex;
    (*h).path.rng = s0; (*h).path.counter = hashedCounter;
    (*h).path.flags = u32((*si).albedoSampled) | (u32((*si).volumeSuppressed)<<1u);
  }
  return true;
}
fn restoreSurface(si:ptr<function,SurfaceInteraction>) {
  let h = &graphQ.paths[graphLast-1u];
  (*si).hit = true;
  (*si).instanceIndex = (*h).path.instance; (*si).materialIndex = (*h).material;
  (*si).triangleIndex = (*h).path.triangle;
  (*si).position = (*h).position; (*si).vertexNormal = (*h).normal;
  (*si).geometryTangent = (*h).geomT; (*si).geometryBitangent = (*h).geomB;
  (*si).uv = (*h).uv.xy; (*si).uv1 = (*h).uv.zw;
  (*si).normal = (*h).normal; (*si).coatNormal = (*h).normal;
  (*si).rayT = (*h).distance; (*si).sourceOrder = (*h).source;
  (*si).faceNormal = (*h).face; (*si).shadowOffset = (*h).shadow;
  (*si).tangent = (*h).meshTangent; (*si).directionTangent = (*h).geomT; (*si).directionBitangent = (*h).geomB;
  (*si).barycentrics = vec2f((*h).bx,(*h).by); (*si).vertexColor = (*h).vertexColor;
  // Secondary paths already restore their flags and RNG from Continuation.
  if (!graphFast) {
    (*si).albedoSampled = ((*h).path.flags & 1u) != 0u;
    (*si).volumeSuppressed = ((*h).path.flags & 2u) != 0u;
    s0 = (*h).path.rng; hashedCounter = (*h).path.counter;
    samplingBounce = (*h).sampling; bounceIndex = (*h).bounce;
  }
  atomicAdd(&graphQ.fast,1u);
}
fn graphRequest(id:i32,base:i32,uv:vec2f,uv1:vec2f,p:vec3f,n:vec3f,t:vec3f,b:vec3f,instance:i32) -> u32 {
  if (graphLight) { atomicAdd(&graphQ.lights,1u); }
  let index = graphLast-1u;
  if (!graphReady || graphLight || i32(materialsBuffer[graphQ.paths[index].material]._padding2)+2 != base || i32(materialsBuffer[graphQ.paths[index].material]._padding1) != id) {
    atomicAdd(&graphQ.mismatch,1u); graphSuspended = true; return 0u;
  }
  graphReady = false;
  return index;
}
`;
export function requestFunction(g: GraphIR,id: number) {
    let load = '';
    for (let i=0;i<g.terminal.length;i+=3) {
        const field = graphTerminals[g.terminal[i]];
        load += `    result.${field} = graphQ.paths[index].${slots[results.indexOf(field)]};\n`;
    }
    return `fn mx_request_${id}(base:i32,uv:vec2f,uv1:vec2f,p:vec3f,n:vec3f,t:vec3f,b:vec3f,instance:i32,initial:MXResult)->MXResult {
  var result = initial;
  if (graphMiss) { return initial; }
  let index = graphRequest(${id},base,uv,uv1,p,n,t,b,instance);
  if (!graphSuspended) {
${load}  }
  return result;
}
`;
}
export function deferredModule(helpers: string, functions: string, ids: number[]) {
    return /* wgsl */ `
${materialBufferWgsl()}
@group(0) @binding(1) var<storage, read> instancesBuffer: array<vec4f>;
@group(0) @binding(3) var<storage, read> materialsBuffer: array<MaterialBuffer>;
${queue}
struct MXResult {baseColor:vec3f, specularRoughness:f32, normal:vec3f, coatWeight:f32, coatNormal:vec3f}
${helpers}
${functions}
@compute @workgroup_size(${WORKGROUP_SIZE},${WORKGROUP_SIZE},1)
fn graphPass(@builtin(global_invocation_id) globalId:vec3u) {
  let lane = select(globalId.x * ${WORKGROUP_SIZE}u + globalId.y, globalId.x + globalId.y * graphQ.resume, graphQ.resume > 1u);
  let index = graphQ.first + lane;
  if (index >= graphQ.attempted) { return; }
  let h = &graphQ.paths[index];
  let id = i32(materialsBuffer[(*h).material]._padding1);
  let base = i32(materialsBuffer[(*h).material]._padding2)+2;
  if (!(${ids.map(i=>`id == ${i}`).join(' || ')})) { atomicAdd(&graphQ.mismatch, 1u); return; }
  let instance = (*h).path.instance;
  var r: MXResult;
  ${ids.map(id=>`if (id == ${id}) { r = mx_eval_${id}(base,(*h).uv.xy,(*h).uv.zw,(*h).position,(*h).normal,normalize((*h).geomT),normalize((*h).geomB),mx_w2l(instance),mx_l2w(instance),r); }`).join('\n  ')}
  graphQ.paths[index].color = r.baseColor;
  graphQ.paths[index].roughness = r.specularRoughness;
  graphQ.paths[index].shading = r.normal;
  graphQ.paths[index].coat = r.coatWeight;
  atomicAdd(&graphQ.medium, 1u);
}
`;
}
