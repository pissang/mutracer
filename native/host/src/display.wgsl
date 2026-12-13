
struct Params {
  size: vec2u, samples: f32, exposure: f32,
  toneMode: u32, outputKind: u32, flags: u32, originalSamples: f32,
  grading: vec4f, agx: vec2f
}
@group(0) @binding(0) var<storage, read> accumulation: array<vec4f>;
@group(0) @binding(1) var output: texture_storage_2d<rgba8unorm, write>;
@group(0) @binding(2) var<uniform> params: Params;
@group(0) @binding(3) var<storage, read> normals: array<vec4f>;
@group(0) @binding(4) var<storage, read> albedos: array<vec4f>;

var<private> toneMappingParams: vec4f;
var<private> colorGradingParams: vec4f;
var<private> agxParams: vec2f;


fn linearToneMapping(color: vec3f) -> vec3f {
  return clamp(color, vec3f(0.0), vec3f(1.0));
}
fn reinhardToneMapping(color: vec3f) -> vec3f {
  return clamp(color / (vec3f(1.0) + color), vec3f(0.0), vec3f(1.0));
}
fn cineonToneMapping(inputColor: vec3f) -> vec3f {
  let color = max(vec3f(0.0), inputColor - 0.004);
  return pow((color * (6.2 * color + 0.5)) /
    (color * (6.2 * color + 1.7) + 0.06), vec3f(2.2));
}
fn rrtAndOdtFit(value: vec3f) -> vec3f {
  let numerator = value * (value + 0.0245786) - 0.000090537;
  let denominator = value * (0.983729 * value + 0.4329510) + 0.238081;
  return numerator / denominator;
}
fn acesToneMapping(inputColor: vec3f) -> vec3f {
  let inputMatrix = mat3x3f(
    vec3f(0.59719, 0.07600, 0.02840),
    vec3f(0.35458, 0.90834, 0.13383),
    vec3f(0.04823, 0.01566, 0.83777)
  );
  let outputMatrix = mat3x3f(
    vec3f(1.60475, -0.10208, -0.00327),
    vec3f(-0.53108, 1.10813, -0.07276),
    vec3f(-0.07367, -0.00605, 1.07602)
  );
  let color = inputMatrix * (inputColor / 0.6);
  return clamp(outputMatrix * rrtAndOdtFit(color), vec3f(0.0), vec3f(1.0));
}
fn agxToneMapping(inputColor: vec3f) -> vec3f {
  // Linear Rec.709 to inset Rec.2020. Grade in stops relative to middle gray.
  let inset = mat3x3f(
    vec3f(0.54481474, 0.14041692, 0.08881043),
    vec3f(0.37378741, 0.75413757, 0.17887179),
    vec3f(0.08139784, 0.10544543, 0.73231777)
  ) * inputColor;
  let stops = log2(clamp(inset / 0.18, vec3f(0.0009765625), vec3f(32768)));
  let neutral = vec3f(dot(stops, vec3f(0.2126, 0.7152, 0.0722)));
  let graded = exp2(mix(neutral, stops, agxParams.y) * agxParams.x);

  // Contrast can push a Rec.2020 channel below zero. The inset preserves
  // white, so the neutral offset and luminance scale apply directly to graded.
  let wide = mat3x3f(
    vec3f(1.19744108, -0.19647463, -0.14655742),
    vec3f(-0.14426151, 1.35409513, -0.10828406),
    vec3f(-0.05317956, -0.15762051, 1.25484148)
  ) * graded;
  let lift = max(0.0, -min(wide.r, min(wide.g, wide.b)));
  let luminance = dot(graded, vec3f(0.18082768, 0.75734235, 0.06182997));
  let color = (graded + vec3f(lift)) * ((luminance + 0.5 * lift) / (luminance + lift));

  // Both sides of the sigmoid share the tangent at middle gray.
  let t = log2(color) * 0.14545454545454545;
  let k = mix(vec3f(2.3504381258315488), vec3f(1.6533328783910237), step(vec3f(0.0), t));
  let denominator = pow(vec3f(1.0) + k * abs(t) * sqrt(abs(t)), vec3f(2.0 / 3.0));
  let formed = pow(max(vec3f(0.4894370895738783) + t / denominator, vec3f(0.0)), vec3f(2.4));

  // A monotone curve preserves channel order. Remapping the input to the
  // new range mixes hue within that same HSV sector without converting to HSV.
  let low = min(graded.r, min(graded.g, graded.b));
  let span = max(graded.r, max(graded.g, graded.b)) - low;
  let black = min(formed.r, min(formed.g, formed.b));
  let rangeOut = max(formed.r, max(formed.g, formed.b)) - black;
  let originalHue = vec3f(black) + (graded - vec3f(low)) * (rangeOut / max(span, 1e-14));

  // Combined outset and Rec.2020 to Rec.709, then compensate negative RGB.
  let rgb = mat3x3f(
    vec3f(1.96489400, -0.29930907, -0.16435643),
    vec3f(-0.85600789, 1.32639187, -0.23820740),
    vec3f(-0.10888611, -0.02708280, 1.40256383)
  ) * mix(originalHue, formed, 0.4);
  let offset = max(0.0, -min(rgb.r, min(rgb.g, rgb.b)));
  // Fade the opponent-luminance correction toward white.
  let y = max(0.0, dot(rgb, vec3f(0.21035243, 0.64979105, 0.13985651)));
  let raised = y + offset;
  let before = y + raised * (1.0 - pow(min(y, 1.0), 0.08));
  let after = raised * (2.0 - pow(min(raised, 1.0), 0.08));
  return clamp((rgb + vec3f(offset)) * (before / max(after, 1e-14)), vec3f(0.0), vec3f(1.0));
}
fn applyToneMapping(color: vec3f) -> vec3f {
  let toneMappingMode = i32(toneMappingParams.x);
  if (toneMappingMode == 1) { return acesToneMapping(color); }
  if (toneMappingMode == 2) { return cineonToneMapping(color); }
  if (toneMappingMode == 3) { return reinhardToneMapping(color); }
  if (toneMappingMode == 4) { return linearToneMapping(color); }
  return agxToneMapping(color);
}

