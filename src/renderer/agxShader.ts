// Fit to the neutral ramp of Blender 5.2 OCIO, Linear Rec.709 -> AgX Base
// Contrast -> sRGB. Undo sRGB and take the 2.2 root before least squares
// on 4097 equidistant stops in [-12.47393, 4.02607], endpoints weighted 3000x.
const curve = [
  .24615705, .77853002, 1.17496135, .09472462, -3.22636064, -2.65681073,
  5.2251031, 5.78297829, -4.30601047, -5.25003909, 1.38584777, 1.750315
];

// Both languages start from the existing inset Rec.2020 color. A pair of
// white-preserving matrices around the neutral fit approximates the 3D view.
// Joint least-squares fit in sRGB over linear Rec.709 primaries and log-random
// RGB at base, high and both extreme contrast settings. Most error is at
// saturated gamut boundaries where a matrix cannot reproduce the LUT.
export function agxToneMapping(language: 'wgsl' | 'glsl'): string {
  const wgsl = language === 'wgsl';
  const vec = wgsl ? 'vec3f' : 'vec3';
  const mat = wgsl ? 'mat3x3f' : 'mat3';
  const decl = wgsl ? 'let' : vec;
  const polynomial = curve.reduceRight<string>((acc, coefficient) =>
    acc ? '(' + acc + ' * x + ' + vec + '(' + coefficient + '))' : vec + '(' + coefficient + ')', '');
  return `${wgsl ? 'fn agxToneMapping(inputColor: vec3f) -> vec3f' : 'vec3 agxToneMapping(vec3 inputColor)'} {
  ${wgsl ? 'let' : 'const mat3'} linearSrgbToLinearRec2020 = ${mat}(
    ${vec}(0.6274, 0.0691, 0.0164),
    ${vec}(0.3293, 0.9195, 0.0880),
    ${vec}(0.0433, 0.0113, 0.8956)
  );
  ${wgsl ? 'let' : 'const mat3'} insetMatrix = ${mat}(
    ${vec}(0.856627153315983, 0.137318972929847, 0.11189821299995),
    ${vec}(0.0951212405381588, 0.761241990602591, 0.0767994186031903),
    ${vec}(0.0482516061458583, 0.101439036467562, 0.811302368396859)
  );
  ${decl} color = insetMatrix * (linearSrgbToLinearRec2020 * inputColor);
  ${decl} stops = log2(max(color, ${vec}(1e-10))) + ${vec}(12.47393);
  ${decl} adjusted = (stops - ${vec}(10.0)) * agxParams.x + ${vec}(10.0);
  ${decl} grade = clamp(adjusted * (1.0 / 25.0), ${vec}(0.0), ${vec}(1.0)) * 25.0;
  ${decl} gray = ${vec}(dot(grade, ${vec}(0.2126, 0.7152, 0.0722)));
  ${decl} graded = exp2(clamp(mix(gray, grade, agxParams.y), ${vec}(-25.0), ${vec}(50.0)));
  ${decl} inset = ${mat}(
    ${vec}(1.16369075, -0.00872626, 0.05138304),
    ${vec}(-0.21787901, 0.97816755, -0.01028455),
    ${vec}(0.05418826, 0.03055872, 0.95890152)
  ) * graded;
  ${decl} x = clamp(log2(max(inset, ${vec}(1.0))) / 8.25 - ${vec}(1.0), ${vec}(-1.0), ${vec}(1.0));
  ${decl} linear = pow(clamp(${polynomial}, ${vec}(0.0), ${vec}(1.0)), ${vec}(2.2));
  ${decl} mapped = ${mat}(
    ${vec}(1.66651591, -0.23086051, -0.20903003),
    ${vec}(-0.47542315, 1.25287424, -0.26089167),
    ${vec}(-0.19109277, -0.02201373, 1.4699217)
  ) * linear;
  return clamp(mapped, ${vec}(0.0), ${vec}(1.0));
}`;
}
