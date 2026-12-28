import {MAX_VOLUMES} from '../../../scene/SceneVolume.js';
import type {MaterialShaderHooks} from '../materialShaderHooks.js';
import {vertexAttributeReaders} from './vertexAttributes.wgsl.js';
import { materialBufferWgsl } from '../../materialLayoutSchema.js';
import {ALL_LIGHT_SHADER_CAPABILITIES, LIGHT_SHADER_CAPABILITIES} from '../../shaderCapabilities.js';
import { ShadowCatcherMaterial, UnlitMaterial } from '../../../constants.js';
import {
  CONSTANT_DIRECTIONAL_LIGHT,
  CONSTANT_RECT_LIGHT,
  CONSTANT_SPHERE_LIGHT,
  CONSTANT_SPOT_LIGHT,
  CONSTANT_DISK_LIGHT,
  CONSTANT_CYLINDER_LIGHT
} from '../../lightConstants.js';

export default function rayTraceCore({
  // Independent mapInfo starts with image width, height and binding-array index.
  materialHooks = {},
  lightTree = false,
  independentTextures = false,
  compactVertices = false,
  runtimeVertexLayout = false,
  hasAnisotropyDirections = true,
  hasCoatNormals = false,
  hasVolumes = false,
  hasVolumeNoise = false,
  hasSceneAlpha = true,
  cameraProjectionInverse = false,
  rasterWindow = cameraProjectionInverse,
  analyticLightStorage = false,
  caustics = false,
  radianceOutputs = false,
  lightCapabilities = ALL_LIGHT_SHADER_CAPABILITIES
}: {
  materialHooks?: MaterialShaderHooks;
  lightTree?: boolean;
  independentTextures?: boolean;
  compactVertices?: boolean;
  runtimeVertexLayout?: boolean;
  hasAnisotropyDirections?: boolean;
  hasCoatNormals?: boolean;
  hasVolumes?: boolean;
  hasVolumeNoise?: boolean;
  hasSceneAlpha?: boolean;
  cameraProjectionInverse?: boolean;
  rasterWindow?: boolean;
  analyticLightStorage?: boolean;
  caustics?: boolean;
  radianceOutputs?: boolean;
  lightCapabilities?: number;
}) {
  // Keep the direction word in this position: specialized u32 bit 0 selects
  // texture/rotation directions, bit 1 the MaterialX frame. No extra member.
  return /*wgsl*/ `
// https://www.w3.org/WAI/GL/wiki/Relative_luminance
const luminance = vec3f(0.2126, 0.7152, 0.0722);
const RAY_MAX_DISTANCE = 9999.0;

const STANDARD = 0;
const UNLIT = ${UnlitMaterial};
const SHADOW_CATCHER = ${ShadowCatcherMaterial};
// Alpha is stochastic coverage. Camera rays never see a shadow catcher, so
// its alpha covers only secondary rays.
fn alphaCoverageMaterial(materialType: i32, fromEye: bool) -> bool {
  return materialType == STANDARD || materialType == UNLIT || (!fromEye && materialType == SHADOW_CATCHER);
}

const RECT_LIGHT = ${CONSTANT_RECT_LIGHT};
const SPHERE_LIGHT = ${CONSTANT_SPHERE_LIGHT};
const DIRECTIONAL_LIGHT = ${CONSTANT_DIRECTIONAL_LIGHT};
const SPOT_LIGHT = ${CONSTANT_SPOT_LIGHT};
const DISK_LIGHT = ${CONSTANT_DISK_LIGHT};
const CYLINDER_LIGHT = ${CONSTANT_CYLINDER_LIGHT};
const HAS_SCENE_SPHERE_LIGHT = ${(lightCapabilities & LIGHT_SHADER_CAPABILITIES.SphereLight) !== 0};
const HAS_SCENE_RECT_LIGHT = ${(lightCapabilities & LIGHT_SHADER_CAPABILITIES.RectLight) !== 0};
const HAS_SCENE_SPOT_LIGHT = ${(lightCapabilities & LIGHT_SHADER_CAPABILITIES.SpotLight) !== 0};
const HAS_SCENE_DIRECTIONAL_LIGHT = ${(lightCapabilities & LIGHT_SHADER_CAPABILITIES.DirectionalLight) !== 0};
const HAS_SCENE_DISK_LIGHT = ${(lightCapabilities & LIGHT_SHADER_CAPABILITIES.DiskLight) !== 0};
const HAS_SCENE_CYLINDER_LIGHT = ${(lightCapabilities & LIGHT_SHADER_CAPABILITIES.CylinderLight) !== 0};
const HAS_SCENE_EMISSIVE_LIGHT = ${(lightCapabilities & LIGHT_SHADER_CAPABILITIES.emissive) !== 0};

struct Ray {
  o: vec3f,
  tMin: f32,
  d: vec3f,
  minOrder: i32,
};

struct SurfaceInteraction {
  position: vec3f,
  // For perfect specular or transmission surface
  // We use the albedo and normal of first diffuse or glossy surface hit instead for denoising
  // See albedo section in https://www.openimagedenoise.org/documentation.html
  albedoSampled: bool,

  normal: vec3f, // material shading normal
  rayT: f32,
${hasCoatNormals ? /* wgsl */ `
  coatNormal: vec3f, // independent, built before base normal mapping
` : ''}
  vertexNormal: vec3f, // interpolated mesh normal before normal mapping
  sourceOrder: i32,
  shadowOffset: vec3f, // smooth-surface offset for direct-light shadow rays${hasVolumes ? /* wgsl */ `
  volumeSuppressed: bool,` : ''}

  faceNormal: vec3f, // normal of the triangle
  hit: bool,

  tangent: vec3f,
${hasAnisotropyDirections ? /* wgsl */ `
  directionTangent: vec3f,
  directionBitangent: vec3f,
  geometryTangent: vec3f,
  geometryBitangent: vec3f,
` : /* wgsl */ ``}
  uv: vec2f,
  uv1: vec2f,
  vertexColor: vec3f,

  triangleIndex: i32,
  instanceIndex: i32,
  materialIndex: i32,
  barycentrics: vec2f,

  wavelength: f32,
  // RGB channel a spectral path carries, 1 to 3. Zero keeps full RGB.
  spectralChannel: i32,

  mediumType: i32,
  mediumExtinction: vec3f,
  mediumScattering: vec3f,
  mediumAnisotropy: f32,

};

// Texture-resolved OpenPBR inputs used by the surface integrator. The storage
// buffer keeps its compact legacy layout; getMaterial() is the compatibility
// boundary that maps it to these canonical names.
struct OpenPbrResolvedMaterial {
  baseColor: vec3f,
  transmissionWeight: f32,

  emission: vec3f,
  specularAnisotropy: f32,

  baseMetalness: f32,
  specularIor: f32,
  specularRoughness: f32,${caustics ? /* wgsl */ `
  causticRoughness: f32,
  causticNormalMapped: bool,` : ''}

  transmissionDispersionScale: f32,
  dispersionAbbeNumber: f32,
  thinFilmThickness: f32,
  thinFilmIor: f32,
  thinFilmWeight: f32,

  // Medium
  mediumType: i32,
  mediumExtinction: vec3f,
  mediumScattering: vec3f,
  mediumAnisotropy: f32,

  baseWeight: f32,
  diffuseRoughness: f32,
  specularWeight: f32,
  specularColor: vec3f,
  subsurfaceWeight: f32,
  subsurfaceColor: vec3f,
  transmissionColor: vec3f,
  fuzzWeight: f32,
  fuzzColor: vec3f,
  fuzzRoughness: f32,
  coatWeight: f32,
  coatColor: vec3f,
  coatRoughness: f32,
  coatAnisotropy: f32,
${hasAnisotropyDirections ? /* wgsl */ `
  anisotropyDirection: vec2f,
  anisotropyDirectionEnabled: ${materialHooks.graph || materialHooks.materialXNormals ? "u32" : "bool"},
  coatAnisotropyRotation: f32,
${hasAnisotropyDirections ? /* wgsl */ `
  directionTangent: vec3f,
  directionBitangent: vec3f,
  geometryTangent: vec3f,
  geometryBitangent: vec3f,
` : /* wgsl */ ``}
` : /* wgsl */ ``}
${hasCoatNormals ? /* wgsl */ `
  coatNormal: vec3f,
  coatNormalEnabled: bool,
  geometricNormal: vec3f, // face normal oriented toward the view
` : ''}
  coatIor: f32,
  coatDarkening: f32,

  // Alpha
  alpha: f32,
  ${hasSceneAlpha ? 'alphaMode: i32,' : ''}

  materialType: i32,

  bevel: f32,

  relativeIor: f32,
  inside: bool,

  alphaX: f32,
  alphaY: f32,
  thinWalled: bool,
};

struct Path {${hasVolumes ? /* wgsl */ `
  volumeScattered: bool,` : ''}
  // Sticky for this path: an SSS walk must retain its chance to reach the boundary.
  scatteringMediumEntered: bool,
  hitLight: bool,
  ray: Ray,
  li: vec3f,
  alpha: f32,
  beta: vec3f,
  fromEye: bool,
  abort: bool,
  scatteringPdf: f32,
  scatteringIsDelta: bool,
  isNextRefraction: bool,${lightTree ? '\n  lightTreeOrigin: vec3f,' : ''}${caustics ? /* wgsl */ `
  causticK: u32,
  causticSingleT: bool,
  causticReceiverPrimary: bool,
  causticHasReceiver: bool,
  causticPhotonReceiver:bool,
  causticMneeReceiver: bool,` : ''}
};
// Keep the scattering ray fixed. Continue in increasing hit order, including
// other surfaces at exactly the same distance, without a spatial offset.
fn continueAlpha(ray: Ray, si: SurfaceInteraction) -> Ray {
  return Ray(ray.o, si.rayT, ray.d, si.sourceOrder);
}
${radianceOutputs ? `
var<private> primarySpecularDirect: vec3f;
var<private> primaryContinuationStart: vec3f;
var<private> primarySpecularFraction: vec3f;

fn resetRadianceSplit() {
  primarySpecularDirect = vec3f(0.0);
  primaryContinuationStart = vec3f(0.0);
  primarySpecularFraction = vec3f(0.0);
}
` : ''}
struct LightSampleRec {
  normal: vec3f,
  emission: vec3f,
  direction: vec3f,
  dist: f32,
  pdf: f32,
  // Discrete probability of selecting this light before sampling its
  // conditional point/direction. Light RIS excludes this term from the target
  // and carries it in the unbiased contribution weight instead.
  selectionPmf: f32,
  isDelta: bool,
  // Light source type: environment=0, emissive triangle=1, analytic=2.
  sourceType: u32,
  sourceIndex: u32,
};

struct Light {
  position: vec3f,
  litType: f32,

  emission: vec3f,
  area: f32,

  u: vec3f,
  // Radius for sphere light, spread for rect light
  radiusOrSpread: f32,

  v: vec3f,
  textureIndex: f32,

  selectionPmf: f32,
  _samplingPadding0: f32,
  _samplingPadding1: f32,
  _samplingPadding2: f32,
  iesReference: vec3f,
  _iesPadding: f32,
};

struct EmissiveTriangle {
  p0: vec3f,
  selectionPmf: f32,
  p1: vec3f,
  area: f32,
  p2: vec3f,
  materialIndex: f32,
  uv0: vec2f,
  uv1: vec2f,
  uv2: vec2f,
  secondaryUv0: vec2f,
  secondaryUv1: vec2f,
  secondaryUv2: vec2f,
};

struct LightChoice {
  probability: f32,
  aliasIndex: i32,
  sourceType: i32,
  sourceIndex: i32,
};

${materialBufferWgsl()}

struct CameraUniform {
  viewProjectionInv: mat4x4<f32>,
  viewInv: mat4x4<f32>,
  apertureRadius: f32,
  focusDistance: f32,
  metersPerUnit: f32,${cameraProjectionInverse ? '\n  projectionInv: mat4x4<f32>,' : ''}${rasterWindow ? '\n  rasterWindow: vec4f,' : ''}${cameraProjectionInverse ? `
  openRotation: vec4f,
  openTranslation: vec4f,
  closeRotation: vec4f,
  closeTranslation: vec4f,` : ''}
};

${hasVolumes ? /* wgsl */ `struct VolumeRecord {
  worldToLocal: mat4x4f,
  colorAnisotropy: vec4f,
  params: vec4f,${hasVolumeNoise ? /* wgsl */ `
  noiseSizeOctaves: vec4f,
  noiseOffsetCoverage: vec4f,
  noiseParams: vec4f,` : ''}
}
` : ''}struct RayTraceUniform {
  outputSize: vec2f,
  sampleCount: f32,
  // Nonzero selects the OIDN metal guide rule (docs/technical/metal-denoising-guides.md).
  reflectedMetalGuides: u32,
  scaleOffset: vec4f,
  lightsCount: i32,
  transmissiveOutputAlphaMin: f32,
  jitter: vec2f,
  backgroundColor: vec4f,
  groundedBackgroundParams: vec4f,
  groundedBackgroundCenter: vec2f,
  blasOffset: i32,
  isEmpty: i32,
  bevel: i32,
  dispersionWavelengths: i32,
  envLightPmf: f32,
  lightChoiceCount: i32,
  lightWeightTotal: f32,
  lightSamplingTextureWidth: i32,
  lightChoiceTexelOffset: i32,
  bounces: i32,
  varianceMoments: i32,
  adaptiveSampling: i32,
  clamping: f32,
  directLightCandidates: i32,
  backgroundFlags: i32,
  // Fixed at 4: runtime trip bounds discourage thin-film loop unrolling.
  loopUnrollGuard: u32,
  sceneFeatureFlags: u32,
  sequenceSeed: u32,
  zSobolLogSPP: u32,
  sampleSequenceOffset: u32,
  // Shadow-catcher light table, relative to lightChoiceTexelOffset.
  shadowCatcherChoiceOffset: i32,
  shadowCatcherChoiceCount: i32,
  environmentRotation: mat4x4f,
  backgroundMapTransform: vec4f,
  backgroundMapRotation: mat4x4f,${runtimeVertexLayout ? '\n  vertexLayout0: vec4i,\n  vertexLayout1: vec4i,' : ''}${hasVolumes ? /* wgsl */ `
  volumeCount: i32,
  volumeRecords: array<VolumeRecord, ${MAX_VOLUMES}>,` : ''}
}

// Buffers
@group(0) @binding(0) var<storage, read> bvhBuffer: array<vec4f>;
@group(0) @binding(1) var<storage, read> instancesBuffer: array<vec4f>;
@group(0) @binding(2) var<storage, read> attrBuffers: array<${compactVertices ? 'u32' : hasAnisotropyDirections ? 'vec4f' : 'vec3f'}>;
${vertexAttributeReaders(compactVertices, hasAnisotropyDirections)}
@group(0) @binding(3) var<storage, read> materialsBuffer: array<MaterialBuffer>;

// Textures
@group(1) @binding(0) var mapSampler: sampler;
@group(1) @binding(1) var map: ${independentTextures ? 'binding_array<texture_2d<f32>>' : 'texture_2d_array<f32>'};
// The first NUM_MAPS entries contain atlas placement; the second half stores
// per-texture UV scale/offset; the third block stores the UV channel in x.
@group(1) @binding(3) var<${independentTextures ? 'storage, read' : 'uniform'}> mapInfo: array<vec4f, NUM_MAPS * 3>;
@group(1) @binding(4) var envMap: texture_2d<f32>;
@group(1) @binding(5) var envMapDistribution: texture_2d<f32>;
@group(1) @binding(6) var backgroundMap: texture_2d<f32>;
@group(1) @binding(8) var lightSamplingData: texture_2d<f32>;
@group(1) @binding(9) var openPbrEnergyLut: texture_2d<f32>;
@group(1) @binding(10) var adaptiveSampleTargets: texture_2d<f32>;

fn iesProfileScalar(baseTexel: i32, scalarIndex: i32) -> f32 {
  let texelIndex = baseTexel + scalarIndex / 4;
  let width = rtUniform.lightSamplingTextureWidth;
  let packed = textureLoad(lightSamplingData, vec2i(texelIndex % width, texelIndex / width), 0);
  return packed[scalarIndex % 4];
}

fn sampleIESProfile(baseTexel: i32, uv: vec2f) -> f32 {
  if (baseTexel < 0) { return 1.0; }
  let pixel = fract(uv) * 128.0 - vec2f(0.5);
  let x0 = i32(floor(pixel.x));
  let y0 = i32(floor(pixel.y));
  let fx = fract(pixel.x);
  let fy = fract(pixel.y);
  let xa = select(x0, 127, x0 < 0);
  let xb = select(x0 + 1, 0, x0 >= 127);
  let ya = select(y0, 127, y0 < 0);
  let yb = select(y0 + 1, 0, y0 >= 127);
  let a = iesProfileScalar(baseTexel, ya * 128 + xa);
  let b = iesProfileScalar(baseTexel, ya * 128 + xb);
  let c = iesProfileScalar(baseTexel, yb * 128 + xa);
  let d = iesProfileScalar(baseTexel, yb * 128 + xb);
  return mix(mix(a, b, fx), mix(c, d, fx), fy);
}

fn evaluateSpotEmissionMultiplier(light: Light, lightToSurface: vec3f) -> f32 {
  let axis = normalize(light.u);
  let cosTheta = dot(axis, lightToSurface);
  var cone = select(0.0, 1.0, cosTheta >= light.v.x);
  if (light.v.y > light.v.x + 1e-6) {
    cone = smoothstep(light.v.x, light.v.y, cosTheta);
  }
  if (cone <= 0.0 || light.textureIndex < 0.0) { return cone; }
  let xAxis = light.iesReference;
  let yAxis = cross(axis, xAxis);
  let vertical = acos(clamp(cosTheta, -1.0, 1.0));
  let horizontal = atan2(dot(lightToSurface, yAxis), dot(lightToSurface, xAxis));
  return cone * sampleIESProfile(i32(light.textureIndex), vec2f(vertical / PI, horizontal / TWOPI + 0.5));
}


  
// Uniforms
@group(2) @binding(0) var<uniform> cameraUniform: CameraUniform;
@group(2) @binding(1) var<uniform> rtUniform: RayTraceUniform;

@group(2) @binding(2) var<${analyticLightStorage ? 'storage, read' : 'uniform'}> analyticLights: array<Light${analyticLightStorage ? '' : ', NUM_UNIFORM_LIGHTS'}>;
// TODO uniform must be aligned to 16 bytes.

// Passing a pointer to a nested Ray to a function is not portable to SPIR-V.
fn makeRay(origin: vec3f, direction: vec3f) -> Ray {
  return Ray(origin, 0.0, direction, -1);
}

fn initRay(ray: ptr<function, Ray>, origin: vec3f, direction: vec3f) {
  *ray = makeRay(origin, direction);
}
`;
}

// Query loops retain one live vertex in a function array. The uniform index
// is zero for the guard value of four; its second slot keeps the value
// addressable across traversal and shading instead of expanding every field
// into loop-carried PHIs. Direct templates use their original locals.
export const primaryVariablesFor = (interaction = 'si', storage = 'var si: SurfaceInteraction;', materialStorage = 'var ma: OpenPbrResolvedMaterial;') => /* wgsl */ `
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