fn linearToSrgb(color: vec3f) -> vec3f {
  let linear = max(color, vec3f(0.0));
  let low = linear * 12.92;
  let high = 1.055 * pow(linear, vec3f(1.0 / 2.4)) - 0.055;
  return select(high, low, linear <= vec3f(0.0031308));
}

fn gradeColor(inputColor: vec3f) -> vec3f {
  let contrast = colorGradingParams.x;
  let saturation = colorGradingParams.y;
  let temperature = colorGradingParams.z;
  let tint = colorGradingParams.w;
  let balance = vec3f(
    1.0 + temperature * 0.16 + tint * 0.04,
    1.0 - tint * 0.12,
    1.0 - temperature * 0.16 + tint * 0.04
  );
  var color = max(inputColor * balance, vec3f(0.0));
  color = max((color - 0.18) * contrast + 0.18, vec3f(0.0));
  let luminance = dot(color, vec3f(0.2126, 0.7152, 0.0722));
  return max(mix(vec3f(luminance), color, saturation), vec3f(0.0));
}

@compute @workgroup_size(8,8) fn main(@builtin(global_invocation_id) id: vec3u) {
  if (any(id.xy >= params.size)) { return; }
  toneMappingParams = vec4f(f32(params.toneMode), 0.0, 0.0, 0.0);
  colorGradingParams = params.grading;
  agxParams = params.agx;
  let index = (params.size.y - 1u - id.y) * params.size.x + id.x;
  let rgba = accumulation[index] / params.samples;
  var alpha = select(1.0, clamp(rgba.a, 0.0, 1.0), (params.flags & 1u) != 0u);
  var linear = rgba.rgb;
  // Raw radiance is accumulated by sample count. Transparent edge colors use
  // the hit count, matching the shared Web normalization before tone mapping.
  let hit = albedos[index].a / params.originalSamples;
  if (alpha < 1.0 && hit > 0.0) { linear /= hit; }
  var color = linearToSrgb(applyToneMapping(gradeColor(max(linear * params.exposure, vec3f(0.0)))));
  if (params.outputKind == 1u) {
    let normal = normals[index];
    alpha = select(0.0, 1.0, dot(normal.rgb, normal.rgb) > 0.1);
    color = select(vec3f(0.0), normal.rgb / params.originalSamples * 0.5 + 0.5, alpha > 0.0);
  } else if (params.outputKind == 2u) {
    let albedo = albedos[index] / params.originalSamples;
    color = albedo.rgb;
    alpha = clamp(albedo.a, 0.0, 1.0);
  }
  if ((params.flags & 2u) != 0u) { color *= alpha; }
  textureStore(output, id.xy, vec4f(color, alpha));
}