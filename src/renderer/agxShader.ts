// Independent continuous AgX implementation. References for the log look,
// primaries, sigmoid and gamut compensation (no upstream code or LUTs):
// https://github.com/blender/blender/blob/v5.2.0/release/datafiles/colormanagement/config.ocio
// https://github.com/EaryChow/AgX_LUT_Gen/tree/8485072ffe81d67be10b87dd7e2dc2e73e1d9d3a
const gray = 0.18;
const toe = 10;
const shoulder = 6.5;
const gamma = 2.4;
const logCeiling = 15;
const slope = 2.4 / (toe + shoulder); // Curve slope, independent of the display exponent.
const rolloff = 0.08;
const hueShift = 0.4;
const epsilon = 1e-14;
const pivot = gray ** (1 / gamma);

// For distance t along the tangent, t / (1 + k |t|^1.5)^(2/3)
// must reach black at -10 stops and white at +6.5 stops.
function curvature(stops: number, distance: number) {
  return distance ** -1.5 - (stops * slope) ** -1.5;
}

export function agxToneMapping(): string {
  return `fn agxToneMapping(inputColor: vec3f) -> vec3f {
  // Linear Rec.709 to inset Rec.2020. Grade in stops relative to middle gray.
  let inset = mat3x3f(
    vec3f(0.54481474, 0.14041692, 0.08881043),
    vec3f(0.37378741, 0.75413757, 0.17887179),
    vec3f(0.08139784, 0.10544543, 0.73231777)
  ) * inputColor;
  let stops = log2(clamp(inset / ${gray}, vec3f(${2 ** -toe}), vec3f(${2 ** logCeiling})));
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
  let t = log2(color) * ${slope};
  let k = mix(vec3f(${curvature(toe, pivot)}), vec3f(${curvature(shoulder, 1 - pivot)}), step(vec3f(0.0), t));
  let denominator = pow(vec3f(1.0) + k * abs(t) * sqrt(abs(t)), vec3f(2.0 / 3.0));
  let formed = pow(max(vec3f(${pivot}) + t / denominator, vec3f(0.0)), vec3f(${gamma}));

  // A monotone curve preserves channel order. Remapping the input to the
  // new range mixes hue within that same HSV sector without converting to HSV.
  let low = min(graded.r, min(graded.g, graded.b));
  let span = max(graded.r, max(graded.g, graded.b)) - low;
  let black = min(formed.r, min(formed.g, formed.b));
  let rangeOut = max(formed.r, max(formed.g, formed.b)) - black;
  let originalHue = vec3f(black) + (graded - vec3f(low)) * (rangeOut / max(span, ${epsilon}));

  // Combined outset and Rec.2020 to Rec.709, then compensate negative RGB.
  let rgb = mat3x3f(
    vec3f(1.96489400, -0.29930907, -0.16435643),
    vec3f(-0.85600789, 1.32639187, -0.23820740),
    vec3f(-0.10888611, -0.02708280, 1.40256383)
  ) * mix(originalHue, formed, ${hueShift});
  let offset = max(0.0, -min(rgb.r, min(rgb.g, rgb.b)));
  // Fade the opponent-luminance correction toward white.
  let y = max(0.0, dot(rgb, vec3f(0.21035243, 0.64979105, 0.13985651)));
  let raised = y + offset;
  let before = y + raised * (1.0 - pow(min(y, 1.0), ${rolloff}));
  let after = raised * (2.0 - pow(min(raised, 1.0), ${rolloff}));
  return clamp((rgb + vec3f(offset)) * (before / max(after, ${epsilon})), vec3f(0.0), vec3f(1.0));
}`;
}
