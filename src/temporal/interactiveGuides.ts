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

// The primary records are bottom-up. The resolved color and OIDN inputs are top-down.
// Use packed scalar arrays since WGSL arrays of vec3 have a four-component stride.
export const interactiveGuides = /* wgsl */ `
${aovResolveRecordTypes}
@group(0) @binding(0) var<storage, read> center: array<AovResolvedCenter>;
struct GuideMaterial { diffuseRoughness: vec4f, specularCount: vec4f }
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
  let count = max(abs(pixel.specularCount.w), 1.0);
  let m = center[source].motion;
  // Directional motion helps warp background color but cannot validate a surface.
  let invalidMotion = vec3f(0.0, 0.0, -select(surface.w, 3.402823466e38, surface.w <= 0.0));
  var delta = select(invalidMotion, vec3f(m.xy + params.jitterCorrection, m.w - surface.w), m.w > 0.);
  if (params.backgroundMotion != 0u && primary.motion.w == 0.0 && primary.motion.z > 0.0) {
    let ndc = primary.motion.xy / primary.motion.z;
    let previous = (ndc * vec2f(.5, -.5) + .5) * vec2f(size);
    delta = vec3f(previous - (vec2f(id.xy) + .5) + params.jitterCorrection, invalidMotion.z);
  }
  let d = saturate(pixel.diffuseRoughness.rgb / count);
  let s = saturate(pixel.specularCount.rgb / count);
  var guideNormal = surface.xyz;
  // Negative marks the viewport-only material record from the spatial walk.
  if (pixel.specularCount.w < 0.0) {
    let n = textureLoad(rawNormal, vec2i(id.xy), 0);
    if (n.a > 0.0) { guideNormal = n.rgb * 2.0 - 1.0; }
  }
  for (var c = 0u; c < 3u; c++) {
    diffuse[i * 3u + c] = d[c];
    specular[i * 3u + c] = s[c];
    normal[i * 3u + c] = guideNormal[c];
    motion[i * 3u + c] = delta[c];
  }
  roughness[i] = saturate(pixel.diffuseRoughness.w / count);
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
