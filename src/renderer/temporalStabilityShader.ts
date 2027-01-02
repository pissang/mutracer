import {readEndpointWGSL} from './temporalIdentity.js';
import {captureF2} from './temporalF2.js';
import {temporalIdWGSL, temporalMaterialRevisionWGSL, temporalRevisionMask} from './temporalKernels.js';
import {reflectionMetadataWGSL} from './temporalReflectionShader.js';

const storeColor = /* wgsl */ `
  textureStore(colors,at,color);
  textureStore(low,at,vec4f(base/weight,select(0.,1.,lo<1. && hi>0.)));
`;

const reflectionMotionWGSL = /* wgsl */ `
@group(0) @binding(8) var motions: texture_2d_array<u32>;
@group(0) @binding(9) var endpoints: texture_2d_array<u32>;
struct Camera { vp: mat4x4f, lens: vec4f }
@group(0) @binding(10) var<storage,read> cameras: array<Camera>;
${reflectionMetadataWGSL}${readEndpointWGSL}
// Store one-frame slip in lobe widths alongside the 16-bit revision.
// A missing backward vector (including the first frame) supplies no evidence.
fn reflectionSlip(at: vec2i) -> u32 {
  let record = readEndpoint(endpoints,at,p.frame,arrayLength(&cameras));
  let motion = textureLoad(motions,at,i32(p.frame),0);
  let optical = unpack2x16float(record.z);
  if (distanceCode(record) == 0u || (motion.y & 3u) != 3u || any(abs(optical) >= vec2f(p.size))) { return 0u; }
  let width = reflectionFootprint(cameras[p.frame].lens.x,roughnessCosine(record).x);
  let slip = distance(optical,unpack2x16float(motion.x))/width;
  return pack2x16float(vec2f(0,min(1.,slip)));
}
`;

export const createCaptureStability = (preserveCodes = false, reflections = false) => /* wgsl */ `
struct Params { size: vec2u, frame: u32, count: u32 }
@group(0) @binding(0) var<uniform> p: Params;
@group(0) @binding(1) var<storage, read> image: array<vec4f>;
@group(0) @binding(2) var surfaces: texture_2d_array<f32>;
@group(0) @binding(3) var ids: texture_2d_array<u32>;
@group(0) @binding(4) var<storage, read> revisions: array<vec2u>;
@group(0) @binding(5) var colors: texture_storage_2d<rgba16float,write>;
@group(0) @binding(6) var low: texture_storage_2d<rgba16float,write>;
@group(0) @binding(7) var keys: texture_storage_2d<rgba32uint,write>;
${temporalMaterialRevisionWGSL('p.count')}${temporalIdWGSL}
${reflections ? reflectionMotionWGSL : ''}
@compute @workgroup_size(8,8) fn main(@builtin(global_invocation_id) g: vec3u) {
  if (any(g.xy >= p.size)) { return; }
  let at = vec2i(g.xy);
  let color = image[g.y*p.size.x+g.x];
  let id = idKey(at,p.frame);
  var depth = textureLoad(surfaces,at,i32(p.frame),0).w;
  var nearest = 9;
  var lo = color.a;
  var hi = color.a;
  var token = select(materialRevision(id.x),0xffffffffu,id.x==0xffffffffu);
  var base = vec3f(0);
  var weight = 0.;
  // Exclude the antialiased footprint of moving objects as well as their centers.
  for (var y = -2; y <= 2; y++) { for (var x = -2; x <= 2; x++) {
    let q = clamp(at+vec2i(x,y), vec2i(0), vec2i(p.size)-1);
    let other = idKey(q,p.frame).x;
    // Background samples have no depth. Follow the nearest stationary edge.
    let d2 = x*x+y*y;
    if (id.x == 0xffffffffu && other != 0xffffffffu && d2 < nearest) {
      nearest = d2;
      depth = textureLoad(surfaces,q,i32(p.frame),0).w;
    }
    if (other != id.x && other != 0xffffffffu && materialRevision(other) == 0u) { token = 0u; }
  }}
  for (var y = -4; y <= 4; y++) { for (var x = -4; x <= 4; x++) {
    let sampleAt = vec2u(clamp(at+vec2i(x,y), vec2i(0), vec2i(p.size)-1));
    let w = exp(-.125*f32(x*x+y*y));
    let sampleColor = image[sampleAt.y*p.size.x+sampleAt.x];
    lo = min(lo,sampleColor.a);
    hi = max(hi,sampleColor.a);
    base += sampleColor.rgb*w;
    weight += w;
  }}
${preserveCodes ? captureF2 : storeColor}  textureStore(keys,at,vec4u(token,id.z,id.w${reflections ? ' | reflectionSlip(at)' : ''},bitcast<u32>(depth)));
}
`;

