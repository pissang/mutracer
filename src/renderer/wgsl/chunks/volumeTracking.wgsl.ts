import {MAX_VOLUME_TRACKING_STEPS, VOLUME_TAIL_STRATA} from '../../volumeTracking.js';
export const volumeTrackingWgsl = /* wgsl */ `
fn volumeModulated(volume: VolumeRecord) -> bool {
  return volume.noiseParams.z > 0.5 || volume.noiseParams.y > 0.0;
}
fn volumeDensityMask(p: vec3f, volume: VolumeRecord) -> f32 {
  var mask = 1.0;
  if (volume.noiseParams.z > 0.5) {
    mask = volumeNoiseMask(p, volume.noiseSizeOctaves, volume.noiseOffsetCoverage, volume.noiseParams.x, volume.noiseParams.w);
  }
  if (volume.noiseParams.y > 0.0) {
    let local = (volume.worldToLocal * vec4f(p, 1.0)).xyz;
    let edge = select(max(max(abs(local.x), abs(local.y)), abs(local.z)), length(local), volume.params.w > 0.5);
    mask *= smoothstep(0.0, volume.noiseParams.y, 1.0 - edge);
  }
  // This clamp is the majorant contract, independent of the noise's range.
  return clamp(mask, 0.0, 1.0);
}
// After a capped walk, approximate only the unvisited tail. Both camera
// and shadow rays use the same piecewise mask, with exact height extinction
// inside each stratum. Thin features below the stratum size can still be missed.
// Return the first event distance and the integrated optical depth.
fn volumeTail(ray: Ray, volume: VolumeRecord, interval: vec2f, tag: u32, targetDepth: f32) -> vec2f {
  var tau = 0.0;
  var start = interval.x;
  for (var j = 0; j < ${VOLUME_TAIL_STRATA}; j++) {
    let end = mix(interval.x, interval.y, f32(j + 1) / ${VOLUME_TAIL_STRATA}.0);
    let t = mix(start, end, hashedSample(tag + ${2 * MAX_VOLUME_TRACKING_STEPS}u + u32(j)));
    let mask = volumeDensityMask(ray.o + t * ray.d, volume);
    if (mask > 0.0) {
      let span = vec2f(start, end);
      let delta = mask * volumeOpticalDepth(ray, volume, span);
      if (targetDepth >= 0.0 && targetDepth < tau + delta) {
        return vec2f(volumeDistance(ray, volume, span, (targetDepth - tau) / mask), tau);
      }
      tau += delta;
    }
    start = end;
  }
  return vec2f(INF, tau);
}
fn volumeDeltaDistance(ray: Ray, volume: VolumeRecord, interval: vec2f, firstU: f32, tag: u32) -> f32 {
  var t = interval.x; var u = firstU;
  for (var step = 0; step < ${MAX_VOLUME_TRACKING_STEPS}; step++) {
    t = volumeDistance(ray, volume, vec2f(t, interval.y), -log(1.0 - u));
    if (t >= interval.y) { return INF; }
    if (hashedSample(tag + u32(step) * 2u) < volumeDensityMask(ray.o + t * ray.d, volume)) { return t; }
    u = hashedSample(tag + u32(step) * 2u + 1u);
  }
  return volumeTail(ray, volume, vec2f(t, interval.y), tag, -log(1.0 - u)).x;
}
fn volumeRecordTransmittance(ray: Ray, volume: VolumeRecord, interval: vec2f, tag: u32) -> f32 {
  if (interval.y <= interval.x || volume.params.x <= 0.0) { return 1.0; }
  if (!volumeModulated(volume)) { return exp(-volumeOpticalDepth(ray, volume, interval)); }
  var t = interval.x; var tr = 1.0;
  for (var step = 0; step < ${MAX_VOLUME_TRACKING_STEPS}; step++) {
    let u = hashedSample(tag + u32(step) * 2u);
    t = volumeDistance(ray, volume, vec2f(t, interval.y), -log(1.0 - u));
    if (t >= interval.y) { return tr; }
    tr *= 1.0 - volumeDensityMask(ray.o + t * ray.d, volume);
    if (tr < 0.05) {
      let q = min(1.0, tr / 0.05);
      if (hashedSample(tag + u32(step) * 2u + 1u) >= q) { return 0.0; }
      tr /= q;
    }
  }
  return tr * exp(-volumeTail(ray, volume, vec2f(t, interval.y), tag, -1.0).y);
}
fn volumeShadowTransmittance(ray: Ray, maximum: f32) -> f32 {
  var tr = 1.0;
  for (var i = 0; i < rtUniform.volumeCount; i++) {
    let volume = rtUniform.volumeRecords[i];
    tr *= volumeRecordTransmittance(ray, volume, volumeInterval(ray, volume, maximum), 0xa710u + u32(i) * 256u);
  }
  return tr;
}
fn volumeHasDensity(ray: Ray, maximum: f32) -> bool {
  for (var i = 0; i < rtUniform.volumeCount; i++) {
    let volume = rtUniform.volumeRecords[i];
    let interval = volumeInterval(ray, volume, maximum);
    if (volume.params.x > 0.0 && interval.y > interval.x) { return true; }
  }
  return false;
}
`;
