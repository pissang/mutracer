import type {GuideShaderOptions} from '../pathGuiding/config.js';
import {GUIDE_BINDING} from '../pathGuiding/layout.js';
import {guideQuerySource, guideRouletteSource} from '../pathGuiding/query.wgsl.js';
import {materialCall, materialQuery, type MaterialShaderHooks} from './materialShaderHooks.js';
import {spectralPrefixWgsl, prefixCheckpoint, prefixSave, prefixRestore, prefixRandomBindings, type PrefixBindings} from './chunks/spectralPrefix.wgsl.js';
import {photonQuerySource} from './photonMap.compute.js';
import backgroundWgsl from './chunks/background.wgsl.js';
import {researchTransport} from '../researchTransport.js';
import {causticPartitionWGSL} from './chunks/caustics.wgsl.js';
import { MAX_PATH_EVENTS_WEBGL } from '../pathLimits.js';
import shadowCatcherAccumulationWGSL from './chunks/shadowCatcherAccumulation.wgsl.js';
import reflectanceWGSL from './aovReflectance.wgsl.js';
import {createAovTraceWgsl} from './aovTrace.wgsl.js';
import {createAovTraceDisplayWgsl} from './aovTraceDisplay.wgsl.js';
import {createDepthQueryWgsl} from './depthQuery.wgsl.js';
// Portions adapted from ray-tracing-renderer@0.10.15
// (https://github.com/hoverinc/ray-tracing-renderer).
// Copyright (c) 2019 HOVER, MIT license; see LICENSES/RayTracingRenderer-MIT.txt.

import commonWgsl from './chunks/common.wgsl.js';
import { WGPU_SCENE_FEATURE_BITS } from '../WGPUSceneFeatures.js';
import {ALL_MATERIAL_SHADER_CAPABILITIES, MATERIAL_SHADER_CAPABILITIES} from '../shaderCapabilities.js';
import rayTraceCoreWgsl from './chunks/rayTraceCore.wgsl.js';
import { createMaterialBufferWgsl } from './chunks/materialBuffer.wgsl.js';
import createIntersectionWgsl from './chunks/intersect.wgsl.js';
import randomWgsl, {sobolWgsl} from './chunks/random.wgsl.js';
import randWgsl from './chunks/rand.wgsl.js';
import { createSampleMaterialWgsl } from './chunks/sampleMaterial.wgsl.js';
import {createSampleLightWgsl} from './chunks/sampleLight.wgsl.js';
import { createOpenPbrBsdfWgsl } from './chunks/openPbrBsdf.wgsl.js';
import samplingWgsl, {cameraJitterWgsl, haltonWgsl} from './chunks/sampling.wgsl.js';
import {spectrumWgsl} from '../spectrum.js';
import {createQueryPointsWgsl, pendingSceneQueryRef} from './chunks/queryPoints.wgsl.js';
import {createSampleShadowCatcherWgsl, SHADOW_CATCHER_LIGHT_SAMPLES} from './chunks/sampleShadowCatcher.wgsl.js';
import envMapWgsl from './chunks/envMap.wgsl.js';
import uvProjectionWgsl from './chunks/uvProjection.wgsl.js';
export const WORKGROUP_SIZE = 8;

/** Native input instrumentation; omitted hooks preserve the production source. */
export interface RayTraceInputHooks {
  declarations: string;
  begin: string;
  primarySurface: string;
  unclampedColor: string;
  end: string;
  uniformJitter: boolean;
}

export interface RayTraceShaderOptions {
  guideProbability?: number;
  guideRecording?: boolean;
  guideOptions?: GuideShaderOptions;
  /** Generate Random camera jitter from the GPU sample index. Default false uses the trace uniform. */
  sampleIndexedRandomJitter?: boolean;
  materialHooks?: MaterialShaderHooks;
  /** Internal host budget. Default 20 preserves the native AOT contract. */
  maxPathEvents?: number;
  /** Web TLAS leaf boxes. Default false retains the native layout. */
  perInstanceBounds?: boolean;
  /** Full RGB reservoir targets for spectral paths. Default false. */
  channelIndependentRis?: boolean;
  /** Reuse RGB paths until the first wavelength-dependent IOR. Default false. */
  shareSpectralPrefix?: boolean;
  independentTextures?: boolean;
  /** WebGPU display AOV storage specialization. Default false preserves the native/default shader. */
  displayAovStorage?: boolean;
  centerMaterialAov?: boolean;
  /** Add path-radiance split writes to the beauty invocation. Default false. */
  radianceOutputs?: boolean;
  hasDisplacement: boolean;
  /** Browser camera extension; false preserves the native uniform layout. */
  cameraProjectionInverse?: boolean;
  rasterWindow?: boolean;
  /** Browser analytic lights use a dynamically sized storage buffer. Default false preserves native. */
  analyticLightStorage?: boolean;
  /** Browser light records carry a GPU instance slot. Default false. */
  emissiveInstanceIndices?: boolean;
  compactVertices?: boolean;
  runtimeVertexLayout?: boolean;
  /** Shared resumable query template. Default false. */
  unifiedEditingQueries?: boolean;
  debugGroup?: number;
  /** Invocation block edge; the native host matches dispatch to this value. Default 8. */
  workgroupSize?:number;
  lightTracing?: boolean;
  photonMapping?:boolean;
  photonMaxDepth?:number;
  /** Internal A/B override for directly visible PM receivers. Default true; ignored with light tracing. */
  photonDirectSubset?:boolean;
  /** Include direction frames only when used, preserving the legacy shader arithmetic otherwise. */
  hasAnisotropyDirections?: boolean;
  /** Include independent coat normals only when a material uses that slot. */
  hasCoatNormals?: boolean;
  /** Split glTF BLEND primary hits deterministically instead of stochastically. */
  hasAlpha?: boolean;
  /** Any scene material uses alpha mask or blend. */
  hasSceneAlpha?: boolean;
  /** Bit mask of the BLAS layouts present in the scene (bvh2, bvh4, bvh-gpu, cwbvh). */
  blasLayoutMask?: number;
  /** Defined only when pipeline constants are baked into the source. */
  spectral?: boolean;
  /** Known baked sampling constant; undefined preserves sequential draw order. */
  samplingPattern?: number;
  sceneCapabilities?: number;
  /** Retained environment support must still respect the current illumination state. */
  dynamicEnvironment?: boolean;
  materialCapabilities?: number;
  lightCapabilities?: number;
}