export const captureStability = createCaptureStability();

export const stabilityEdgeWeight = /* wgsl */ `
// Keep a quarter of the history through 32–64 spp. At 64 spp a full
// cutoff still increased both edge error and temporal variation.
fn edgeHistoryWeight(samples: f32) -> f32 {
  let stops = log2(max(samples / 4., 1.));
  let fade = select(max(3., stops - 1.), stops, stops <= 3.);
  return max(0., 1. - .25 * fade);
}
`;

export const createGatherStability = (reflections = false, adaptDetail = false) => /* wgsl */ `
${stabilityEdgeWeight}
const depthTolerance = .015;
const edgeTolerance = 2.*depthTolerance;
struct Params { size: vec2u, count: u32, perspective: u32 }
// Projection bit 0 denotes perspective and bit 1 an unchanged camera.
struct Tap { transform: mat4x4f, layer: f32, projection: f32, strength: f32, lighting: f32 }
@group(0) @binding(0) var<uniform> p: Params;
@group(0) @binding(1) var<storage, read> taps: array<Tap>;
@group(0) @binding(2) var colors: texture_2d_array<f32>;
@group(0) @binding(3) var low: texture_2d_array<f32>;
@group(0) @binding(4) var keys: texture_2d_array<u32>;
@group(0) @binding(5) var linearSampler: sampler;
@group(0) @binding(6) var<storage, read_write> result: array<vec4f>;

fn chroma(rgb: vec3f) -> vec3f { return rgb - dot(rgb,vec3f(.299,.587,.114)); }
fn fourth(x: f32) -> f32 { return x*x*x*x; }
fn peak(x: vec3f) -> f32 { return max(abs(x.x),max(abs(x.y),abs(x.z))); }
fn identity(key: vec3u) -> vec3u {
  return ${reflections ? `vec3u(key.xy,key.z & ${temporalRevisionMask})` : 'key'};
}

// Fraction of the projected footprint covered by the stationary surface.
// Output alpha alone cannot distinguish two opaque surfaces.
fn footprint(pixel: vec2f, slot: i32, anchor: vec3u, depth: f32) -> f32 {
  let corner = vec2i(floor(pixel-.5));
  var fraction = 0.;
  for (var y = 0; y < 2; y++) { for (var x = 0; x < 2; x++) {
    let q = corner+vec2i(x,y);
    let k = textureLoad(keys,min(q,vec2i(p.size)-1),slot,0);
    if (all(identity(k.xyz) == identity(anchor)) && abs(bitcast<f32>(k.w)-depth) <= edgeTolerance*depth) {
      let tent = 1.-abs(pixel-.5-vec2f(q));
      fraction += tent.x*tent.y;
    }
  }}
  return fraction;
}

// Compensate for the phase-dependent contrast loss of linear interpolation.
fn curvature(uv: vec2f, slot: i32, rgb: vec3f, step: vec2f) -> vec3f {
  return 2.*rgb-textureSampleLevel(colors,linearSampler,uv-step,slot,0.).rgb
               -textureSampleLevel(colors,linearSampler,uv+step,slot,0.).rgb;
}

@compute @workgroup_size(8,8) fn main(@builtin(global_invocation_id) g: vec3u) {
  if (any(g.xy >= p.size)) { return; }
  let i = g.y*p.size.x+g.x;
  let layer = i32(taps[0].layer);
  let at = vec2i(g.xy);
  let key = textureLoad(keys,at,layer,0);
  let center = textureLoad(colors,at,layer,0).rgb;
  let depth = bitcast<f32>(key.w);
  let size = vec2f(p.size);
  let ndc = ((vec2f(at)+.5)/size-.5)*vec2f(2,-2);
  var point = vec4f(ndc*select(1.,depth,(p.perspective & 1u) != 0u),depth,1.);
  let coverage = textureLoad(colors,at,layer,0).a;
  var alpha = vec2f(coverage,1);
  if (p.perspective < 2u && key.x != 0u && textureLoad(low,at,layer,0).a > .5) {
    for (var k = 1u; k < p.count; k++) {
      let tap = taps[k];
      let slot = i32(tap.layer);
      var landing = at;
      var w = tap.strength;
      if (tap.projection < 2.) {
        if (coverage == 0. || coverage == 1.) {continue;}
        if (!(depth > 0. && depth <= 65504.)) {continue;}
        let pos = tap.transform*point;
        if (!(pos.z > 0.)) {continue;}
        let pixel = (pos.xy/select(1.,pos.z,tap.projection > .5)*vec2f(.5,-.5)+.5)*size;
        if (any(pixel<vec2f(0)) || any(pixel>=size)) {continue;}
        landing = vec2i(pixel);
        let off = pixel - (vec2f(landing)+.5);
        w *= exp(-dot(off,off)/.01);
        if (w < .01) {continue;}
        let z = bitcast<f32>(textureLoad(keys,landing,slot,0).w);
        if (abs(z-pos.z)>depthTolerance*pos.z) {continue;}
      }
      let other = textureLoad(keys,landing,slot,0);
      if (any(identity(other.xyz) != identity(key.xyz))) {continue;}
      alpha += vec2f(textureLoad(colors,landing,slot,0).a,1)*w;
    }
  }
  // Keep support and coverage in one scratch word. Display-code modes
  // reserve the history alpha lanes for their own detail reconstruction.
  let stable = select(alpha.x / alpha.y, 1., p.perspective >= 2u);
  result[i] = vec4f(center,bitcast<f32>(pack2x16float(vec2f(0,stable))));
  if (key.x == 0u || !(depth > 0. && depth <= 65504.)) { return; }
  var anchor = key;
  var mean = vec3f(0);
  var second = vec3f(0);
  var near = 1./depth;
  var far = near;
  var slope = vec2f(0);
  if (p.perspective == 1u) {
    for (var y = -1; y <= 1; y++) { for (var x = -1; x <= 1; x++) {
      let q = clamp(at+vec2i(x,y),vec2i(0),vec2i(p.size)-1);
      // The interpolation correction reaches beyond the bilinear footprint.
      let k = textureLoad(keys,clamp(at+2*vec2i(x,y),vec2i(0),vec2i(p.size)-1),layer,0);
      let z = bitcast<f32>(k.w);
      let surface = k.x != 0xffffffffu && k.x != 0u && z > 0. && z <= 65504.;
      let inv = select(0.,1./max(z,1e-8),surface);
      slope += inv*vec2f(f32(x),f32(y));
      near = max(near,inv);
      far = min(far,inv);
      // Only a background center lacks its own reliable motion.
      if (key.x == 0xffffffffu && surface && (anchor.x == key.x || z < point.z)) {
        anchor = k;
        point = vec4f(ndc*z,z,1.);
      }
      let v = textureLoad(colors,q,layer,0).rgb;
      mean += v/9.;
      second += v*v/9.;
    }}
  }
  // A straight depth step has a directional sum near three times the
  // range. Opposing steps cancel on thin features and broken silhouettes.
  let discontinuity = far < (1.-edgeTolerance)*near;
  let edge = discontinuity && length(slope) < 2.6*(near-far);
  let amount = select(1.,edgeHistoryWeight(taps[0].strength),edge);
  if (amount == 0. || anchor.x == 0xffffffffu || (!edge && key.x == 0xffffffffu)) { return; }
  // In compressed HDR, a mixed pixel can vary by much more than the
  // fixed residual limit. Keep the current sample inside its clip box.
  let sigma = sqrt(max(second-mean*mean,vec3f(0)));
  let spread = 1.+select(0.,min(3.,peak(sigma)/80.),edge);
  let lo = min(center,mean-1.6*sigma);
  let hi = max(center,mean+1.6*sigma);
  let base = textureLoad(low,at,layer,0).rgb;
  var guide = center;
  var support = 0.;
  var displacement = 0.;
  var illumination = vec4f(0,0,0,1);
  var tint = vec4f(0,0,0,1);
  var trend = vec3f(0);
  // Both passes read original post images. The first estimate only guides
  // outlier rejection, so it cannot feed a resampled edge back into history.
  for (var iteration = 0; iteration < 2; iteration++) {
    var sum = vec4f(center,1);
    for (var k = 1u; k < p.count; k++) {
      let tap = taps[k];
      let pos = tap.transform*point;
      if (!(pos.z > 0.)) { continue; }
      let uv = pos.xy/select(1.,pos.z,(u32(tap.projection) & 1u) != 0u)*vec2f(.5,-.5)+.5;
      let pixel = uv*size;
      if (any(pixel < vec2f(.5)) || any(pixel > size-.5)) { continue; }
      let slot = i32(tap.layer);
      var weight = 1.;
      let movingEdge = edge && tap.projection == 1.;
      let offset = fract(pixel)-.5;
      if (discontinuity && tap.projection == 1.) {
        // Divergent motion exposes a different background. Do not carry
        // the old mixed color across a half-pixel of relative parallax.
        let translation = tap.transform[3];
        let parallax = (translation.xy-pos.xy/pos.z*translation.z)*size*.5*(near-far);
        if (length(parallax) > .5) { continue; }
      }
      let gap = abs(slot-layer);
      let dt = f32(min(gap,i32(arrayLength(&taps))-gap));
      let other = textureLoad(keys,vec2i(pixel),slot,0);
      if (movingEdge) {
        let fraction = footprint(pixel,slot,anchor.xyz,pos.z);
        if (fraction < .1) { continue; }
        weight = sqrt(fraction)*exp(-2.*dot(offset,offset));
      } else {
        if (any(identity(other.xyz) != identity(key.xyz)) || abs(bitcast<f32>(other.w)-pos.z) > depthTolerance*pos.z) { continue; }
      }
${reflections ? /* wgsl */ `      // Either endpoint can see a moving reflection enter or leave this surface.
      let slip = max(unpack2x16float(key.z).y,unpack2x16float(other.z).y);
      let trust = 1.-smoothstep(.5,1.,slip*dt);
      if (trust == 0.) { continue; }
      weight *= trust;
