import {temporalFrameFlagsWGSL, temporalMaterialWGSL} from './temporalKernels.js';
import {aovResolveRecordTypes} from './wgsl/aovResolve.wgsl.js';

/** Largest number of à-trous iterations; the last one uses a step of 2^(n-1) pixels. */
export const PREVIEW_ATROUS_MAX_ITERATIONS = 5;

/**
 * Bytes per pixel owned by the filter: two illumination banks (one signal, or
 * diffuse and specular), geometry, normals, albedo, and with the split the
 * captured specular input and its demodulation and hit distance.
 */
export function previewAtrousScratchBytes(split: boolean) {
  return split ? 2 * 32 + 4 * 16 : 2 * 16 + 3 * 16;
}
/** One window bank of `stride` vec4 values per pixel, padded to a 256-byte binding offset. */
export function previewAtrousBankBytes(pixels: number, stride: number) {
  return Math.ceil(pixels * stride * 16 / 256) * 256;
}
/**
 * Bytes the window keeps for the filter: two moment banks, and with the split
 * two specular history banks and the current frame's specular input.
 */
export function previewAtrousWindowBytes(pixels: number, split: boolean) {
  return 2 * previewAtrousBankBytes(pixels, split ? 2 : 1) + (split ? 3 * previewAtrousBankBytes(pixels, 1) : 0);
}

/** Storage buffers the interactive window binds per stage with the filter's moment (and specular) history. */
export function previewAtrousStorageBuffers(split: boolean) {
  return split ? 10 : 9;
}

/** Uniform layout shared by every pass: 12 words. */
export const PREVIEW_ATROUS_PARAMS_WORDS = 12;
export interface PreviewAtrousPassParams {
  width: number;
  height: number;
  /** History slot of the current frame. */
  slot: number;
  /** Albedo history bank written by the current frame. */
  bank: number;
  /** À-trous step in pixels; for the capture pass, the frame's sample count. */
  step: number;
  /** 1 on the iteration that also remodulates into the output. */
  last: number;
  /** Largest step of the configured iteration count. */
  maxStep: number;
  strength: number;
}

export function packPreviewAtrousParams(params: PreviewAtrousPassParams) {
  const data = new ArrayBuffer(PREVIEW_ATROUS_PARAMS_WORDS * 4);
  const u32 = new Uint32Array(data), f32 = new Float32Array(data);
  u32.set([params.width, params.height, params.slot, params.bank, params.step, params.last, params.maxStep]);
  f32[7] = params.strength;
  return data;
}

const commonWGSL = /* wgsl */ `
struct Params { size: vec2u, slot: u32, bank: u32, step: u32, last: u32, maxStep: u32, strength: f32, pad: vec4u }
@group(0) @binding(0) var<uniform> p: Params;
const ALBEDO_FLOOR = .02;
const SPECULAR_FLOOR = .01;
const LUMA = vec3f(.2126,.7152,.0722);
const MIRROR_ROUGHNESS = .2;
// Normal cosine exponent and tangent-plane tolerance (in pixel footprints) of the geometric edge stops.
const NORMAL_POWER = 32.;
const PLANE_TOLERANCE = 1.;
fn pixel(at: vec2i) -> u32 { return u32(at.y)*p.size.x+u32(at.x); }
fn inside(at: vec2i) -> bool { return all(at >= vec2i(0)) && all(at < vec2i(p.size)); }
`;

/**
 * Normalizes the frame's primary-hit specular radiance and stores its
 * demodulated luminance, the pre-integrated specular reflectance and the
 * center reflection's hit distance. Runs during capture, before the window.
 */
