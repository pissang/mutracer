import {readKeyWGSL} from './temporalIdentity.js';
import {hdrForwardWGSL} from 'oidn-webgpu/lib/hdrTransfer.js';
import {temporalFlagsWGSL, temporalMaterialWGSL} from './temporalKernels.js';

// The statistics image stores narrow and wide means, the wide second moment,
// and the current pixel signal. Only the last channel changes in the two
// cluster passes, so a moved highlight cannot change its own threshold.
const common = /* wgsl */ `
struct Params { size: vec2i, slot: i32, guide: i32, past: i32, capacity: i32 }
@group(0) @binding(0) var<uniform> p: Params;
@group(0) @binding(1) var<storage, read> src: array<vec4f>;
@group(0) @binding(2) var<storage, read_write> dst: array<vec4f>;
@group(0) @binding(3) var ids: texture_2d_array<u32>;
@group(0) @binding(4) var<storage, read> normal: array<vec4f>;
@group(0) @binding(5) var<storage, read> albedo: array<vec4f>;

fn inside(x: vec2i) -> bool { return all(x >= vec2i(0)) && all(x < p.size); }
fn ix(x: vec2i) -> i32 { return x.y * p.size.x + x.x; }
${readKeyWGSL}
fn key(x: vec2i) -> vec3u { return readKey(ids, x, u32(p.slot), u32(p.capacity)).xyz; }
fn max3(v: vec3f) -> f32 { return max(v.x, max(v.y, v.z)); }
fn face(x: vec2i, y: vec2i) -> bool {
  return all(key(x) == key(y)) && max3(abs(normal[ix(x)].rgb - normal[ix(y)].rgb)) < .06;
}
`;

export function exchangeSignalWGSL(refresh: boolean) {
  return /* wgsl */ `${common}
${hdrForwardWGSL('pu')}
fn signal(v: vec3f) -> f32 {
  return dot(vec3f(HDRForward(v.x), HDRForward(v.y), HDRForward(v.z)), vec3f(.2126, .7152, .0722));
}
@compute @workgroup_size(8,8) fn main(@builtin(global_invocation_id) gid: vec3u) {
  let x = vec2i(gid.xy);
  if (!inside(x)) { return; }
  let i = ix(x);
  let a = signal(max(src[i].rgb, vec3f(0))) - .85 * (signal(max(albedo[i].rgb, vec3f(.035))) - .24);
  ${refresh ? 'dst[i].w = a;' : 'dst[i] = vec4f(a, a, a*a, a);'}
}`;
}

export function exchangeBlurWGSL(axis: 0 | 1) {
  const narrow = 2, wide = 6, extent = Math.ceil(2.6 * wide);
  return /* wgsl */ `${common}
@compute @workgroup_size(8,8) fn main(@builtin(global_invocation_id) gid: vec3u) {
  let x = vec2i(gid.xy);
  if (!inside(x)) { return; }
  var sum = vec3f(0);
  var mass = vec3f(0);
  for (var j = -${extent}; j <= ${extent}; j++) {
    let z = x + vec2i(${1-axis}, ${axis}) * j;
    if (!inside(z) || !face(x, z)) { continue; }
    let weights = exp(-f32(j*j) * vec3f(1./${2*narrow*narrow}., 1./${2*wide*wide}., 1./${2*wide*wide}.));
    sum += weights * src[ix(z)].xyz;
    mass += weights;
  }
  dst[ix(x)] = vec4f(sum / mass, src[ix(x)].w);
}`;
}

