import {volumeMotionWgsl, type VolumeMode} from './chunks/volume.wgsl.js';
import {AOV_VIEWPORT_GUIDES_BIT} from '../aov.js';

export const aovViewportGuides = /* wgsl */ `
fn aovViewportEnabled() -> bool { return (aovParameters.w & ${AOV_VIEWPORT_GUIDES_BIT}u) != 0u; }

struct ViewportReflectance { diffuse: vec3f, specular: vec3f, roughness: f32 }

// Bounded directional albedo for viewport first hits and specular continuations.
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
  let diffuseColor = mix(base, material.subsurfaceColor, material.subsurfaceWeight);
  let diffuse = diffuseColor * (1.0 - metal) * (1.0 - material.transmissionWeight) * (1.0 - dielectric);
  if (!HAS_COAT && !HAS_FUZZ) {
    return ViewportReflectance(diffuse, mix(material.specularColor * dielectric, metallic, metal), material.specularRoughness);
  }
  let coat = material.coatWeight * openpbr_coat_energy(material, cosine);
  let underCoat = (1.0 - coat) * openpbr_coat_passage(material, cosine) * openpbr_coat_passage(material, 0.667);
  let fuzz = material.fuzzWeight * openpbr_fuzz_directional_albedo(cosine, material.fuzzRoughness);
  let substrate = mix(material.specularColor * dielectric, metallic, metal) * underCoat;
  let specular = (substrate + coat) * (1.0 - fuzz);
  let roughness = select(material.specularRoughness, material.coatRoughness, coat > openpbr_luminance(substrate));
  return ViewportReflectance(diffuse * underCoat * (1.0 - fuzz) + material.fuzzColor * fuzz, specular, roughness);
}
`;

// A perspective background follows camera rotation and lens changes. Fog
// can add parallax to a miss without changing surface depth or motion.
// With orthographic rays there is no unique direction-to-pixel map.
export function viewportBackground(mode?: VolumeMode) {
  return (mode ? volumeMotionWgsl(mode) : '') + /* wgsl */ `
fn previousBackgroundClip(ray: Ray, size: vec2u, current: mat4x4f, previous: mat4x4f,
                          eye: vec3f, previousEye: vec3f) -> vec3f {
  let direction = vec4f(ray.d, 0.0);
  if ((current * direction).w <= 0.) { return vec3f(0.); }
  let sky = (previous * direction).xyw;
  if (sky.z <= 0.) { return vec3f(0.); }${mode ? /* wgsl */ `
  let travel = eye - previousEye;
  if (all(travel == vec3f(0.))) { return sky; }
  let fog = volumeMotion(ray, INF);
  let opacity = fog.z;
  if (opacity <= 0.) { return sky; }
  let mean = fog.x / opacity;
  let variance = max(0., fog.y / opacity - mean * mean);
  let distance = mean + length(ray.o - eye);
  if (distance <= 0.) { return sky; }
  // Blend inverse distance with infinity by opacity. Project camera-relative
  // directions so a distant world origin does not amplify cancellation.
  let shift = (previous * vec4f(travel, 0.)).xyw * (opacity / distance);
  let point = sky + shift;
  if (point.z <= 0.) { return sky; }
  // Fade back to rotation as depth spread maps to a pixel of uncertainty.
  let offset = (point.xy / point.z - sky.xy / sky.z) * .5 * vec2f(size);
  let spread2 = dot(offset, offset) * variance / (distance * distance);
  return sky + shift * exp(-spread2);` : `
  return sky;`}
}
`;
}
