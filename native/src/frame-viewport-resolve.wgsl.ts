import {aovResolveRecordTypes} from '../../src/renderer/wgsl/aovResolve.wgsl.js';
import {viewportGuideMaterial, viewportGuideMotion} from '../../src/temporal/interactiveGuides.js';
import {foregroundWGSL} from '../../src/renderer/wgsl/compose.frag.wgsl.js';

// The shared viewport passes trace bottom-up; native denoiser guide textures
// are top-down. Keep raw first-surface records independent of these guides.
export default /* wgsl */ `
${aovResolveRecordTypes}
${viewportGuideMotion}
${viewportGuideMaterial}
${foregroundWGSL}
struct Params { size: vec2u, jitterCorrection: vec2f, backgroundMotion: u32, resolveAccumulation: u32, pad: vec2u, flatBackground: vec4f }
@group(0) @binding(0) var<uniform> params: Params;
@group(0) @binding(1) var<storage, read> center: array<AovResolvedCenter>;
@group(0) @binding(2) var<storage, read> material: array<GuideMaterial>;
@group(0) @binding(3) var<storage, read> spatialNormal: array<vec4f>;
@group(0) @binding(4) var normal: texture_storage_2d<rgba32float, write>;
@group(0) @binding(5) var depth: texture_storage_2d<r32float, write>;
@group(0) @binding(6) var diffuse: texture_storage_2d<rgba32float, write>;
@group(0) @binding(7) var specular: texture_storage_2d<rgba32float, write>;
@group(0) @binding(8) var motion: texture_storage_2d<rgba32float, write>;
@group(0) @binding(9) var<storage, read> colorSum: array<vec4f>;
@group(0) @binding(10) var<storage, read> albedoSum: array<vec4f>;
@group(0) @binding(11) var color: texture_storage_2d<rgba32float, write>;
@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let size = params.size;
  if (any(id.xy >= size)) { return; }
  let source = id.x + (size.y - 1u - id.y) * size.x;
  let primary = center[source + size.x * size.y];
  let surface = bitcast<vec4f>(primary.identity);
  let pixel = material[source];
  let delta = viewportGuideMotion(primary, center[source].motion, size, id.xy,
    params.jitterCorrection, params.backgroundMotion != 0u);
  var spatial = vec4f(0.0);
  if (pixel.specularCount.w < 0.0) {
    let n = spatialNormal[source];
    spatial = vec4f(n.rgb / max(n.w, 1.0), f32(dot(n.rgb, n.rgb) > 0.1));
  }
  let guides = resolveViewportMaterial(surface.xyz, pixel, spatial);
  let at = vec2i(id.xy);
  if (params.resolveAccumulation == 1u) {
    let count = max(spatialNormal[source].w, 1.0);
    let hit = albedoSum[source].a;
    let sum = colorSum[source];
    let surface = select(sum.rgb, foreground_sum(sum.rgb, count, hit, params.flatBackground.rgb), hit > 0.0);
    let rgb = surface / select(count, hit, hit > 0.0);
    let alpha = select(sum.a / count, saturate(hit / count), params.flatBackground.a > 0.5);
    textureStore(color, at, vec4f(rgb, alpha));
  } else if (params.resolveAccumulation == 0u) {
    textureStore(color, at, colorSum[source]);
  }
  textureStore(normal, at, vec4f(guides.normal, guides.roughness));
  textureStore(depth, at, vec4f(surface.w));
  textureStore(diffuse, at, vec4f(guides.diffuse, 0.0));
  textureStore(specular, at, vec4f(guides.specular, 0.0));
  textureStore(motion, at, vec4f(delta, 0.0));
}
`;