` : ''}
      var rgb = textureSampleLevel(colors,linearSampler,uv,slot,0.).rgb;
${adaptDetail ? /* wgsl */ `      // Color detail on a continuous surface can be narrower than a
      // bilinear footprint. Prefer taps close to a pixel center there.
      let resampled = p.perspective == 1u && tap.projection == 1.;
      if (resampled && !movingEdge) {
        weight *= exp(-20.*dot(offset,offset)*smoothstep(3.,10.,peak(sigma)));
      }
` : ''}      if (${adaptDetail ? 'resampled' : 'movingEdge'}) {
        let phase = abs(offset)*(1.-abs(offset))${adaptDetail ? '*select(.65,1.,movingEdge)' : ''};
        rgb += phase.x*curvature(uv,slot,rgb,vec2f(1./size.x,0))
             + phase.y*curvature(uv,slot,rgb,vec2f(0,1./size.y));
      }
      let shift = textureSampleLevel(low,linearSampler,uv,slot,0.).rgb-base;
      // A changing local RGB pedestal should follow the current lighting
      // faster than high-frequency contrast. Large discrepancies still veto reuse.
      if (iteration == 0) {
        let local = vec4f(shift,1)*tap.strength${reflections ? '*trust' : ''}/(1.+fourth(peak(shift)/26.));
        // Track hue more closely than brightness so a color ramp stays in phase.
        illumination += local*exp(-.5*dt*dt/(2.3*2.3));
        tint += local*exp(-.5*dt*dt/(1.4*1.4));
      }
${adaptDetail ? /* wgsl */ `      // A soft shadow can move without a light revision. Only use the
      // local base as evidence on flat patches, away from isolated glints.
      if (p.perspective == 1u && tap.projection >= 2. && tap.lighting == 0.) {
        let contrast = max(peak(sigma),max(peak(center-base),peak(rgb-base-shift)));
        let change = dot(shift,vec3f(.2126,.7152,.0722));
        weight *= mix(1./(1.+fourth(change/3.)),1.,smoothstep(2.,6.,contrast));
      }
