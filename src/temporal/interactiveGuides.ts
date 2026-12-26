import {aovResolveRecordTypes} from '../renderer/wgsl/aovResolve.wgsl.js';

export const GUIDE_GROUP_SIZE = 8;
export const VIEWPORT_IMAGES = [
  ['diffuse albedo', 3], ['specular albedo', 3], ['normal', 3], ['roughness', 1],
  ['depth', 1], ['motion', 3]
] as const;

export const guideBindings = /* wgsl */ `
@group(0) @binding(2) var<storage, read_write> diffuse: array<f32>;
@group(0) @binding(3) var<storage, read_write> specular: array<f32>;
@group(0) @binding(4) var<storage, read_write> normal: array<f32>;
@group(0) @binding(5) var<storage, read_write> roughness: array<f32>;
@group(0) @binding(6) var<storage, read_write> depth: array<f32>;
@group(0) @binding(7) var<storage, read_write> motion: array<f32>;
struct Params { size: vec2u, jitterCorrection: vec2f, flatBackground: u32, samples: u32, historyFrames: u32, backgroundMotion: u32 }
@group(0) @binding(8) var<uniform> params: Params;
`;

/** Backward motion in unjittered pixels and previous-minus-current linear depth. */
export const viewportGuideMotion = /* wgsl */ `
fn viewportGuideMotion(primary: AovResolvedCenter, m: vec4f, size: vec2u, at: vec2u,
    jitterCorrection: vec2f, backgroundMotion: bool) -> vec3f {
  let surface = bitcast<vec4f>(primary.identity);
  let invalidMotion = vec3f(0.0, 0.0, -select(surface.w, 3.402823466e38, surface.w <= 0.0));
  var delta = select(invalidMotion, vec3f(m.xy + jitterCorrection, m.w - surface.w), m.w > 0.);
  if (backgroundMotion && primary.motion.w == 0.0 && primary.motion.z > 0.0) {
    let ndc = primary.motion.xy / primary.motion.z;
    let previous = (ndc * vec2f(.5, -.5) + .5) * vec2f(size);
    // OIDN maps zero depth to the far plane before adding motion.z. Keep
    // a reprojectable miss there. Subtracting maxF32 would also invalidate
    // nearby surfaces through the model's 3x3 minimum projected depth.
    delta = vec3f(previous - (vec2f(at) + .5) + jitterCorrection, 0.0);
  }
  return delta;
}`;

/** Material and normal selection shared by the WebGPU and native viewport adapters. */
export const viewportGuideMaterial = /* wgsl */ `
struct GuideMaterial { diffuseRoughness: vec4f, specularCount: vec4f }
struct ResolvedGuideMaterial { diffuse: vec3f, specular: vec3f, normal: vec3f, roughness: f32 }
fn resolveViewportMaterial(surfaceNormal: vec3f, pixel: GuideMaterial, spatialNormal: vec4f) -> ResolvedGuideMaterial {
  let count = max(abs(pixel.specularCount.w), 1.0);
  // Negative marks the viewport-only material record from the spatial walk.
  let normal = select(surfaceNormal, spatialNormal.xyz, pixel.specularCount.w < 0.0 && spatialNormal.w > 0.0);
  return ResolvedGuideMaterial(saturate(pixel.diffuseRoughness.rgb / count),
    saturate(pixel.specularCount.rgb / count), normal, saturate(pixel.diffuseRoughness.w / count));
}`;

// The primary records are bottom-up. The resolved color and OIDN inputs are top-down.
// Use packed scalar arrays since WGSL arrays of vec3 have a four-component stride.
export const interactiveGuides = /* wgsl */ `
${aovResolveRecordTypes}
${viewportGuideMotion}
${viewportGuideMaterial}
@group(0) @binding(0) var<storage, read> center: array<AovResolvedCenter>;
@group(0) @binding(1) var<storage, read> material: array<GuideMaterial>;
${guideBindings}
@group(0) @binding(9) var rawColor: texture_2d<f32>;
@group(0) @binding(10) var rawAlbedo: texture_2d<f32>;
@group(0) @binding(11) var coveredColor: texture_storage_2d<rgba32float, write>;
@group(0) @binding(12) var rawNormal: texture_2d<f32>;

@compute @workgroup_size(${GUIDE_GROUP_SIZE}, ${GUIDE_GROUP_SIZE})
fn main(@builtin(global_invocation_id) id: vec3u) {
  let size = params.size;
  if (any(id.xy >= size)) { return; }
  let i = id.x + id.y * size.x;
  let source = id.x + (size.y - 1u - id.y) * size.x;
  let primary = center[source + size.x * size.y];
  let surface = bitcast<vec4f>(primary.identity);
  let pixel = material[source];
  let delta = viewportGuideMotion(primary, center[source].motion, size, id.xy,
    params.jitterCorrection, params.backgroundMotion != 0u);
  var spatialNormal = vec4f(0.0);
  if (pixel.specularCount.w < 0.0) {
    let n = textureLoad(rawNormal, vec2i(id.xy), 0);
    spatialNormal = vec4f(n.rgb * 2.0 - 1.0, n.a);
  }
  let guides = resolveViewportMaterial(surface.xyz, pixel, spatialNormal);
  for (var c = 0u; c < 3u; c++) {
    diffuse[i * 3u + c] = guides.diffuse[c];
    specular[i * 3u + c] = guides.specular[c];
    normal[i * 3u + c] = guides.normal[c];
    motion[i * 3u + c] = delta[c];
  }
  roughness[i] = guides.roughness;
  depth[i] = surface.w;
  if (params.flatBackground != 0u) {
    let uv = vec2i(id.xy);
    let color = textureLoad(rawColor, uv, 0);
    textureStore(coveredColor, uv, vec4f(color.rgb, textureLoad(rawAlbedo, uv, 0).a));
  }
}`;

export type Jitter = readonly [number, number];

export function oidnJitter(current: Jitter, previous?: Jitter) {
  // OIDN takes the projected image shift in top-down pixels. MuTracer stores the bottom-up ray offset.
  const jitter: Jitter = [-current[0], current[1]];
  // Remove the previous-minus-current image shift already included by the AOV reprojection.
  const correction: Jitter = previous ? [jitter[0] - previous[0], jitter[1] - previous[1]] : [0, 0];
  return {jitter, correction};
}
