import {MAX_DENOISING_GUIDE_DEPTH} from '../../denoisingGuidePolicy.js';
import {materialCall, type MaterialShaderHooks} from '../materialShaderHooks.js';
import {guideSurfaceWgsl} from './sampleMaterial.wgsl.js';

export function pairedGuidesWgsl(hooks: MaterialShaderHooks, anisotropy: boolean, coat: boolean) {
  return /* wgsl */ `
${guideSurfaceWgsl(anisotropy, coat)}

// Only the missing guide survives the camera vertex. A zero share leaves
// the original guide intact, including partial metal blends on miss or RR.
struct GuidePair {
  albedo: vec3f,
  share: f32,
  normal: vec3f,
  eligible: bool,
}

// Combine pure checks eagerly. Keep sampling and traversal short-circuited.
fn validGuideSample(d: vec3f, pdf: f32, response: vec3f) -> bool {
  let length2 = dot(d, d);
  return (length2 > 0.5) & (length2 < 3.402823e38) & (pdf > 0.0) & (pdf < 3.402823e38) &
    any(response != vec3f(0.0)) & all(abs(response) < vec3f(3.402823e38));
}

fn applyGuidePair(aux: ptr<function, RayTraceAuxiliary>) {
  let pair = (*aux).pair;
  if (!(pair.share > 0.0)) { return; }
  let n = mix((*aux).normal, pair.normal, pair.share);
  let a = mix((*aux).albedo, pair.albedo, pair.share);
  if ((dot(n, n) > 1e-8) & all(abs(n) < vec3f(3.402823e38)) & all(abs(a) < vec3f(3.402823e38))) {
    // Keep the vector length through sample accumulation.
    (*aux).normal = n;
    (*aux).albedo = a;
  }
}

// Consume the prepared BSDF at its vertex. Only the sampled direction
// and transmission flag need to survive the next traversal.
fn sampleGuideDirection(prepared: OpenPbrPreparedBsdf, draw: vec3f, d: ptr<function, vec3f>,
    trans: ptr<function, bool>, lobe: ptr<function, u32>) -> bool {
  var pdf: f32; var rough: f32; var spec: bool; var diff: bool;
  var marginal: f32; var full: vec3f;
  let response = openpbr_sample_prepared(prepared, draw, d, &pdf, trans,
    &rough, &spec, &diff, lobe, &marginal, &full);
  return validGuideSample(*d, pdf, response);
}

// No lighting, roulette or further splitting. Continue through transparent
// coverage without charging a scattering event against the guide budget.
fn walkMissingGuide(first: SurfaceInteraction, eye: vec3f, firstBsdf: OpenPbrPreparedBsdf,
    firstDraw: vec3f, transmit: bool, extra: ptr<function, RayTraceAuxiliary>) -> bool {
  var si = first;
  var d: vec3f; var trans: bool; var lobe: u32;
  if (!sampleGuideDirection(firstBsdf, firstDraw, &d, &trans, &lobe) || trans != transmit ||
      lobe != select(u32(OPENPBR_LOBE_SPECULAR), u32(OPENPBR_LOBE_TRANSMISSION), transmit)) {
    return false;
  }
  var incoming = eye;
  for (var depth = 1; depth <= ${MAX_DENOISING_GUIDE_DEPTH}; depth++) {
    var ma: OpenPbrResolvedMaterial;
    var origin: vec3f;
    if (trans) { origin = transmissionRayOrigin(si.position, d, incoming); }
    else { origin = offsetSurfaceRay(si.position, si.faceNormal, d, incoming); }
    var ray = makeRay(origin, d);
    var accepted = false;
    for (var query = 0; query < 16; query++) {
      intersectScene(ray, &si, depth - 1, true, trans, false);
      if (!si.hit) {
        finishDenoisingGuides(&si, extra);
        return true;
      }
      ${materialCall('&ma', 'si', hooks)}
      samplingBounce = u32(depth);
      if (alphaCoverageMaterial(ma.materialType, false) && ma.alpha < 1.0 &&
          (ma.alpha <= 0.0 || hashedSample(3u) >= ma.alpha)) {
        ray = continueAlpha(ray, si);
        continue;
      }
      accepted = true;
      break;
    }
    if (!accepted || (ma.materialType != STANDARD && ma.materialType != UNLIT)) { return false; }
    if (updateDenoisingGuides(&si, &ma, extra, depth)) { return true; }
    if (depth == ${MAX_DENOISING_GUIDE_DEPTH}) { return false; }
    let prepared = prepareGuideSurface(&si, &ma, ray);
    incoming = ray.o;
    let draw = vec3f(sample2D(bounceDim(BSDF_DIRECTION)), sample1D(bounceDim(BSDF_LOBE)));
    if (!sampleGuideDirection(prepared, draw, &d, &trans, &lobe)) { return false; }
  }
  return false;
}

fn sampleMissingGuide(si: ptr<function, SurfaceInteraction>, eye: vec3f, bsdf: OpenPbrPreparedBsdf,
    draw: vec3f, lobe: u32, beauty: ScatteringWork, aux: ptr<function, RayTraceAuxiliary>) {
  let r = bsdf.probabilities[OPENPBR_LOBE_SPECULAR];
  let t = bsdf.probabilities[OPENPBR_LOBE_TRANSMISSION];
  // The BSDF puts multiple scattering first inside the transmission
  // interval. Its mere presence must not disqualify every camera sample.
  let singleT = t * (1.0 - bsdf.dielectricMsProbability);
  let supported = (r > 1e-6) & (singleT > 1e-6) & (abs(r + t - 1.0) <= 1e-6) & (draw.z < r + t);
  // Check the actual lobe as well as the nominal interval: a tiny third
  // lobe can fit within the probability sum tolerance.
  let reflected = draw.z < r;
  if (!supported | (beauty.transmission == reflected) |
      (lobe != select(u32(OPENPBR_LOBE_TRANSMISSION), u32(OPENPBR_LOBE_SPECULAR), reflected)) |
      !validGuideSample(beauty.direction, beauty.pdf, beauty.response)) { return; }

  // Preserve the actual microfacet draw. Only move the lobe draw to the
  // midpoint of the other interval. Structured samples are keyed by dimension.
  let start = bsdf.probabilities[OPENPBR_LOBE_FUZZ] + bsdf.probabilities[OPENPBR_LOBE_COAT] +
    bsdf.probabilities[OPENPBR_LOBE_METAL];
  let transmissionMid = start + r + (0.5 + 0.5 * bsdf.dielectricMsProbability) * t;
  let other = vec3f(draw.xy, select(start + 0.5 * r, transmissionMid, reflected));
  let rng = s0;
  let counter = hashedCounter;
  let bounce = samplingBounce;
  var extra: RayTraceAuxiliary;
  extra.normal = (*aux).normal;
  extra.albedo = (*aux).albedo;
  resetMetalGuide(&extra);
  let completed = walkMissingGuide(*si, eye, bsdf, other, reflected, &extra);
  s0 = rng;
  hashedCounter = counter;
  samplingBounce = bounce;
  if (completed) {
    // G6 uses the square roots of the two conditional probabilities.
    // A beauty reflection needs the complementary transmission share.
    let p = r / (r + t);
    let w = sqrt(p) / (sqrt(p) + sqrt(1.0 - p));
    (*aux).pair.share = select(w, 1.0 - w, reflected);
    (*aux).pair.normal = extra.normal;
    (*aux).pair.albedo = extra.albedo;
  }
}
`;
}
