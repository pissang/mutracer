import {AOV_VIEWPORT_GUIDES_BIT} from '../aov.js';

export const aovViewportGuides = /* wgsl */ `
fn aovViewportEnabled() -> bool { return (aovParameters.w & ${AOV_VIEWPORT_GUIDES_BIT}u) != 0u; }

struct ViewportReflectance { diffuse: vec3f, specular: vec3f, roughness: f32 }

// Bounded directional-albedo guide for surfaces outside the exact unlayered quadrature.
fn aovViewportReflectance(material: OpenPbrResolvedMaterial, cosine: f32) -> ViewportReflectance {
  if (material.materialType == UNLIT) {
    return ViewportReflectance(material.baseColor * material.baseWeight, vec3f(0.0), 1.0);
  }
  let metal = material.baseMetalness;
  let base = material.baseWeight * material.baseColor;
  let alpha = material.specularRoughness * material.specularRoughness;
  let eta = openpbr_apply_specular_weight_to_ior(material.specularIor, material.specularWeight);
  let dielectric = 1.0 - openpbr_opaque_energy_complement(eta, alpha, cosine);
  let metallic = material.specularWeight * openpbr_metal_fresnel(cosine, base, material.specularColor);
  let coat = material.coatWeight * openpbr_coat_energy(material, cosine);
  let underCoat = (1.0 - coat) * openpbr_coat_passage(material, cosine) * openpbr_coat_passage(material, 0.667);
  let fuzz = material.fuzzWeight * openpbr_fuzz_directional_albedo(cosine, material.fuzzRoughness);
  let diffuseColor = mix(base, material.subsurfaceColor, material.subsurfaceWeight);
  let diffuse = diffuseColor * (1.0 - metal) * (1.0 - material.transmissionWeight) * (1.0 - dielectric);
  let substrate = mix(material.specularColor * dielectric, metallic, metal) * underCoat;
  let specular = (substrate + coat) * (1.0 - fuzz);
  let roughness = select(material.specularRoughness, material.coatRoughness, coat > openpbr_luminance(substrate));
  return ViewportReflectance(diffuse * underCoat * (1.0 - fuzz) + material.fuzzColor * fuzz, specular, roughness);
}
`;
