import {CLEAR_TRANSMISSION_HIT} from './denoisingGuidePolicy.js';
import {temporalFlagsWGSL, temporalGuideFormat, temporalGuideWGSL, temporalIdPackWGSL, temporalMaterialFormat, temporalMotionFormat, temporalMaterialRevisionWGSL, temporalMaterialWGSL, temporalOverflowWGSL} from './temporalKernels.js';
import {aovResolveRecordTypes} from './wgsl/aovResolve.wgsl.js';

const recordParams = /* wgsl */ `struct Params { size: vec2u, slot: u32, samples: u32, guideSlot: u32, revisionCount: u32 }
@group(0) @binding(0) var<uniform> p: Params;
${aovResolveRecordTypes}
fn sourceIndex(at: vec2u) -> u32 {
  return (p.size.y - 1u - at.y) * p.size.x + at.x;
}`;

const nativeRecordsInput = /* wgsl */ `${recordParams}
@group(0) @binding(1) var<storage, read> center: array<AovResolvedCenter>;
@group(0) @binding(2) var<storage, read> accumulation: array<AovResolvedAccumulation>;
@group(0) @binding(3) var<storage, read> albedo: array<vec4f>;
@group(0) @binding(4) var<storage, read> color: array<vec4f>;
`;

// Raw primary records carry the transmission tag even without reflection
// motion. Only reflection capture repurposes the metallic field for gloss.
const captureSnapshotInput = /* wgsl */ `
struct Params { size: vec2u, slot: u32, centerRecords: u32, reflections: u32, materialSlot: u32 }
@group(0) @binding(0) var<uniform> p: Params;
@group(0) @binding(1) var<storage, read> depth: array<vec4f>;
@group(0) @binding(2) var<storage, read> normal: array<vec4f>;
@group(0) @binding(3) var<storage, read> roughness: array<vec4f>;
@group(0) @binding(4) var<storage, read> albedo: array<vec4f>;
@group(0) @binding(5) var<storage, read> color: array<vec4f>;
@group(0) @binding(6) var<storage, read> motion: array<vec4f>;
`;

// A center ray can see only the background while a shutter sample sees a
// bright moving foreground. The center motion cannot reproject that mixture.
const shutterCapture = (binding: number) => /* wgsl */ `
${aovResolveRecordTypes}
@group(0) @binding(${binding}) var<storage, read> sampled: array<AovResolvedAccumulation>;
fn mixedExposure(at: vec2u, centerDepth: f32, coverage: f32) -> bool {
  let record = sampled[(p.size.y - 1u - at.y) * p.size.x + at.x];
  let hits = record.position.w;
  return coverage < 1. || abs(record.geometry.x - hits * centerDepth) > (1. - FOREGROUND_DEPTH_RATIO) * hits * centerDepth;
}
`;

