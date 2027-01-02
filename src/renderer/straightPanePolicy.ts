// Use the *resolved* material records. A graph lowered to texture slots must
// follow those slots, whereas an evaluated graph has a nonzero graph ID.
// These groups also generate the checks for hosts without packed pane flags.
export const zero = ['_padding1', 'anisotropy', 'matType', 'metallic', 'bevel', 'dispersion', 'fuzzWeight', 'subsurfaceWeight'];
export const one = ['alpha', 'specularWeight'];
export const absent = [
  'anisotropyMapIndex', 'thinFilmMapIndex', 'normalMapIndex', 'diffuseMapIndex', 'coatNormalMapIndex',
  'coatRoughnessMapIndex', 'alphaMapIndex', 'mrtMapIndex', 'emissiveMapIndex', 'metalnessMapIndex',
  'specularWeightMapIndex', 'specularColorMapIndex', 'coatWeightMapIndex', 'displacementMapIndex', 'roughnessMapIndex'
];
export const black = ['emission', 'mediumExtinction', 'mediumScattering'];
export const candidate = 2;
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
