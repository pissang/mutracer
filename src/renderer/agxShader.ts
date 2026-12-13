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

export function agxToneMapping(language: 'wgsl' | 'glsl'): string {
  const wgsl = language === 'wgsl';
  const vec = wgsl ? 'vec3f' : 'vec3';
  const mat = wgsl ? 'mat3x3f' : 'mat3';
  const v = wgsl ? 'let' : vec;
  const f = wgsl ? 'let' : 'float';
  return `${wgsl ? 'fn agxToneMapping(inputColor: vec3f) -> vec3f' : 'vec3 agxToneMapping(vec3 inputColor)'} {
  // Linear Rec.709 to inset Rec.2020. Grade in stops relative to middle gray.
  ${v} inset = ${mat}(
    ${vec}(0.54481474, 0.14041692, 0.08881043),
    ${vec}(0.37378741, 0.75413757, 0.17887179),
    ${vec}(0.08139784, 0.10544543, 0.73231777)
  ) * inputColor;
  ${v} stops = log2(clamp(inset / ${gray}, ${vec}(${2 ** -toe}), ${vec}(${2 ** logCeiling})));
  ${v} neutral = ${vec}(dot(stops, ${vec}(0.2126, 0.7152, 0.0722)));
  ${v} graded = exp2(mix(neutral, stops, agxParams.y) * agxParams.x);

  // Contrast can push a Rec.2020 channel below zero. The inset preserves
  // white, so the neutral offset and luminance scale apply directly to graded.
  ${v} wide = ${mat}(
    ${vec}(1.19744108, -0.19647463, -0.14655742),
    ${vec}(-0.14426151, 1.35409513, -0.10828406),
    ${vec}(-0.05317956, -0.15762051, 1.25484148)
  ) * graded;
  ${f} lift = max(0.0, -min(wide.r, min(wide.g, wide.b)));
  ${f} luminance = dot(graded, ${vec}(0.18082768, 0.75734235, 0.06182997));
  ${v} color = (graded + ${vec}(lift)) * ((luminance + 0.5 * lift) / (luminance + lift));

  // Both sides of the sigmoid share the tangent at middle gray.
  ${v} t = log2(color) * ${slope};
  ${v} k = mix(${vec}(${curvature(toe, pivot)}), ${vec}(${curvature(shoulder, 1 - pivot)}), step(${vec}(0.0), t));
  ${v} denominator = pow(${vec}(1.0) + k * abs(t) * sqrt(abs(t)), ${vec}(2.0 / 3.0));
  ${v} formed = pow(max(${vec}(${pivot}) + t / denominator, ${vec}(0.0)), ${vec}(${gamma}));

  // A monotone curve preserves channel order. Remapping the input to the
  // new range mixes hue within that same HSV sector without converting to HSV.
  ${f} low = min(graded.r, min(graded.g, graded.b));
  ${f} span = max(graded.r, max(graded.g, graded.b)) - low;
  ${f} black = min(formed.r, min(formed.g, formed.b));
  ${f} rangeOut = max(formed.r, max(formed.g, formed.b)) - black;
  ${v} originalHue = ${vec}(black) + (graded - ${vec}(low)) * (rangeOut / max(span, ${epsilon}));

  // Combined outset and Rec.2020 to Rec.709, then compensate negative RGB.
  ${v} rgb = ${mat}(
    ${vec}(1.96489400, -0.29930907, -0.16435643),
    ${vec}(-0.85600789, 1.32639187, -0.23820740),
    ${vec}(-0.10888611, -0.02708280, 1.40256383)
  ) * mix(originalHue, formed, ${hueShift});
  ${f} offset = max(0.0, -min(rgb.r, min(rgb.g, rgb.b)));
  // Fade the opponent-luminance correction toward white.
  ${f} y = max(0.0, dot(rgb, ${vec}(0.21035243, 0.64979105, 0.13985651)));
  ${f} raised = y + offset;
  ${f} before = y + raised * (1.0 - pow(min(y, 1.0), ${rolloff}));
  ${f} after = raised * (2.0 - pow(min(raised, 1.0), ${rolloff}));
  return clamp((rgb + ${vec}(offset)) * (before / max(after, ${epsilon})), ${vec}(0.0), ${vec}(1.0));
}`;
}
