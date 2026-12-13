import {AGX_MODES} from './toneMapping.js';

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
export function agxGrade(language: 'wgsl' | 'glsl'): string {
  const wgsl = language === 'wgsl';
  const vec = wgsl ? 'vec3f' : 'vec3';
  const mat = wgsl ? 'mat3x3f' : 'mat3';
  const decl = wgsl ? 'let' : vec;
  const mutable = wgsl ? 'var' : vec;
  const mode = wgsl ? 'i32(toneMappingParams.x)' : 'toneMappingMode';
  const polynomial = curve.reduceRight<string>((acc, coefficient) =>
    acc ? '(' + acc + ' * x + ' + vec + '(' + coefficient + '))' : vec + '(' + coefficient + ')', '');
  return `
  if (${mode} >= ${AGX_MODES.base}) {
    if (${mode} == ${AGX_MODES.greyscale}) {
      color = ${vec}(dot(color, ${vec}(0.25892354, 0.61049853, 0.13057793)));
    }
    ${decl} stops = log2(max(color, ${vec}(1e-10))) + ${vec}(12.47393);
    ${mutable} grade = (stops - ${vec}(10.0)) * agxParams.x + ${vec}(10.0);
    if (${mode} == ${AGX_MODES.punchy}) {
      grade -= 1.8 * (${vec}(1.0) - smoothstep(${vec}(4.8), ${vec}(9.6), grade));
    }
    grade = pow(clamp(grade * (agxParams.z / 25.0), ${vec}(0.0), ${vec}(1.0)), ${vec}(agxParams.w)) * 25.0;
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
