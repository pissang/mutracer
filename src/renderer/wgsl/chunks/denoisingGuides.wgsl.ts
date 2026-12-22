import {
  GLASS_GUIDE_ALBEDO_THRESHOLD, LEGACY_MIRROR_GUIDE_ROUGHNESS, MAX_DENOISING_GUIDE_DEPTH, MIN_DIELECTRIC_TRANSMISSION_FOR_GUIDES,
  MIN_METALNESS_FOR_GUIDES, SPECULAR_GUIDE_ROUGHNESS_RANGE
} from '../../denoisingGuidePolicy.js';

export function denoisingGuidesWgsl(transmissionGuides: boolean, radianceInstrumentation = false, pairGuides = false) {
  const [fullRoughness, zeroRoughness] = SPECULAR_GUIDE_ROUGHNESS_RANGE;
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
fn finishDenoisingGuides(si: ptr<function, SurfaceInteraction>, aux: ptr<function, RayTraceAuxiliary>) {
  if ((*aux).guideRemain < 1.0) {
    (*aux).albedo = (*aux).guideBlendAlbedo + (*aux).guideRemain * (*aux).guideTint;
    let n = (*aux).guideBlendNormal + (*aux).guideRemain * denoisingGuideNormal(si);
    (*aux).normal = select((*aux).guideOwnNormal, normalize(n), dot(n, n) > 1e-8);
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

${transmissionGuides ? /* wgsl */ `fn isClearGuideDielectric(ma: ptr<function, OpenPbrResolvedMaterial>) -> bool {
  let dielectricTransmission = (*ma).transmissionWeight * (1.0 - (*ma).baseMetalness);
  let clearMedium = !HAS_MEDIUM || all((*ma).mediumScattering == vec3f(0.0));
  return (*ma).materialType == STANDARD && clearMedium && dielectricTransmission >= ${MIN_DIELECTRIC_TRANSMISSION_FOR_GUIDES};
}

` : ''}fn updateDenoisingGuides(si: ptr<function, SurfaceInteraction>, ma: ptr<function, OpenPbrResolvedMaterial>, aux: ptr<function, RayTraceAuxiliary>, depth: i32)${pairGuides ? ' -> bool' : ''} {
  let matType = (*ma).materialType;
  if (matType != STANDARD && matType != UNLIT) { return${pairGuides ? ' false' : ''}; }
  let glass = (*ma).transmissionWeight > ${GLASS_GUIDE_ALBEDO_THRESHOLD};
${transmissionGuides ? '  let specularGuides = rtUniform.reflectedMetalGuides != 0u;\n' : ''}  if (!glass${transmissionGuides ? ' || specularGuides' : ''}) {
    let ownNormal = denoisingGuideNormal(si);
    let ownAlbedo = ${transmissionGuides ? 'select((*ma).baseColor, vec3f(1.0), glass)' : '(*ma).baseColor'};
    var w = metalGuideWeight((*ma).specularRoughness, (*ma).baseMetalness);
${transmissionGuides ? /* wgsl */ `    if (glass) {
      // Follow the sampled reflection or refraction of nearly pure glass at
      // any roughness; the sampled direction already spreads the guide.
      w = select(0.0, 1.0, isClearGuideDielectric(ma));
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
          (*aux).guideTint *= (*ma).specularWeight * (*ma).baseWeight * (*ma).baseColor;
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
