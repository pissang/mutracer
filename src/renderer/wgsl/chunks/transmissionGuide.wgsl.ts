// A blocked NEE sample identifies a distribution, never a visible light.
// Draw a fresh direction so the conditional continuation PDF is known even
// after importance resampling and visibility testing of the NEE candidates.
export const transmissionGuideWgsl = /* wgsl */ `
var<private> deferRoulette: bool;
const GUIDE_ROUGHNESS = 0.1;
const GUIDE_FRACTION = 0.25;
const GUIDE_NONE = -2;
const GUIDE_ENVIRONMENT = -1;

fn transmissionSource(sample: LightSampleRec) -> i32 {
  // Skip broad illumination where cosine sampling already works well.
  if (sample.sourceType == 0u && sample.pdf > 1.1 * INV4PI * sample.selectionPmf) {
    return GUIDE_ENVIRONMENT;
  }
  if (HAS_SCENE_SPHERE_LIGHT && sample.sourceType == 2u && !sample.isDelta) {
    return i32(sample.sourceIndex);
  }
  return GUIDE_NONE;
}

fn canGuideTransmission(blocker: i32, source: i32, origin: vec3f) -> bool {
  if (source == GUIDE_NONE || materialsBuffer[blocker].thin <= 0.5 ||
      materialsBuffer[blocker].transmission <= 0.0 ||
      materialsBuffer[blocker].roughness > GUIDE_ROUGHNESS) { return false; }
  if (source == GUIDE_ENVIRONMENT) { return true; }
  let light = analyticLights[source];
  let d = distance(light.position, origin);
  let r = light.radiusOrSpread;
  // Exclude cones below the precision of the solid angle PDF, and large lights.
  return i32(light.litType) == SPHERE_LIGHT && r >= max(1e-6, d * 1e-4) && r < d * 0.25;
}

fn sampleTransmissionGuide(source: i32, origin: vec3f, u: vec2f, pdf: ptr<function, f32>) -> vec3f {
  if (source == GUIDE_ENVIRONMENT) {
    var uv: vec2f;
    return sampleEnvmap(u, &uv, pdf);
  }
  var draw: LightSampleRec;
  light_sample_sphere(analyticLights[source], origin, u, &draw);
  *pdf = draw.pdf;
  return draw.direction;
}

fn transmissionGuidePdf(source: i32, origin: vec3f, direction: vec3f) -> f32 {
  if (source == GUIDE_ENVIRONMENT) { return envMapPdf(environmentUv(direction)); }
  let light = analyticLights[source];
  let offset = light.position - origin;
  let t = dot(direction, offset);
  // Perpendicular distance avoids subtracting nearly equal squared lengths.
  let delta = offset - t * direction;
  let r = light.radiusOrSpread;
  if (t <= 0.0 || dot(delta, delta) > r * r) { return 0.0; }
  return sphereSolidAnglePdf(origin, light.position, r);
}
`;
