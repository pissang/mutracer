import {MAX_DENOISING_GUIDE_DEPTH} from '../../denoisingGuidePolicy.js';
import {PATH_EVENTS_PER_BOUNCE} from '../../pathLimits.js';
import {materialCall, type MaterialShaderHooks} from '../materialShaderHooks.js';

/** Direction-only camera path for the browser OIDN guides through clear glass. */
export function glassDenoisingPathWgsl(hooks: MaterialShaderHooks) {
  return /* wgsl */ `
fn glassGuideRandom(seed: u32, dimension: u32) -> f32 {
  return f32(sampleSeed(seed, dimension) >> 8u) * (1.0 / 16777216.0);
}

fn canSampleGuideInterface(ma: ptr<function, OpenPbrResolvedMaterial>) -> bool {
  // A direction-only sample represents a single isotropic interface. Leave
  // layered BSDFs and stochastic coverage to the full beauty integrator.
  return (*ma).alpha >= 1.0 && (*ma).specularAnisotropy == 0.0 &&
    (*ma).coatWeight == 0.0 && (*ma).fuzzWeight == 0.0 && (*ma).thinFilmWeight == 0.0;
}

struct GuideScatter {
  direction: vec3f,
  transmitted: bool,
}

fn sampleGuideInterface(ray: Ray, si: ptr<function, SurfaceInteraction>, ma: ptr<function, OpenPbrResolvedMaterial>, glass: bool, seed: u32) -> GuideScatter {
  let view = -ray.d;
  let useFace = dot((*si).faceNormal, view) >= 0.0 && dot((*si).normal, view) < 0.0 && !(*ma).thinWalled;
  let signedNormal = select((*si).normal, (*si).faceNormal, useFace);
  let front = dot(signedNormal, view) >= 0.0;
  let basis = openpbr_make_basis((*si).tangent, select(-signedNormal, signedNormal, front), 0.0);
  let viewLocal = openpbr_to_local(basis, view);
  let facet = sampling_ggx_visible_normal(viewLocal, vec2f((*ma).alphaX, (*ma).alphaY),
    vec2f(glassGuideRandom(seed, 0u), glassGuideRandom(seed, 1u)));
  var outgoing = reflect(-viewLocal, facet);
  var transmitted = false;
  if (glass) {
    let thin = (*ma).thinWalled;
    let etaTOverEtaI = select(1.0 / (*ma).specularIor, (*ma).specularIor, front || thin);
    let eta = 1.0 / openpbr_apply_specular_weight_to_ior(etaTOverEtaI, (*ma).specularWeight);
    let interfaceFresnel = openpbr_dielectric_fresnel(dot(viewLocal, facet), eta);
    let fresnel = select(interfaceFresnel, openpbr_thin_wall_fresnel(interfaceFresnel), thin);
    transmitted = glassGuideRandom(seed, 2u) >= fresnel;
    if (transmitted) {
      if (thin) { outgoing.z = -outgoing.z; }
      else { outgoing = refract(-viewLocal, facet, eta); }
    }
  }
  if (outgoing.z == 0.0 || (outgoing.z < 0.0) != transmitted) { return GuideScatter(); }
  return GuideScatter(openpbr_to_world(basis, outgoing), transmitted);
}

fn followGlassDenoisingPath(rayIn: Ray, primarySi: ptr<function, SurfaceInteraction>, primaryMa: ptr<function, OpenPbrResolvedMaterial>, guide: ptr<function, RayTraceAuxiliary>) -> bool {
  var ray = rayIn;
  var si = *primarySi;
  var ma = *primaryMa;
  let seed = sampleSeed(sampleSeed(samplingPixel.x, samplingPixel.y), sampleSeed(pixelSampleIndex, rtUniform.sequenceSeed));
  var continuationSeed = seed;
  let depthLimit = min(${MAX_DENOISING_GUIDE_DEPTH}, rtUniform.bounces * ${PATH_EVENTS_PER_BOUNCE} - 1);
  for (var depth = 0; depth < depthLimit; depth++) {
    if (!canSampleGuideInterface(&ma)) { return false; }
    let glass = isClearGuideDielectric(&ma);
    let scatterSeed = select(sampleSeed(continuationSeed, u32(depth)), seed, depth == 0);
    let scatter = sampleGuideInterface(ray, &si, &ma, glass, scatterSeed);
    let direction = scatter.direction;
    if (dot(direction, direction) < 0.5) { return true; }
    if (depth == 0) {
      // Keep each first-interface branch's continuation stream independent.
      continuationSeed = sampleSeed(seed, select(7u, 11u, scatter.transmitted));
    }
    ray.o = select(offsetSurfaceRay(si.position, si.faceNormal, direction, ray.o),
      transmissionRayOrigin(si.position, direction, ray.o), scatter.transmitted);
    ray.d = normalize(direction);
    intersectScene(ray, &si, depth + 1, true, scatter.transmitted, false);
    if (!si.hit) { return true; }
    ${materialCall('&ma', 'si', hooks)}
    if ((ma.materialType != STANDARD && ma.materialType != UNLIT) || ma.alpha < 1.0) { return false; }
    // The sampled rough direction already spreads the downstream guide.
    // Pass through subsequent clear interfaces without blending in their guides.
    if (isClearGuideDielectric(&ma)) { continue; }
    updateDenoisingGuides(&si, &ma, guide, depth + 1);
    if (si.albedoSampled) { return true; }
  }
  return true;
}

fn traceGlassDenoisingGuides(ray: Ray, si: ptr<function, SurfaceInteraction>, ma: ptr<function, OpenPbrResolvedMaterial>, aux: ptr<function, RayTraceAuxiliary>) {
  if (SPECTRAL || rtUniform.reflectedMetalGuides == 0u || rtUniform.bounces <= 0 ||
      !isClearGuideDielectric(ma) || !canSampleGuideInterface(ma)) { return; }
  var guide = *aux;
  // Traversal can draw stochastic intersection samples. Keep the beauty
  // sample stream identical even when the guide takes more intersections.
  let savedRng = s0;
  let savedCounter = hashedCounter;
  let resolved = followGlassDenoisingPath(ray, si, ma, &guide);
  s0 = savedRng;
  hashedCounter = savedCounter;
  if (resolved) {
    (*aux).albedo = guide.albedo;
    (*aux).normal = guide.normal;
    (*si).albedoSampled = true;
  }
}
`;
}
