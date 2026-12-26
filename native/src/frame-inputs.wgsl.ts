import {FRAME_INPUT_BINDING, framePixelStruct, GROUP, VIEWPORT} from './layout.js';
import type {RayTraceInputHooks} from '../../src/renderer/wgsl/rayTrace.compute.js';
import type {WGPUShaderFeatures} from '../../src/renderer/wgpuShaderSource.js';

/** The native frame shader uses the same viewport guide walk and AOV capture as WebGPU. */
export function nativeFrameFeatures(features: WGPUShaderFeatures, hardware = false): WGPUShaderFeatures {
  return {...features, opaqueReflectionGuides: true, displayAovStorage: true, previewJitter: true,
    nativeHardwareIndices: hardware};
}

export const frameCorrespondence = /* wgsl */ `
struct Correspondence {
    currentViewProjection: mat4x4f,
    previousViewProjection: mat4x4f,
    previousEye: vec4f,
    previousForward: vec4f,
    previousJitter: vec4f,
    enabled: vec4u,
}
`;

// Built-in viewport reconstruction gets motion and material from its AOV
// pass. Only a single jittered sample needs the pre-composition RGBA value.
// Multi-sample and main-target color use the subsequent accumulation resolve.
export function nativeViewportHooks(): RayTraceInputHooks {
  return {
    declarations: /* wgsl */ `
@group(${GROUP.OUTPUT}) @binding(${FRAME_INPUT_BINDING.PIXELS}) var mtNoisyColor: texture_storage_2d<rgba32float, write>;
`,
    begin: '', primarySurface: '', unclampedColor: '', sampleJitterWhen: 'true',
    end: /* wgsl */ `
  if ((rtUniform.sceneFeatureFlags & ${VIEWPORT.SINGLE_SAMPLE_BIT}u) != 0u) {
    textureStore(mtNoisyColor, vec2i(i32(coord.x), i32(outputSize.y) - 1 - i32(coord.y)), liAndAlpha);
  }
`,
  };
}

