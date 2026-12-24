import {LEGACY_MIRROR_GUIDE_ROUGHNESS} from '../../denoisingGuidePolicy.js';
import {nullBoundaryCosine, nullBoundaryTest} from './openPbrLobes.wgsl.js';
import {guideSurfaceWgsl} from './sampleMaterial.wgsl.js';
import {materialCall, type MaterialShaderHooks} from '../materialShaderHooks.js';

// Shared guide path sampling and conditional lobe weights for spatial and viewport OIDN.
export function pairedGuideSamplingWgsl(anisotropy: boolean, coat: boolean, hooks: MaterialShaderHooks, hasSceneAlpha: boolean) {
  return /* wgsl */ `
${guideSurfaceWgsl(anisotropy, coat)}
fn validGuideDirection(d: vec3f) -> bool {
  let length2 = dot(d, d);
  return (length2 > 0.5) & (length2 < 3.402823e38);
}

fn validGuideSample(d: vec3f, pdf: f32, response: vec3f) -> bool {
  return validGuideDirection(d) & (pdf > 0.0) & (pdf < 3.402823e38) &
    any(response != vec3f(0.0)) & all(abs(response) < vec3f(3.402823e38));
}

fn guidePairProbabilities(bsdf: OpenPbrPreparedBsdf) -> vec2f {
  return vec2f(bsdf.probabilities[OPENPBR_LOBE_SPECULAR], bsdf.probabilities[OPENPBR_LOBE_TRANSMISSION]);
}

fn guideSpecularDielectricOnly(probabilities: vec2f) -> bool {
  return abs(probabilities.x + probabilities.y - 1.0) <= 1e-6;
}

fn sharpGuideDielectric(si: ptr<function, SurfaceInteraction>, ma: ptr<function, OpenPbrResolvedMaterial>) -> bool {
  return isClearGuideDielectric(ma) && (*ma).alpha >= 1.0 &&
    (*ma).specularRoughness <= ${LEGACY_MIRROR_GUIDE_ROUGHNESS} &&
    (*ma).coatWeight == 0.0 && (*ma).fuzzWeight == 0.0 && (*ma).thinFilmWeight == 0.0 &&
    (*ma).specularAnisotropy == 0.0 && (*ma).transmissionDispersionScale == 0.0 &&
    (*ma).subsurfaceWeight == 0.0 && (*ma).bevel == 0.0 && abs(dot((*si).normal, (*si).faceNormal)) >= 0.999;
}

fn sharpGuideSheet(si: ptr<function, SurfaceInteraction>, ma: ptr<function, OpenPbrResolvedMaterial>) -> bool {
  return (*ma).thinWalled && sharpGuideDielectric(si, ma);
}

// A fresh lobe choice at each subsequent interface can send both
// guides back outside. Keep the dominant branch without splitting again.
fn guideTransmissionDominates(probabilities: vec2f) -> bool {
  return probabilities.y >= probabilities.x;
}

fn guidePairSupported(bsdf: OpenPbrPreparedBsdf, probabilities: vec2f) -> bool {
  // Multiple-scattering draws keep their original guide. Single scattering remains eligible.
  let singleT = probabilities.y * (1.0 - bsdf.dielectricMsProbability);
  return (probabilities.x > 1e-6) & (singleT > 1e-6) & guideSpecularDielectricOnly(probabilities);
}

fn guidePairLobeDraw(bsdf: OpenPbrPreparedBsdf, probabilities: vec2f, transmit: bool) -> f32 {
  let start = bsdf.probabilities[OPENPBR_LOBE_FUZZ] + bsdf.probabilities[OPENPBR_LOBE_COAT] +
    bsdf.probabilities[OPENPBR_LOBE_METAL];
  let transmissionMid = start + probabilities.x + (0.5 + 0.5 * bsdf.dielectricMsProbability) * probabilities.y;
  return select(start + 0.5 * probabilities.x, transmissionMid, transmit);
}

fn guidePairReflectionWeight(probabilities: vec2f) -> f32 {
  let p = probabilities.x / (probabilities.x + probabilities.y);
  return sqrt(p) / (sqrt(p) + sqrt(1.0 - p));
}

fn guideRayOrigin(si: SurfaceInteraction, direction: vec3f, incoming: vec3f, transmit: bool, thin: bool) -> vec3f {
  if (transmit) {
    // Starting behind a zero-thickness sheet can re-hit its adjacent
    // triangle on a shared edge until the walk exhausts its depth budget.
    // Solid interfaces still need coincident entry/exit handling.
    if (thin) { return si.position + direction * surfaceRayRoundoff(si.position, incoming); }
    return transmissionRayOrigin(si.position, direction, incoming);
  }
  return offsetSurfaceRay(si.position, si.faceNormal, direction, incoming);
}

// A miss, an exhausted alpha walk, or an accepted surface. Viewport records
// use deterministic coverage; spatial guides preserve the beauty sample stream.
const GUIDE_MISS = 0u;
const GUIDE_HIT = 1u;
const GUIDE_EXHAUSTED = 2u;
fn traceGuideSurface(incoming: Ray, si: ptr<function, SurfaceInteraction>, ma: ptr<function, OpenPbrResolvedMaterial>,
    depth: i32, trans: bool, deterministic: bool) -> u32 {
  var ray = incoming;
  for (var layer = 0; layer < 16; layer++) {
    intersectScene(ray, si, depth - 1, true, trans, false);
    if (!(*si).hit) { return GUIDE_MISS; }
    ${materialCall('ma', '(*si)', hooks)}
    samplingBounce = u32(depth);
    if (deterministic) {
      if ((*ma).materialType != SHADOW_CATCHER && (*ma).alpha >= 0.5) { return GUIDE_HIT; }
    } else {
${hasSceneAlpha ? `      if (!alphaCoverageMaterial((*ma).materialType, false) || (*ma).alpha >= 1.0 ||
          ((*ma).alpha > 0.0 && hashedSample(3u) < (*ma).alpha)) { return GUIDE_HIT; }` : '      return GUIDE_HIT;'}
    }
    ray = continueAlpha(ray, *si);
  }
  return GUIDE_EXHAUSTED;
}

struct GuideStart {
  direction: vec3f,
  transmit: bool,
  valid: bool,
}

// Only the camera pair needs the evaluated BSDF. Later hits need only
// the direction, without accumulating radiance or MIS.
fn sampleGuideDirection(prepared: OpenPbrPreparedBsdf, draw: vec3f, d: ptr<function, vec3f>,
    trans: ptr<function, bool>) -> bool {
  if (${nullBoundaryTest('prepared', '      ')}) {
    *d = openpbr_to_world(prepared.basis, -prepared.viewLocal);
    *trans = true;
    let tint = openpbr_transmission_tint(prepared.material)
        * openpbr_coat_base_scale(prepared, ${nullBoundaryCosine(coat, '*d')});
    return validGuideSample(*d, 1.0, tint);
  }
  var rough: f32; var spec: bool; var diffuse: bool; var lobe: u32; var ms: bool;
  if (!openpbr_sample_direction(prepared, draw, d, trans, &rough, &spec, &diffuse, &lobe, &ms)) {
    return false;
  }
  return validGuideDirection(*d);
}

`;
}
