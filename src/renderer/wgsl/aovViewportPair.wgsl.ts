import {MAX_DENOISING_GUIDE_DEPTH} from '../denoisingGuidePolicy.js';

// The viewport needs stable positions for temporal reprojection. Pair only
// sharp thin sheets, whose ideal transmission and reflection can be projected
// directly (or through the tangent plane for a reflected endpoint).
export const aovViewportPairWgsl = /* wgsl */ `
struct ViewportPair {
  reflectance: ViewportReflectance,
  normal: vec3f,
  valid: bool,
  endpoint: bool,
  reflected: bool,
}

// Use the paired-guide origin and continuation conventions. At a later clear
// thin sheet the straight-through branch has the same projected point.
fn viewportGuideEndpoint(first: SurfaceInteraction, incoming: Ray, direction: vec3f, transmission: bool,
    si: ptr<function, SurfaceInteraction>, ma: ptr<function, OpenPbrResolvedMaterial>) -> bool {
  *si = first;
  var origin = incoming.o;
  var trans = transmission;
  for (var depth = 1; depth <= ${MAX_DENOISING_GUIDE_DEPTH}; depth++) {
    let ray = makeRay(guideRayOrigin(*si, direction, origin, trans, true), direction);
    if (traceGuideSurface(ray, si, ma, depth, trans, true) != GUIDE_HIT) { return false; }
    if ((*ma).materialType != STANDARD && (*ma).materialType != UNLIT) { return false; }
    if (!sharpGuideSheet(si, ma)) { return true; }
    var frame = *si;
    var material = *ma;
    let prepared = prepareGuideSurface(&frame, &material, ray);
    let probabilities = guidePairProbabilities(prepared);
    if (!guideSpecularDielectricOnly(probabilities) || !guideTransmissionDominates(probabilities)) { return true; }
    origin = ray.o;
    trans = true;
  }
  return false;
}

fn viewportPairReflectance(ma: OpenPbrResolvedMaterial, si: SurfaceInteraction, direction: vec3f, hit: bool) -> ViewportReflectance {
  if (!hit) { return ViewportReflectance(vec3f(0.0), vec3f(0.0), 1.0); }
  return aovViewportReflectance(ma, clamp(abs(dot(direction, si.normal)), 0.0, 1.0));
}

fn aovViewportPair(ray: Ray, first: SurfaceInteraction, material: OpenPbrResolvedMaterial,
    endpoint: ptr<function, SurfaceInteraction>) -> ViewportPair {
  var frame = first;
  var ma = material;
  if (!sharpGuideSheet(&frame, &ma)) { return ViewportPair(); }
  let prepared = prepareGuideSurface(&frame, &ma, ray);
  let probabilities = guidePairProbabilities(prepared);
  if (!guideSpecularDielectricOnly(probabilities)) { return ViewportPair(); }
  // Use the spatial pair weights, with stable ideal lobe directions for temporal reprojection.
  let reflectionWeight = guidePairReflectionWeight(probabilities);
  let reflected = reflect(ray.d, first.normal);
  var transmittedSurface: SurfaceInteraction; var transmittedMaterial: OpenPbrResolvedMaterial;
  var reflectedSurface: SurfaceInteraction; var reflectedMaterial: OpenPbrResolvedMaterial;
  var transmittedHit = false;
  var reflectedHit = false;
  if (probabilities.y > 0.0) {
    transmittedHit = viewportGuideEndpoint(first, ray, ray.d, true, &transmittedSurface, &transmittedMaterial);
  }
  let face = faceForward(first.faceNormal, ray.d, first.faceNormal);
  if (probabilities.x > 0.0 && dot(reflected, face) > 0.0) {
    reflectedHit = viewportGuideEndpoint(first, ray, reflected, false, &reflectedSurface, &reflectedMaterial);
  }
  if (!(transmittedHit || reflectedHit)) { return ViewportPair(); }
  let t = viewportPairReflectance(transmittedMaterial, transmittedSurface, ray.d, transmittedHit);
  let r = viewportPairReflectance(reflectedMaterial, reflectedSurface, reflected, reflectedHit);
  let tn = select(first.normal, transmittedSurface.normal, transmittedHit);
  let rn = select(first.normal, reflectedSurface.normal, reflectedHit);
  let blended = mix(tn, rn, reflectionWeight);
  let normal = select(first.normal, blended, dot(blended, blended) > 1e-8);
  let reflectionDominant = !guideTransmissionDominates(probabilities);
  let endpointHit = select(transmittedHit, reflectedHit, reflectionDominant);
  if (endpointHit) {
    if (reflectionDominant) { *endpoint = reflectedSurface; }
    else { *endpoint = transmittedSurface; }
  }
  return ViewportPair(ViewportReflectance(mix(t.diffuse, r.diffuse, reflectionWeight),
    mix(t.specular, r.specular, reflectionWeight), mix(t.roughness, r.roughness, reflectionWeight)),
    normal, true, endpointHit, reflectionDominant);
}

`;