// Internal diagnostic record. It contains resolved first-surface data rather
// than reusing OIDN's possibly downstream guides. BaseColor and directional
// reflectance are distinct fields; optical path branches remain separate.
export function nativeFrameInputHooks(): RayTraceInputHooks {
  return {
    // Non-viewport consumers supply a uniform subpixel position. A viewport
    // paired with the main accumulation uses its indexed camera samples.
    sampleJitterWhen: 'correspondence.enabled.z != 0u',
    begin: '  mtFrameBegin(idx);\n',
    primarySurface: '  mtFrameSurface(si, ma, ray);\n',
    unclampedColor: '  if (mtRecordSample) { mtFramePixels[mtFrameIndex].unclampedRadiance = vec4f(liAndAlpha.rgb, 1.0); }\n',
    end: '  if (mtRecordSample) {\n    mtFramePixels[mtFrameIndex].noisyColor = liAndAlpha;\n    mtFramePixels[mtFrameIndex].rngState = s0;\n    mtFramePixels[mtFrameIndex].rngDimensions = vec4u(hashedCounter, samplingBounce, pixelSampleIndex, rtUniform.sequenceSeed);\n  }\n',
    declarations: /* wgsl */ `
${framePixelStruct('MtFramePixel')}
@group(${GROUP.OUTPUT}) @binding(${FRAME_INPUT_BINDING.PIXELS}) var<storage, read_write> mtFramePixels: array<MtFramePixel>;
${frameCorrespondence}
@group(${GROUP.OUTPUT}) @binding(${FRAME_INPUT_BINDING.BACKGROUND_MOTION}) var<storage, read_write> mtBackgroundMotion: array<vec4f>;
@group(${GROUP.OUTPUT}) @binding(${FRAME_INPUT_BINDING.CORRESPONDENCE}) var<uniform> correspondence: Correspondence;
var<private> mtFrameIndex: u32;
var<private> mtFrameCaptured: bool;
var<private> mtRecordSample: bool;

fn mtFrameBegin(index: u32) {
  mtFrameIndex = index;
  mtRecordSample = outNormal[index].a == 0.0;
  mtFrameCaptured = !mtRecordSample;
  if (!mtRecordSample) { return; }
  mtFramePixels[index] = MtFramePixel();
  mtFramePixels[index].normalRoughness.w = 1.0;
}
fn mtFrameSurface(si: SurfaceInteraction, material: OpenPbrResolvedMaterial, ray: Ray) {
  if (mtFrameCaptured) { return; }
  mtFrameCaptured = true;
  if (!si.hit) {
    if (correspondence.enabled.x == 0u) { return; }
    let current = correspondence.currentViewProjection;
    let clip = previousBackgroundClip(ray, vec2u(rtUniform.outputSize), current,
      correspondence.previousViewProjection, cameraUniform.viewInv[3].xyz, correspondence.previousEye.xyz);
    if (clip.z > 0.) {
      // Both matrices are unjittered. Project the same sampled direction in each.
      let here = current * vec4f(ray.d, 0.);
      let delta = (clip.xy / clip.z - here.xy / here.w) * vec2f(.5, -.5) * rtUniform.outputSize;
      mtBackgroundMotion[mtFrameIndex] = vec4f(delta, 0., 0.);
    }
    return;
  }
  var face = si.faceNormal;
  var normal = si.normal;
  var faceCosine = -dot(face, ray.d);
  var normalCosine = -dot(normal, ray.d);
  if (material.thinWalled & ((material.transmissionWeight > 0.0) | (material.subsurfaceWeight > 0.0))) {
    if (faceCosine < 0.0) { face = -face; faceCosine = -faceCosine; }
    if (normalCosine < 0.0) { normal = -normal; normalCosine = -normalCosine; }
  }
  let useFace = (faceCosine >= 0.0) & (normalCosine < 0.0);
  let selected = select(normal, face, useFace);
  let cosine = select(normalCosine, faceCosine, useFace);
  let oriented = select(-selected, selected, cosine >= 0.0);
  let eye = cameraUniform.viewInv[3].xyz;
  let forward = -normalize(cameraUniform.viewInv[2].xyz);
  let depth = dot(si.position - eye, forward);
  let entering = (cosine > 0.0) | opaqueSheet(si.materialIndex, material.transmissionWeight, material.subsurfaceWeight);
  let outside = entering | material.thinWalled;
  let eta = openpbr_apply_specular_weight_to_ior(material.specularIor, material.specularWeight);
  var flags = 1u;
  // Surface data can be inspected even when complete temporal/RR inputs have
  // not been validated. Do not silently reinterpret these material layers.
  if ((material.materialType != STANDARD) | (material.alpha < 1.0) |
      (material.coatWeight > 0.0) | (material.fuzzWeight > 0.0) |
      (material.specularAnisotropy > 0.0) | (material.subsurfaceWeight > 0.0) |
      (dot(material.mediumScattering, material.mediumScattering) > 0.0) |
      (material.bevel > 0.0) | (material.thinFilmWeight > 0.0) |
      (material.transmissionDispersionScale > 0.0)) { flags |= 32u; }
  if ((flags & 32u) == 0u) {
    var resolved = material;
    // The same entering/exiting convention used by SampleMaterial. Do not
    // modify the production material or add draws to its random stream.
    resolved.inside = !outside;
    resolved.relativeIor = select(material.specularIor, 1.0 / material.specularIor, entering);
    let prepared = openpbr_prepare(si.tangent, resolved, -ray.d, oriented);
    let reflectance = mtFrameReflectance(prepared);
    mtFramePixels[mtFrameIndex].diffuseAlbedo = vec4f(reflectance.diffuse, 0.0);
    mtFramePixels[mtFrameIndex].specularAlbedo = vec4f(reflectance.specular, 0.0);
    flags |= 128u;
  }
  mtFramePixels[mtFrameIndex].normalRoughness = vec4f(oriented, material.specularRoughness);
  mtFramePixels[mtFrameIndex].positionDepth = vec4f(si.position, depth);
  // Keep the original geometric normal, not the face-forward shading normal.
  mtFramePixels[mtFrameIndex].geometricNormal = vec4f(si.faceNormal, 0.0);
  mtFramePixels[mtFrameIndex].baseColorMetalness = vec4f(material.baseColor, material.baseMetalness);
  mtFramePixels[mtFrameIndex].transmission = vec4f(material.transmissionColor, material.transmissionWeight);
  mtFramePixels[mtFrameIndex].roughnessIor = vec4f(material.specularRoughness, material.specularRoughness,
    select(eta, 1.0, outside), select(1.0, eta, outside));
  mtFramePixels[mtFrameIndex].absorption = vec4f(material.mediumExtinction, f32(material.mediumType));
  // Publication-local scene indices only. A stable cross-publication identity
  // map is required before these can establish rigid/deformation motion.
  mtFramePixels[mtFrameIndex].identity = vec4u(u32(si.instanceIndex), u32(si.triangleIndex), u32(material.thinWalled), flags);
  mtFramePixels[mtFrameIndex].barycentricsFace = vec4f(si.barycentrics, f32(dot(si.faceNormal, ray.d) < 0.0), f32(si.materialIndex));
}
`
  };
}