/** Generates the WebGPU megakernel path tracing compute shader. */
export default function rayTraceCompute(options: RayTraceShaderOptions, sceneIntersections = '', pathDiagnostic = false, inputHooks?: RayTraceInputHooks) {
  const indexedJitter = !!options.sampleIndexedRandomJitter && !inputHooks?.uniformJitter;
  const materialHooks = options.materialHooks ?? {};
  const radianceInstrumentation = !!options.radianceOutputs;
  const sharedGraph = materialHooks.graph?.precomputed !== undefined;
  const maxPathEvents = options.maxPathEvents ?? MAX_PATH_EVENTS_WEBGL;
  const research = researchTransport()?.compute(options);
  const enabled = research?.enabled ?? false;
  const partitionDepth = research?.maxDepth ?? 20;
  const debugGroup = research?.debugGroup ?? options.debugGroup ?? -1;
  let {
  compactVertices = false,
  hasDisplacement,workgroupSize=WORKGROUP_SIZE,
  lightTracing = false,photonMapping=false,photonMaxDepth=20,
  hasAnisotropyDirections = false,
  hasCoatNormals = false,
  hasAlpha = true,
  hasSceneAlpha = true,
  blasLayoutMask = 1,
  spectral,
  sceneCapabilities,
  dynamicEnvironment = false,
  radianceOutputs = false,
  materialCapabilities = ALL_MATERIAL_SHADER_CAPABILITIES,
  lightCapabilities
} = options;
  const queryPoints = !!options.unifiedEditingQueries && spectral === false && !hasAlpha && blasLayoutMask === 1 &&
    compactVertices && sharedGraph && !!materialHooks.graph?.opacity && !enabled && !lightTracing && !photonMapping;
  const earlyScattering = queryPoints && (options.samplingPattern === 0 || options.samplingPattern === 1);
  const pendingQuery = pendingSceneQueryRef(earlyScattering);
  const guideEndUnshaded = (path: string, si: string) => options.guideRecording ? /* wgsl */ `
      guideTerminal(select(${path}.ray.o + RAY_MAX_DISTANCE * ${path}.ray.d, ${si}.position, ${si}.hit),
        vec3f(0.0), 1.0);
` : '';
  // A vertex runs its camera query and then each visibility query in one of
  // eight stages (twice the runtime loop guard of four): one NEE ray, or the
  // primary catcher's light samples. A query left pending would drop shading.
  if (queryPoints && 1 + Math.max(1, SHADOW_CATCHER_LIGHT_SAMPLES) > 8) {
    throw new Error('Unified editing queries: catcher light samples exceed the query stages');
  }
  hasAnisotropyDirections ||= hasCoatNormals;
  const deterministicPrimaryAlpha = hasAlpha;
  const rasterWindow = !!(options.rasterWindow || options.cameraProjectionInverse);
  const hasShadowCatcher = sceneCapabilities === undefined || (sceneCapabilities & WGPU_SCENE_FEATURE_BITS.HAS_SHADOW_CATCHER) !== 0;
  // MNEE can refract a wavelength-dependent connection at an ordinary receiver,
  // before the camera path reaches any Cauchy boundary. Preserve its independent
  // wavelength paths until a connection-solver checkpoint is available.
  const sharePrefix = options.shareSpectralPrefix ?? false;
  const surfacePrefix: PrefixBindings = {
    path: ['Path', 'path'], si: ['SurfaceInteraction', '*si'], ma: ['OpenPbrResolvedMaterial', '*ma'],
    aux: ['RayTraceAuxiliary', '*outAux'], depth: ['i32', 'depth'], event: ['i32', 'event'],
    ignored: ['bool', 'sampleIgnored'], opaque: ['bool', 'isNotTransparent'], ...prefixRandomBindings
  };
  const flatPrefix: PrefixBindings = {
    ...surfacePrefix, si: ['SurfaceInteraction', 'si'], ma: ['OpenPbrResolvedMaterial', 'ma'],
    aux: ['RayTraceAuxiliary', 'wavelengthAux']
  };
  // Query loops retain one live vertex in a function array. The uniform index
  // is zero for the guard value of four; its second slot keeps the value
  // addressable across traversal and shading instead of expanding every field
  // into loop-carried PHIs. Direct templates use their original locals.
  const primaryVariablesFor = (interaction = 'si', storage = 'var si: SurfaceInteraction;', materialStorage = 'var ma: OpenPbrResolvedMaterial;') => /* wgsl */ `
  ${storage}
  ${materialStorage}
  ${interaction}.albedoSampled = false;
  ${interaction}.triangleIndex = -1;
  ${interaction}.instanceIndex = -1;
  ${interaction}.mediumType = 0;
  ${interaction}.mediumExtinction = vec3f(0.0);
  ${interaction}.mediumScattering = vec3f(0.0);
  ${interaction}.mediumAnisotropy = 0.0;
  ${interaction}.barycentrics = vec2f(0.0);

`;
  const primaryVariables = primaryVariablesFor();
  const primaryInput = (interaction: string) => !inputHooks?.primarySurface ? '' : interaction === 'si' ? inputHooks.primarySurface : `\n  { var si = ${interaction};\n${inputHooks.primarySurface}\n    ${interaction} = si; }\n`;
  const primaryGuidesFor = (interaction = 'si', material = 'ma', guidePath = 'path', pathStorage = 'var path: Path;') => /* wgsl */ `${primaryInput(interaction)}  if (${hasShadowCatcher ? /* wgsl */ `${interaction}.hit && ${material}.materialType == SHADOW_CATCHER` : /* wgsl */ `false`}) {
    (*outAux).isShadowCatcher = true;
    // The composed denoising input includes this receiver's shadow. Supply
    // neutral reflectance and its shading normal, independent of visibility.
    (*outAux).albedo = vec3f(1.0);
    (*outAux).normal = select(${interaction}.normal, -${interaction}.normal, dot(${interaction}.normal, ray.d) > 0.0);
    ${pathStorage}
    ${guidePath}.ray = ray;
    ${guidePath}.fromEye = true;
    (*outAux).shadowCounts = sampleShadowCatcher(${interaction}, 0, &${guidePath}${queryPoints ? ', queryStage != 0u' : ''});
${queryPoints ? `    if (${pendingQuery}.pending) { continue; }\n` : ''}    // RGB stores primary catcher coverage. The shadow travels in the
    // auxiliary counts, out of reach of color clamping.
    return vec4f(1.0);
  }
  else {
    if (HAS_BEVEL && rtUniform.bevel != 0) {
      if (${material}.bevel > 0.0) {
        ${interaction}.normal = getBevelNormal(${interaction}, ${material}.bevel);
      }
    }

    // Store a clean first-hit fallback. Glass retains this stable guide;
    // other delta paths may replace it at their first non-delta hit.
    if (${interaction}.hit && (${material}.materialType == STANDARD || ${material}.materialType == UNLIT)) {
      (*outAux).albedo = select(${material}.baseColor, vec3f(1.0), ${material}.transmissionWeight > 0.5);
      (*outAux).normal = select(
        ${interaction}.normal,
        -${interaction}.normal,
        dot(${interaction}.normal, ${interaction}.position - cameraUniform.viewInv[3].xyz) > 0.0
      );

      // Do not replace a glass guide with a randomly selected downstream
      // refraction/reflection hit; OIDN auxiliary features must stay clean.
      ${interaction}.albedoSampled = ${material}.transmissionWeight > 0.5;
      resetMetalGuide(outAux);
    }

    (*outAux).isShadowCatcher = false;


  }
`;
  const primaryGuides = primaryGuidesFor();
  const mainSi = queryPoints ? 'querySurfaces[(rtUniform.loopUnrollGuard - 4u) & 1u]' : 'si';
  // Keep instrumentation's scalar local names; ordinary structured queries
  // keep their material/path addressable across traversal and shading.
  const indexedValues = earlyScattering && !inputHooks?.primarySurface;
  const mainMaterial = indexedValues ? 'queryMaterials[(rtUniform.loopUnrollGuard - 4u) & 1u]' : 'ma';
  const mainPath = indexedValues ? 'queryPaths[(rtUniform.loopUnrollGuard - 4u) & 1u]' : 'path';
  const materialDeclaration = indexedValues ? 'var queryMaterials: array<OpenPbrResolvedMaterial, 2>;' : 'var ma: OpenPbrResolvedMaterial;';
  const pathDeclaration = indexedValues ? 'var queryPaths: array<Path, 2>;' : 'var path: Path;';
  const source = /* wgsl */ `

${commonWgsl}

${rayTraceCoreWgsl({ materialHooks, independentTextures: options.independentTextures, compactVertices, runtimeVertexLayout: options.runtimeVertexLayout, cameraProjectionInverse: options.cameraProjectionInverse, rasterWindow, analyticLightStorage: options.analyticLightStorage, hasSceneAlpha, hasAnisotropyDirections, hasCoatNormals, lightCapabilities, caustics: enabled || lightTracing || photonMapping, radianceOutputs: radianceInstrumentation })}

${uvProjectionWgsl}

${createMaterialBufferWgsl({ materialHooks, independentTextures: options.independentTextures, hasSceneAlpha, hasAnisotropyDirections, hasCoatNormals,
  caustics: enabled || lightTracing || photonMapping,
  hasTransmission: (materialCapabilities & MATERIAL_SHADER_CAPABILITIES.transmission) !== 0,
  hasMetalness: (materialCapabilities & MATERIAL_SHADER_CAPABILITIES.metal) !== 0 })}

${createIntersectionWgsl({ materialHooks, compactVertices, perInstanceBounds: options.perInstanceBounds, hasDisplacement, blasLayoutMask, hasAnisotropyDirections, hasCoatNormals, sceneIntersections, queryPoints })}
${randWgsl}
${rasterWindow ? /* wgsl */ `
fn rasterSize(local: vec2f) -> vec2f {
  return select(local, cameraUniform.rasterWindow.zw, cameraUniform.rasterWindow.z > 0.0);
}
fn rasterPixel(local: vec2u) -> vec2u {
  return local + vec2u(cameraUniform.rasterWindow.xy);
}
` + sobolWgsl('u32(rasterSize(rtUniform.outputSize).x)') : randomWgsl}
${envMapWgsl}

${samplingWgsl}${indexedJitter ? haltonWgsl : ''}
${spectrumWgsl}
${createOpenPbrBsdfWgsl(hasAnisotropyDirections, hasCoatNormals, materialHooks, radianceInstrumentation)}
${createSampleLightWgsl(options.emissiveInstanceIndices, !!materialHooks.graph?.emission, materialHooks.graph?.precomputed !== undefined)}${inputHooks?.declarations ?? ''}

// Index of the path vertex currently being shaded.
var<private> bounceIndex: u32 = 0u;

// Number of light candidates resampled for each NEE estimate. Interactive
// preview caps the budget at two.
fn neeCandidateCount() -> u32 {
  return u32(max(rtUniform.directLightCandidates, 1));
}

// Hash-based random number used to select among light candidates. It is
// independent of the path sample stream so the candidate count does not
// change the dimensions consumed by later bounces.
fn lightCandidateRandom(salt: u32) -> f32 {
  // Reservoir replacement needs the full [0, 1) interval: sample1D's EPS
  // remapping makes small positive replacement probabilities unreachable.
  // Preserve the legacy sequential RNG draw in the random sampling mode so
  // subsequent path samples retain their stream; selection uses the hash.
  if (SAMPLING_PATTERN == 2) { _ = rand(); }
  let pixelID = samplingPixel.x + samplingPixel.y * ${rasterWindow ? "u32(rasterSize(rtUniform.outputSize).x)" : "u32(rtUniform.outputSize.x)"};
  let key = sampleSeed(sampleSeed(pixelID, pixelSampleIndex), rtUniform.sequenceSeed);
  let dimension = sampleSeed(samplingBounce, salt) ^ 0xa511e9b3u;
  return f32(sampleHash(key ^ dimension) >> 8u) * (1.0 / 16777216.0);
}

// MIS weight of a light-sampled contribution. With several resampled
// candidates the NEE technique is drawn neeCandidateCount() times.
fn neeMISWeight(lightPdf: f32, scatteringPdf: f32) -> f32 {
  let candidateCount = neeCandidateCount();
  if (candidateCount <= 1u) {
    return sampling_power_heuristic(lightPdf, scatteringPdf);
  }
  let weightedLightPdf = f32(candidateCount) * lightPdf;
  return weightedLightPdf /
    max(weightedLightPdf + scatteringPdf, 1e-20);
}

// MIS weight of a BSDF-sampled ray that hits a light.
fn bsdfMISWeight(scatteringPdf: f32, lightPdf: f32) -> f32 {
  let candidateCount = neeCandidateCount();
  if (candidateCount <= 1u) {
    return sampling_power_heuristic(scatteringPdf, lightPdf);
  }
  let weightedLightPdf = f32(candidateCount) * lightPdf;
  return scatteringPdf /
    max(scatteringPdf + weightedLightPdf, 1e-20);
}

${enabled || lightTracing || photonMapping ? causticPartitionWGSL(enabled, lightTracing,photonMapping,partitionDepth,debugGroup>=30,photonMaxDepth) : ''}${research?.declarations ?? ''}${photonMapping?`const CAUSTIC_LIGHT_TRACING=${lightTracing};
const CAUSTIC_MNEE=${enabled};
const CAUSTIC_MNEE_MAX_DEPTH=${partitionDepth}u;
const CAUSTIC_PHOTON_MAX_DEPTH=${photonMaxDepth}u;
`+photonQuerySource(debugGroup, !lightTracing && (options.photonDirectSubset ?? true)):''}${options.guideProbability === undefined ? '' : guideQuerySource(3, GUIDE_BINDING, options.guideRecording ? maxPathEvents : undefined, options.guideOptions?.volume, options.guideOptions, deterministicPrimaryAlpha)}${options.guideOptions?.guidedRR ? guideRouletteSource : ''}${createSampleMaterialWgsl(hasAnisotropyDirections, hasCoatNormals, enabled || lightTracing || photonMapping, research?.contribution,photonMapping,options.channelIndependentRis,materialHooks.graph?.precomputed !== undefined, queryPoints, earlyScattering, radianceOutputs, options.guideProbability, options.guideRecording, options.guideOptions)}
${createSampleShadowCatcherWgsl(queryPoints, earlyScattering)}
${queryPoints ? createQueryPointsWgsl(earlyScattering, radianceInstrumentation, options.guideRecording) + '\n' : ''}
// Output
@group(3) @binding(0) var<storage, read_write> outColor: array<vec4f>;
@group(3) @binding(1) var<storage, read_write> outNormal: array<vec4f>;
@group(3) @binding(2) var<storage, read_write> outAlbedo: array<vec4f>;
${radianceOutputs ? '@group(3) @binding(14) var<storage, read_write> outRadiance: array<vec4f>;\n' : ''}
${shadowCatcherAccumulationWGSL}
@group(3) @binding(3) var<storage, read_write> outShadowCatcher: array<ShadowCatcherAccumulation>;


fn accumulateNormalOrVariance(
  pixelIndex: u32,
  radiance: vec3f,
  normal: vec3f
) {
  if (rtUniform.varianceMoments != 0) {
    let value = dot(radiance, luminance);
    outNormal[pixelIndex] += vec4f(value * value, 0.0, 0.0, 1.0);
  }
  else {
    outNormal[pixelIndex] += vec4f(normal, 1.0);
  }
}

// Moments of the per-sample value the built-in denoiser compares, used to
// estimate the variance of each pixel's mean.
fn accumulateDenoiseMoments(pixelIndex: u32, value: f32) {
  outShadowCatcher[pixelIndex].moments += vec4f(value, value * value, 0.0, 0.0);
}


struct RayTraceAuxiliary {
  // Denoising guides and auxiliary pixel classification.
  albedo: vec3f,
  isShadowCatcher: bool,
  normal: vec3f,
  isBlank: bool,
  // Shadow-catcher hits: occluded and total light sample counts.
  shadowCounts: vec2f,
${radianceInstrumentation ? `  // First-surface reflected radiance from the beauty invocation.
  specularRadiance: vec3f,
` : ''}  // Guide search through near-specular metals (docs/technical/metal-denoising-guides.md):
  // F0 tint of the metals passed so far, the share still owed to the next
  // guide-setting hit, the guides already blended in, and the first blending
  // metal's own normal as a fallback.
  guideTint: vec3f,
  guideRemain: f32,
  guideBlendAlbedo: vec3f,
  guideBlendNormal: vec3f,
  guideOwnNormal: vec3f,
}

fn resetMetalGuide(aux: ptr<function, RayTraceAuxiliary>) {
  (*aux).guideTint = vec3f(1.0);
  (*aux).guideRemain = 1.0;
  (*aux).guideBlendAlbedo = vec3f(0.0);
  (*aux).guideBlendNormal = vec3f(0.0);
  (*aux).guideOwnNormal = vec3f(0.0);
}

// Share of a metal's guide taken from the surface it reflects. The OIDN rule
// is 1 for near-mirrors and fades to the metal's own guide between roughness
// 0.08 and 0.20; the original rule passes through only mirrors up to 0.02.
fn metalGuideWeight(roughness: f32, metalness: f32) -> f32 {
  if (!(metalness > 0.98)) { return 0.0; }
  if (rtUniform.reflectedMetalGuides == 0u) { return select(0.0, 1.0, roughness <= 0.02); }
  return 1.0 - smoothstep(0.08, 0.20, roughness);
}

${backgroundWgsl}fn sampleSpectralSceneBackground(ray: Ray, channel: i32) -> vec4f {
  let bg = sampleSceneBackground(ray);
  if (SPECTRAL) {
    return vec4f(sampling_spectral_rgb_filter(bg.rgb, channel), bg.a);
  }
  return bg;
}

// Split shading from hit completion so primary and secondary rays can share
// one traversal/material-load call site in the common RGB integrator.
fn shadeVertex(uv: vec2f, path: ptr<function, Path>, depth: ptr<function, i32>, si: ptr<function, SurfaceInteraction>, ma: ptr<function, OpenPbrResolvedMaterial>, outAux: ptr<function, RayTraceAuxiliary>, sampleIgnoredOut: ptr<function, bool>${queryPoints ? ', resume: bool' : ''}) {
${queryPoints ? `  let matType = (*ma).materialType;
  var shadeMaterial = false; if (!resume) {\n` : ''}  *sampleIgnoredOut = false;
  samplingBounce = u32(max(*depth, 0));
${queryPoints ? '' : '  let matType = (*ma).materialType;'}
  let isShadowCatcher = ${hasShadowCatcher ? /* wgsl */ `matType == SHADOW_CATCHER` : /* wgsl */ `false`};
  if (isShadowCatcher) {
    if ((*path).fromEye) {
      (*si).hit = false;
    }
    else {
      // The catcher only contributes to the separate shadow mask. Secondary
      // rays must see the environment behind it instead of its default white
      // material, otherwise it appears in reflections.
      if (USE_ENVMAP) {
        if ((*path).isNextRefraction) {
          // A camera-visible transmitted ray can hit the invisible catcher
          // before the grounded skybox. Preserve the displayed projection.
          let bg = sampleSpectralSceneBackground(
            (*path).ray,
            (*si).spectralChannel
          );
          let backgroundMisWeight = select(bsdfMISWeight((*path).scatteringPdf,
            envMapPdf(environmentUv((*path).ray.d)) * rtUniform.envLightPmf),
            1.0, (*path).scatteringIsDelta);
${options.guideRecording ? '          guideTerminal((*path).ray.o + RAY_MAX_DISTANCE * (*path).ray.d, bg.rgb * bg.a, backgroundMisWeight);\n' : ''}          (*path).li += backgroundMisWeight * (*path).beta * bg.rgb * bg.a;
          (*path).alpha = max((*path).alpha, bg.a);
        }
        else {
          let envUv = environmentUv((*path).ray.d);
          var emission = textureLinear(envMap, envUv).rgb;
          if (SPECTRAL) {
            emission = sampling_spectral_rgb_filter(emission, (*si).spectralChannel);
          }
${options.guideRecording ? '          guideTerminal((*path).ray.o + RAY_MAX_DISTANCE * (*path).ray.d, emission, bsdfMISWeight((*path).scatteringPdf, envMapPdf(envUv)));\n' : ''}          (*path).li += (*path).beta * emission *
            bsdfMISWeight((*path).scatteringPdf, envMapPdf(envUv));
        }
      }
      else {
        let bg = sampleSpectralSceneBackground(
          (*path).ray,
          (*si).spectralChannel
        );
${options.guideRecording ? '        guideTerminal((*path).ray.o + RAY_MAX_DISTANCE * (*path).ray.d, bg.rgb * bg.a, 1.0);\n' : ''}        (*path).li += (*path).beta * bg.rgb * bg.a;
      }
      (*path).abort = true;
      return;
    }
  }
  if (!(*si).hit) {
    // The spectral integrator traces red, green, and blue paths separately.
    // Split background radiance by wavelength as well so the three paths
    // reconstruct the skybox instead of adding three full RGB copies.
    let bg = sampleSpectralSceneBackground(
      (*path).ray,
      (*si).spectralChannel
    );
    if ((*path).fromEye) {
      // Sample from background if first ray not hit anything.
      (*path).li = (*path).beta * bg.rgb * bg.a;
      (*path).alpha = bg.a;
      // Only treat as blank pixels when the background is transparent
      (*outAux).isBlank = bg.a < 0.001 ||
        (USE_BACKGROUND && !USE_BACKGROUND_MAP);
    }
    else {
      let cam = initCameraRay(uv);
      let towardsCam = dot(cam.d, (*path).ray.d) > 0.0;
      if (rtUniform.transmissiveOutputAlphaMin < 1.0) {
        if (towardsCam) {
          (*path).alpha = max((*path).alpha, bg.a);
        } else {
          (*path).alpha = 1.0;
        }
      }
      if (!USE_ENVMAP) {
        // A display background is not an illumination environment, but a
        // visible secondary ray (e.g. through glass) still resolves it.
        if (towardsCam) {
          // This is a terminal BSDF-hit contribution, not a replacement for
          // NEE accumulated at earlier vertices on the same path.
${options.guideRecording ? '          guideTerminal((*path).ray.o + RAY_MAX_DISTANCE * (*path).ray.d, bg.rgb, bsdfMISWeight((*path).scatteringPdf, 1.0));\n' : ''}          (*path).li += (*path).beta *
            bsdfMISWeight((*path).scatteringPdf, 1.0) * bg.rgb;
        }${options.guideRecording ? ` else {
          guideTerminal((*path).ray.o + RAY_MAX_DISTANCE * (*path).ray.d, vec3f(0.0), 1.0);
        }` : ''}
      }
    }
    (*path).abort = true;
    return;
  }


  if ((matType == STANDARD || matType == UNLIT)) {
    let alpha = clamp((*ma).alpha, 0.0, 1.0);
    
    if (alpha < 1.0) {
      // Alpha is stochastic coverage. Keep accepted surface radiance at full
      // weight instead of multiplying it by alpha a second time.
      if (alpha <= 0.0 || hashedSample(3u) >= alpha) {
        (*sampleIgnoredOut) = true;
      }
    }
    if (!(*sampleIgnoredOut) && rtUniform.transmissiveOutputAlphaMin < 1.0) {
      // A selected stochastic coverage sample is fully covered. Ignored
      // samples leave output alpha untouched and continue to the back layer.
      let outputAlpha = max(1.0 - (*ma).transmissionWeight, 1.0 - pow(1.0 - rtUniform.transmissiveOutputAlphaMin, f32(*depth)));
      (*path).alpha = max(outputAlpha, (*path).alpha);
    }
    if (!(*sampleIgnoredOut)) {
${options.guideOptions?.guidedRR ? '      guideAdjoint = 0.0;\n' : ''}      bounceIndex = u32(max(*depth, 0));
${queryPoints ? '      shadeMaterial = true;' : '      SampleMaterial(si, ma, path);'}
    }
    else {
      // Alpha-null traversal does not consume the receiver event. The first
      // accepted surface behind it is still the receiver for NEE/AOVs.
      (*path).ray.o = transmissionRayOrigin((*si).position, (*path).ray.d, (*path).ray.o);
    }
  }

${queryPoints ? /* wgsl */ `  }
  if (resume || shadeMaterial) {
    SampleMaterial(si, ma, path, resume);
    if (${pendingQuery}.pending) { return; }
  }
` : ''}  if (!(*si).albedoSampled && !(*sampleIgnoredOut)) {
    // Select denoising guides.
    if ((matType == STANDARD || matType == UNLIT)) {
      if (!((*ma).transmissionWeight > 0.5)) {
        let ownNormal = select(
          (*si).normal,
          -(*si).normal,
          dot(
            (*si).normal,
            (*si).position - cameraUniform.viewInv[3].xyz
          ) > 0.0
        );
        let w = metalGuideWeight((*ma).specularRoughness, (*ma).baseMetalness);
        if ((w <= 0.0) & ((*outAux).guideRemain >= 1.0)) {
          (*outAux).albedo = (*outAux).guideTint * (*ma).baseColor;
          (*outAux).normal = ownNormal;
          (*si).albedoSampled = true;
        } else {
          if (w < 1.0) {
            if ((*outAux).guideRemain >= 1.0) { (*outAux).guideOwnNormal = ownNormal; }
            let share = (*outAux).guideRemain * (1.0 - w);
            (*outAux).guideBlendAlbedo += share * (*outAux).guideTint * (*ma).baseColor;
            (*outAux).guideBlendNormal += share * ownNormal;
            (*outAux).guideRemain *= w;
          }
          if (w > 0.0) {
            // The OIDN rule sees the reflected guide through this metal's F0.
            if (rtUniform.reflectedMetalGuides != 0u) {
              (*outAux).guideTint *= (*ma).specularWeight * (*ma).baseWeight * (*ma).baseColor;
            }
          } else {
            let n = (*outAux).guideBlendNormal;
            (*outAux).albedo = (*outAux).guideBlendAlbedo;
            (*outAux).normal = select((*outAux).guideOwnNormal, normalize(n), dot(n, n) > 1e-8);
            (*si).albedoSampled = true;
          }
        }
      }
      // TODO pick albedo and normal on the surface if ray is too deep and can't hit any rough or opaque surfaces.
      if (*depth > 4) {
        (*si).albedoSampled = true;
      }
    }
  }

  // Russian roulette with throughput compensation.
  if (USE_RR) {
    if (*depth >= select(2, RR_MAX, (*path).scatteringMediumEntered) && !(*sampleIgnoredOut)) {
      let rouletteBeta = (*path).beta;
      // Max-component survival (pbrt-v4) avoids over-amplifying saturated paths.
      let maxComponent = max(max(rouletteBeta.x, rouletteBeta.y), rouletteBeta.z);
${options.guideOptions?.guidedRR ? /* wgsl */ `      let survival = guideRouletteSurvival(rouletteBeta, clamp(maxComponent, 0.0, 1.0));
` : '      let q: f32 = max(0.0, 1.0 - maxComponent);\n'}${options.guideRecording ?
        `      if (!(*path).abort && !(*path).fromEye) { guideRoulette(${options.guideOptions?.guidedRR ? 'survival' : '1.0 - q'}); }\n` : ''}      if (${options.guideOptions?.guidedRR ?
        '1.0 - sample1D(bounceDim(RUSSIAN_ROULETTE)) > survival' : 'sample1D(bounceDim(RUSSIAN_ROULETTE)) < q'}) {
        // TODO we force use alpha 1.0 here.
        // To avoid the glass pixels is transparent even if it's on an opaque object.
        (*path).alpha = 1.0;
        (*path).abort = true;
      }
      else {
        (*path).beta /= ${options.guideOptions?.guidedRR ? 'survival' : '1.0 - q'};
      }
    }
  }
  if ((*path).abort) {
    return;
  }


}

fn completeVertex(path: ptr<function, Path>, depth: ptr<function, i32>, si: ptr<function, SurfaceInteraction>, ma: ptr<function, OpenPbrResolvedMaterial>, sampleIgnored: bool) {
  if (SPECTRAL) {
    // Is glass
    if ((*ma).transmissionWeight > 0.001) {
      (*ma).specularIor = sampling_cauchy_ior(
        (*si).wavelength,
        (*ma).specularIor,
        (*ma).transmissionDispersionScale,
        (*ma).dispersionAbbeNumber
      );
    }
  }

  if (sampleIgnored) {
    return;
  }

  // Use light if hit the light
  var lightSample: LightSampleRec;
  let isAlphaOccluded = hashedSample(3u) < (*ma).alpha;
  for (var i = 0; i < rtUniform.lightsCount; i++) {
    // Fetch light Data
    let light: Light = analyticLights[i];
    let d = intersectLight((*path).ray, light, &lightSample);
    lightSample.pdf *= light.selectionPmf;
    let occluded = (*si).hit && d > distance((*si).position, (*path).ray.o);
    if (d != INF && !(occluded && isAlphaOccluded)) {
      let misWeight = bsdfMISWeight((*path).scatteringPdf, lightSample.pdf);
      if (SPECTRAL) {
        lightSample.emission = sampling_spectral_rgb_filter(lightSample.emission, (*si).spectralChannel);
      }
      ${enabled || lightTracing || photonMapping ? 'if (!causticHitOwned(*path, true, true)) { causticHotRecord(*path,misWeight*lightSample.emission,2u); ' : ''}(*path).li += misWeight * (*path).beta * lightSample.emission;${enabled || lightTracing || photonMapping ? ' }' : ''}
${options.guideRecording ? '      guideTerminal((*path).ray.o + d * (*path).ray.d, lightSample.emission, misWeight);\n' : ''}      (*path).alpha = 1.0;
      (*path).abort = true;
    }
  }

  if (USE_ENVMAP) {
    if (!((*si).hit && isAlphaOccluded)) {${lightTracing||photonMapping ? /* wgsl */ `
      if(causticHitOwned(*path,false,true)){(*path).abort=true;return;}` : ''}
      if ((*path).isNextRefraction) {
        // Camera-visible transmission follows the displayed background,
        // including grounded projection. Other rays use the raw environment
        // map as the physically sampled lighting source.
        let bg = sampleSpectralSceneBackground(
          (*path).ray,
          (*si).spectralChannel
        );
        let backgroundMisWeight = select(bsdfMISWeight((*path).scatteringPdf,
            envMapPdf(environmentUv((*path).ray.d)) * rtUniform.envLightPmf),
            1.0, (*path).scatteringIsDelta);
${options.guideRecording ? '          guideTerminal((*path).ray.o + RAY_MAX_DISTANCE * (*path).ray.d, bg.rgb * bg.a, backgroundMisWeight);\n' : ''}          (*path).li += backgroundMisWeight * (*path).beta * bg.rgb * bg.a;
        (*path).alpha = max((*path).alpha, bg.a);
        (*path).abort = true;
        return;
      }
      let _uv = environmentUv((*path).ray.d);
      var emission = textureLinear(envMap, _uv).rgb;
      let misWeight = bsdfMISWeight(
        (*path).scatteringPdf,
        envMapPdf(_uv) * rtUniform.envLightPmf
      );
      if (SPECTRAL) {
        emission = sampling_spectral_rgb_filter(emission, (*si).spectralChannel);
      }
      // TODO force the min alpha to be 1 when showing envmap as background
      if (!USE_BACKGROUND) {
        (*path).alpha = 1.0;
      }
${options.guideRecording ? '      guideTerminal((*path).ray.o + RAY_MAX_DISTANCE * (*path).ray.d, emission, misWeight);\n' : ''}      (*path).li += (*path).beta * emission * misWeight;
      (*path).abort = true;
    }
  }

  *depth = *depth + 1;
}

${options.cameraProjectionInverse ? /* wgsl */ `
fn initCameraRay(coord: vec2f) -> Ray {
  // Unproject before applying world translation. A tiny near plane makes the
  // combined world inverse lose ray-direction precision through cancellation.
  let origin = cameraUniform.projectionInv * vec4f(coord * 2.0 - 1.0, -1.0, 1.0);
  let center = cameraUniform.projectionInv * vec4f(coord * 2.0 - 1.0, 1.0, 1.0);
  let direction = center.xyz * origin.w - origin.xyz * center.w;
  var cam: Ray;
  initRay(&cam, (cameraUniform.viewInv * vec4f(origin.xyz / origin.w, 1.0)).xyz,
    normalize((cameraUniform.viewInv * vec4f(direction, 0.0)).xyz));
  return cam;
}
` : /* wgsl */ `fn initCameraRay(coord: vec2f) -> Ray {
  let origin = cameraUniform.viewProjectionInv * vec4f(coord * 2.0 - 1.0, -1.0, 1.0);
  let center = cameraUniform.viewProjectionInv * vec4f(coord * 2.0 - 1.0, 1.0, 1.0);
  var cam: Ray;
  initRay(&cam, origin.xyz / origin.w, normalize(center.xyz * origin.w - origin.xyz * center.w));

  return cam;
}`}


fn bevelCubicSample(radius: f32, xi: f32) -> vec2f {
  var x = 0.25;
  for (var iteration = 0; iteration < 10; iteration++) {
    let x2 = x * x;
    let x3 = x2 * x;
    let oneMinusX = 1.0 - x;
    let value = 10.0 * x2 - 20.0 * x3 + 15.0 * x2 * x2 -
      4.0 * x2 * x3 - xi;
    let derivative = 20.0 * x * oneMinusX * oneMinusX * oneMinusX;
    if (abs(value) < 1e-6 || derivative == 0.0) { break; }
    x = clamp(x - value / derivative, 0.0, 1.0);
  }
  let diskRadius = x * radius;
  return vec2f(diskRadius, sqrt(max(radius * radius - diskRadius * diskRadius, 0.0)));
}

fn bevelCubicPdf(radius: f32, distanceToSource: f32) -> f32 {
  if (distanceToSource >= radius) { return 0.0; }
  let falloff = radius - distanceToSource;
  return falloff * falloff * falloff;
}

// Shader bevel. Usage: docs/materials.md (Renderer extensions)
fn getBevelNormal(source: SurfaceInteraction, radius: f32) -> vec3f {
  var geometricNormal = source.faceNormal;
  if (dot(geometricNormal, source.vertexNormal) < 0.0) {
    geometricNormal = -geometricNormal;
  }
  var tangent: vec3f;
  var bitangent: vec3f;
  sampling_orthonormal_basis(geometricNormal, &tangent, &bitangent);
  var normalSum = vec3f(0.0);

  for (var sampleIndex = 0; sampleIndex < BEVEL_SAMPLES; sampleIndex++) {
    let bevelRnd = sample2D(CAMERA_BEVEL_BASE + u32(sampleIndex));
    var axisSample = bevelRnd.x;
    let radialSample = bevelRnd.y;
    var diskNormal = geometricNormal;
    var diskTangent = tangent;
    var diskBitangent = bitangent;
    var pickPdfNormal = 0.5;
    var pickPdfTangent = 0.25;
    var pickPdfBitangent = 0.25;
    if (axisSample < 0.5) {
      axisSample *= 2.0;
    }
    else if (axisSample < 0.75) {
      let swapAxis = diskNormal;
      diskNormal = diskTangent;
      diskTangent = swapAxis;
      pickPdfNormal = 0.25;
      pickPdfTangent = 0.5;
      axisSample = (axisSample - 0.5) * 4.0;
    }
    else {
      let swapAxis = diskNormal;
      diskNormal = diskBitangent;
      diskBitangent = swapAxis;
      pickPdfNormal = 0.25;
      pickPdfBitangent = 0.5;
      axisSample = (axisSample - 0.75) * 4.0;
    }

    let diskSample = bevelCubicSample(radius, radialSample);
    let phi = TWOPI * axisSample;
    let diskOffset = diskSample.x *
      (cos(phi) * diskTangent + sin(phi) * diskBitangent);
    var ray: Ray;
    initRay(
      &ray,
      source.position + diskNormal * diskSample.y + diskOffset,
      -diskNormal
    );
    var hit: SurfaceInteraction;
    intersectSceneBevel(
      ray,
      &hit,
      source.instanceIndex,
      max(2.0 * diskSample.y, EPS)
    );
    if (!hit.hit) { continue; }

    let pdfNormal = pickPdfNormal * abs(dot(diskNormal, hit.faceNormal));
    let pdfTangent = pickPdfTangent * abs(dot(diskTangent, hit.faceNormal));
    let pdfBitangent = pickPdfBitangent * abs(dot(diskBitangent, hit.faceNormal));
    var weight = pdfNormal / max(
      pdfNormal * pdfNormal + pdfTangent * pdfTangent +
        pdfBitangent * pdfBitangent,
      1e-8
    );
    weight *= bevelCubicPdf(radius, distance(hit.position, source.position)) /
      max(bevelCubicPdf(radius, diskSample.x), 1e-8);
    normalSum += weight * hit.vertexNormal;
  }

  if (dot(normalSum, normalSum) <= 1e-12) { return source.normal; }
  let bevelVertexNormal = normalize(normalSum);
  let result = source.normal + bevelVertexNormal - source.vertexNormal;
  if (dot(result, result) > 1e-12) { return normalize(result); }
  return source.normal;
}

${sharePrefix ? spectralPrefixWgsl(!enabled, radianceInstrumentation) + prefixCheckpoint('spSurface', surfacePrefix) + prefixCheckpoint('spFlat', flatPrefix) : ''}${radianceInstrumentation ? `fn finalizeRadianceSplit(path: ptr<function, Path>, outAux: ptr<function, RayTraceAuxiliary>) {
  (*outAux).specularRadiance = primarySpecularDirect +
    ((*path).li - primaryContinuationStart) * primarySpecularFraction;
}

` : ''}fn integrateOnePathSample(uv: vec2f, si: ptr<function, SurfaceInteraction>, ray: Ray, ma: ptr<function, OpenPbrResolvedMaterial>, outAux: ptr<function, RayTraceAuxiliary>, initialQuery: bool) -> vec4f {
  var path: Path;
  path.ray = ray;
  path.li = vec3f(0.0);
  path.alpha = select(1.0, 0.0, rtUniform.transmissiveOutputAlphaMin < 1.0);
  path.beta = vec3f(1.0);
  path.fromEye = true;
  path.scatteringPdf = 0.0;
  path.scatteringIsDelta = false;
  path.isNextRefraction = false;
  path.abort = false;
${radianceInstrumentation ? '  resetRadianceSplit();\n' : ''}
  let bounceLimit = max(rtUniform.bounces, 0);
  let eventLimit = min(bounceLimit * 3, ${maxPathEvents});
  var depth = 0;
  var sampleIgnored = false;
  var isNotTransparent = false;
${sharePrefix ? /* wgsl */ `  let spSlot = spCall; spCall++;
  if (spActive && spChannel > 1 && spCompleted[spSlot].ready) { return spReplay(spSlot, outAux); }
  var spEvent = 0; var spResume = false;
  if (spActive && spChannel > 1 && spForkCall == spSlot) {
    var event = 0;
    ${prefixRestore('spSurface', surfacePrefix)}
    spEvent = event; spResume = true; spFork(&path, si);
  } else if (spEnabled) { (*si).spectralChannel = select(spChannel, 0, spActive); (*si).wavelength = spWavelength; }
` : ''}  // Back branches and subsequent bounces share one query/material call site.
  // Keep wavelength/branch loops separate so GPU lanes reconverge between
  // paths. Include the final query, which the legacy bounce completed before
  // testing its event budget. Even a zero-bounce back branch resolves guides.
  for (var event = ${sharePrefix ? 'spEvent' : '0'}; event <= eventLimit; event++) {
    ${sharedGraph ? materialQuery(sharePrefix ? '!spResume && ((event != 0) | initialQuery)' : '(event != 0) | initialQuery', 'intersectScene(path.ray, si, depth, event != 0, path.isNextRefraction, false);', 'ma', '(*si)', 'select(u32(depth), u32(depth + 1), (event != 0) & !sampleIgnored)', materialHooks, '(*si).hit & (event < eventLimit)') : `if (${sharePrefix ? '!spResume && ((event != 0) | initialQuery)' : '(event != 0) | initialQuery'}) {
      intersectScene(path.ray, si, depth, event != 0, path.isNextRefraction, false);
      ${materialCall('ma', '(*si)', materialHooks)}
    }`}
    if (event == 0) {
      if (initialQuery & (*si).hit & ((*ma).materialType == STANDARD)) {
        (*outAux).albedo = select((*ma).baseColor, vec3f(1.0), (*ma).transmissionWeight > 0.5);
        (*outAux).normal = select((*si).normal, -(*si).normal,
          dot((*si).normal, (*si).position - cameraUniform.viewInv[3].xyz) > 0.0);
        (*si).albedoSampled = (*ma).transmissionWeight > 0.5;
        resetMetalGuide(outAux);
      }
      isNotTransparent = ((*ma).transmissionWeight < 0.001) & ((*ma).subsurfaceWeight < 0.001) & ((*ma).alpha > 0.99);
    } else {${sharePrefix ? /* wgsl */ `
      if (spActive && (*ma).transmissionWeight > 0.001 && spDisperses(*ma)) {
        ${prefixSave('spSurface', surfacePrefix)}
        spForkCall = spSlot; spFork(&path, si);
      }` : ''}
      completeVertex(&path, &depth, si, ma, sampleIgnored);
    }
${sharePrefix ? '    spResume = false;\n' : ''}    if (isNotTransparent & (event > bounceLimit)) { path.abort = true; }
    if (path.abort | (event >= eventLimit)) {${guideEndUnshaded('path', '(*si)')} break; }
    shadeVertex(uv, &path, &depth, si, ma, outAux, &sampleIgnored${queryPoints ? ', false' : ''});
    if (path.abort) { break; }
  }

${options.guideRecording ? '  guideFinishPath();\n' : ''}${radianceInstrumentation ? '  finalizeRadianceSplit(&path, outAux);\n' : ''}  return ${sharePrefix ? 'spFinish(spSlot, vec4f(path.li, path.alpha), *outAux)' : 'vec4f(path.li, path.alpha)'};
}

fn integrateOnePath(uv: vec2f, si: ptr<function, SurfaceInteraction>, ray: Ray, ma: ptr<function, OpenPbrResolvedMaterial>, outAux: ptr<function, RayTraceAuxiliary>) -> vec4f {
  ${deterministicPrimaryAlpha ? /* wgsl */ `let coverage = clamp((*ma).alpha, 0.0, 1.0);
  // glTF BLEND is source-over opacity, not a physical glass boundary. Split
  // the primary ray so reflected radiance is attenuated by alpha every sample
  // while the complementary branch continues straight to the scene behind it.
  // Secondary alpha hits remain stochastic to avoid exponential path growth.
  let split = (*si).hit & (((*ma).materialType == STANDARD) | ((*ma).materialType == UNLIT)) & (coverage < 1.0);
  var branchRay = ray;
  var branchSi = *si;
  var branchMa = *ma;
  var branchAux = *outAux;
  if (split) {
    branchRay.o = transmissionRayOrigin((*si).position, ray.d, ray.o);
    branchSi.albedoSampled = false;
  }
  var back: vec4f;
  var backAux: RayTraceAuxiliary;
  // One path graph for opaque, back and front branches. The guard is fixed at
  // four; a dynamic bound keeps DXC from cloning that graph for each branch.
  let branchCount = select(1u, rtUniform.loopUnrollGuard >> 1u, split & (coverage > 0.0));
  for (var branch = 0u; branch < branchCount; branch++) {
    let result = integrateOnePathSample(uv, &branchSi, branchRay, &branchMa, &branchAux, split & (branch == 0u));
    if (!split | (coverage <= 0.0)) { *outAux = branchAux; return result; }
    if (branch == 0u) {
      back = result; backAux = branchAux;
      branchSi = *si; branchMa = *ma; branchMa.alpha = 1.0;
      branchRay = ray; branchAux = *outAux;
    } else {
      (*outAux).albedo = mix(backAux.albedo, branchAux.albedo, coverage);
      let blendedNormal = mix(backAux.normal, branchAux.normal, coverage);
      (*outAux).normal = select(vec3f(0.0), normalize(blendedNormal), dot(blendedNormal, blendedNormal) > 1e-12);
      (*outAux).isBlank = backAux.isBlank & branchAux.isBlank;
      (*outAux).isShadowCatcher = backAux.isShadowCatcher & branchAux.isShadowCatcher;
      (*outAux).shadowCounts = mix(backAux.shadowCounts, branchAux.shadowCounts, coverage);
${radianceInstrumentation ? `      (*outAux).specularRadiance = mix(backAux.specularRadiance, branchAux.specularRadiance, coverage);
` : ''}      return mix(back, result, coverage);
    }
  }
  return vec4f(0.0);` : /* wgsl */ `return integrateOnePathSample(uv, si, ray, ma, outAux, false);`}
}

// Path tracing integrator as described in
// http://www.pbr-book.org/3ed-2018/Light_Transport_I_Surface_Reflection/Path_Tracing.html#
${spectral === false && deterministicPrimaryAlpha ? /* wgsl */ `fn integrator(uv: vec2f, ray: Ray, outAux: ptr<function, RayTraceAuxiliary>) -> vec4f {
${primaryVariables}
  var primarySi: SurfaceInteraction;
  var primaryMa: OpenPbrResolvedMaterial;
  var primaryAux: RayTraceAuxiliary;
  var primaryReady = false;
  var query = true;
  var split = false;
  var coverage = 1.0;
  var front = false;
  var back: vec4f;
  var backAux: RayTraceAuxiliary;
  var path: Path; path.ray = ray;
  path.alpha = select(1.0, 0.0, rtUniform.transmissiveOutputAlphaMin < 1.0);
  path.beta = vec3f(1.0); path.fromEye = true;
${radianceInstrumentation ? '  resetRadianceSplit();\n' : ''}  let bounceLimit = max(rtUniform.bounces, 0);
  let eventLimit = min(bounceLimit * 3, ${maxPathEvents});
  var event = 0; var depth = 0; var sampleIgnored = false;
  var isNotTransparent = false;
  // Share one query/material graph across the primary, back and front paths.
  // Complete the back path before the front path to preserve random streams.
  for (var step = 0; step < (${maxPathEvents} + 1) * 2 + 2; step++) {
    ${sharedGraph ? materialQuery('query', 'intersectScene(path.ray, &si, depth, event != 0, path.isNextRefraction, !primaryReady);', '&ma', 'si', 'select(u32(depth), u32(depth + 1), (event != 0) & !sampleIgnored)', materialHooks, 'si.hit & (event < eventLimit)') : `if (query) {
      intersectScene(path.ray, &si, depth, event != 0, path.isNextRefraction, !primaryReady);
      ${materialCall('&ma', 'si', materialHooks)}
    }`}
    query = true;
    if (!primaryReady) {
${primaryGuides}
      primarySi = si; primaryMa = ma; primaryAux = *outAux;
      primaryReady = true;
      coverage = clamp(ma.alpha, 0.0, 1.0);
      split = si.hit & ((ma.materialType == STANDARD) | (ma.materialType == UNLIT)) & (coverage < 1.0);
      if (split) {
        path.ray.o = transmissionRayOrigin(si.position, ray.d, ray.o);
        si.albedoSampled = false;
        continue;
      }
    } else if ((event == 0) & !front & split) {
      if (si.hit & (ma.materialType == STANDARD)) {
        (*outAux).albedo = select(ma.baseColor, vec3f(1.0), ma.transmissionWeight > 0.5);
        (*outAux).normal = select(si.normal, -si.normal,
          dot(si.normal, si.position - cameraUniform.viewInv[3].xyz) > 0.0);
        si.albedoSampled = ma.transmissionWeight > 0.5;
        resetMetalGuide(outAux);
      }
    }
    if (event == 0) {
      isNotTransparent = (ma.transmissionWeight < 0.001) & (ma.subsurfaceWeight < 0.001) & (ma.alpha > 0.99);
    } else {
      completeVertex(&path, &depth, &si, &ma, sampleIgnored);
    }
    if (isNotTransparent & (event > bounceLimit)) { path.abort = true; }
    if (!path.abort & (event < eventLimit)) {
      shadeVertex(uv, &path, &depth, &si, &ma, outAux, &sampleIgnored${queryPoints ? ', false' : ''});
    }${options.guideRecording ? ` else {${guideEndUnshaded('path', 'si')}    }` : ''}
    if (path.abort | (event >= eventLimit)) {
      let result = vec4f(path.li, path.alpha);
${options.guideRecording ? '      guideFinishPath();\n' : ''}${radianceInstrumentation ? '      finalizeRadianceSplit(&path, outAux);\n' : ''}      if (!split | (coverage <= 0.0)) { return result; }
      if (front) {
        (*outAux).albedo = mix(backAux.albedo, (*outAux).albedo, coverage);
        let blendedNormal = mix(backAux.normal, (*outAux).normal, coverage);
        (*outAux).normal = select(vec3f(0.0), normalize(blendedNormal), dot(blendedNormal, blendedNormal) > 1e-12);
        (*outAux).isBlank = backAux.isBlank & (*outAux).isBlank;
        (*outAux).isShadowCatcher = backAux.isShadowCatcher & (*outAux).isShadowCatcher;
        (*outAux).shadowCounts = mix(backAux.shadowCounts, (*outAux).shadowCounts, coverage);
${radianceInstrumentation ? `        (*outAux).specularRadiance = mix(backAux.specularRadiance, (*outAux).specularRadiance, coverage);
` : ''}        return mix(back, result, coverage);
      }
      back = result; backAux = *outAux;
      front = true; query = false; event = 0; depth = 0; sampleIgnored = false;
      si = primarySi; ma = primaryMa; ma.alpha = 1.0; *outAux = primaryAux;
      path = Path(); path.ray = ray; path.beta = vec3f(1.0); path.fromEye = true;
${radianceInstrumentation ? '      resetRadianceSplit();\n' : ''}      path.alpha = select(1.0, 0.0, rtUniform.transmissiveOutputAlphaMin < 1.0);
    } else { event++; }
  }
  return vec4f(0.0);
}
` : spectral === false && !deterministicPrimaryAlpha ? /* wgsl */ `fn integrator(uv: vec2f, ray: Ray, outAux: ptr<function, RayTraceAuxiliary>) -> vec4f {
${queryPoints ? primaryVariablesFor(mainSi, 'var querySurfaces: array<SurfaceInteraction, 2>;', materialDeclaration) : primaryVariables}
  ${pathDeclaration}
  ${mainPath}.ray = ray;
  ${mainPath}.alpha = select(1.0, 0.0, rtUniform.transmissiveOutputAlphaMin < 1.0);
  ${mainPath}.beta = vec3f(1.0);
  ${mainPath}.fromEye = true;
${radianceInstrumentation ? '  resetRadianceSplit();\n' : ''}  let bounceLimit = max(rtUniform.bounces, 0);
  let eventLimit = min(bounceLimit * 3, ${maxPathEvents});
  var isNotTransparent = false;
  var depth = 0;
  var sampleIgnored = false;
  // The extra iteration completes the last ray query, as the legacy bounce
  // did before testing the event budget. Queries consume the preceding bounce's
  // random stream; shading advances samplingBounce only after hit completion.
  for (var event = 0; event <= eventLimit; event++) {
${queryPoints ? /* wgsl */ `
    ${pendingQuery}.ray = ${mainPath}.ray;
    ${pendingQuery}.maximum = RAY_MAX_DISTANCE;
    ${pendingQuery}.triangle = ${mainSi}.triangleIndex;
    ${pendingQuery}.instance = ${mainSi}.instanceIndex;
    ${pendingQuery}.kind = 0;
    // Lanes finish each vertex together. A free-running phase switch lets
    // paths drift into different bounces and serializes their shading work.
    for (var queryStage = 0u; queryStage < rtUniform.loopUnrollGuard * 2u; queryStage++) {
      let shadow = queryStage != 0u;
      ${pendingQuery}.occluded = intersectSceneQuery(${pendingQuery}.ray, &${mainSi},
        select(depth, 1, shadow), (event != 0) || shadow, !shadow && ${mainPath}.isNextRefraction,
        !shadow && event == 0, select(0, 1, shadow), ${pendingQuery}.maximum,
        ${pendingQuery}.triangle, ${pendingQuery}.instance);
      if (!shadow) {
        mx_vertex(true, &${mainMaterial}, &${mainSi}, select(u32(depth), u32(depth + 1), (event != 0) & !sampleIgnored), ${mainSi}.hit & (event < eventLimit));
      }
      ${pendingQuery}.pending = false;
${materialHooks.materialXNormals ? `      if (!shadow) { materialx_normal(&${mainSi}); }` : ''}
      if (${pendingQuery}.kind != 1) {
` : /* wgsl */ `    ${sharedGraph ? materialQuery('true', `intersectScene(${mainPath}.ray, &${mainSi}, depth, event != 0, ${mainPath}.isNextRefraction, event == 0);`, `&${mainMaterial}`, 'si', 'select(u32(depth), u32(depth + 1), (event != 0) & !sampleIgnored)', materialHooks, `${mainSi}.hit & (event < eventLimit)`) : `intersectScene(${mainPath}.ray, &${mainSi}, depth, event != 0, ${mainPath}.isNextRefraction, event == 0);
    ${materialCall(`&${mainMaterial}`, 'si', materialHooks)}`}
`}
    if (event == 0) {
${primaryGuidesFor(mainSi, mainMaterial, mainPath, pathDeclaration)}
      isNotTransparent = ${mainMaterial}.transmissionWeight < 0.001 && ${mainMaterial}.subsurfaceWeight < 0.001 && ${mainMaterial}.alpha > 0.99;
    } else {
      completeVertex(&${mainPath}, &depth, &${mainSi}, &${mainMaterial}, sampleIgnored);
    }
    if (isNotTransparent && event > bounceLimit) { ${mainPath}.abort = true; }
    if (${mainPath}.abort || event >= eventLimit) {${guideEndUnshaded(mainPath, mainSi)} ${queryPoints ? `${radianceInstrumentation ? `finalizeRadianceSplit(&${mainPath}, outAux);` : ''} return vec4f(${mainPath}.li, ${mainPath}.alpha);` : 'break;'} }
${queryPoints ? '      }' : ''}
    shadeVertex(uv, &${mainPath}, &depth, &${mainSi}, &${mainMaterial}, outAux, &sampleIgnored${queryPoints ? ', queryStage != 0u' : ''});
${queryPoints ? `      if (${pendingQuery}.pending) { continue; }` : ''}
    if (${mainPath}.abort) { ${queryPoints ? `${radianceInstrumentation ? `finalizeRadianceSplit(&${mainPath}, outAux);` : ''} return vec4f(${mainPath}.li, ${mainPath}.alpha);` : 'break;'} }
${queryPoints ? `      break;
    }` : ''}
  }
${radianceInstrumentation ? `  finalizeRadianceSplit(&${mainPath}, outAux);
` : ''}  return vec4f(${mainPath}.li, ${mainPath}.alpha);
}
` : spectral === true && !deterministicPrimaryAlpha ? /* wgsl */ `
fn integrator(uv: vec2f, ray: Ray, outAux: ptr<function, RayTraceAuxiliary>) -> vec4f {
${primaryVariables}
  var primarySi: SurfaceInteraction;
  var primaryMa: OpenPbrResolvedMaterial;
  var primaryReady = false;
  var path: Path; path.ray = ray;
  let bounceLimit = max(rtUniform.bounces, 0);
  let eventLimit = min(bounceLimit * 3, ${maxPathEvents});
  var depth = 0; var event = 0; var sampleIgnored = false;
  var isNotTransparent = false;
  var wavelengthIndex = 0;
  let singleWavelength = rtUniform.dispersionWavelengths == 1;
  var dispersivePrimary = false;
  var heroWavelengthIndex = 0;
  var wavelengthSample = 0.0;
  var wavelengthRngState: vec4u;
  var wavelengthHashedCounter = 0u;
  var wavelengthAux: RayTraceAuxiliary;
  var color = vec3f(0.0); var alpha = 0.0;
  var accumulatedGuideAlbedo = vec3f(0.0);
  var accumulatedGuideNormal = vec3f(0.0);
${radianceInstrumentation ? `  var accumulatedSpecularRadiance = vec3f(0.0);
` : ''}  var allBlank = true;
  // Flatten the wavelength/path loops to share primary and secondary queries.
  // Each of the three paths uses at most MAX_PATH_EVENTS + 1 iterations,
  // including completion of its final query. The primary hit is reused.
  let stepLimit = min((${maxPathEvents} + 1) * 3, i32(rtUniform.loopUnrollGuard * ${Math.ceil((maxPathEvents + 1) * 3 / 4)}u));
  for (var step = 0; step < stepLimit; step++) {
    ${sharedGraph ? materialQuery('!primaryReady | ((event != 0) & !path.abort)', 'intersectScene(path.ray, &si, depth, event != 0, path.isNextRefraction, !primaryReady);', '&ma', 'si', 'select(0u, select(u32(depth), u32(depth + 1), !sampleIgnored), event != 0)', materialHooks, 'si.hit & (event < eventLimit)') : `if (!primaryReady | ((event != 0) & !path.abort)) {
      intersectScene(path.ray, &si, depth, event != 0, path.isNextRefraction, !primaryReady);
      ${materialCall('&ma', 'si', materialHooks)}
    }`}
    if (event == 0) {
      if (!primaryReady) {
${primaryGuides}
        primarySi = si; primaryMa = ma; primaryReady = true;
        dispersivePrimary = si.hit & (ma.transmissionWeight > 0.001) & (ma.transmissionDispersionScale > 0.001);
        wavelengthSample = sample1D(CAMERA_WAVELENGTH);
        if (singleWavelength) {
          heroWavelengthIndex = min(i32(floor(wavelengthSample * 3.0)), 2);
          wavelengthSample = fract(wavelengthSample * 3.0);
        }
        wavelengthRngState = s0; wavelengthHashedCounter = hashedCounter;
      }
      si = primarySi; ma = primaryMa; wavelengthAux = *outAux;
${radianceInstrumentation ? `      wavelengthAux.specularRadiance = vec3f(0.0);
      resetRadianceSplit();
` : ''}      if (!singleWavelength) {
        s0 = wavelengthRngState; hashedCounter = wavelengthHashedCounter; samplingBounce = 0u;
        wavelengthAux.isBlank = false; wavelengthAux.isShadowCatcher = false;
      }
      si.wavelength = 0.0; si.spectralChannel = 0;
      if (!singleWavelength | dispersivePrimary) {
        let channel = select(wavelengthIndex, heroWavelengthIndex, singleWavelength);
        si.spectralChannel = channel + 1;
        si.wavelength = spectrumCameraWavelength(u32(channel), wavelengthSample);
${sharePrefix ? /* wgsl */ `        spBegin(channel + 1, si.wavelength, spDisperses(ma));
        if (spActive) { si.spectralChannel = 0; }
` : ''}        ma.specularIor = sampling_cauchy_ior(si.wavelength, ma.specularIor,
          ma.transmissionDispersionScale, ma.dispersionAbbeNumber);
      }
      path = Path(); path.ray = ray; path.beta = vec3f(1.0); path.fromEye = true;
      path.alpha = select(1.0, 0.0, rtUniform.transmissiveOutputAlphaMin < 1.0);
      depth = 0; sampleIgnored = false;
      isNotTransparent = (ma.transmissionWeight < 0.001) & (ma.subsurfaceWeight < 0.001) & (ma.alpha > 0.99);
${sharePrefix ? /* wgsl */ `      if (spActive && wavelengthIndex > 0 && spForkCall == 0) {
        ${prefixRestore('spFlat', flatPrefix)}
        spFork(&path, &si);
      }
    }
    if (event > 0 && !path.abort) {
      if (spActive && ma.transmissionWeight > 0.001 && spDisperses(ma)) {
        ${prefixSave('spFlat', flatPrefix)}
        spForkCall = 0; spFork(&path, &si);
      }
      completeVertex(&path, &depth, &si, &ma, sampleIgnored);
    }` : /* wgsl */ `    } else if (!path.abort) {
      completeVertex(&path, &depth, &si, &ma, sampleIgnored);
    }`}
    if (isNotTransparent & (event > bounceLimit)) { path.abort = true; }
    if (!path.abort & (event < eventLimit)) {
      shadeVertex(uv, &path, &depth, &si, &ma, &wavelengthAux, &sampleIgnored${queryPoints ? ', false' : ''});
    }
    if (path.abort | (event >= eventLimit)) {
${radianceInstrumentation ? '      finalizeRadianceSplit(&path, &wavelengthAux);\n' : ''}      let result = vec4f(path.li, path.alpha);
      if (singleWavelength) {
        *outAux = wavelengthAux;
        let scale = select(1.0, 3.0, dispersivePrimary);
${radianceInstrumentation ? `        (*outAux).specularRadiance *= scale;
` : ''}        return vec4f(result.rgb * scale, result.a);
      }
${sharePrefix ? /* wgsl */ `      if (spActive) {
        (*outAux).isBlank = wavelengthAux.isBlank;
        // Match the original three identical guide additions and division.
        (*outAux).albedo = (wavelengthAux.albedo + wavelengthAux.albedo + wavelengthAux.albedo) / 3.0;
        (*outAux).normal = (wavelengthAux.normal + wavelengthAux.normal + wavelengthAux.normal) / 3.0;
${radianceInstrumentation ? `        (*outAux).specularRadiance = wavelengthAux.specularRadiance;
` : ''}        return result;
      }
` : ''}${radianceInstrumentation ? `      accumulatedSpecularRadiance += wavelengthAux.specularRadiance;
` : ''}      color += result.rgb; alpha = max(alpha, result.a);
      accumulatedGuideAlbedo += wavelengthAux.albedo;
      accumulatedGuideNormal += wavelengthAux.normal;
      allBlank = allBlank & wavelengthAux.isBlank;
      wavelengthIndex++;
      if (wavelengthIndex >= 3) {
        (*outAux).albedo = accumulatedGuideAlbedo / 3.0;
        (*outAux).normal = accumulatedGuideNormal / 3.0;
        (*outAux).isBlank = allBlank;
${radianceInstrumentation ? `        (*outAux).specularRadiance = accumulatedSpecularRadiance;
` : ''}        return vec4f(color, alpha);
      }
      event = 0;
    } else { event++; }
  }
  return vec4f(0.0);
}
` : /* wgsl */ `fn integrator(uv: vec2f, ray: Ray, outAux: ptr<function, RayTraceAuxiliary>) -> vec4f {
${primaryVariables}
  intersectScene(ray, &si, 0, false, false, true);
  ${materialCall('&ma', 'si', materialHooks)}
${primaryGuides}
    if (SPECTRAL) {
      // Keep one source-level integrateOnePath call for both interactive
      // preview and offline RGB splitting. A runtime loop bound prevents the
      // WGSL compiler from cloning the full path graph three times while the
      // uniform still selects the exact existing preview/offline behavior.
      var colAccum = vec3f(0.0);
      var alpha = 0.0;
      var accumulatedGuideAlbedo = vec3f(0.0);
      var accumulatedGuideNormal = vec3f(0.0);
${radianceInstrumentation ? `      var accumulatedSpecularRadiance = vec3f(0.0);
` : ''}      var allBlank = true;
      var si2 = si;
      var ma2 = ma;
      var wavelengthSample = sample1D(CAMERA_WAVELENGTH);
      let wavelengthRngState = s0;
      let wavelengthHashedCounter = hashedCounter;
      let singleWavelength = rtUniform.dispersionWavelengths == 1;
      let dispersivePrimary = si.hit &&
        ma.transmissionWeight > 0.001 &&
        ma.transmissionDispersionScale > 0.001;
      let wavelengthCount = select(3, 1, singleWavelength);
      var heroWavelengthIndex = 0;
      if (singleWavelength) {
        // Stochastic hero wavelength: one RGB channel per pixel keeps the
        // preview spectral at one-third of the full three-path cost.
        heroWavelengthIndex = min(i32(floor(wavelengthSample * 3.0)), 2);
        wavelengthSample = fract(wavelengthSample * 3.0);
      }
      for (var i = 0; i < wavelengthCount; i++) {
        // Common random numbers keep Monte Carlo error correlated between
        // RGB wavelengths. This removes much of the colored variance that
        // otherwise turns into dirty chromatic patches after OIDN.
        if (!singleWavelength) {
          s0 = wavelengthRngState;
          hashedCounter = wavelengthHashedCounter;
          samplingBounce = 0u;
        }
        si.wavelength = 0.0;
        si.spectralChannel = 0;
        if (!singleWavelength || dispersivePrimary) {
          let channel = select(i, heroWavelengthIndex, singleWavelength);
          si.spectralChannel = channel + 1;
          si.wavelength = spectrumCameraWavelength(u32(channel), wavelengthSample);
${sharePrefix ? /* wgsl */ `          spBegin(channel + 1, si.wavelength, spDisperses(ma));
          if (spActive) { si.spectralChannel = 0; }
` : ''}          ma.specularIor = sampling_cauchy_ior(
            si.wavelength,
            ma.specularIor,
            ma.transmissionDispersionScale,
            ma.dispersionAbbeNumber
          );
        }
        var wavelengthAux: RayTraceAuxiliary;
        if (singleWavelength) {
          wavelengthAux = *outAux;
        } else {
          wavelengthAux.albedo = (*outAux).albedo;
          wavelengthAux.normal = (*outAux).normal;
          wavelengthAux.isBlank = false;
          wavelengthAux.isShadowCatcher = false;
          resetMetalGuide(&wavelengthAux);
${radianceInstrumentation ? `          wavelengthAux.specularRadiance = vec3f(0.0);
` : ''}        }
        let res = integrateOnePath(uv, &si, ray, &ma, &wavelengthAux);
        if (singleWavelength) {
          *outAux = wavelengthAux;
          let scale = select(1.0, 3.0, dispersivePrimary);
${radianceInstrumentation ? `          (*outAux).specularRadiance *= scale;
` : ''}          return vec4f(res.rgb * scale, res.a);
        }
${radianceInstrumentation ? `        accumulatedSpecularRadiance += wavelengthAux.specularRadiance;
` : ''}        colAccum += res.rgb;
        alpha = max(alpha, res.a);
        accumulatedGuideAlbedo += wavelengthAux.albedo;
        accumulatedGuideNormal += wavelengthAux.normal;
        allBlank = allBlank && wavelengthAux.isBlank;
        si = si2;
        ma = ma2;
      }
      (*outAux).albedo = accumulatedGuideAlbedo / 3.0;
      (*outAux).normal = accumulatedGuideNormal / 3.0;
      (*outAux).isBlank = allBlank;
${radianceInstrumentation ? `      (*outAux).specularRadiance = accumulatedSpecularRadiance;
` : ''}      return vec4f(colAccum, alpha);
    }
    else {
      return integrateOnePath(uv, &si, ray, &ma, outAux);
    }
}
`}

fn sampleCircle(ip: vec2f) -> vec2f {
  let p = 2.0 * ip - 1.0;
  let greater = abs(p.x) > abs(p.y);
  let r = select(p.y, p.x, greater);
  let theta = select(PI * (0.5 - 0.25 * p.x / p.y), 0.25 * PI * p.y / p.x, greater);
  return r * vec2f(cos(theta), sin(theta));
}


@compute @workgroup_size(${workgroupSize}, ${workgroupSize}, 1)
fn main(@builtin(global_invocation_id) globalId: vec3u) {
  let outputSize = rtUniform.outputSize;
  let scaleOffset = rtUniform.scaleOffset;
  var jitter = rtUniform.jitter;
  // TODO if outputSize is not multiple of 8?
${pathDiagnostic ? `  if (globalId.y >= mtPathParameters.y) { return; }
  let pathId = vec2u(globalId.x, globalId.y + mtPathParameters.x);
` : options.guideRecording && options.guideOptions?.uniformOverflow ? /* wgsl */ `
  let side = ${workgroupSize}u;
  let tileWidth = (u32(outputSize.x) + u32(scaleOffset.x) - 1u) / u32(scaleOffset.x);
  let groupsWide = (tileWidth + side - 1u) / side;
  let group = guideTrace.header.traceChunk * guideGroupsPerChunk(side) + globalId.x / side;
  let pathId = vec2u(group % groupsWide, group / groupsWide) * side + globalId.xy % side;
` : ''}  let coord = ${pathDiagnostic || (options.guideRecording && options.guideOptions?.uniformOverflow) ? 'pathId' : 'globalId.xy'} * vec2u(scaleOffset.xy) + vec2u(scaleOffset.zw);
  if (coord.x >= u32(outputSize.x) || coord.y >= u32(outputSize.y)) {
    return;
  }
  let idx = coord.x + coord.y * u32(outputSize.x);

  if (
    rtUniform.adaptiveSampling != 0 &&
    outNormal[idx].a >= textureLoad(
      adaptiveSampleTargets,
      vec2i(coord),
      0
    ).r
  ) {
    return;
  }

  // Match WebGL's rasterized v_Texcoord, whose sample is at the center of
  // each pixel. Keeping the same origin is material relevant: a half-pixel
  // shift moves a narrow metal highlight across several pixels.
${rasterWindow ? `  let rayPixel = rasterPixel(coord);
  let raySize = rasterSize(outputSize);
` : ''}  let uv = (vec2<f32>(f32(${rasterWindow ? 'rayPixel' : 'coord'}.x), f32(${rasterWindow ? 'rayPixel' : 'coord'}.y)) + vec2f(0.5)) / ${rasterWindow ? 'raySize' : 'outputSize'};

${options.guideRecording && options.guideOptions?.uniformOverflow ? '  guideRecordPixel = coord;\n' : ''}  samplingPixel = ${rasterWindow ? 'rayPixel' : 'coord'};
${options.guideOptions?.guidedRR ? /* wgsl */ `  // Only read the preceding samples for this pixel, before tracing this path.
  let priorSamples = outNormal[idx].a;
  guidePixelEstimate = vec3f(0.0);
  if (priorSamples >= 16.0) { guidePixelEstimate = max(outColor[idx].rgb / priorSamples, vec3f(0.0)); }
` : ''}  pixelSampleIndex = u32(outNormal[idx].a) + rtUniform.sampleSequenceOffset;
  samplingBounce = 0u; hashedCounter = 0u;
${cameraJitterWgsl(rasterWindow ? 'raySize' : 'outputSize', indexedJitter, !!inputHooks?.uniformJitter)}
  rng_initialize(${rasterWindow ? 'rayPixel' : 'coord'}, i32(pixelSampleIndex ^ sampleHash(rtUniform.sequenceSeed)));
  var cam = initCameraRay(uv + jitter);

  if (cameraUniform.apertureRadius > 0.0) {
    // Thin lens: the focus plane is perpendicular to the view direction.
    let eye = cameraUniform.viewInv[3].xyz;
    let forward = -normalize(cameraUniform.viewInv[2].xyz);
    let focusPoint = eye + cam.d * (cameraUniform.focusDistance / dot(cam.d, forward));
    let lensPoint = cameraUniform.apertureRadius * sampleCircle(sample2D(CAMERA_LENS));
    let origin = (cameraUniform.viewInv * vec4f(lensPoint, 0.0, 1.0)).xyz;
    let dir = normalize(focusPoint - origin);
    initRay(&cam, origin, dir);
  }

  var outAux: RayTraceAuxiliary;
  outAux.albedo = vec3f(0.0);
  outAux.normal = vec3f(0.0);
  outAux.isBlank = false;
  outAux.isShadowCatcher = false;
  resetMetalGuide(&outAux);
${radianceInstrumentation ? `  outAux.specularRadiance = vec3f(0.0);
` : ''}${pathDiagnostic ? '  mtPathBegin(coord);\n' : ''}${inputHooks?.begin ?? ''}  var liAndAlpha = integrator(uv + jitter, cam, &outAux);
${options.guideRecording ? '  guideFinishPath();\n' : ''}${inputHooks?.unclampedColor ?? ''}
${(enabled||lightTracing||photonMapping) && debugGroup >= 0 ? /* wgsl */ `  liAndAlpha=${debugGroup>=50?`vec4f(photonQueryStats,1.0)`:debugGroup>=30?`vec4f(causticHot[${debugGroup-30}],1.0)`:research?.debugOutput ?? 'liAndAlpha'};
` : ''}  // Clamp at Integration Level to reduce fireflies.
  // TODO Path level configuration?
${radianceOutputs ? '  let unclampedColor = liAndAlpha.rgb;\n' : ''}  if (rtUniform.clamping > 0.0) {
    let clamping = rtUniform.clamping;
    liAndAlpha = vec4(clamp(liAndAlpha.rgb, -vec3f(clamping), vec3f(clamping)), liAndAlpha.a);
  }
  if (!(liAndAlpha.x < INF && liAndAlpha.x > -EPS)) {
    liAndAlpha = vec4f(0.0, 0.0, 0.0, 1.0);
  }

  if (outAux.isShadowCatcher) {
    // The catcher is invisible, so the main color at this pixel must still
    // contain whatever the camera ray would have seen behind it.
    let backgroundSample = sampleSceneBackground(cam);
    let backgroundHit = select(0.0, 1.0, backgroundSample.a >= 0.01);
    let backgroundPremultiplied = vec4f(backgroundSample.rgb * backgroundSample.a, backgroundSample.a);
    // Keep the background contribution separate from geometry at silhouettes.
    // mask: catcher coverage, background alpha, background hits. The resolve
    // pass derives shadow opacity from the occluded/total sample counts in moments.zw.
    outShadowCatcher[idx].mask += vec4f(1.0, backgroundSample.a, backgroundHit, 0.0);
    outShadowCatcher[idx].moments += vec4f(0.0, 0.0, outAux.shadowCounts);
    outShadowCatcher[idx].background += backgroundPremultiplied;
    outColor[idx] += backgroundPremultiplied;
    outAlbedo[idx] += vec4f(outAux.albedo, backgroundHit);
    accumulateNormalOrVariance(idx, backgroundSample.rgb, outAux.normal);
    // The composed catcher is the background darkened by the shadow. Over a
    // transparent background the shadow is only its opacity.
    let counts = outAux.shadowCounts;
    let visibility = 1.0 - select(0.0, counts.x / counts.y, counts.y > 0.0);
    accumulateDenoiseMoments(idx, visibility * select(
      1.0, dot(backgroundSample.rgb, luminance), backgroundSample.a >= 0.01
    ));
  }
  else {
    if (HAS_SHADOW_CATCHER && outAux.isBlank && USE_BACKGROUND && !USE_BACKGROUND_MAP && rtUniform.backgroundColor.a >= 0.99999) {
      // A primary miss sees the same opaque display backdrop as a catcher
      // hit, but must never receive its shadow. Keep that radiance and alpha
      // out of the geometry layer before hit-count normalization/tone mapping.
      // Red/blue still count only actual catcher hits; green counts all
      // background alpha removed from the foreground during normalization.
      outShadowCatcher[idx].background += liAndAlpha;
      outShadowCatcher[idx].mask.g += liAndAlpha.a;
    }
    outColor[idx] += liAndAlpha;
    outAlbedo[idx] += vec4f(outAux.albedo, select(1.0, 0.0, outAux.isBlank));
    accumulateNormalOrVariance(idx, liAndAlpha.rgb, outAux.normal);
    accumulateDenoiseMoments(idx, dot(liAndAlpha.rgb, luminance));
  }
${radianceOutputs ? `  if (!outAux.isShadowCatcher) {
    // Apply the same per-channel sample clamp as beauty.
    let denominator = select(vec3f(1.0), unclampedColor, abs(unclampedColor) > vec3f(1e-20));
    let reflected = outAux.specularRadiance * (liAndAlpha.rgb / denominator);
    outRadiance[idx] += vec4f(select(vec3f(0.0), reflected, all(abs(reflected) < vec3f(INF))), 0.0);
  }
` : ''}${pathDiagnostic ? '  mtPathEnd(outAux.normal, outAux.albedo);\n' : ''}${inputHooks?.end ?? ''}}
`;
  // The query entry point shares the exact BVH and material implementation.
  // It has no effect on the beauty entry point or its bindings.
  // Gate optional material layers on scene-level feature flags so drivers can
  // skip the unused BSDF lobes.
  let specializedSource = source + createDepthQueryWgsl(materialHooks) + reflectanceWGSL + (options.displayAovStorage ? createAovTraceDisplayWgsl(materialHooks, radianceOutputs, hasCoatNormals, rasterWindow) : createAovTraceWgsl(materialHooks, radianceOutputs, hasCoatNormals, options.centerMaterialAov, rasterWindow));
  const backgroundBits: Record<string, number> = {
    USE_BACKGROUND: 1,
    USE_BACKGROUND_MAP: 2,
    USE_GROUNDED_BACKGROUND: 4
  };
  specializedSource = specializedSource.replace(
    /\b(?:USE_BACKGROUND|USE_BACKGROUND_MAP|USE_GROUNDED_BACKGROUND)\b/g,
    (name) => `((rtUniform.backgroundFlags & ${backgroundBits[name]}) != 0)`
  );
  specializedSource = specializedSource.replace(
    new RegExp(`\\b(?:${Object.keys(WGPU_SCENE_FEATURE_BITS).join('|')})\\b`, 'g'),
    // Material weights and absent texture indices already disable retained
    // material capabilities. Environment presence also changes background/MIS
    // behavior, so its active flag must remain dynamic when support is retained.
    name => sceneCapabilities === undefined || dynamicEnvironment && name === 'USE_ENVMAP' && (sceneCapabilities & WGPU_SCENE_FEATURE_BITS[name]) !== 0
      ? /* wgsl */ `((rtUniform.sceneFeatureFlags & ${WGPU_SCENE_FEATURE_BITS[name]}u) != 0u)`
      : (sceneCapabilities & WGPU_SCENE_FEATURE_BITS[name]) !== 0 ? /* wgsl */ `true` : /* wgsl */ `false`
  );
  return specializedSource;
}