export const previewAtrousCaptureWGSL = /* wgsl */ `${commonWGSL}
${aovResolveRecordTypes}
@group(0) @binding(1) var<storage,read> center: array<AovResolvedCenter>;
@group(0) @binding(2) var<storage,read> accumulation: array<AovResolvedAccumulation>;
@group(0) @binding(3) var<storage,read> radiance: array<vec4f>;
@group(0) @binding(4) var<storage,read> beautyAlbedo: array<vec4f>;
@group(0) @binding(5) var color: texture_2d<f32>;
@group(0) @binding(6) var<storage,read_write> specular: array<vec4f>;
@group(0) @binding(7) var<storage,read_write> lobe: array<vec4f>;
@compute @workgroup_size(8,8) fn main(@builtin(global_invocation_id) g: vec3u) {
  if (any(g.xy >= p.size)) { return; }
  let index = g.y*p.size.x+g.x;
  // Renderer buffers are bottom row first.
  let source = (p.size.y-1u-g.y)*p.size.x+g.x;
  let hits = beautyAlbedo[source].w;
  let samples = select(f32(p.step),hits,hits > 0.);
  let beauty = max(textureLoad(color,vec2i(g.xy),0).rgb,vec3f(0.));
  let reflected = clamp(radiance[source].rgb/max(samples,1.),vec3f(0.),beauty);
  let finite = all(abs(reflected) <= vec3f(65504.));
  let reflectance = accumulation[source].specular;
  let base = select(vec3f(0.),reflectance.xyz/max(reflectance.w,1.),reflectance.w > 0.);
  let record = center[2u*p.size.x*p.size.y+source].identity;
  // Zero marks no record, a negative distance a miss.
  let distance = select(bitcast<f32>(record.z),0.,record.z == 0u);
  let hitDistance = select(distance,1e6,distance < 0.);
  let value = select(vec3f(0.),reflected,finite);
  specular[index] = vec4f(value,dot(value/max(base,vec3f(SPECULAR_FLOOR)),LUMA));
  lobe[index] = vec4f(base,hitDistance);
}
`;

const viewRayWGSL = /* wgsl */ `
fn viewRay(q: vec2f) -> vec3f {
  let vp = cameras[p.slot].vp;
  let right = vec3f(vp[0].x,vp[1].x,vp[2].x);
  let up = vec3f(vp[0].y,vp[1].y,vp[2].y);
  let perspective = vec3f(vp[0].w,vp[1].w,vp[2].w);
  let wSquared = dot(perspective,perspective);
  if (wSquared < 1e-12) { return normalize(cross(up,right)); }
  let forward = perspective/wSquared;
  let offset = vec2f(dot(right,forward),dot(up,forward));
  let xAxis = right-offset.x*perspective;
  let yAxis = up-offset.y*perspective;
  let ndc = (2.*(q+.5)/vec2f(p.size)-1.)*vec2f(1.,-1.)-offset;
  return normalize(forward+ndc.x*xAxis/dot(xAxis,xAxis)+ndc.y*yAxis/dot(yAxis,yAxis));
}
`;

/**
 * Demodulates the accumulated radiance and stores the guides used by the later
 * passes. Without the split, one signal is divided by the accumulated albedo.
 * With it, the specular share is divided by the pre-integrated specular
 * reflectance, or by the reflected guide on smooth metals, and the remainder
 * by the albedo. Pixels without a center hit keep the accumulated value.
 */