` : ''}      let bounded = clamp(shift,vec3f(-36),vec3f(36));
      let correction = bounded+clamp(chroma(shift-bounded),vec3f(-10),vec3f(10));
      var adjusted = rgb + (trend-correction)*tap.lighting;
      if (edge${adaptDetail ? ' || resampled' : ''}) { adjusted = clamp(adjusted,lo,hi); }
      let limit = select(55.,44.,iteration == 1);
      let residual = peak(adjusted-guide)/spread;
      let broad = peak(shift-.65*(guide-center)/spread)/sqrt(spread);
      let scale = mix(22.,47.,tap.lighting);
      let valid = (1.-smoothstep(40.,64.,broad))*(1.-smoothstep(55.,85.,residual));
      let w = weight*valid*select(tap.strength*tap.strength,tap.strength,iteration == 1) /
        (1.+fourth(residual/limit)+fourth(broad/scale));
      sum += vec4f(adjusted,1)*w;
      displacement = max(displacement,min(w*4.,1.)*length(pixel-vec2f(at)-.5));
    }
    let average = illumination.rgb/illumination.w;
    trend = average+chroma(tint.rgb/tint.w-average);
    guide = sum.rgb/sum.w;
    support = sum.w-1.;
  }
  let detail = amount*min(1.,support/6.)*min(1.,displacement/1.5);
  result[i] = vec4f(mix(center,guide,amount),bitcast<f32>(pack2x16float(vec2f(detail,stable))));
}
`;

