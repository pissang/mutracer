import {
  GLASS_GUIDE_ALBEDO_THRESHOLD, LEGACY_MIRROR_GUIDE_ROUGHNESS, MAX_DENOISING_GUIDE_DEPTH, MIN_DIELECTRIC_TRANSMISSION_FOR_GUIDES,
  MIN_METALNESS_FOR_GUIDES, OPAQUE_GUIDE_DIFFUSE_ALPHA, OPAQUE_GUIDE_DIFFUSE_FRACTION, SPECULAR_GUIDE_ROUGHNESS_RANGE
} from '../../denoisingGuidePolicy.js';

import {viewportGuideRule} from '../../guideLayout.js';

export function denoisingGuidesWgsl(transmissionGuides: boolean, radianceInstrumentation = false, pairGuides = false, opaqueGuides = false, viewport = false, nativeAccumulation = false) {
  const [fullRoughness, zeroRoughness] = SPECULAR_GUIDE_ROUGHNESS_RANGE;
  const metalTint = '(*ma).specularWeight * (*ma).baseWeight * (*ma).baseColor';
  const finishBlend = (normal: string) => /* wgsl */ `    (*aux).albedo = (*aux).guideBlendAlbedo + (*aux).guideRemain * (*aux).guideTint;
    let n = (*aux).guideBlendNormal + (*aux).guideRemain * ${normal};
    (*aux).normal = select((*aux).guideOwnNormal, normalize(n), dot(n, n) > 1e-8);`;
  return /* wgsl */ `
struct RayTraceAuxiliary {
  // Denoising guides and auxiliary pixel classification.
  albedo: vec3f,
  isShadowCatcher: bool,
  normal: vec3f,
  isBlank: bool,
  // Shadow-catcher hits: occluded and total light sample counts.
  shadowCounts: vec2f,
${radianceInstrumentation ? `  // First-surface reflected radiance from the beauty invocation.
  specularRadiance: vec3f,
` : ''}  // F0 tint from metals, the remaining blend share, accumulated guides,
  // and a fallback normal if the blend cancels.
  guideTint: vec3f,
  guideRemain: f32,
  guideBlendAlbedo: vec3f,
  guideBlendNormal: vec3f,
  guideOwnNormal: vec3f,
${pairGuides ? '  pair: GuidePair,\n' : ''}}


fn resetMetalGuide(aux: ptr<function, RayTraceAuxiliary>) {
  (*aux).guideTint = vec3f(1.0);
  (*aux).guideRemain = 1.0;
  (*aux).guideBlendAlbedo = vec3f(0.0);
  (*aux).guideBlendNormal = vec3f(0.0);
  (*aux).guideOwnNormal = vec3f(0.0);
}

fn denoisingGuideNormal(si: ptr<function, SurfaceInteraction>) -> vec3f {
  let n = (*si).normal;
  return select(n, -n, dot(n, (*si).position - cameraUniform.viewInv[3].xyz) > 0.0);
}

fn primaryDenoisingGuides(si: ptr<function, SurfaceInteraction>, ma: ptr<function, OpenPbrResolvedMaterial>, aux: ptr<function, RayTraceAuxiliary>) {
  let glass = (*ma).transmissionWeight > ${GLASS_GUIDE_ALBEDO_THRESHOLD};
  (*aux).albedo = select((*ma).baseColor, vec3f(1.0), glass);
  (*aux).normal = denoisingGuideNormal(si);
  (*si).albedoSampled = glass${transmissionGuides ? ' && rtUniform.reflectedMetalGuides == 0u' : ''};
  resetMetalGuide(aux);
}

// A path that ends inside a partial blend keeps the guides blended so far and
// sees the untraced share as white through the accumulated metal tint.
${pairGuides ? `fn finishGuideBlend(aux: ptr<function, RayTraceAuxiliary>, normal: vec3f) {
${finishBlend('normal')}
}

` : ''}fn finishDenoisingGuides(si: ptr<function, SurfaceInteraction>, aux: ptr<function, RayTraceAuxiliary>) {
  if ((*aux).guideRemain < 1.0) {
${pairGuides ? '    finishGuideBlend(aux, denoisingGuideNormal(si));' : finishBlend('denoisingGuideNormal(si)')}
  }
  (*si).albedoSampled = true;
${pairGuides ? '  applyGuidePair(aux);\n' : ''}}

fn specularGuideWeight(roughness: f32) -> f32 {
  return 1.0 - smoothstep(${fullRoughness}, ${zeroRoughness}, roughness);
}

fn metalGuideWeight(roughness: f32, metalness: f32) -> f32 {
  if (!(metalness > ${MIN_METALNESS_FOR_GUIDES})) { return 0.0; }
  if (rtUniform.reflectedMetalGuides == 0u) { return select(0.0, 1.0, roughness <= ${LEGACY_MIRROR_GUIDE_ROUGHNESS}); }
  return specularGuideWeight(roughness);
}

${transmissionGuides || viewport ? /* wgsl */ `fn isClearGuideDielectric(ma: ptr<function, OpenPbrResolvedMaterial>) -> bool {
  let dielectricTransmission = (*ma).transmissionWeight * (1.0 - (*ma).baseMetalness);
  let clearMedium = !HAS_MEDIUM || all((*ma).mediumScattering == vec3f(0.0));
  return (*ma).materialType == STANDARD && clearMedium && dielectricTransmission >= ${MIN_DIELECTRIC_TRANSMISSION_FOR_GUIDES};
}

` : ''}${pairGuides || viewport ? sharpInterfaces : ''}${opaqueGuides ? opaqueReflectionWgsl : ''}fn updateDenoisingGuides(si: ptr<function, SurfaceInteraction>, ma: ptr<function, OpenPbrResolvedMaterial>, aux: ptr<function, RayTraceAuxiliary>, depth: i32${opaqueGuides ? ', view: vec3f' : ''})${pairGuides ? ' -> bool' : ''} {
  let glass = (*ma).transmissionWeight > ${GLASS_GUIDE_ALBEDO_THRESHOLD};
${transmissionGuides ? '  let specularGuides = rtUniform.reflectedMetalGuides != 0u;\n' : ''}  if (!glass${transmissionGuides ? ' || specularGuides' : ''}) {
    let ownNormal = denoisingGuideNormal(si);
    let ownAlbedo = ${transmissionGuides ? 'select((*ma).baseColor, vec3f(1.0), glass)' : '(*ma).baseColor'};
${opaqueGuides ? `    var tint = ${metalTint};\n` : ''}    var w = metalGuideWeight((*ma).specularRoughness, (*ma).baseMetalness);
${transmissionGuides ? /* wgsl */ `    if (glass) {
      // Follow the sampled reflection or refraction of nearly pure glass at
      // any roughness; the sampled direction already spreads the guide.
      w = select(0.0, 1.0, isClearGuideDielectric(ma));
    }
` : ''}${opaqueGuides ? /* wgsl */ `    if (rtUniform.reflectedMetalGuides ${nativeAccumulation ? '== ' + viewportGuideRule + 'u' : '!= 0u'} && (*ma).materialType == STANDARD &&
        (*ma).baseMetalness <= ${MIN_METALNESS_FOR_GUIDES} && (*ma).transmissionWeight == 0.0) {
      let reflection = opaqueGuideReflection(ma, abs(dot(ownNormal, view)));
      w = reflection.w;
      tint = reflection.rgb;
    }
` : ''}${viewport ? `    // The RGB prefix and the first wavelength form one path. Replaying
    // the other wavelengths must not accumulate the same receiver again.
    if (!SPECTRAL || (*si).spectralChannel <= 1 || rtUniform.dispersionWavelengths == 1) {
      if (depth == 0) {
        if (!glass && w > 0.0 && primaryGuideAlpha >= 1.0) { captureOpaqueGuide(si, ma, view, w); }
      } else if (captureGuide) {
        captureGuideHit(si, ma, view, (*aux).guideRemain * (1.0 - w), (*aux).guideTint);
      }
    }
` : ''}    if ((w <= 0.0) & ((*aux).guideRemain >= 1.0)) {
      (*aux).albedo = (*aux).guideTint * ownAlbedo;
      (*aux).normal = ownNormal;
      (*si).albedoSampled = true;
    } else {
      if (w < 1.0) {
        if ((*aux).guideRemain >= 1.0) { (*aux).guideOwnNormal = ownNormal; }
        let share = (*aux).guideRemain * (1.0 - w);
        (*aux).guideBlendAlbedo += share * (*aux).guideTint * ownAlbedo;
        (*aux).guideBlendNormal += share * ownNormal;
        (*aux).guideRemain *= w;
      }
      if (w > 0.0) {
        // The reflected guide sees a metal through its F0.
        if (${transmissionGuides ? '!glass && specularGuides' : 'rtUniform.reflectedMetalGuides != 0u'}) {
          (*aux).guideTint *= ${opaqueGuides ? 'tint' : metalTint};
        }
      } else {
        let n = (*aux).guideBlendNormal;
        (*aux).albedo = (*aux).guideBlendAlbedo;
        (*aux).normal = select((*aux).guideOwnNormal, normalize(n), dot(n, n) > 1e-8);
        (*si).albedoSampled = true;
      }
    }
  }
${pairGuides ? /* wgsl */ `  // Record a natural endpoint before the beauty depth cap forces a stop.
  let complete = (*si).albedoSampled;
  if (complete) { applyGuidePair(aux); }
` : ''}  if (depth > ${MAX_DENOISING_GUIDE_DEPTH - 1}) { (*si).albedoSampled = true; }
${pairGuides ? '  return complete;\n' : ''}}
`;
}