export function createPreviewAtrousPrepareWGSL(split: boolean) {
  return /* wgsl */ `${commonWGSL}
struct Camera { vp: mat4x4f, lens: vec4f }
@group(0) @binding(1) var<storage,read> accumulated: array<vec4f>;
@group(0) @binding(2) var<storage,read> albedoHistory: array<vec2u>;
@group(0) @binding(3) var surfaces: texture_2d_array<f32>;
@group(0) @binding(4) var motions: texture_2d_array<u32>;
@group(0) @binding(5) var materials: texture_2d_array<u32>;
@group(0) @binding(6) var<storage,read> cameras: array<Camera>;
@group(0) @binding(7) var<storage,read_write> illumination: array<vec4f>;
@group(0) @binding(8) var<storage,read_write> geometry: array<vec4f>;
@group(0) @binding(9) var<storage,read_write> normals: array<vec4f>;
@group(0) @binding(10) var<storage,read_write> albedo: array<vec4f>;
@group(0) @binding(11) var<storage,read> moments: array<vec4f>;
${split ? /* wgsl */ `@group(0) @binding(12) var<storage,read> specularHistory: array<vec4f>;
@group(0) @binding(13) var<storage,read_write> lobe: array<vec4f>;
` : ''}${temporalFrameFlagsWGSL}
${temporalMaterialWGSL}
${viewRayWGSL}
@compute @workgroup_size(8,8) fn main(@builtin(global_invocation_id) g: vec3u) {
  if (any(g.xy >= p.size)) { return; }
  let at = vec2i(g.xy);
  let index = pixel(at);
  let color = accumulated[index];
  let surface = textureLoad(surfaces,at,i32(p.slot),0);
  let hit = (frameFlags(at,p.slot) & CENTER_HIT) != 0u && surface.w > 0. && dot(surface.xyz,surface.xyz) > 1e-8;
  let packed = albedoHistory[(p.bank*p.size.y+g.y)*p.size.x+g.x];
  let base = max(vec3f(unpack2x16float(packed.x),unpack2x16float(packed.y).x),vec3f(ALBEDO_FLOOR));
  let history = max(moments[${split ? '2u*index' : 'index'}].z,1.);
  if (!hit || color.a <= 0.) {
    // A negative history length marks a pixel that keeps its accumulated value.
    ${split ? 'illumination[2u*index] = vec4f(color.rgb,0.); illumination[2u*index+1u] = vec4f(0.);' : 'illumination[index] = vec4f(color.rgb,0.);'}
    albedo[index] = vec4f(1.,1.,1.,-1.);
    geometry[index] = vec4f(0.);
    normals[index] = vec4f(0.);
    return;
  }
  let ray = viewRay(vec2f(at));
  let vp = cameras[p.slot].vp;
  let perspective = vec3f(vp[0].w,vp[1].w,vp[2].w);
  let forward = select(ray,perspective*inverseSqrt(dot(perspective,perspective)),dot(perspective,perspective) > 1e-12);
  // Center depth is the camera-forward distance; positions are camera-relative.
  let along = surface.w/max(dot(ray,forward),1e-4);
  let neighbor = viewRay(vec2f(at)+vec2f(1.,0.));
  let footprint = max(along*length(neighbor-ray),1e-6);
  let material = unpackSurfaceMaterial(textureLoad(materials,at,i32(p.slot),0).x);
  let metal = material.y > METALLIC_THRESHOLD;
  albedo[index] = vec4f(base,history);
  geometry[index] = vec4f(ray*along,footprint);
${split ? /* wgsl */ `  // Metals have no diffuse lobe, and their direct taps do not update the specular history.
  let specular = select(clamp(specularHistory[index].rgb,vec3f(0.),max(color.rgb,vec3f(0.))),color.rgb,metal);
  // The reflected guide already carries the metal tint and the reflected texture.
  let reflectedGuide = metal && material.x < MIRROR_ROUGHNESS;
  let lobeData = lobe[index];
  let specularBase = select(max(lobeData.rgb,vec3f(SPECULAR_FLOOR)),base,reflectedGuide);
  illumination[2u*index] = vec4f(max(color.rgb-specular,vec3f(0.))/base,0.);
  illumination[2u*index+1u] = vec4f(specular/specularBase,0.);
  lobe[index] = vec4f(specularBase,lobeData.w);
  // Roughness, with metals offset by two so the iteration can tell them apart.
  normals[index] = vec4f(normalize(surface.xyz),material.x+select(0.,2.,metal));` : /* wgsl */ `
  illumination[index] = vec4f(color.rgb/base,0.);
  // Reflections on smooth metals do not lie on the surface; keep their radius small.
  normals[index] = vec4f(normalize(surface.xyz),select(1.,smoothstep(.05,.35,material.x),metal));`}
}
`;
}

const geometryWeightWGSL = /* wgsl */ `
@group(0) @binding(3) var<storage,read> geometry: array<vec4f>;
@group(0) @binding(4) var<storage,read> normals: array<vec4f>;
@group(0) @binding(5) var<storage,read> albedo: array<vec4f>;
// Distance from the neighbor to the center's tangent plane, relative to the
// world size of the tap offset.
fn planeWeight(center: vec4f, centerNormal: vec3f, q: u32, offset: f32) -> f32 {
  let plane = abs(dot(centerNormal,geometry[q].xyz-center.xyz));
  return exp(-plane/(PLANE_TOLERANCE*center.w*(1.+offset)));
}
// SVGF's normal power for diffuse signals.
fn geometryWeight(center: vec4f, centerNormal: vec3f, q: u32, offset: f32) -> f32 {
  return planeWeight(center,centerNormal,q,offset)*pow(max(dot(centerNormal,normals[q].xyz),0.),NORMAL_POWER);
}
`;

