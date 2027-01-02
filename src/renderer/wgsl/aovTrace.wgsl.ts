import {queryCoordinates, queryIntersection} from './queuedQuery.wgsl.js';
import type {VolumeMode} from './chunks/volume.wgsl.js';
import {CLEAR_TRANSMISSION_HIT} from '../denoisingGuidePolicy.js';
import {aovReflectionWgsl, reflectionGeometryWgsl} from './aovReflection.wgsl.js';
import {viewportProjection} from './viewportProjection.wgsl.js';
import {aovViewportGuides, viewportBackground} from './aovViewportGuides.wgsl.js';
import {materialCall, type MaterialShaderHooks} from './materialShaderHooks.js';
// These entry points use their own output bindings and never mutate beauty RNG
// state or accumulation.
export function createAovTraceWgsl(materialHooks: MaterialShaderHooks = {}, reflections = false, coatNormals = false, centerMaterial = false, cameraWindow = false, endpointEligibility = false, previewJitter = false, transmissionGuides = false, callable = false, viewportGuides: boolean | 'paired' = false,
    display?: {access: string; color: string; volumeMode?: VolumeMode; nativeHardwareIndices?: boolean}, aovTileOffset = false) {
  const instanceOffset = (surface: string) => `52u + u32(${surface}.instanceIndex) * 24u`;
  const viewportPaired = viewportGuides === 'paired';
  const queued = !!materialHooks.queuedQueries;
  const tileOffset = queued || Boolean(viewportGuides) || aovTileOffset;
  const pixel = display ? 'pixel' : 'aovAccum[index]';
  const coord = tileOffset ? 'coord' : 'id.xy';
  const coordIndex = tileOffset ? 'coord.x + coord.y * size.x' : 'id.x + id.y * size.x';
  const coordDecl = queued ? '\n  aovParameters = aovTile.params;' + queryCoordinates('aovParameters.x',
    aovTileOffset ? ' + aovTile.offset + vec2u(0u, select(0u, u32(rtUniform.scaleOffset.w), AOV_TILE_OFFSET))' : ' + aovTile.offset', aovTileOffset) : tileOffset
    ? '\n  let coord = vec2u(id.x, id.y + select(0u, u32(rtUniform.scaleOffset.w), AOV_TILE_OFFSET));'
    : '';
  return /* wgsl */ `
override AOV_REFLECTANCE: bool = true;
override AOV_PRIMARY: bool = false;${tileOffset ? '\noverride AOV_TILE_OFFSET: bool = false;' : ''}
struct AovAccumulation {
  depthRoughness: vec4f,
  position: vec4f,
  diffuse: vec4f,
  specular: vec4f,
}
struct AovCenter { identity: vec4u, motion: vec4f, }
@group(3) @binding(5) var<storage, read_write> aovAccum: array<${display ? 'u32' : 'AovAccumulation'}>;
@group(3) @binding(6) var<storage, read_write> aovCenter: array<AovCenter>;
@group(3) @binding(7) var<storage, read> aovScene: array<u32>;
@group(3) @binding(9) var<storage, read> aovPrevious: array<AovCenter>;
${queued ? `struct AovTile { params: vec4u, offset: vec2u, }
@group(3) @binding(8) var<uniform> aovTile: AovTile;
var<private> aovParameters: vec4u;` : '@group(3) @binding(8) var<uniform> aovParameters: vec4u;'}${viewportGuides ? '\n' + aovViewportGuides : ''}

${display?.access ?? ''}fn aovMatrix(offset: u32) -> mat4x4f {
  return mat4x4f(bitcast<vec4f>(vec4u(aovScene[offset], aovScene[offset+1u], aovScene[offset+2u], aovScene[offset+3u])),
    bitcast<vec4f>(vec4u(aovScene[offset+4u], aovScene[offset+5u], aovScene[offset+6u], aovScene[offset+7u])),
    bitcast<vec4f>(vec4u(aovScene[offset+8u], aovScene[offset+9u], aovScene[offset+10u], aovScene[offset+11u])),
    bitcast<vec4f>(vec4u(aovScene[offset+12u], aovScene[offset+13u], aovScene[offset+14u], aovScene[offset+15u])));
}
fn aovVector(offset:u32)->vec3f {return bitcast<vec3f>(vec3u(aovScene[offset],aovScene[offset+1u],aovScene[offset+2u]));}
fn aovSnapshotVertex(offset:u32, vertex:u32)->vec3f {
  let word=offset+vertex*3u;
  return bitcast<vec3f>(vec3u(aovScene[word],aovScene[word+1u],aovScene[word+2u]));
}
// Previous-frame pixel, 1/w and view depth/w of a current world point. Both
// reciprocal terms are affine in screen space for any projective camera.
fn aovPreviousProjection(world: vec3f, transform: mat4x4f, size: vec2f) -> vec4f {
  let oldWorld = transform * vec4f(world, 1.0);
  let clip = aovMatrix(0u) * oldWorld;
  let w = 1.0 / clip.w;
  return vec4f((clip.xy * w * 0.5 + 0.5) * size, w, dot(oldWorld.xyz - aovVector(44u), aovVector(48u)) * w);
}
// View depth of the current surface's tangent plane at the previous pixel
// centre. Comparing it with the depth traced there stays exact on grazing
// planes, where half a pixel of depth slope exceeds any fixed relative
// tolerance. Returns a negative value for edge-on planes.
fn aovPlaneDepthAtPreviousCenter(world: vec3f, normal: vec3f, transform: mat4x4f, size: vec2f, scale: f32, origin: vec4f) -> f32 {
  let helper = select(vec3f(1.0, 0.0, 0.0), vec3f(0.0, 1.0, 0.0), abs(normal.x) > 0.9);
  let t1 = normalize(cross(normal, helper));
  let t2 = cross(normal, t1);
  let a = aovPreviousProjection(world + t1 * scale, transform, size) - origin;
  let b = aovPreviousProjection(world + t2 * scale, transform, size) - origin;
  let det = a.x * b.y - a.y * b.x;
  if (abs(det) < 1e-6) { return -1.0; }
  let d = floor(origin.xy) + 0.5 - origin.xy;
  let s = (d.x * b.y - d.y * b.x) / det;
  let t = (a.x * d.y - a.y * d.x) / det;
  let reciprocal = origin.zw + s * a.zw + t * b.zw;
  if (reciprocal.x <= 0.0) { return -1.0; }
  return reciprocal.y / reciprocal.x;
}
fn aovSurface(rayInput: Ray, si: ptr<function, SurfaceInteraction>, material: ptr<function, OpenPbrResolvedMaterial>) -> bool {
  var ray = rayInput;
  (*si).triangleIndex = -1;
  ${queryIntersection(queued, false)}
    ${materialCall('material', '(*si)', materialHooks)}
    if ((*material).materialType != SHADOW_CATCHER && (*material).alpha >= 0.5) { return true; }
    ray = continueAlpha(ray, *si);
  }
  return false;
}
${viewportGuides ? viewportBackground(display?.volumeMode) : ''}${viewportPaired ? viewportProjection(display?.nativeHardwareIndices) + (reflections ? '' : reflectionGeometryWgsl) : ''}${reflections ? /* wgsl */ `// The primary record stores two unorm8 values above the zero/miss sentinel.
// A narrow lobe can carry a bright highlight even if it reflects little light
// on average. Keep the narrower of the base and coat lobes that can contribute.
fn aovDielectricGloss(ray: Ray, si: SurfaceInteraction, material: OpenPbrResolvedMaterial) -> f32 {
  if (material.materialType != STANDARD || material.baseMetalness > 0.10 ||
      material.transmissionWeight > 0. || material.subsurfaceWeight > 0. ||
      material.alpha < 1.) { return 1.; }
  if (material.specularRoughness >= .2 && (material.coatWeight <= .005 || material.coatRoughness >= .2)) { return 1.; }
  let cosine = clamp(abs(dot(ray.d, si.normal)), 0., 1.);
  let grazing = pow(1. - cosine, 5.);
  let base = material.specularWeight * mix(openpbr_f0_from_ior(material.specularIor), 1., grazing);
  let coat = material.coatWeight * mix(openpbr_f0_from_ior(material.coatIor), 1., grazing);
  let useCoat = coat > .005 && (base <= .005 || material.coatRoughness < material.specularRoughness);
  let values = vec2u(round(255. * clamp(select(vec2f(material.specularRoughness, base),
    vec2f(material.coatRoughness, coat), useCoat), vec2f(0.), vec2f(1.))));
  return f32(1u + values.x + (values.y << 8u));
}
` : ''}@compute @workgroup_size(8, 8)
fn aovTrace(@builtin(global_invocation_id) id: vec3u) {${callable ? ` aovTracePixel(id); }
fn aovTracePixel(id: vec3u) {` : ''}${coordDecl}
  let size = aovParameters.xy;
  if (any(${coord} >= size)) { return; }
  let index = ${coordIndex};
  let sample = aovParameters.z;
${viewportGuides && display ? /* wgsl */ `  var pixel = AovAccumulation();
  if (aovViewportEnabled()) {
    // The spatial walk owns negative counts. Only fill first-hit material
    // for pixels without a spatial pair, even when AOV samples are capped.
    pixel = aovLoad(index);
    if (pixel.position.w < 0.0) { return; }
  } else if (sample > 0u) { pixel = aovLoad(index); }
` : `  ${display ? 'var pixel=AovAccumulation(); if(sample>0u){pixel=aovLoad(index);}' : 'if (sample == 0u) { aovAccum[index] = AovAccumulation(); }'}
`}${cameraWindow ? `  let rayPixel = rasterPixel(${coord});
  let raySize = rasterSize(vec2f(size));
` : ''}  samplingPixel = ${cameraWindow ? 'rayPixel' : coord}; pixelSampleIndex = sample + rtUniform.sampleSequenceOffset;
  samplingBounce = 0u; hashedCounter = 0u;
  rng_initialize(${cameraWindow ? 'rayPixel' : coord}, i32(pixelSampleIndex ^ sampleHash(rtUniform.sequenceSeed)));
${previewJitter ? `  let px = vec2f(${cameraWindow ? 'rayPixel' : coord}) + .5;
  let raster = ${cameraWindow ? 'raySize' : 'vec2f(size)'};
  var uv: vec2f;
  if (hasPreviewJitter()) { uv = px / raster + previewSampleOffset(sample, raster); }
  else { uv = (vec2f(${cameraWindow ? 'rayPixel' : coord}) + sample2D(CAMERA_PIXEL)) / raster; }`
    : `  let uv = (vec2f(${cameraWindow ? 'rayPixel' : coord}) + sample2D(CAMERA_PIXEL)) / ${cameraWindow ? 'raySize' : 'vec2f(size)'};`}
  var ray = initCameraRay(uv);
  if (cameraUniform.apertureRadius > 0.0) {
    let eye = cameraUniform.viewInv[3].xyz;
    let forward = -normalize(cameraUniform.viewInv[2].xyz);
    let focusPoint = eye + ray.d * (cameraUniform.focusDistance / dot(ray.d, forward));
    let lens = cameraUniform.apertureRadius * sampleCircle(sample2D(CAMERA_LENS));
    let origin = (cameraUniform.viewInv * vec4f(lens, 0.0, 1.0)).xyz;
    initRay(&ray, origin, normalize(focusPoint-origin));
  }
  var si: SurfaceInteraction; var material: OpenPbrResolvedMaterial;
  if (!aovSurface(ray, &si, &material)) {${queued ? ' if (graphSuspended) { return; }' : ''} ${display ? 'aovStore(index,pixel); ' : ''}return; }
  let depth = max(dot(si.position-cameraUniform.viewInv[3].xyz, -normalize(cameraUniform.viewInv[2].xyz)), 0.0);
  let unsupported = (material.materialType != STANDARD) | (material.alpha < 1.0) |
      (material.coatWeight > 0.0) | (material.fuzzWeight > 0.0) |
      (material.specularAnisotropy > 0.0) | (material.subsurfaceWeight > 0.0) |
      (dot(material.mediumScattering, material.mediumScattering) > 0.0) |
      (material.bevel > 0.0) | (material.thinFilmWeight > 0.0) |
      (material.transmissionDispersionScale > 0.0)${display ? ' | (AOV_DISPLAY && material.transmissionWeight > 0.0)' : ''};
  ${pixel}.depthRoughness += vec4f(depth, material.specularRoughness, material.baseMetalness, select(0.0,1.0,unsupported));
  ${display?.color ?? ''}${viewportGuides ? /* wgsl */ `if (AOV_REFLECTANCE && aovViewportEnabled()) {
    let reflectance = aovViewportReflectance(material, clamp(abs(dot(ray.d, si.normal)), 0.0, 1.0));
    ${pixel}.depthRoughness.y += reflectance.roughness - material.specularRoughness;
    if ((aovParameters.w & 8u) != 0u) { ${pixel}.diffuse += vec4f(reflectance.diffuse, 1.0); }
    if ((aovParameters.w & 16u) != 0u) { ${pixel}.specular += vec4f(reflectance.specular, 1.0); }
  } else ` : ''}if (${display ? '!AOV_DISPLAY && ' : ''}AOV_REFLECTANCE && (aovParameters.w & 24u) != 0u && !unsupported) {
    var normal=si.normal; var face=si.faceNormal;
    var cosine=-dot(normal,ray.d); var faceCosine=-dot(face,ray.d);
    if (material.thinWalled && (material.transmissionWeight>0.0 || material.subsurfaceWeight>0.0)) {
      if(cosine<0.0){normal=-normal;cosine=-cosine;}
      if(faceCosine<0.0){face=-face;faceCosine=-faceCosine;}
    }
    if(faceCosine>=0.0 && cosine<0.0){normal=face;cosine=faceCosine;}
    normal=select(-normal,normal,cosine>=0.0);
    material.inside=(cosine<=0.0) && !material.thinWalled;
    material.relativeIor=select(material.specularIor,1.0/material.specularIor,cosine>0.0);
    let prepared=openpbr_prepare(si.tangent,material,-ray.d,normal);
    let reflectance=mtFrameReflectanceComponents(prepared, (aovParameters.w & 8u) != 0u, (aovParameters.w & 16u) != 0u);
${display ? `    if ((aovParameters.w & 8u) != 0u) { pixel.diffuse+=vec4f(reflectance.diffuse,1.0); }
    if ((aovParameters.w & 16u) != 0u) { pixel.specular+=vec4f(reflectance.specular,1.0); }` : `    aovAccum[index].diffuse+=vec4f(reflectance.diffuse,1.0);
    aovAccum[index].specular+=vec4f(reflectance.specular,1.0);`}
  }
  ${pixel}.position += vec4f(si.position, 1.0);${display ? ' aovStore(index,pixel);' : ''}
}
${reflections ? aovReflectionWgsl(coatNormals, endpointEligibility) : ''}@compute @workgroup_size(8, 8)
fn aovTraceCenter(@builtin(global_invocation_id) id: vec3u) {${callable ? ` aovTraceCenterPixel(id); }
fn aovTraceCenterPixel(id: vec3u) {` : ''}${coordDecl}
  let size = aovParameters.xy;
  if (any(${coord} >= size)) { return; }
  let index = ${coordIndex};
  aovCenter[index] = AovCenter(vec4u(0xffffffffu), vec4f(0.0));
  // Optional tail shares the binding without changing identity/history layout.
  let primaryIndex = index + size.x * size.y;
  if (AOV_PRIMARY) { aovCenter[primaryIndex] = AovCenter(vec4u(0u), vec4f(0.0)); }
${reflections ? `  let reflectionIndex = primaryIndex + select(0u, size.x*size.y, AOV_PRIMARY);
  aovCenter[reflectionIndex] = AovCenter(vec4u(0u), vec4f(1e20));
` : ''}  let uv = (vec2f(${cameraWindow ? `rasterPixel(${coord})` : coord}) + 0.5) / ${cameraWindow ? 'rasterSize(vec2f(size))' : 'vec2f(size)'};
  let ray = initCameraRay(uv${previewJitter ? ' + select(vec2f(0.), rtUniform.jitter, hasPreviewJitter())' : ''});
  var si: SurfaceInteraction; var material: OpenPbrResolvedMaterial;
  if (!aovSurface(ray, &si, &material)) {${queued ? ' if (graphSuspended) { return; }' : ''}${centerMaterial ? ` if ((aovParameters.w & 0x80000000u) != 0u) { aovAccum[index].depthRoughness = vec4f(0.0); aovAccum[index].position = vec4f(0.0); }` : ''}${viewportGuides ? /* wgsl */ `
    if (AOV_PRIMARY && aovViewportEnabled()) {
      // The viewport's unused position on a miss carries previous clip XYW.
      // Keep hit validity and both surface depths zero.
      aovCenter[primaryIndex].motion = vec4f(previousBackgroundClip(ray, size,
        aovMatrix(20u), aovMatrix(0u), aovVector(36u), aovVector(44u)), 0.0);
    }` : ''} return; }
${viewportPaired ? /* wgsl */ `  let pane = si;
  var imagePosition = si.position;
  var reflectedImage = false;
  var refracted = false;
  var thickness = 0.0;
  var projectedPixel = vec2f(coord) + 0.5;
  let interfaceNormal = faceForward(pane.normal, ray.d, pane.normal);
  let eta = select(material.specularIor, 1.0 / material.specularIor, dot(pane.faceNormal, ray.d) < 0.0);
  if (aovViewportEnabled()) {
    let record = aovPrevious[index];
    let point = bitcast<vec4f>(record.identity);
    if (abs(point.w) == f32(pane.instanceIndex + 1) &&
        (sharpGuideDielectric(&si, &material) ||
         (point.w < 0.0 && sharpGuideMirror(&si, &material) && flatMirrorTriangle(&si)))) {
      var image = vec4f(point.xyz, 1.0);
      if (point.w < 0.0) {
        image = vec4f(reflectionImage(pane.position, interfaceNormal, point.xyz), 1.0);
      } else if (!material.thinWalled) {
        thickness = max(0.0, -record.motion.y);
        image = refractedImage(pane.position, interfaceNormal, point.xyz, eta, thickness,
          aovVector(36u), aovVector(40u), aovMatrix(20u));
      }
      // Project the same receiver twice. Comparing against the pixel center
      // would turn a microfacet offset into motion even in a static view.
      let clip = aovMatrix(20u) * image;
      if (image.w > 0.0 && clip.w > 0.0 && all(abs(clip) < vec4f(INF))) {
        si.position = point.xyz;
        si.barycentrics = select(record.motion.xy, unpack2x16unorm(bitcast<u32>(record.motion.x)), thickness > 0.0);
        si.triangleIndex = bitcast<i32>(record.motion.z);
        si.instanceIndex = bitcast<i32>(record.motion.w);
        reflectedImage = point.w < 0.0;
        refracted = !reflectedImage && !material.thinWalled;
        imagePosition = image.xyz;
        projectedPixel = (clip.xy / clip.w * 0.5 + 0.5) * vec2f(size);
      }
    }
  }
` : ''}  if (AOV_PRIMARY) {
    let depth = max(dot(${viewportPaired ? 'imagePosition' : 'si.position'}-cameraUniform.viewInv[3].xyz, -normalize(cameraUniform.viewInv[2].xyz)), 0.0);
    aovCenter[primaryIndex] = AovCenter(bitcast<vec4u>(vec4f(si.normal, depth)), vec4f(${viewportPaired ? 'imagePosition' : 'si.position'}, ${reflections ? 'aovDielectricGloss(ray, si, material)' : '1.0'}));${transmissionGuides ? `
    if (isClearGuideDielectric(&material)) { aovCenter[primaryIndex].motion.w = ${CLEAR_TRANSMISSION_HIT}; }` : ''}
  }
${centerMaterial ? `  if ((aovParameters.w & 0x80000000u) != 0u) {
    // Center-material callers reuse material/hit data from this center trace.
    aovAccum[index].depthRoughness = vec4f(0.0, material.specularRoughness, material.baseMetalness, 0.0);
    aovAccum[index].position = vec4f(si.position, 1.0);
  }
` : ''}  let offset = ${instanceOffset('si')};
${reflections ? `  aovCenter[reflectionIndex] = traceReflection(${coord}, size, ray, si, material, offset);
` : ''}  let materialOffset = aovScene[16u];
  let primitiveOffset = aovScene[17u];
  aovCenter[index].identity = vec4u(aovScene[offset], aovScene[offset+1u],
    aovScene[materialOffset + u32(si.materialIndex)], aovScene[primitiveOffset + u32(si.triangleIndex)]);
  // Keep current depth in z for next-frame visibility; w carries previous depth when valid.
  aovCenter[index].motion.z = dot(${viewportPaired ? 'imagePosition' : 'si.position'}-aovVector(36u),aovVector(40u));
  if (aovScene[offset+2u] == 0u) { return; }
  var transform = aovMatrix(offset+4u); var projectionTransform=transform;
  var oldWorld=transform*vec4f(si.position,1.0); var projectionPoint=si.position; var oldFace=si.faceNormal;
  if (aovScene[offset+3u] != 0u) {
${display?.nativeHardwareIndices ? '    let indices=vec3u(mtIndices(si.instanceIndex,si.triangleIndex) - vec3i(bitcast<i32>(instancesBuffer[si.instanceIndex*10].y)));' : `    let record=bvhBuffer[u32(si.triangleIndex)];
    let indices=bitcast<vec3u>(record.xyz);`}
    let p0=aovSnapshotVertex(aovScene[offset+3u],indices.x);
    let p1=aovSnapshotVertex(aovScene[offset+3u],indices.y);
    let p2=aovSnapshotVertex(aovScene[offset+3u],indices.z);
    let bary=vec3f(si.barycentrics,1.0-si.barycentrics.x-si.barycentrics.y);
    let oldP0=(transform*vec4f(p0,1.0)).xyz; let oldP1=(transform*vec4f(p1,1.0)).xyz; let oldP2=(transform*vec4f(p2,1.0)).xyz;
    oldWorld=vec4f(oldP0*bary.x+oldP1*bary.y+oldP2*bary.z,1.0);
    projectionPoint=oldWorld.xyz;
    oldFace=normalize(cross(oldP1-oldP0,oldP2-oldP0));
    projectionTransform=mat4x4f(vec4f(1,0,0,0),vec4f(0,1,0,0),vec4f(0,0,1,0),vec4f(0,0,0,1));
  }
${viewportPaired ? /* wgsl */ `  if (reflectedImage || refracted) {
    let paneOffset = ${instanceOffset('pane')};
    // A deforming interface has no previous rigid plane. Invalidate its motion
    // rather than reproject a different optical surface.
    if (aovScene[paneOffset+2u] == 0u || aovScene[paneOffset+3u] != 0u) { return; }
    let previousPane = aovMatrix(paneOffset+4u);
    let previousPoint = (previousPane * vec4f(pane.position, 1.0)).xyz;
    let previousNormal = reflectionNormal(previousPane, interfaceNormal);
    if (reflectedImage) {
      oldWorld = vec4f(reflectionImage(previousPoint, previousNormal, oldWorld.xyz), 1.0);
    } else {
      let previousThickness = thickness * dot(previousNormal, (previousPane * vec4f(interfaceNormal, 0.0)).xyz);
      oldWorld = refractedImage(previousPoint, previousNormal, oldWorld.xyz, eta, previousThickness,
        aovVector(44u), aovVector(48u), aovMatrix(0u));
      if (oldWorld.w == 0.0) { return; }
    }
    if (!all(abs(oldWorld.xyz) < vec3f(INF))) { return; }
  }
` : ''}  let oldClip = aovMatrix(0u) * oldWorld;
  if (oldClip.w <= 0.0) { return; }
  let oldNdc=oldClip.xyz/oldClip.w;
  let oldPixel=(oldNdc.xy*0.5+0.5)*vec2f(size);
${viewportGuides ? /* wgsl */ `  if (aovViewportEnabled()) {
    let motion = (oldPixel - ${viewportPaired ? 'projectedPixel' : '(vec2f(coord) + 0.5)'}) * vec2f(1.0, -1.0);
    let previousDepth = dot(oldWorld.xyz - aovVector(44u), aovVector(48u));
    aovCenter[index].motion = vec4f(motion, aovCenter[index].motion.z, previousDepth);
    return;
  }
` : ''}  if (any(oldPixel < vec2f(0.0)) || any(oldPixel >= vec2f(size)) || abs(oldNdc.z)>1.0) { return; }
  let previous=aovPrevious[u32(oldPixel.x)+u32(oldPixel.y)*size.x];
  if (any(previous.identity.xy != aovCenter[index].identity.xy)) { return; }
  let origin = aovPreviousProjection(projectionPoint, projectionTransform, vec2f(size));
  let planeDepth = aovPlaneDepthAtPreviousCenter(projectionPoint, oldFace, projectionTransform, vec2f(size),
    max(aovCenter[index].motion.z, 1e-3) * 1e-2, origin);
  if (planeDepth <= 0.0 || abs(previous.motion.z-planeDepth)>max(1e-4,planeDepth*1e-3)) { return; }
  let motion=(oldPixel-(vec2f(${coord})+0.5))*vec2f(1.0,-1.0);
  let previousDepth = dot(oldWorld.xyz-aovVector(44u),aovVector(48u));
  aovCenter[index].motion=vec4f(motion,aovCenter[index].motion.z,previousDepth);
}
`;
}
export default createAovTraceWgsl();