// Use the Cycles 5.2 denoising pass's GGX-alpha and diffuse-fraction
// transitions with OpenPBR directional estimates. Keep the receiver's
// texture as the local guide, independent of its illumination and BSDF draw.
const opaqueReflectionWgsl = /* wgsl */ `
fn opaqueGuideReflection(ma: ptr<function, OpenPbrResolvedMaterial>, cosine: f32) -> vec4f {
  let alpha = sqrt((*ma).alphaX * (*ma).alphaY);
  let broad = smoothstep(0.0, ${OPAQUE_GUIDE_DIFFUSE_ALPHA}, alpha);
  if (broad >= 1.0 && (*ma).coatWeight == 0.0) { return vec4f(0.0); }

  let eta = openpbr_apply_specular_weight_to_ior((*ma).specularIor, (*ma).specularWeight);
  let f = openpbr_dielectric_fresnel(cosine, 1.0 / eta);
  let base = (*ma).baseWeight * (*ma).baseColor;
  let metal = (*ma).specularWeight * openpbr_metal_fresnel(cosine, base, (*ma).specularColor);
  let glossy = mix(f * (*ma).specularColor, metal, (*ma).baseMetalness);
  let diffuse = mix(base, (*ma).subsurfaceColor, (*ma).subsurfaceWeight)
    * (1.0 - (*ma).baseMetalness) * (1.0 - f);
  var local = diffuse + broad * glossy;
  var sharp = (1.0 - broad) * glossy;
  if ((*ma).coatWeight > 0.0) {
    let coat = (*ma).coatWeight * openpbr_coat_energy(*ma, cosine);
    let coatBroad = smoothstep(0.0, ${OPAQUE_GUIDE_DIFFUSE_ALPHA}, (*ma).coatRoughness * (*ma).coatRoughness);
    local = mix(local, vec3f(coatBroad), coat);
    sharp = mix(sharp, vec3f(1.0 - coatBroad), coat);
  }
  if ((*ma).fuzzWeight > 0.0) {
    local += (*ma).fuzzWeight * (*ma).fuzzColor * openpbr_fuzz_directional_albedo(cosine, (*ma).fuzzRoughness);
  }
  let total = dot(local + sharp, vec3f(1.0));
  if (total <= 1e-6) { return vec4f(0.0); }
  let fraction = dot(local, vec3f(1.0)) / total;
  return vec4f(sharp, 1.0 - smoothstep(0.0, ${OPAQUE_GUIDE_DIFFUSE_FRACTION}, fraction));
}

`;