/**
 * Clamps the long history's demodulated luminance to the fast history's
 * same-surface 5×5 mean ± HISTORY_CLAMP standard deviations, and writes the
 * correction back into the recursive radiance (and specular) history. This
 * limits lag after lighting or visibility changes; it adds no spatial filter
 * to the history.
 */
export function createPreviewAtrousClampWGSL(split: boolean) {
  const stride = split ? 2 : 1;
  return /* wgsl */ `${commonWGSL}
@group(0) @binding(1) var<storage,read_write> illumination: array<vec4f>;
@group(0) @binding(2) var<storage,read> moments: array<vec4f>;
${geometryWeightWGSL}
@group(0) @binding(6) var<storage,read_write> history: array<vec4f>;
${split ? `@group(0) @binding(7) var<storage,read_write> specularHistory: array<vec4f>;
@group(0) @binding(8) var<storage,read> lobe: array<vec4f>;
` : ''}const FAST_HISTORY = 3.;
const HISTORY_CLAMP = 3.;
// Fast luminance: the diffuse (or only) signal's in w, the specular signal's in z.
fn fast(q: u32, k: u32) -> f32 { return select(moments[${stride}u*q].w,moments[${stride}u*q+1u].z,k == 1u); }
// Returns the clamped value's change.
fn clampSignal(at: vec2i, index: u32, k: u32) -> vec3f {
  let position = geometry[index];
  let normal = normals[index].xyz;
  var m = vec2f(0.); var total = 0.;
  for (var dy = -2; dy <= 2; dy++) { for (var dx = -2; dx <= 2; dx++) {
    let q = at+vec2i(dx,dy);
    if (!inside(q)) { continue; }
    let qi = pixel(q);
    if (albedo[qi].w < 0.) { continue; }
    let w = select(geometryWeight(position,normal,qi,length(vec2f(f32(dx),f32(dy)))),1.,dx == 0 && dy == 0);
    let l = fast(qi,k);
    m += vec2f(l,l*l)*w; total += w;
  }}
  m /= max(total,1e-6);
  let sigma = sqrt(max(m.y-m.x*m.x,0.));
  let value = illumination[${stride}u*index+k];
  let l = dot(value.rgb,LUMA);
  let bound = clamp(l,m.x-HISTORY_CLAMP*sigma,m.x+HISTORY_CLAMP*sigma);
  if (!(l > 0.) || bound == l) { return vec3f(0.); }
  let clamped = value.rgb*(bound/l);
  illumination[${stride}u*index+k] = vec4f(clamped,value.a);
  return clamped-value.rgb;
}
@compute @workgroup_size(8,8) fn main(@builtin(global_invocation_id) g: vec3u) {
  if (any(g.xy >= p.size)) { return; }
  let at = vec2i(g.xy);
  let index = pixel(at);
  let base = albedo[index];
  // Below the fast length both histories hold the same frames.
  if (base.w <= FAST_HISTORY) { return; }
  var change = clampSignal(at,index,0u)*base.rgb;${split ? `
  let specularChange = clampSignal(at,index,1u)*lobe[index].rgb;
  change += specularChange;
  // Metals keep their whole radiance in the specular signal and no specular history.
  if (normals[index].w < 2. && any(specularChange != vec3f(0.))) {
    let previous = specularHistory[index];
    specularHistory[index] = vec4f(max(previous.rgb+specularChange,vec3f(0.)),previous.a);
  }` : ''}
  let previous = history[index];
  if (previous.a > 0. && any(change != vec3f(0.))) { history[index] = vec4f(max(previous.rgb+change,vec3f(0.)),previous.a); }
}
`;
}

/**
 * Per-pixel variance of the demodulated luminance. History of four or more
 * frames uses the temporal moments. Shorter history uses a same-surface
 * spatial estimate of the moments, and fixes the value itself with a 7×7
 * same-surface blur whose spacing grows as the history shortens. The fixed
 * value reaches only the output.
 */
