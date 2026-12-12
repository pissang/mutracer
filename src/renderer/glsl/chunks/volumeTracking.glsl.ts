import {MAX_VOLUME_TRACKING_STEPS, VOLUME_TAIL_STRATA} from '../../volumeTracking.js';
export const volumeTrackingGlsl = /* glsl */ `
bool volumeModulated(int index) {
  return volumeNoiseParams[index].z > 0.5 || volumeNoiseParams[index].y > 0.0;
}
float volumeDensityMask(vec3 p, int index) {
  float mask = 1.0;
  if (volumeNoiseParams[index].z > 0.5) {
    mask = volumeNoiseMask(p, volumeNoiseSizeOctaves[index], volumeNoiseOffsetCoverage[index], volumeNoiseParams[index].x, volumeNoiseParams[index].w);
  }
  if (volumeNoiseParams[index].y > 0.0) {
    vec3 local = (volumeWorldToLocal[index] * vec4(p, 1.0)).xyz;
    float edge = volumeParams[index].w > 0.5 ? length(local) : max(max(abs(local.x), abs(local.y)), abs(local.z));
    mask *= smoothstep(0.0, volumeNoiseParams[index].y, 1.0 - edge);
  }
  return clamp(mask, 0.0, 1.0);
}
// After a capped walk, approximate only the unvisited tail. Both camera
// and shadow rays use the same piecewise mask, with exact height extinction
// inside each stratum. Thin features below the stratum size can still be missed.
// Return the first event distance and the integrated optical depth.
vec2 volumeTail(Ray ray, int index, vec2 interval, uint tag, float targetDepth) {
  float tau = 0.0, start = interval.x;
  for (int j = 0; j < ${VOLUME_TAIL_STRATA}; j++) {
    float end = mix(interval.x, interval.y, float(j + 1) / ${VOLUME_TAIL_STRATA}.0);
    float t = mix(start, end, hashedSample(tag + ${2 * MAX_VOLUME_TRACKING_STEPS}u + uint(j)));
    float mask = volumeDensityMask(ray.o + t * ray.d, index);
    if (mask > 0.0) {
      vec2 span = vec2(start, end);
      float delta = mask * volumeOpticalDepth(ray, index, span);
      if (targetDepth >= 0.0 && targetDepth < tau + delta) {
        return vec2(volumeDistance(ray, index, span, (targetDepth - tau) / mask), tau);
      }
      tau += delta;
    }
    start = end;
  }
  return vec2(INF, tau);
}
float volumeDeltaDistance(Ray ray, int index, vec2 interval, float firstU, uint tag) {
  float t = interval.x, u = firstU;
  for (int step = 0; step < ${MAX_VOLUME_TRACKING_STEPS}; step++) {
    t = volumeDistance(ray, index, vec2(t, interval.y), -log(1.0 - u));
    if (t >= interval.y) return INF;
    if (hashedSample(tag + uint(step) * 2u) < volumeDensityMask(ray.o + t * ray.d, index)) return t;
    u = hashedSample(tag + uint(step) * 2u + 1u);
  }
  return volumeTail(ray, index, vec2(t, interval.y), tag, -log(1.0 - u)).x;
}
float volumeRecordTransmittance(Ray ray, int index, vec2 interval, uint tag) {
  if (interval.y <= interval.x || volumeParams[index].x <= 0.0) return 1.0;
  if (!volumeModulated(index)) return exp(-volumeOpticalDepth(ray, index, interval));
  float t = interval.x, tr = 1.0;
  for (int step = 0; step < ${MAX_VOLUME_TRACKING_STEPS}; step++) {
    float u = hashedSample(tag + uint(step) * 2u);
    t = volumeDistance(ray, index, vec2(t, interval.y), -log(1.0 - u));
    if (t >= interval.y) return tr;
    tr *= 1.0 - volumeDensityMask(ray.o + t * ray.d, index);
    if (tr < 0.05) {
      float q = min(1.0, tr / 0.05);
      if (hashedSample(tag + uint(step) * 2u + 1u) >= q) return 0.0;
      tr /= q;
    }
  }
  return tr * exp(-volumeTail(ray, index, vec2(t, interval.y), tag, -1.0).y);
}
float volumeShadowTransmittance(Ray ray, float maximum) {
  float tr = 1.0;
  for (int i = 0; i < volumeCount; i++) tr *= volumeRecordTransmittance(ray, i, volumeInterval(ray, i, maximum), 0xa710u + uint(i) * 256u);
  return tr;
}
bool volumeHasDensity(Ray ray, float maximum) {
  for (int i = 0; i < volumeCount; i++) {
    vec2 interval = volumeInterval(ray, i, maximum);
    if (volumeParams[i].x > 0.0 && interval.y > interval.x) return true;
  }
  return false;
}
`;
