import {readKeyWGSL} from './temporalIdentity.js';

export const blurGroup = 8;
const radius = 32;
const extentScale = 1024;
const params = /* wgsl */ `
struct Params { size: vec2u, current: u32, next: u32, past: u32, encoded: u32, halfFrames: f32, pad: u32 }
@group(0) @binding(0) var<uniform> p: Params;
fn index(at: vec2i) -> u32 { return u32(at.y) * p.size.x + u32(at.x); }
fn inside(at: vec2i) -> bool { return all(vec2u(at) < p.size); }
const DEPTH_RATIO = 1.01;
const RADIUS = ${radius}.;
const EXTENT_SCALE = ${extentScale}.;
`;
const main = /* wgsl */ `
@compute @workgroup_size(${blurGroup}, ${blurGroup})
fn main(@builtin(global_invocation_id) g: vec3u) {
  let at = vec2i(g.xy);
  if (!inside(at)) { return; }
  let i = index(at);
`;

// Invert next-frame correspondences, not next-frame colors. Match object and
// instance on both ends. Resolve collisions deterministically with a pixel index.
export const invertMotion = /* wgsl */ `${params}
@group(0) @binding(1) var motions: texture_2d_array<u32>;
@group(0) @binding(2) var ids: texture_2d_array<u32>;
@group(0) @binding(3) var<storage,read_write> inverse: array<atomic<u32>>;
${readKeyWGSL}
${main}
  let m = textureLoad(motions, at, p.next, 0);
  if ((m.y & 3u) != 3u) { return; }
  let q = vec2i(floor(vec2f(at) + unpack2x16float(m.x) + .5));
  if (!inside(q)) { return; }
  let layers = textureNumLayers(motions);
  if (all(readKey(ids, q, p.current, layers).xy == readKey(ids, at, p.next, layers).xy)) {
    atomicMax(&inverse[index(q)], i + 1u);
  }
}
`;

// A moving foreground must also reach stationary pixels outside its silhouette.
// Propose a search direction along each swept segment. Quantization only affects
// the search, each contribution is checked against the actual source velocity.
export const expandMotion = /* wgsl */ `${params}
@group(0) @binding(1) var motions: texture_2d_array<u32>;
@group(0) @binding(2) var<storage,read> inverse: array<u32>;
@group(0) @binding(3) var<storage,read_write> vectors: array<vec2u>;
@group(0) @binding(4) var<storage,read_write> sweep: array<atomic<u32>>;
@group(0) @binding(5) var surfaces: texture_2d_array<f32>;
fn spread(at: vec2i, velocity: vec2f, side: u32) -> u32 {
  let speed = length(velocity);
  if (!(speed * p.halfFrames > .5) || speed > 1e10) { return 0u; }
  let extent = min(RADIUS, speed * p.halfFrames);
  let dir = velocity / speed;
  let packed = (u32(round(extent * EXTENT_SCALE)) << 16u) | (pack4x8snorm(vec4f(dir,0,0)) & 65535u);
  for (var j = 1u; j <= u32(ceil(extent)); j++) {
    let dest = at + vec2i(round(dir * min(f32(j),extent)));
    if (!inside(dest)) { break; }
    atomicMax(&sweep[2u*index(dest)+side], packed);
  }
  return pack2x16float(dir * extent);
}
${main}
  let m = textureLoad(motions, at, p.current, 0);
  let hasPast = p.past != 0u && (m.y & 3u) == 3u;
  let next = inverse[i];
  var back = select(vec2f(0), unpack2x16float(m.x), hasPast);
  var ahead = -back;
  if (next != 0u) {
    let q = vec2u((next-1u) % p.size.x, (next-1u) / p.size.x);
    ahead = -unpack2x16float(textureLoad(motions, q, p.next, 0).x);
    if (!hasPast) { back = -ahead; }
  }
  // Fill small holes in the motion field from neighbors at similar depths.
  if (!hasPast && next == 0u && p.past != 0u) {
    let z = textureLoad(surfaces, at, p.current, 0).w;
    if (z > 0.) {
      var total = vec2f(0);
      var count = 0.;
      for (var y = -1; y <= 1; y++) {
        for (var x = -1; x <= 1; x++) {
          let q = at + vec2i(x,y);
          if (!inside(q)) { continue; }
          let v = textureLoad(motions, q, p.current, 0);
          let d = textureLoad(surfaces, q, p.current, 0).w;
          if ((v.y & 3u) == 3u && abs(d-z) <= .025*z) {
            total += unpack2x16float(v.x);
            count += 1.;
          }
        }
      }
      if (count > 0.) { back = total/count; ahead = -back; }
    }
  }
  vectors[i] = vec2u(spread(at, back, 0u), spread(at, ahead, 1u));
}
`;