const eligibility = /* wgsl */ `${temporalMaterialWGSL}
${temporalFlagsWGSL}
@group(0) @binding(6) var<storage, read> base: array<vec4f>;
@group(0) @binding(7) var<storage, read> surface: array<vec4f>;
@group(0) @binding(8) var<storage, read> reflected: array<vec4f>;
@group(0) @binding(9) var guides: texture_2d_array<u32>;
@group(0) @binding(10) var motion: texture_2d_array<u32>;
@group(0) @binding(11) var material: texture_2d_array<u32>;
const minVariance = .00005;
fn raw(x: vec2i) -> vec4f { return unpack4x8unorm(textureLoad(guides, x, p.guide, 0).x); }
fn sd(b: vec4f) -> f32 { return sqrt(max(minVariance, b.z - b.y*b.y)); }
fn mv(x: vec2i, k: i32) -> vec2f { return unpack2x16float(textureLoad(motion, x, k, 0).x); }
fn usable(flags: u32) -> bool {
  return (flags & 3u) == 3u && (flags & (NEARER_FOREGROUND | HDR_OVERFLOW | HDR_MISSING | CLEAR_TRANSMISSION)) == 0u;
}
fn valid(x: vec2i) -> bool {
  let i = ix(x);
  let flags = textureLoad(motion, x, p.slot, 0).y;
  return min(surface[i].a, reflected[i].a) >= 1.5 && raw(x).a == 1. && src[i].a >= .999 &&
    usable(flags) && ((flags >> 2u) & 255u) == 255u;
}
fn planar(x: vec2i, y: vec2i) -> bool {
  return face(x,y) && max3(abs(normal[ix(x)].rgb - normal[ix(y)].rgb)) < .015;
}

// Divergence of backward flow measures projection compression. Discontinuous
// flow is unreliable at silhouettes. At rest, follow only unbroken same-ID taps.
fn rate(x: vec2i, k: i32) -> f32 {
  let dx = mv(x-vec2i(3,0),k) - mv(x+vec2i(3,0),k);
  let dy = mv(x-vec2i(0,3),k) - mv(x+vec2i(0,3),k);
  if (max(length(dx), length(dy)) > 2.5) { return 0.; }
  let scale = (dx.x + dy.y) / 12.;
  return smoothstep(.021,.112,scale) * (.70 + .75*smoothstep(.10,.17,scale));
}
fn support(x: vec2i) -> f32 {
  if (any(x < vec2i(3)) || any(x+3 >= p.size)) { return 0.; }
  let now = rate(x, p.slot);
  if (now > 0. || p.past == 0) { return now; }
  var k = p.slot;
  var weight = 1.;
  let identity = key(x);
  for (var j = 1; j <= p.past; j++) {
    if (length(mv(x,k)) > .15) { break; }
    k = (k+p.capacity-1) % p.capacity;
    weight *= .9;
    if (!usable(textureLoad(motion,x,k,0).y)) { break; }
    for (var d = 0; d < 5; d++) {
      let z = x + array<vec2i,5>(vec2i(0),vec2i(-3,0),vec2i(3,0),vec2i(0,-3),vec2i(0,3))[d];
      if (any(readKey(ids,z,u32(k),u32(p.capacity)).xyz != identity)) { return now; }
    }
    let prior = rate(x,k);
    if (prior > 0.) { return prior * weight; }
  }
  return now;
}
fn compressedSurface(x: vec2i) -> bool {
  let weight = support(x);
  if (weight <= 0.) { return false; }
  let mat = unpackSurfaceMaterial(textureLoad(material,x,0,0).x);
  return weight > .25 || mat.x < .5;
}
fn flat(x: vec2i) -> bool {
  let i = ix(x);
  let b = base[i];
  let mat = unpackSurfaceMaterial(textureLoad(material,x,0,0).x);
  if (!valid(x) || mat.x < .5 || mat.y > METALLIC_THRESHOLD || b.y < .02 || abs(b.w-b.y) > .095 ||
      abs(b.x-b.y) > .016 || b.z-b.y*b.y > .0036) { return false; }
  for (var k = 0; k < 12; k++) {
    let q = x + array<vec2i,12>(vec2i(-3,0),vec2i(3,0),vec2i(0,-3),vec2i(0,3),
      vec2i(-6,0),vec2i(6,0),vec2i(0,-6),vec2i(0,6),vec2i(-4,-4),vec2i(4,-4),vec2i(-4,4),vec2i(4,4))[k];
    if (!inside(q) || !planar(x,q)) { return false; }
    let j = ix(q);
    if (k < 4) {
      if (max3(abs(albedo[i].rgb-albedo[j].rgb)) >= .016 || abs(base[j].y-b.y) > .007) { return false; }
    } else if (max3(abs(raw(x).rgb-raw(q).rgb)) >= .024 || abs(base[j].y-b.y) > .008) { return false; }
  }
  return true;
}
fn confidence(x: vec2i, clustered: bool) -> f32 {
  let i = ix(x);
  let b = base[i];
  let sigma = sd(b);
  if (!valid(x) || sigma < .018 || sigma > .115) { return 0.; }
  let mat = unpackSurfaceMaterial(textureLoad(material,x,0,0).x);
  if (mat.y > METALLIC_THRESHOLD || mat.x < .245) { return 0.; }
  var grad = 0.;
  var grain = 0.;
  for (var k = 0; k < 8; k++) {
    let q = x + array<vec2i,8>(vec2i(-3,0),vec2i(3,0),vec2i(0,-3),vec2i(0,3),
      vec2i(-2,-2),vec2i(2,-2),vec2i(-2,2),vec2i(2,2))[k];
    if (!inside(q) || !face(x,q)) { return 0.; }
    let j = ix(q);
    grain = max(grain, max3(abs(albedo[i].rgb-albedo[j].rgb)));
    grad = max(grad, abs(base[j].y-b.y));
  }
  let weight = support(x);
  if (clustered && grad < .20*sigma && grain < .08) { return min(1., 2.5*weight); }
  return weight * (1.-smoothstep(.11,.24,grad/sigma)) * (1.-smoothstep(.068,.13,grain)) *
    (1.-smoothstep(.30,.55,abs(b.x-b.y)/sigma));
}
`;

