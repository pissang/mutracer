import {GUIDE_GROUP_SIZE, guideBindings} from './interactiveGuides.js';

// Reconstruct reflectance detail lost during temporal filtering. Carry only
// relative material contrast across frames, never re-filter the model's lighting.
export function createHistoryDetail(storage: 'texture' | 'buffer' = 'texture') {
  return /* wgsl */ `
${storage === 'texture' ? `@group(0) @binding(0) var color: texture_2d<f32>;
@group(0) @binding(1) var result: texture_storage_2d<rgba32float, write>;
fn readColor(p: vec2i) -> vec4f { return textureLoad(color, p, 0); }
fn writeColor(p: vec2i, value: vec4f) { textureStore(result, p, value); }` :
`@group(0) @binding(0) var<storage, read> color: array<vec4f>;
@group(0) @binding(1) var<storage, read_write> result: array<vec4f>;
fn colorIndex(p: vec2i) -> u32 { return u32(p.x) + u32(p.y) * params.size.x; }
fn readColor(p: vec2i) -> vec4f { return color[colorIndex(p)]; }
fn writeColor(p: vec2i, value: vec4f) { result[colorIndex(p)] = value; }`}
${guideBindings}
struct Detail { contrast: u32, depth: f32 }
@group(0) @binding(9) var<storage, read_write> history: array<Detail>;

fn reflectance(i: u32) -> vec3f {
  let j = 3u * i;
  return vec3f(diffuse[j] + specular[j], diffuse[j+1] + specular[j+1], diffuse[j+2] + specular[j+2]);
}

fn guideNormal(i: u32) -> vec3f {
  let j = 3u * i;
  return vec3f(normal[j], normal[j+1], normal[j+2]);
}

// Each invocation owns one history pixel. Fade its contribution with motion
// and reject disocclusions even if the camera is stationary.
fn stabilizeDetail(i: u32, z: f32, contrast: vec3f) -> vec3f {
  let limit = .35;
  let delta = clamp(contrast, vec3f(-limit), vec3f(limit));

  let j = i * 3u;
  let mv = vec3f(motion[j], motion[j+1], motion[j+2]);
  let past = history[i];
  var detail = delta;
  if (params.historyFrames > 0u && abs(z + mv.z - past.depth) < .01 * past.depth) {
    let prev = unpack4x8snorm(past.contrast).rgb * limit;
    let age = f32(params.historyFrames);
    let stability = exp2(-8. * length(mv.xy)) * (1. - smoothstep(.35, .65, length(delta - prev)));
    detail = mix(delta, prev, min(age / (age + 1.), .94) * stability);
  }
  history[i] = Detail(pack4x8snorm(vec4f(detail / limit, 0.)), z);
  return detail;
}

@compute @workgroup_size(${GUIDE_GROUP_SIZE}, ${GUIDE_GROUP_SIZE})
fn main(@builtin(global_invocation_id) id: vec3u) {
  let size = params.size;
  if (any(id.xy >= size)) { return; }
  let i = id.x + id.y * size.x;
  let p = vec2i(id.xy);
  let original = readColor(p);
  let n = guideNormal(i);
  let z = depth[i];
  var sum = vec3f(0);
  var radiance = vec3f(0);
  var count = 0.;
  var second = 0.;
  var centerColumn = vec3f(0);
  var centerRow = vec3f(0);
  var gx = vec3f(0);
  var gy = vec3f(0);
  for (var y = -1; y <= 1; y++) {
    for (var x = -1; x <= 1; x++) {
      let q = clamp(p + vec2i(x, y), vec2i(0), vec2i(size) - 1);
      let j = u32(q.x) + u32(q.y) * size.x;
      if (dot(guideNormal(j), n) > .98 && abs(depth[j] - z) < .02 * z) {
        let a = reflectance(j);
        if (x == 0) { centerColumn += a; }
        if (y == 0) { centerRow += a; }
        gx += f32(x) * a;
        gy += f32(y) * a;
        sum += a;
        second += dot(a, a);
        radiance += readColor(q).rgb;
        count += 1.;
      }
    }
  }
  let divisor = max(1., count);
  let mean = sum / divisor;
  // Estimate variance across rows and columns from their center and
  // outer difference. Favor smoothing along the dominant pattern.
  var residual = reflectance(i) - mean;
  if (count == 9.) {
    let dx = centerColumn / 3. - mean;
    let dy = centerRow / 3. - mean;
    let vx = dot(gx, gx) + 27. * dot(dx, dx);
    let vy = dot(gy, gy) + 27. * dot(dy, dy);
    let total = vx + vy + .0001;
    let along = mix(dy, dx, smoothstep(.2, .8, vx / total));
    residual = mix(residual, along, smoothstep(.1, .65, abs(vx - vy) / total));
  }
  let detail = stabilizeDetail(i, z, residual / (mean + .05));

  // Re-modulate local illumination only on textured, rough, continuous
  // surfaces where the result agrees with the denoised color.
  let reconstructed = radiance / divisor * (1. + detail);
  let contrast = sqrt(max(0., (second - dot(sum, mean)) / (3. * divisor)));
  let change = length(original.rgb - reconstructed) / (length(original.rgb) + length(reconstructed) + 1e-5);
  let weight = .86 * (1. - 1. / f32(params.samples)) * smoothstep(.005, .03, contrast) *
    smoothstep(.2, .5, roughness[i]) * smoothstep(7., 9., count) * (1. - smoothstep(.08, .22, change));
  writeColor(p, vec4f(mix(original.rgb, reconstructed, weight), original.a));
}`;
}

export const historyDetail = createHistoryDetail();
