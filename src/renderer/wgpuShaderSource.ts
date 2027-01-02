import {LIGHT_SHADER_CAPABILITIES, MATERIAL_SHADER_CAPABILITIES, QUEUED_VIEWPORT_GUIDES} from './shaderCapabilities.js';
import {samplingPatternCode} from './sampling.js';
import type {DenoisingGuideFeatures} from './denoisingGuidePolicy.js';
import {researchTransport} from './researchTransport.js';
import rayTraceCompute, {type RayTraceInputHooks} from './wgsl/rayTrace.compute.js';
import { WGPU_SCENE_FEATURE_BITS, wgpuSceneFeatureFlags } from './WGPUSceneFeatures.js';
import { MATERIAL_TEXTURE_DEFINES } from './materialTextureSlots.js';

import type {MaterialQueueOptions, MaterialShaderHooks} from './wgsl/materialShaderHooks.js';
import {WGPU_RUNTIME_VERTEX_CONSTANTS, runtimeVertexLayoutSource} from './wgpuVertexLayout.js';

export interface WGPUShaderFeatures extends DenoisingGuideFeatures {
  samplingEntry?: string;
  continuation?: import('./continuationLayout.js').PathContinuation;
  /** Generate Random camera jitter from the GPU sample index. Default false uses the trace uniform. */
  sampleIndexedRandomJitter?: boolean;
  materialHooks?: MaterialShaderHooks;
  world?: import('./materialGraph/ir.js').GraphIR[];
  /** Native wgpu binding arrays. Default false. */
  independentTextures?: boolean;
  /** Internal host budget. Default 20 preserves native shader generation. */
  maxPathEvents?: number;
  /** Web TLAS leaf boxes. Default false retains the native layout. */
  perInstanceBounds?: boolean;
  /** Full RGB reservoir targets for spectral paths. Default false. */
  channelIndependentRis?: boolean;
  /** Reuse RGB paths until the first wavelength-dependent IOR. Default false. */
  shareSpectralPrefix?: boolean;
  /** WebGPU display AOV storage specialization. Default false preserves the native/default shader. */
  displayAovStorage?: boolean;
  /** Emit AOV strip-tile Y offset override. Enabled automatically for baked native shaders. Default false. */
  aovTileOffset?: boolean;
  /** Native ray-query triangle records use global vertex indices. */
  nativeHardwareIndices?: boolean;
  centerMaterialAov?: boolean;
  radianceOutputs?: boolean;
  hasDisplacement: boolean;
  /** Browser camera extension; false preserves the native uniform layout. */
  cameraProjectionInverse?: boolean;
  /** Enable the browser preview jitter control. Default false. */
  previewJitter?: boolean;
  /** Append the full-frame raster coordinates to the camera block. Default false. */
  rasterWindow?: boolean;
  /** Browser analytic lights use a dynamically sized storage buffer. Default false preserves native generation. */
  analyticLightStorage?: boolean;
  /** Sample direct lighting through smooth thin glass. Default false. */
  transparentShadows?: boolean;
  /** Material uploads include the WebGPU straight-pane flag. Default false. */
  packedPaneFlags?: boolean;
  /** Enable browser offline sampling controls. Default false. */
  offlineSampling?: boolean;
  lightTree?: boolean;
  /** Browser emissive records include an instance slot. Default false. */
  emissiveInstanceIndices?: boolean;
  compactVertices?: boolean;
  /** Browser editing kernels use runtime compact-vertex offsets. Default false. */
  runtimeVertexLayout?: boolean;
  /** Generate shared resumable queries. Default false. */
  unifiedEditingQueries?: boolean;
  debugGroup?: number;
  /** Invocation block edge; the native host matches dispatch to this value. Default 8. */
  workgroupSize?:number;
  lightTracing?: boolean;
  photonMapping?:boolean;
  photonMaxDepth?:number;
  photonDirectSubset?:boolean;
  hasAlpha: boolean;
  hasSceneAlpha: boolean;
  hasAnisotropyDirections: boolean;
  hasCoatNormals: boolean;
  blasLayoutMask: number;
  /** Environment presence changes background/MIS semantics independently of packed material data. */
  dynamicEnvironment?: boolean;
}
export const WGPU_SHADER_DEFINE_KEYS = ['NUM_MAPS', 'TLAS_STACK_SIZE', 'BLAS_STACK_SIZE', 'NUM_UNIFORM_LIGHTS'];
const constantsNotUsed = [
  ...Object.keys(WGPU_SCENE_FEATURE_BITS), 'USE_BACKGROUND', 'USE_BACKGROUND_MAP',
  'USE_GROUNDED_BACKGROUND', ...MATERIAL_TEXTURE_DEFINES, 'USE_ANISOTROPY_DIRECTIONS',
  'USE_COAT_NORMAL_FRAMES', 'HAS_ALPHA_BLEND', 'HAS_ALPHA_MASK'
];
export function wgpuPipelineConstantKeys(constants: Record<string, boolean | number>, runtimeVertexLayout = false) {
  return Object.keys(constants).sort().filter(key => !WGPU_SHADER_DEFINE_KEYS.includes(key) && !constantsNotUsed.includes(key) &&
    !(runtimeVertexLayout && WGPU_RUNTIME_VERTEX_CONSTANTS.includes(key)));
}
export function wgpuShaderPreamble(constants: Record<string, boolean | number>, bake = false, runtimeVertexLayout = false): string {
  const defineCode = WGPU_SHADER_DEFINE_KEYS.map(key => `const ${key} = ${constants[key]};`).join('\n');
  const keys = wgpuPipelineConstantKeys(constants, runtimeVertexLayout);
  const constantsCode = keys.map(key => {
    const value = constants[key];
    return `${bake ? 'const' : 'override'} ${key} = ${typeof value === 'boolean' ? (value ? 'true' : 'false') : value.toString()};`;
  }).join('\n');
  return `\n${defineCode}\n${constantsCode}\n`;
}
export function volumeShaderMode(constants: Record<string, boolean | number>) {
  if (constants.HAS_VOLUME_NOISE) return 'tracking';
  return constants.SINGLE_VOLUME_BOX ? 'singleBox' : 'analytic';
}
// Volumes already trace medium boundaries. Plain surfaces can keep glass in
// main when the second guide walk runs separately. Queued surfaces would
// instead grow the per-hit record and the first compile for every graph.
// Keep area lighting and layered surfaces specialized: paired sampling
// changes opaque path rounding in those variants.
export function allowTransmissionEdits(constants: Record<string, boolean | number>, plainSurface: boolean) {
  if (constants.HAS_VOLUMES || (plainSurface && !constants.HAS_ALPHA && !constants.HAS_MEDIUM &&
      !constants.HAS_BEVEL && !(wgpuSceneFeatureFlags(constants) & ~WGPU_SCENE_FEATURE_BITS.USE_ENVMAP) &&
      !(Number(constants.LIGHT_CAPABILITIES) & ~LIGHT_SHADER_CAPABILITIES.DirectionalLight))) {
    constants.MATERIAL_CAPABILITIES = Number(constants.MATERIAL_CAPABILITIES) | MATERIAL_SHADER_CAPABILITIES.transmission;
  }
}