export const gatherStability = createGatherStability();

export const createResolveStability = (native = false) => /* wgsl */ `
struct Params { size: vec2u, count: u32, perspective: u32${native ? ", flat: u32" : ""} }
@group(0) @binding(0) var<uniform> p: Params;
@group(0) @binding(1) var<storage,read> input: array<vec4f>;
@group(0) @binding(2) var<storage,read_write> output: array<vec4f>;
${native ? '@group(0) @binding(3) var<storage,read_write> mask: array<vec4f>;' : ''}
@compute @workgroup_size(8,8) fn main(@builtin(global_invocation_id) g: vec3u) {
  if (any(g.xy >= p.size)) { return; }
  let i = g.y*p.size.x+g.x;
  let color = input[i];
  let pair = unpack2x16float(bitcast<u32>(color.w));
  var support = pair.x;
  var base = vec3f(0);
  for (var y = -1; y <= 1; y++) { for (var x = -1; x <= 1; x++) {
    let q = vec2u(clamp(vec2i(g.xy)+vec2i(x,y),vec2i(0),vec2i(p.size)-1));
    let value = input[q.y*p.size.x+q.x];
    base += value.rgb;
    support = min(support,unpack2x16float(bitcast<u32>(value.w)).x);
  }}
  let detail = clamp(.55*(color.rgb-base/9.),vec3f(-6),vec3f(6));
  let value = color.rgb + detail*support;
  if (p.perspective >= 2u) {
    output[i] = vec4f(clamp(value,vec3f(0),vec3f(255)),255);
    return;
  }
  let code = value/255.;
  let a = abs(code);
  let rgb = select(pow((a+.055)/1.055,vec3f(2.4)),a/12.92,a<=vec3f(.04045));
${native ? `
  // Native display reads bottom-first sample sums and divides RGB by coverage.
  let dst = (p.size.y-1u-g.y)*p.size.x+g.x;
  let coverage = select(1.,pair.y,p.flat != 0u);
  mask[dst] = vec4f(0,0,0,coverage);
  output[dst] = vec4f(sign(code)*rgb*select(1.,coverage,coverage>0.),1.);
` : '  output[i] = vec4f(sign(code)*rgb,pair.y);'}
}
`;

export const resolveStability = createResolveStability();
