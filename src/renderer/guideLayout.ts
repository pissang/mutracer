import { CONTINUATION_BINDING } from './continuationLayout.js';

// The guide pass consumes a complete batch before the main pass reuses the slots.
export const GUIDE_OFFSET_BINDING = CONTINUATION_BINDING + 1;
export const guideTaskVectors = 5;

// The first vec4 in each output plane retains the ordinary spatial layout.
// Viewport targets append two vec4s per pixel for material sums (albedo)
// and the first sample's reprojection endpoint (normal). One final albedo
// plane holds a deferred branch between the two spatial dispatches.
export const viewportRecordVectors = 2;
export const viewportGuideRule = 2;
export function guideOutputBytes(planeBytes: number, viewport: boolean) {
  const normal = planeBytes * (viewport ? 1 + viewportRecordVectors : 1);
  return {normal, albedo: normal + (viewport ? planeBytes : 0)};
}

// The viewport projects history directly. Its otherwise unused previous-center
// binding reads the same two-vector records, without a copy or a new binding.
export function guideRecordBinding(buffer: GPUBuffer, pixels: number): GPUBufferBinding {
  const offset = pixels * 16;
  return {buffer, offset, size: offset * viewportRecordVectors};
}