export function createPreviewAtrousVarianceWGSL(split: boolean) {
  const stride = split ? 2 : 1;
  return /* wgsl */ `${commonWGSL}
@group(0) @binding(1) var<storage,read> source: array<vec4f>;
@group(0) @binding(2) var<storage,read_write> destination: array<vec4f>;
${geometryWeightWGSL}
@group(0) @binding(6) var<storage,read> moments: array<vec4f>;
${split ? '@group(0) @binding(7) var<storage,read> lobe: array<vec4f>;\n' : ''}const FIX_HISTORY = 4.;
// Below this history length a pixel's radiance is clamped to its 3×3 neighbors' range.
const SPECKLE_HISTORY = 4.;
// Same-surface weight, in center weights, below which a short-history pixel is treated as sub-pixel geometry.
const SUPPORT_MIN = 4.;
fn spread(m: vec2f) -> f32 { return max(m.y-m.x*m.x,0.); }
// Remodulated luminance; pixels that keep their accumulated value store it with unit albedo.
fn radianceColor(q: u32) -> vec3f {
  return source[${stride}u*q].rgb*albedo[q].rgb${split ? '+source[2u*q+1u].rgb*lobe[q].rgb' : ''};
}
fn radiance(q: u32) -> f32 { return dot(radianceColor(q),LUMA); }
@compute @workgroup_size(8,8) fn main(@builtin(global_invocation_id) g: vec3u) {
  if (any(g.xy >= p.size)) { return; }
  let at = vec2i(g.xy);
  let index = pixel(at);
  let center = albedo[index];
  if (center.w < 0.) {
    for (var k = 0u; k < ${stride}u; k++) { destination[${stride}u*index+k] = source[${stride}u*index+k]; }
    return;
  }
  var m = moments[${stride}u*index].xy;
  var value = source[${stride}u*index].rgb;${split ? `
  var s = moments[2u*index+1u].xy;
  var specular = source[2u*index+1u].rgb;` : ''}
  if (center.w < FIX_HISTORY) {
    let position = geometry[index];
    let normal = normals[index].xyz;${split ? `
    // Only broad specular lobes may borrow from distant pixels.
    let material = normals[index].w;
    let rough = material < 2. && material >= .35;` : ''}
    let spacing = clamp(i32(FIX_HISTORY-center.w),1,2);
    var sum = vec2f(0.); var color = vec3f(0.);${split ? ' var sumS = vec2f(0.); var colorS = vec3f(0.);' : ''} var total = 0.;
    for (var dy = -3; dy <= 3; dy++) { for (var dx = -3; dx <= 3; dx++) {
      let q = at+vec2i(dx,dy)*spacing;
      if (!inside(q)) { continue; }
      let qi = pixel(q);
      if (albedo[qi].w < 0.) { continue; }
      let w = select(geometryWeight(position,normal,qi,length(vec2f(f32(dx),f32(dy)))*f32(spacing)),1.,dx == 0 && dy == 0);
      sum += moments[${stride}u*qi].xy*w; color += source[${stride}u*qi].rgb*w;${split ? `
      sumS += moments[2u*qi+1u].xy*w; colorS += source[2u*qi+1u].rgb*w;` : ''} total += w;
    }}
    m = sum/total; value = color/total;${split ? `
    s = sumS/total;
    if (rough) { specular = colorS/total; }` : ''}
    // Thin or sub-pixel geometry has almost no same-surface neighbors and its
    // single sample flips between surfaces. Blend toward the 3×3 radiance mean
    // of every neighbor, which antialiases the pixel instead of leaving a dot.
    let blend = 1.-min((total-1.)/SUPPORT_MIN,1.);
    if (blend > 0.) {
      var mean = vec3f(0.); var count = 0.;
      for (var dy = -1; dy <= 1; dy++) { for (var dx = -1; dx <= 1; dx++) {
        let q = at+vec2i(dx,dy);
        if (!inside(q)) { continue; }
        mean += radianceColor(pixel(q)); count += 1.;
      }}
      let specularPart = ${split ? 'specular*lobe[index].rgb' : 'vec3f(0.)'};
      let own = value*center.rgb+specularPart;
      value = max(mix(own,mean/count,blend)-specularPart,vec3f(0.))/center.rgb;
    }
  }
  if (center.w < SPECKLE_HISTORY) {
    // Edge and thin-geometry pixels often have no same-surface neighbors, so a
    // lone outlier sample would survive every pass. Clamp it to the range of
    // all eight neighbors, whatever surface they lie on.
    var low = 3.0e38; var high = 0.;
    for (var dy = -1; dy <= 1; dy++) { for (var dx = -1; dx <= 1; dx++) {
      let q = at+vec2i(dx,dy);
      if ((dx == 0 && dy == 0) || !inside(q)) { continue; }
      let l = radiance(pixel(q)); low = min(low,l); high = max(high,l);
    }}
    let own = dot(value*center.rgb${split ? '+specular*lobe[index].rgb' : ''},LUMA);
    let bound = clamp(own,low,high);
    if (own > 0. && high >= low && bound != own) {
      value *= bound/own;${split ? ' specular *= bound/own;' : ''}
    } else if (!(own > 0.) && low > 0. && high >= low) {
      value = vec3f(low/max(dot(center.rgb,LUMA),1e-4));
    }
  }
  // Like SVGF, compare against the per-frame spread; the radius carries the history length.
  destination[${stride}u*index] = vec4f(value,spread(m));${split ? `
  destination[2u*index+1u] = vec4f(specular,spread(s));` : ''}
}
`;
}