export const gatherMotion = /* wgsl */ `${params}
@group(0) @binding(1) var surfaces: texture_2d_array<f32>;
@group(0) @binding(2) var<storage,read> vectors: array<vec2u>;
@group(0) @binding(3) var<storage,read> sweep: array<vec2u>;
@group(0) @binding(4) var<storage,read> color: array<vec4f>;
@group(0) @binding(5) var<storage,read_write> result: array<vec4f>;
fn depth(q: vec2i) -> f32 {
  let z = textureLoad(surfaces, q, p.current, 0).w;
  return select(1e20, z, z > 0.);
}
// Some temporal windows retain extended sRGB codes. Average in linear light.
fn linear(c: vec4f) -> vec4f {
  if (p.encoded == 0u) { return c; }
  let v = abs(c.rgb) / 255.;
  return vec4f(sign(c.rgb)*select(pow((v+.055)/1.055,vec3f(2.4)),v/12.92,v<=vec3f(.04045)),c.a);
}
fn encode(c: vec4f) -> vec4f {
  if (p.encoded == 0u) { return c; }
  let v = abs(c.rgb);
  return vec4f(sign(c.rgb)*select(1.055*pow(v,vec3f(1./2.4))-.055,12.92*v,v<=vec3f(.0031308))*255.,c.a);
}
// Bilinear reconstruction with per-tap visibility checks, so a thin
// foreground does not inherit the speed of a fast background.
fn sampleAt(at: vec2i, offset: vec2f, side: u32, t: f32, z: f32, base: vec4f, front: bool) -> vec4f {
  let f = fract(offset);
  let start = at - vec2i(floor(offset));
  var sum = base;
  for (var i = 0; i < 4; i++) {
    let corner = vec2i(i & 1, i >> 1);
    let weights = select(1.-f, f, corner == vec2i(1));
    let q = start - corner;
    if (!inside(q) || weights.x * weights.y == 0.) { continue; }
    let d = depth(q);
    let velocity = unpack2x16float(vectors[index(q)][side]);
    let consistent = 1. - smoothstep(1., 3., length(t*velocity-offset));
    // As the local surface moves away, reveal available background.
    // A swept foreground must move far enough to reach this pixel.
    let support = select(select(consistent,1.,d>z*DEPTH_RATIO),
      select(0.,consistent,d*DEPTH_RATIO<z),front);
    sum += (linear(color[index(q)])-base) * (weights.x * weights.y * support);
  }
  return sum;
}
fn sampleSide(at: vec2i, own: vec2f, packed: u32, side: u32, center: vec4f, z: f32) -> vec4f {
  let extent = f32(packed >> 16u) / EXTENT_SCALE;
  let dominant = unpack4x8snorm(packed).xy * extent;
  let distance = max(length(own),extent);
  if (distance <= .5) { return center; }
  let steps = u32(ceil(distance));
  let checkFront = length(dominant-own) > .5 && extent > .5;
  var sum = vec4f(0);
  for (var s = 0u; s < steps; s++) {
    let t = (f32(s) + .5) / f32(steps);
    var value = center;
    if (length(own) > .5) { value = sampleAt(at,own*t,side,t,z,center,false); }
    if (checkFront) { value = sampleAt(at,dominant*t,side,t,z,value,true); }
    sum += value;
  }
  return sum / f32(steps);
}
${main}
  let motion = vectors[i];
  // Neighboring splats close one-pixel gaps on diagonal silhouettes.
  // They only propose candidates; sampleAt still validates each contribution.
  var search = sweep[i];
  for (var y = -1; y <= 1; y++) {
    for (var x = -1; x <= 1; x++) {
      let q = at + vec2i(x,y);
      if (inside(q)) { search = max(search,sweep[index(q)]); }
    }
  }
  if (all((motion | search) == vec2u(0))) { result[i] = color[i]; return; }
  let center = linear(color[i]);
  let z = depth(at);
  let a = sampleSide(at, unpack2x16float(motion.x), search.x, 0u, center, z);
  let b = sampleSide(at, unpack2x16float(motion.y), search.y, 1u, center, z);
  result[i] = encode(.5 * (a+b));
}
`;