function createCaptureWGSL(input: 'snapshot' | 'shutter' | 'records') {
  const records = input === 'records', shutter = input === 'shutter';
  const output = records ? 5 : 7;
  return /* wgsl */ `${records ? nativeRecordsInput : captureSnapshotInput}@group(0) @binding(${output}) var surfaceOut: texture_storage_2d_array<rgba16float, write>;
@group(0) @binding(${output + 1}) var hdrOut: texture_storage_2d_array<rgba16float, write>;
@group(0) @binding(${output + 2}) var motionOut: texture_storage_2d_array<${temporalMotionFormat}, write>;
${temporalOverflowWGSL}
@group(0) @binding(${output + 3}) var<storage, read_write> overflow: array<Overflow>;
@group(0) @binding(${output + 4}) var materialOut: texture_storage_2d_array<${temporalMaterialFormat}, write>;
${temporalFlagsWGSL}
${temporalMaterialWGSL}
const FOREGROUND_DEPTH_RATIO = .96;${shutter ? shutterCapture(output + 5) : ''}
fn nearestHalf(value:f32)->f32{
  let magnitude=abs(value);if(magnitude==0. || magnitude>65504.){return value;}
  let step=select(exp2(floor(log2(magnitude))-10.),exp2(-24.),magnitude<exp2(-14.));
  let scaled=magnitude/step;let lower=floor(scaled);let fraction=scaled-lower;
  let increment=select(0.,1.,fraction>.5 || (fraction==.5 && (u32(lower)&1u)==1u));
  return sign(value)*(lower+increment)*step;
}
fn nearestHalf4(value:vec4f)->vec4f{return vec4f(nearestHalf(value.x),nearestHalf(value.y),nearestHalf(value.z),nearestHalf(value.w));}
fn centerDepthAndHit(at: vec2u) -> vec2f {
${records ? /* wgsl */ `  let primary = center[sourceIndex(at) + p.size.x * p.size.y];
  return vec2f(bitcast<f32>(primary.identity.w), f32(primary.motion.w > 0.0));` : /* wgsl */ `  if (p.centerRecords != 0u) {
    let source = 2u*(p.size.x*p.size.y + (p.size.y-1u-at.y)*p.size.x + at.x);
    return vec2f(depth[source].w, depth[source+1u].w);
  }
  return depth[at.y*p.size.x+at.x].xw;`}
}
fn nearerForeground(at: vec2i, currentDepth: f32) -> bool {
  for (var dy = -1; dy <= 1; dy++) {
    for (var dx = -1; dx <= 1; dx++) {
      let neighbor = at + vec2i(dx,dy);
      if (any(neighbor < vec2i(0)) || any(neighbor >= vec2i(p.size))) { continue; }
      let sample = centerDepthAndHit(vec2u(neighbor));
      if (sample.y > .5 && sample.x > 0. && sample.x < FOREGROUND_DEPTH_RATIO*currentDepth) { return true; }
    }
  }
  return false;
}
@compute @workgroup_size(8,8) fn main(@builtin(global_invocation_id) g: vec3u) {
  if (any(g.xy >= p.size)) { return; }
  let i = g.y * p.size.x + g.x;
  let at = vec2i(g.xy);
  let layer = i32(p.slot);
  let depthAndHit = centerDepthAndHit(g.xy);
${records ? /* wgsl */ `  let source = sourceIndex(g.xy);
  let normalDepth = bitcast<vec4f>(center[source + p.size.x * p.size.y].identity);
  let hit = depthAndHit.y > .5;
  let surface = vec4f(normalDepth.xyz, depthAndHit.x);` : /* wgsl */ `  let gloss = select(0u, u32(max(0., depthAndHit.y-1.)), p.centerRecords != 0u);
  let hit = depthAndHit.y > .5;
  let surface = vec4f(normal[i].xyz, depthAndHit.x);`}
  textureStore(surfaceOut, at, layer, nearestHalf4(surface));

${records ? /* wgsl */ `  let pixel = accumulation[source];
  let hits = pixel.position.w;
  let scale = select(0.0, 1.0 / max(hits, 1.0), hits > 0.0);
  let r = vec4f(pixel.geometry.yzw * scale, hits / f32(max(p.samples, 1u)));
  textureStore(materialOut, at, layer, vec4u(packSurfaceMaterial(r.xy, 0u, false), 0, 0, 0));
  let guideAlbedo = albedo[source] / f32(p.samples);
  let peak = max(guideAlbedo.x, max(guideAlbedo.y, guideAlbedo.z));` : /* wgsl */ `  let r = roughness[i];
  textureStore(materialOut, at, p.materialSlot, vec4u(packSurfaceMaterial(r.xy, gloss, p.centerRecords != 0u && p.reflections != 0u), 0, 0, 0));
  let peak = max(albedo[i].x, max(albedo[i].y, albedo[i].z));`}
  let guide = u32(floor(255. * sqrt(clamp(peak, 0., 1.)) + .5));
  let coverage = u32(floor(255. * clamp(r.w, 0., 1.) + .5));
${records ? /* wgsl */ `  let motion = center[source].motion;
  let m = vec4f(motion.xy, motion.w, select(0.0, 3.0, motion.w != 0.0));` : '  let m = motion[i];'}
  var flags = u32(m.w) | (guide << 10u) | (coverage << 2u) |
    select(0u, CENTER_HIT, hit);${shutter ? `
  if (hit && mixedExposure(g.xy, depthAndHit.x, r.w)) { flags |= MIXED_EXPOSURE; }` : ''}
${records ? '' : `  if (p.centerRecords != 0u && depthAndHit.y == ${CLEAR_TRANSMISSION_HIT}) { flags |= CLEAR_TRANSMISSION; }
`}  if (hit && nearerForeground(at, depthAndHit.x)) { flags |= NEARER_FOREGROUND; }

  let rgba = ${records ? 'vec4f(color[source].rgb / select(f32(p.samples), albedo[source].w, albedo[source].w > 0.0), color[source].a / f32(p.samples))' : 'color[i]'};
  let stored = vec4f(nearestHalf4(vec4f(clamp(rgba.rgb, vec3f(-65504), vec3f(65504)), 0.)).rgb, rgba.a);
  if (any(!(abs(rgba) <= vec4f(65504)))) {
    flags |= HDR_MISSING;
    let key = i + 1u;
    for (var probe = 0u; probe < OVERFLOW_BUCKETS; probe++) {
      let address = bucket(key, probe, p.slot);
      loop {
        let claim = atomicCompareExchangeWeak(&overflow[address].index, 0u, key);
        if (claim.exchanged) {
          overflow[address].color = vec4f(rgba.rgb, select(nearestHalf(rgba.a), rgba.a, abs(rgba.a) > 65504.));
          flags = (flags & ~HDR_MISSING) | HDR_OVERFLOW;
          break;
        }
        if (claim.old_value != 0u) { break; }
      }
      if ((flags & HDR_OVERFLOW) != 0u) { break; }
    }
  }
  textureStore(hdrOut, at, layer, stored);
  // The id pass stores the previous depth in m.z beside the material revision.
  textureStore(motionOut, at, layer, vec4u(pack2x16float(m.xy), flags, 0u, 0u));
}
`;
}