const pairing = /* wgsl */ `
fn around(x: vec2i) -> f32 {
  var v = 0.;
  for (var k = 0; k < 4; k++) {
    let q = x + array<vec2i,4>(vec2i(-1,0),vec2i(1,0),vec2i(0,-1),vec2i(0,1))[k];
    v += base[ix(q)].w;
  }
  return .25*v - base[ix(x)].y;
}
fn hash(seed: u32) -> u32 {
  var v = seed;
  v = (v ^ (v >> 16u)) * 0x7feb352du;
  v = (v ^ (v >> 15u)) * 0x846ca68bu;
  return v ^ (v >> 16u);
}
fn nearby(x: vec2i) -> i32 {
  let b = base[ix(x)];
  let level = b.y + 1.5*sd(b);
  var n = 0;
  for (var k = 0; k < 9; k++) {
    let z = x + vec2i(k%3-1,k/3-1);
    if (k != 4 && base[ix(z)].w > level) { n++; }
  }
  return n;
}
fn clusterPair(x: vec2i, y: vec2i) -> bool {
  let a = base[ix(x)];
  let b = base[ix(y)];
  if (max(abs(x.x-y.x),abs(x.y-y.y)) < 3 || a.w-a.y < 1.85*sd(a) || b.w-b.y > sd(b)) { return false; }
  let count = nearby(x);
  return count > 0 && count <= 4 && nearby(y) == 0;
}
`;

export const exchangeRounds = ['full', 'full', 'horizontal', 'vertical'] as const;

// XOR within a power-of-two cell and odd checkerboard steps are involutions.
// Both ends must choose the same branch, thresholds and coin. Only RGB moves.
export function exchangePairsWGSL(round: number) {
  const phase = exchangeRounds[round];
  const clustersOnly = phase !== 'full';
  return /* wgsl */ `${common}${eligibility}${pairing}
fn mate(x: vec2i, side: i32) -> vec2i {
  ${clustersOnly ? `let delta = vec2i(${phase === 'horizontal' ? '3,0' : '0,3'});
  return x + select(-delta, delta, ((x.x+x.y)&1) == 0);` : `let offset = vec2i(${round*3}, ${round*5});
  let cell = vec2u((x+offset)/side);
  let h = hash(cell.x*0x9e3779b9u + cell.y*0x85ebca6bu + ${143+round*281}u);
  let v = 1 + i32(h % u32(side*side-1));
  return ((x+offset) ^ vec2i(v%side,v/side)) - offset;`}
}
@compute @workgroup_size(8,8) fn main(@builtin(global_invocation_id) gid: vec3u) {
  let x = vec2i(gid.xy);
  if (!inside(x)) { return; }
  let i = ix(x);
  dst[i] = src[i];
  let compressed = compressedSurface(x);
  let refine = !compressed && ${round !== 0};
  if (refine && support(x) <= 0.) { return; }
  let y = mate(x, select(32,8,compressed || refine));
  let mid = (x+y)/2;
  if (!inside(y) || !face(x,y) || !face(x,mid) || !face(y,mid) || compressed != compressedSurface(y)) { return; }
  let j = ix(y);
  let a = base[i];
  let b = base[j];
  let coin = f32(hash(u32(min(i,j)) + ${743+round*917}u) & 65535u) / 65536.;
  let diff = a.w-b.w;
  let variance = max(minVariance, .5*(a.z-a.y*a.y+b.z-b.y*b.y));
  let texture = max3(abs(albedo[i].rgb-albedo[j].rgb));
  let rawDiff = max3(abs(raw(x).rgb-raw(y).rgb));
  if (!compressed) {
    if (!planar(x,y) || !planar(x,mid) || !planar(y,mid) || rawDiff >= .016 || texture >= .012) { return; }
    if (!refine) {
      if (!flat(x) || !flat(y) || abs(a.y-b.y) > .005) { return; }
      if (coin < .60 * max(0.,diff*((a.x-a.y)-(b.x-b.y))/variance)) { dst[i] = vec4f(src[j].rgb,src[i].a); }
      return;
    }
    if (support(y) <= 0.) { return; }
  }
  let slope = abs(a.y-b.y)/min(sd(a),sd(b));
  if (slope > .26 || rawDiff > .19 || texture > .07) { return; }
  let clustered = clusterPair(x,y) || clusterPair(y,x);
  if (!clustered && ${clustersOnly}) { return; }
  let weight = min(confidence(x,clustered),confidence(y,clustered)) *
    (1.-smoothstep(.09,.26,slope)) * (1.-smoothstep(.03,.07,texture));
  if (weight <= 0.) { return; }
  let contrast = around(x)-around(y);
  let probability = select(max(0.,diff*contrast/variance)*.18,1.,clustered) * weight;
  if (coin < probability * select(1.,3.,refine)) { dst[i] = vec4f(src[j].rgb,src[i].a); }
}`;
}
