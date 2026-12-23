import {MATERIAL_FLOAT_COUNT, materialLayoutFields} from './materialLayoutSchema.js';

// Use the *resolved* material records. A graph lowered to texture slots must
// follow those slots, whereas an evaluated graph has a nonzero graph ID.
// These groups also generate the checks for hosts without packed pane flags.
const zero = ['_padding1', 'anisotropy', 'matType', 'metallic', 'bevel', 'dispersion', 'fuzzWeight', 'subsurfaceWeight'];
const one = ['alpha', 'specularWeight'];
const absent = [
  'anisotropyMapIndex', 'thinFilmMapIndex', 'normalMapIndex', 'diffuseMapIndex', 'coatNormalMapIndex',
  'coatRoughnessMapIndex', 'alphaMapIndex', 'mrtMapIndex', 'emissiveMapIndex', 'metalnessMapIndex',
  'specularWeightMapIndex', 'specularColorMapIndex', 'coatWeightMapIndex', 'displacementMapIndex', 'roughnessMapIndex'
];
const black = ['emission', 'mediumExtinction', 'mediumScattering'];
const fields = materialLayoutFields();
function offset(name: string) {
  return fields.find(field => field.name === name)!.offset / 4;
}
function components(name: string) {
  const start = offset(name);
  return [start, start + 1, start + 2];
}
const zeroOffsets = [...zero.map(offset), ...black.flatMap(components)];
const oneOffsets = [...one.map(offset), ...components('specularColor')];
const mapOffsets = absent.map(offset);
const thin = offset('thin'), weight = offset('transmission'), ior = offset('ior'), sides = offset('doubleSided');
const transmissionMap = offset('transmissionMapIndex'), projection = offset('uvProjection');

function paneCandidate(data: Float32Array, base: number) {
  if (!(data[base + weight] > 0 && data[base + weight] <= 1 &&
      data[base + ior] >= 1 && data[base + sides] > .5 &&
      (data[base + transmissionMap] < 0 || data[base + projection] === 0))) return false;
  for (const index of zeroOffsets) if (data[base + index] !== 0) return false;
  for (const index of oneOffsets) if (data[base + index] !== 1) return false;
  for (const index of mapOffsets) if (!(data[base + index] < 0)) return false;
  return true;
}

// WebGPU only. The regular thin-wall reader tests > 0.5, so both 1 and 2
// preserve thin-wall shading. Do not scan appended graph parameter records.
const candidate = 2;
export function packPaneFlags(data: Float32Array, count: number) {
  for (let base = 0; base < count * MATERIAL_FLOAT_COUNT; base += MATERIAL_FLOAT_COUNT) {
    if (data[base + thin] > .5) data[base + thin] = paneCandidate(data, base) ? candidate : 1;
  }
  return data;
}

export const packedPaneThreshold = candidate - .5;
export function paneConditionsWgsl() {
  return [
    'm.ior >= 1.0', 'm.doubleSided > 0.5', 'm.transmission <= 1.0',
    '(m.transmissionMapIndex < 0.0 || m.uvProjection == 0.0)',
    ...zero.map(name => `m.${name} == 0.0`),
    ...one.map(name => `m.${name} == 1.0`),
    ...absent.map(name => `m.${name} < 0.0`),
    ...black.map(name => `all(m.${name} == vec3f(0))`),
    'all(m.specularColor == vec3f(1))'
  ].join(' &&\n      ');
}
