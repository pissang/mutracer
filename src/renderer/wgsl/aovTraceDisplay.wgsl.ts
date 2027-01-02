import type {VolumeMode} from './chunks/volume.wgsl.js';
import {viewportRecordVectors} from '../guideLayout.js';
import {createAovTraceWgsl} from './aovTrace.wgsl.js';
import type {MaterialShaderHooks} from './materialShaderHooks.js';
import {aovCompactStorage} from './aovCompact.wgsl.js';

// Geometry and material evaluation stay in the common generator. Display
// storage can also pack the accumulation and request raw texture colors.
export function createAovTraceDisplayWgsl(materialHooks: MaterialShaderHooks = {}, reflections = false, coatNormals = false, cameraWindow = false, previewJitter = false, transmissionGuides = false, callable = false, viewportGuides: boolean | 'paired' = false, volumeMode?: VolumeMode, nativeHardwareIndices = false, aovTileOffset = false) {
  return aovCompactStorage + '\noverride AOV_DISPLAY: bool = false;\n' +
    createAovTraceWgsl(materialHooks, reflections, coatNormals, false, cameraWindow, true, previewJitter,
      transmissionGuides, callable, viewportGuides, {access: displayAccess(!!viewportGuides), color: displayColor, volumeMode, nativeHardwareIndices}, aovTileOffset);
}

// The viewport binds just the diffuse/roughness and specular/count records
// shared with the path tracer. Public AOVs retain their own storage layout.
const displayAccess = (viewport: boolean) => /* wgsl */ `fn aovLoad(index: u32) -> AovAccumulation {
${viewport ? `  if (aovViewportEnabled()) {
    let o = index * ${4 * viewportRecordVectors}u;
    let dr = bitcast<vec4f>(vec4u(aovAccum[o], aovAccum[o+1u], aovAccum[o+2u], aovAccum[o+3u]));
    let sc = bitcast<vec4f>(vec4u(aovAccum[o+4u], aovAccum[o+5u], aovAccum[o+6u], aovAccum[o+7u]));
    return AovAccumulation(vec4f(0, dr.w, 0, 0), vec4f(0, 0, 0, sc.w), vec4f(dr.xyz, sc.w), sc);
  }
` : ''}  if(AOV_COMPACT){
    let o=index*6u;
    return AovAccumulation(vec4f(bitcast<f32>(aovAccum[o]),0,0,0),vec4f(0,0,0,bitcast<f32>(aovAccum[o+1u])),
      aovUnpack(vec2u(aovAccum[o+2u],aovAccum[o+3u])),aovUnpack(vec2u(aovAccum[o+4u],aovAccum[o+5u])));
  }
  let o=index*16u;
  return AovAccumulation(bitcast<vec4f>(vec4u(aovAccum[o],aovAccum[o+1u],aovAccum[o+2u],aovAccum[o+3u])),
    bitcast<vec4f>(vec4u(aovAccum[o+4u],aovAccum[o+5u],aovAccum[o+6u],aovAccum[o+7u])),
    bitcast<vec4f>(vec4u(aovAccum[o+8u],aovAccum[o+9u],aovAccum[o+10u],aovAccum[o+11u])),
    bitcast<vec4f>(vec4u(aovAccum[o+12u],aovAccum[o+13u],aovAccum[o+14u],aovAccum[o+15u])));
}
fn aovStore(index: u32,pixel: AovAccumulation){
${viewport ? `  if (aovViewportEnabled()) {
    let dr = bitcast<vec4u>(vec4f(pixel.diffuse.xyz, pixel.depthRoughness.y));
    let sc = bitcast<vec4u>(vec4f(pixel.specular.xyz, pixel.position.w));
    let o = index * ${4 * viewportRecordVectors}u;
    for (var c = 0u; c < 4u; c++) {
      aovAccum[o + c] = dr[c];
      aovAccum[o + 4u + c] = sc[c];
    }
    return;
  }
` : ''}  if(AOV_COMPACT){
    let o=index*6u;let d=aovPack(pixel.diffuse);let s=aovPack(pixel.specular);
    aovAccum[o]=bitcast<u32>(pixel.depthRoughness.x);aovAccum[o+1u]=bitcast<u32>(pixel.position.w);
    aovAccum[o+2u]=d.x;aovAccum[o+3u]=d.y;aovAccum[o+4u]=s.x;aovAccum[o+5u]=s.y;
  }else{
    let lanes=array<vec4f,4>(pixel.depthRoughness,pixel.position,pixel.diffuse,pixel.specular);
    for(var lane=0u;lane<4u;lane++){for(var channel=0u;channel<4u;channel++){aovAccum[index*16u+lane*4u+channel]=bitcast<u32>(lanes[lane][channel]);}}
  }
}
`;

const displayColor = /* wgsl */ `let colorMask = select((aovParameters.w >> 7u) & 3u, (aovParameters.w >> 3u) & 3u, AOV_DISPLAY);
  if (colorMask != 0u) {
    let blocked = (material.materialType != STANDARD) | (material.alpha < 1.0) | (material.transmissionWeight > 0.0) |
      (dot(material.mediumScattering, material.mediumScattering) > 0.0);
    if (!blocked) {
      let metal = clamp(material.baseMetalness, 0.0, 1.0);
      let base = material.baseWeight * material.baseColor;
      let layer = mix(vec3f(1.0), material.coatColor, clamp(material.coatWeight, 0.0, 1.0));
      let f = (material.specularIor - 1.0) / (material.specularIor + 1.0);
      if ((colorMask & 1u) != 0u) { pixel.diffuse += vec4f(layer * base * (1.0 - metal), 1.0); }
      if ((colorMask & 2u) != 0u) { pixel.specular += vec4f(layer * (metal * base + (1.0 - metal) * material.specularWeight * material.specularColor * f * f), 1.0); }
    }
  }
`;
export default createAovTraceDisplayWgsl();