const sharpInterfaces = /* wgsl */ `
fn parallelGuideNormals(a: vec3f, b: vec3f) -> bool {
  return abs(dot(a, b)) >= 0.999;
}

fn alignedGuidePlane(si: ptr<function, SurfaceInteraction>, ma: ptr<function, OpenPbrResolvedMaterial>) -> bool {
  return (*ma).alpha >= 1.0 && parallelGuideNormals((*si).normal, (*si).faceNormal);
}

fn sharpGuideInterface(si: ptr<function, SurfaceInteraction>, ma: ptr<function, OpenPbrResolvedMaterial>) -> bool {
  return alignedGuidePlane(si, ma) && (*ma).specularRoughness <= ${LEGACY_MIRROR_GUIDE_ROUGHNESS} &&
    (*ma).coatWeight == 0.0 && (*ma).fuzzWeight == 0.0 && (*ma).thinFilmWeight == 0.0 &&
    (*ma).specularAnisotropy == 0.0 && (*ma).transmissionDispersionScale == 0.0 &&
    (*ma).subsurfaceWeight == 0.0 && (*ma).bevel == 0.0;
}

fn sharpGuideDielectric(si: ptr<function, SurfaceInteraction>, ma: ptr<function, OpenPbrResolvedMaterial>) -> bool {
  return isClearGuideDielectric(ma) && sharpGuideInterface(si, ma);
}

fn sharpGuideSheet(si: ptr<function, SurfaceInteraction>, ma: ptr<function, OpenPbrResolvedMaterial>) -> bool {
  return (*ma).thinWalled && sharpGuideDielectric(si, ma);
}
`;