export const captureWGSL = createCaptureWGSL('snapshot');
export const shutterCaptureWGSL = createCaptureWGSL('shutter');
export const captureNativeAovRecordsWGSL = createCaptureWGSL('records');

export const captureNativeAovGuidesWGSL = /* wgsl */ `${recordParams}
@group(0) @binding(1) var<storage, read> center: array<AovResolvedCenter>;
@group(0) @binding(2) var<storage, read> revisions: array<vec2u>;
@group(0) @binding(3) var<storage, read> albedo: array<vec4f>;
@group(0) @binding(4) var<storage, read> normal: array<vec4f>;
@group(0) @binding(5) var ids: texture_storage_2d_array<rgba32uint, write>;
@group(0) @binding(6) var guides: texture_storage_2d_array<${temporalGuideFormat}, write>;
${temporalMaterialRevisionWGSL('p.revisionCount')}${temporalGuideWGSL}${temporalIdPackWGSL}
@compute @workgroup_size(8,8) fn main(@builtin(global_invocation_id) g: vec3u) {
  if (any(g.xy >= p.size)) { return; }
  let at = vec2i(g.xy);
  let record = center[sourceIndex(g.xy)];
  let identity = record.identity;
  textureStore(ids, at, i32(p.slot), vec4u(identity.xyz, packIdWord(materialRevision(identity.z), record.motion.w)));
  let source = sourceIndex(g.xy);
  let n = normal[source].xyz;
  let guide = packTemporalGuide(albedo[source] / f32(p.samples), select(vec3f(0), n / f32(p.samples), dot(n,n) > .1));
  textureStore(guides, at, i32(p.guideSlot), vec4u(guide, 0, 0));
}
`;
