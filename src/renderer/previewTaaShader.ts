import type {PreviewJitter} from './previewJitter.js';
import {temporalMetadataWGSL} from './temporalKernels.js';

export const PREVIEW_TAA_PARAMS_BYTES = 40;

export function packPreviewTaaParams(width: number, height: number, current: number, previous: number,
  jitterMotion: PreviewJitter, jitter: PreviewJitter | undefined, historyWeight: number, checkCameraCut: boolean,
  flatBackground = false) {
  const data = new ArrayBuffer(PREVIEW_TAA_PARAMS_BYTES);
  new Uint32Array(data, 0, 4).set([width, height, current, previous]);
  new Float32Array(data, 16, 3).set([...jitterMotion, historyWeight]);
  new Uint32Array(data, 28, 1)[0] = Number(checkCameraCut) | (Number(flatBackground) << 1);
  if (jitter) new Float32Array(data, 32, 2).set([jitter[0], -jitter[1]]);
  return data;
}

export const previewTaaWGSL = /* wgsl */ `
struct Params {
  size: vec2u, current: u32, previous: u32,
  jitterMotion: vec2f, historyWeight: f32, flags: u32, jitter: vec2f,
}
@group(0) @binding(0) var<uniform> p: Params;
@group(0) @binding(1) var<storage, read> current: array<vec4f>;
@group(0) @binding(2) var<storage, read> history: array<vec4f>;
@group(0) @binding(3) var<storage, read_write> nextHistory: array<vec4f>;
@group(0) @binding(4) var<storage, read_write> output: array<vec4f>;
@group(0) @binding(5) var motions: texture_2d_array<f32>;
@group(0) @binding(6) var surfaces: texture_2d_array<f32>;
@group(0) @binding(7) var ids: texture_2d_array<u32>;
@group(0) @binding(8) var<storage, read> cameraCounts: array<u32>;
@group(0) @binding(9) var guides: texture_2d_array<f32>;
${temporalMetadataWGSL}

fn inBounds(x: vec2i) -> bool {
  return all(x >= vec2i(0)) && all(x < vec2i(p.size));
}
fn pixel(x: vec2i) -> u32 {
  let at = vec2u(clamp(x, vec2i(0), vec2i(p.size) - 1));
  return at.y * p.size.x + at.x;
}
fn guide(x: vec2i, frame: u32) -> vec4f {
  return textureLoad(surfaces, x, i32(frame * 2u), 0);
}
fn key(x: vec2i, frame: u32) -> vec4u {
  return textureLoad(ids, x, i32(frame), 0);
}
fn sourceColor(x: vec2i) -> vec4f {
  var color = current[pixel(x)];
  if ((p.flags & 2u) != 0u) { color.a = textureLoad(guides, x, 0, 0).a; }
  return color;
}
fn encode(color: vec4f) -> vec4f {
  let rgb = sign(color.rgb) * log2(1. + .25 * abs(color.rgb) * color.a);
  let y = dot(rgb, vec3f(.25, .5, .25));
  return vec4f(y, (rgb.r - rgb.b) * .5, rgb.g - y, color.a);
}
fn decode(color: vec4f) -> vec4f {
  let t = color.x - color.z;
  let rgb = vec3f(t + color.y, color.x + color.z, t - color.y);
  return vec4f(sign(rgb) * (exp2(abs(rgb)) - 1.) * (4. / max(color.a, 1e-5)), color.a);
}
fn catmullWeights(t: f32) -> vec4f {
  let t2 = t * t;
  let t3 = t2 * t;
  return vec4f(-.5*t + t2 - .5*t3, 1. - 2.5*t2 + 1.5*t3,
    .5*t + 2.*t2 - 1.5*t3, -.5*t2 + .5*t3);
}
fn reproject(q: vec2f) -> vec4f {
  let nearest = round(q);
  if (all(abs(q - nearest) < vec2f(.002))) { return history[pixel(vec2i(nearest))]; }
  let origin = vec2i(floor(q)) - 1;
  let phase = fract(q);
  let wx = catmullWeights(phase.x);
  let wy = catmullWeights(phase.y);
  var result = vec4f(0.);
  for (var y = 0; y < 4; y++) {
    for (var x = 0; x < 4; x++) {
      result += wx[x] * wy[y] * history[pixel(origin + vec2i(x, y))];
    }
  }
  return result;
}
fn checkedMotion(at: vec2i, surface: vec4f) -> vec3f {
  let motion = motionSample(at, p.current);
  if (motion.w != 3.) { return vec3f(0.); }
  let landing = vec2i(floor(vec2f(at) + motion.xy + .5));
  if (!inBounds(landing) || any(key(at, p.current) != key(landing, p.previous))) { return vec3f(0.); }
  let previous = guide(landing, p.previous);
  // The AOV already validates previous depth at this exact jittered texel.
  if (previous.w <= 0. || dot(surface.xyz, previous.xyz) < .9) { return vec3f(0.); }
  return vec3f(motion.xy - p.jitterMotion, 1.);
}

fn clippedHistory(old: vec4f, mean: vec4f, sigma: vec4f, low: vec4f, high: vec4f) -> vec4f {
  let lo = max(low, mean - 1.25 * sigma);
  let hi = min(high, mean + 1.25 * sigma);
  let center = (hi.xyz + lo.xyz) * .5;
  let delta = old.xyz - center;
  let units = abs(delta) / max((hi.xyz - lo.xyz) * .5, vec3f(1e-5));
  return vec4f(center + delta / max(1., max(units.x, max(units.y, units.z))), clamp(old.a, lo.a, hi.a));
}

@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  if (any(gid.xy >= p.size)) { return; }
  let at = vec2i(gid.xy);
  let i = pixel(at);
  let source = sourceColor(at);
  let color = encode(source);
  if (p.historyWeight == 0. || ((p.flags & 1u) != 0u && (cameraCounts[1] == 0u || cameraCounts[0] * 10u < cameraCounts[1]))) {
    nextHistory[i] = color;
    output[i] = source;
    return;
  }

  let surface = guide(at, p.current);
  let centerMotion = checkedMotion(at, surface);
  var front = at;
  var frontSurface = surface;
  var farthest = surface.w;
  var hasSky = surface.w == 0.;
  var mean = vec4f(0.);
  var squares = vec4f(0.);
  var centered = vec4f(0.);
  var low = color;
  var high = color;
  for (var y = -1; y <= 1; y++) {
    for (var x = -1; x <= 1; x++) {
      let q = clamp(at + vec2i(x, y), vec2i(0), vec2i(p.size) - 1);
      let tap = sourceColor(q);
      let sample = encode(tap);
      // Reconstruct on the nominal pixel center using premultiplied radiance.
      // The same taps supply the current neighborhood's clipping bounds.
      let offset = abs(vec2f(f32(x), f32(y)) + p.jitter);
      let tent = max(1. - offset, vec2f(0.));
      centered += (tent.x * tent.y) * vec4f(tap.rgb * tap.a, tap.a);
      mean += sample;
      squares += sample * sample;
      low = min(low, sample);
      high = max(high, sample);
      let s = guide(q, p.current);
      hasSky = hasSky || s.w == 0.;
      farthest = max(farthest, s.w);
      if (s.w > 0. && (frontSurface.w <= 0. || s.w < frontSurface.w * .97)) {
        front = q;
        frontSurface = s;
      }
    }
  }

  var motion = centerMotion;
  var confidence = 1.;
  let edge = frontSurface.w > 0. && (hasSky || farthest > 1.05 * frontSurface.w);
  if (edge) {
    let foreground = checkedMotion(front, frontSurface);
    if (foreground.z > 0.) {
      // Follow the visible foreground when jitter alternates between surfaces.
      // Fast foreground or divergent motion exposes new background.
      motion = foreground;
      if (centerMotion.z == 0. || length(centerMotion.xy - foreground.xy) > .25) {
        confidence = 1. - smoothstep(.15, 1., length(foreground.xy));
      }
    } else { confidence = .25; }
  }
  let q = vec2f(at) + motion.xy;
  let weight = p.historyWeight * confidence * (1. - smoothstep(.5, 8., length(motion.xy)));
  let reconstructed = vec4f(centered.rgb / max(centered.a, 1e-5), centered.a);
  let currentColor = encode(reconstructed);
  if (motion.z == 0. || weight <= 0. || any(q < vec2f(0.)) || any(q > vec2f(p.size) - 1.)) {
    nextHistory[i] = currentColor;
    output[i] = reconstructed;
    return;
  }

  mean /= 9.;
  let sigma = sqrt(max(vec4f(0.), squares / 9. - mean * mean));
  let previous = clippedHistory(reproject(q), mean, sigma, low, high);
  let resolved = mix(currentColor, previous, weight);
  nextHistory[i] = resolved;
  output[i] = decode(resolved);
}
`;