/**
 * One edge-stopping à-trous iteration with a 5×5 B3-spline kernel. A pixel
 * filters only while the step stays within its history-dependent radius.
 * With the split, the specular radius also scales with roughness and with the
 * reflection's hit distance relative to the view distance, and its normal
 * tolerance follows the lobe width.
 */
export function createPreviewAtrousIterationWGSL(split: boolean) {
  const stride = split ? 2 : 1;
  return /* wgsl */ `${commonWGSL}
@group(0) @binding(1) var<storage,read> source: array<vec4f>;
@group(0) @binding(2) var<storage,read_write> destination: array<vec4f>;
${geometryWeightWGSL}
@group(0) @binding(6) var<storage,read> accumulated: array<vec4f>;
@group(0) @binding(7) var<storage,read_write> output: array<vec4f>;
${split ? '@group(0) @binding(8) var<storage,read> lobe: array<vec4f>;\n' : ''}const KERNEL = array<f32,3>(.375,.25,.0625);
// A 3×3 Gaussian of the variance stabilizes the luminance edge-stopping weight.
fn deviation(at: vec2i, k: u32) -> f32 {
  var blurred = 0.; var total = 0.;
  for (var dy = -1; dy <= 1; dy++) { for (var dx = -1; dx <= 1; dx++) {
    let q = at+vec2i(dx,dy);
    if (!inside(q) || albedo[pixel(q)].w < 0.) { continue; }
    let w = select(.5,1.,dx == 0)*select(.5,1.,dy == 0);
    blurred += source[${stride}u*pixel(q)+k].a*w; total += w;
  }}
  return sqrt(max(blurred/max(total,1e-6),0.));
}
struct Signal { sum: vec3f, variance: f32, total: f32 }
fn accumulate(signal: ptr<function, Signal>, value: vec4f, w: f32) {
  (*signal).sum += value.rgb*w; (*signal).variance += value.a*w*w; (*signal).total += w;
}
fn resolve(signal: Signal) -> vec4f {
  return vec4f(signal.sum/signal.total,signal.variance/(signal.total*signal.total));
}
fn luminanceWeight(a: vec3f, b: vec3f, deviation: f32) -> f32 {
  return exp(-abs(dot(a-b,LUMA))/(4.*p.strength*deviation+1e-6));
}
@compute @workgroup_size(8,8) fn main(@builtin(global_invocation_id) g: vec3u) {
  if (any(g.xy >= p.size)) { return; }
  let at = vec2i(g.xy);
  let index = pixel(at);
  let base = albedo[index];
  let value = source[${stride}u*index];${split ? `
  let specular = source[2u*index+1u];` : ''}
  // Full reach until four frames of history, then proportional to 1/sqrt(history).
  let reach = f32(p.maxStep)*min(1.,2.*inverseSqrt(max(base.w,1.)));
  let step = f32(p.step);
${split ? /* wgsl */ `  let material = normals[index].w;
  let metal = material >= 2.;
  let roughness = material-select(0.,2.,metal);
  let lobeData = lobe[index];
  let position = geometry[index];
  // Rays that travel far before hitting spread over more pixels at the same roughness.
  let hitScale = lobeData.w/(lobeData.w+length(position.xyz));
  let mirror = metal && roughness < MIRROR_ROUGHNESS;
  // Smooth metals filter their reflected guide's image with hit-distance and lobe checks.
  let specularReach = max(smoothstep(0.,.35,roughness)*(.5+.5*hitScale),select(0.,.5,mirror));
  let filterDiffuse = !metal && step <= reach;
  let filterSpecular = step <= reach*specularReach;
  if (base.w < 0. || !(filterDiffuse || filterSpecular)) {
    finish(index,value,specular,base,lobeData.rgb); return;
  }
  let normal = normals[index].xyz;
  let devD = deviation(at,0u);
  let devS = deviation(at,1u);
  let lobeAngle = max(roughness*roughness,.02);
  var d = Signal(vec3f(0.),0.,0.);
  var s = Signal(vec3f(0.),0.,0.);
  let istep = i32(p.step);
  for (var j = -2; j <= 2; j++) { for (var i = -2; i <= 2; i++) {
    let q = at+vec2i(i,j)*istep;
    if (!inside(q)) { continue; }
    let qi = pixel(q);
    if (albedo[qi].w < 0.) { continue; }
    let kernel = KERNEL[abs(i)]*KERNEL[abs(j)];
    let otherD = source[2u*qi];
    let otherS = source[2u*qi+1u];
    if (i == 0 && j == 0) { accumulate(&d,otherD,kernel); accumulate(&s,otherS,kernel); continue; }
    let offset = length(vec2f(f32(i),f32(j)))*step;
    let plane = planeWeight(position,normal,qi,offset);
    let cosine = max(dot(normal,normals[qi].xyz),0.);
    if (filterDiffuse) {
      accumulate(&d,otherD,kernel*plane*pow(cosine,NORMAL_POWER)*luminanceWeight(otherD.rgb,value.rgb,devD));
    }
    if (filterSpecular) {
      let otherMaterial = normals[qi].w;
      let otherMetal = otherMaterial >= 2.;
      let otherRoughness = otherMaterial-select(0.,2.,otherMetal);
      let otherHit = lobe[qi].w;
      let lobeWeight = exp(-(1.-cosine)/lobeAngle)*exp(-8.*abs(otherRoughness-roughness))*select(0.,1.,otherMetal == metal);
      let hitWeight = exp(-abs(otherHit-lobeData.w)/((.1+2.*roughness)*lobeData.w+position.w*(1.+offset)));
      accumulate(&s,otherS,kernel*plane*lobeWeight*hitWeight*luminanceWeight(otherS.rgb,specular.rgb,devS));
    }
  }}
  finish(index,select(value,resolve(d),filterDiffuse),select(specular,resolve(s),filterSpecular),base,lobeData.rgb);
}
fn finish(index: u32, diffuse: vec4f, specular: vec4f, base: vec4f, specularBase: vec3f) {
  if (p.last == 0u) { destination[2u*index] = diffuse; destination[2u*index+1u] = specular; return; }
  let original = accumulated[index];
  output[index] = select(vec4f(diffuse.rgb*base.rgb+specular.rgb*specularBase,original.a),original,base.w < 0.);
}
` : /* wgsl */ `  let radius = reach*normals[index].w;
  if (base.w < 0. || step > radius) { finish(index,value,base); return; }
  let devL = deviation(at,0u);
  let position = geometry[index];
  let normal = normals[index].xyz;
  let istep = i32(p.step);
  var signal = Signal(vec3f(0.),0.,0.);
  for (var j = -2; j <= 2; j++) { for (var i = -2; i <= 2; i++) {
    let q = at+vec2i(i,j)*istep;
    if (!inside(q)) { continue; }
    let qi = pixel(q);
    if (albedo[qi].w < 0.) { continue; }
    let other = source[qi];
    var w = KERNEL[abs(i)]*KERNEL[abs(j)];
    if (i != 0 || j != 0) {
      w *= geometryWeight(position,normal,qi,length(vec2f(f32(i),f32(j)))*step)*luminanceWeight(other.rgb,value.rgb,devL);
    }
    accumulate(&signal,other,w);
  }}
  finish(index,resolve(signal),base);
}
fn finish(index: u32, value: vec4f, base: vec4f) {
  if (p.last == 0u) { destination[index] = value; return; }
  let original = accumulated[index];
  output[index] = select(vec4f(value.rgb*base.rgb,original.a),original,base.w < 0.);
}
`}`;
}