// Include the viewport requirement even when transmission is temporarily
// inactive. A retained pipeline can still support paired transmission.
export function requireViewportGuides(constants: Record<string, boolean | number>, hasAlpha: boolean) {
  if (materialQueueOptions(constants, constants.SAMPLING_PATTERN, hasAlpha)?.volume === false) {
    constants.MATERIAL_CAPABILITIES = Number(constants.MATERIAL_CAPABILITIES) | QUEUED_VIEWPORT_GUIDES;
  }
}

// Both RGB integrators can stop between intersection and material evaluation.
export function materialQueueOptions(constants: Record<string, boolean | number>, sampling: number | boolean, hasAlpha: boolean, options: {independent?: boolean; opaque?: boolean; runtimeVertexLayout?: boolean; viewport?: boolean; lightTree?: boolean; compactHit?: boolean; hwrtIndexed?: boolean} = {}): MaterialQueueOptions | undefined {
  const volume = !!constants.HAS_VOLUMES;
  if (hasAlpha || constants.SPECTRAL || sampling !== samplingPatternCode('sobol')) return;
  const {independent = false, opaque = false, runtimeVertexLayout = false, lightTree = false, compactHit = false, hwrtIndexed = false} = options;
  const count = Number(constants.NUM_MAPS);
  const maps = count > 0 ? {count, udim: !!constants.USE_UDIM_MAPS, independent} : undefined;
  const materialMask = Number(constants.MATERIAL_CAPABILITIES ?? 0);
  const paired = !opaque && !!(materialMask & MATERIAL_SHADER_CAPABILITIES.transmission);
  const viewport = options.viewport ?? !!(materialMask & QUEUED_VIEWPORT_GUIDES);
  // A cached pipeline can reactivate any map covered by its capabilities.
  const scene = Number(constants.SCENE_CAPABILITIES ?? wgpuSceneFeatureFlags(constants));
  return {volume, coatFrames: !!constants.USE_COAT_NORMAL_FRAMES, maps, medium: !!constants.HAS_MEDIUM,
    shading: !!(scene & WGPU_SCENE_FEATURE_BITS.USE_NORMAL_MAPS),
    coatNormal: !!(scene & WGPU_SCENE_FEATURE_BITS.USE_COAT_NORMAL_MAPS),
    // Editing kernels can switch vertex layouts without a new main.
    tangent: runtimeVertexLayout || !!constants.USE_TANGENT,
    vertexColor: runtimeVertexLayout || !!constants.USE_VERTEX_COLOR,
    guides: volume ? 'volume' : paired ? 'pair' : 'blend',
    viewport, lightTree, compactHit,
    ...(compactHit ? {compactVertex: {compactVertices: true, runtimeVertexLayout, hwrtIndexed, constants}} : {})};
}
export function wgpuShaderSource(constants: Record<string, boolean | number>, features: WGPUShaderFeatures, bake = false, sceneIntersections?: (transparentShadows: boolean) => string, pathDiagnostic = false, inputHooks?: RayTraceInputHooks): string {
  if (!constants.HAS_VOLUMES) constants = researchTransport()?.constants(constants, features) ?? constants;
  const source = rayTraceCompute({
    ...features,
    aovTileOffset: bake || features.aovTileOffset,
    hasVolumes: Boolean(constants.HAS_VOLUMES),
    volumeMode: volumeShaderMode(constants),
    spectral: bake ? Boolean(constants.SPECTRAL) : undefined,
    samplingPattern: bake ? Number(constants.SAMPLING_PATTERN) : undefined,
    sceneCapabilities: bake && constants.SCENE_CAPABILITIES !== undefined ? Number(constants.SCENE_CAPABILITIES) : undefined,
    materialCapabilities: bake && constants.MATERIAL_CAPABILITIES !== undefined ? Number(constants.MATERIAL_CAPABILITIES) : undefined,
    lightCapabilities: bake && constants.LIGHT_CAPABILITIES !== undefined ? Number(constants.LIGHT_CAPABILITIES) : undefined
  }, sceneIntersections, pathDiagnostic, inputHooks);
  return (features.independentTextures ? 'enable wgpu_binding_array;\n' : '') + wgpuShaderPreamble(constants, bake, features.runtimeVertexLayout) +
    (features.runtimeVertexLayout ? runtimeVertexLayoutSource(source) : source);
}

export function shaderSourceLineCount(source: string) {
  let lines = 1;
  for (let offset = source.indexOf('\n'); offset >= 0;
    offset = source.indexOf('\n', offset + 1)) {
    lines++;
  }
  return lines;
}

/** Fast diagnostic fingerprint; cache implementations use their own hashes. */
export function shaderSourceFingerprint(source: string) {
  let hash = 0x811c9dc5;
  for (let index = 0; index < source.length; index++) {
    hash = Math.imul(hash ^ source.charCodeAt(index), 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}
