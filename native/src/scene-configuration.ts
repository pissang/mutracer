import type {copyTraceUniform} from '../../src/renderer/wgpuSceneUniform.js';
import type {LightSamplingMode} from '../../src/renderer/lightConstants.js';
import {SETTINGS as S, LIGHT_SAMPLING, VOLUME_LIGHT, WORD_BYTES} from './layout.js';
import {samplingFlags} from '../../src/renderer/WGPUSceneFeatures.js';
import {normalizeBounces} from '../../src/renderer/pathLimits.js';
import {normalizeBevelSamples, normalizeDirectLightCandidates} from '../../src/renderer/renderingLimits.js';
import {traceSampling, writeTraceQuality, writeTraceSampling} from '../../src/renderer/sceneAssembly.js';

export function defaultSceneConfiguration() {
  return {volumeLightSamples: VOLUME_LIGHT.DEFAULT as number | 'auto', lightSampling: 'auto' as LightSamplingMode, bounces: 6, directLightCandidates: 2, bevelSamples: 8, clamping: 0, transmissiveAlphaMin: 1,
    textureDimension: 16384, textureBindings: 0, textureBudgetBytes: 3 * 1024 * 1024 * 1024, causticFlags:0,lightPhotons:0,photonMapPhotons:0,photonMapRadius:0,sequenceOffset: 0, sampling: traceSampling('sobol', 64, 12345), variants: 15};
}
export function decodeSceneConfiguration(bytes: Uint8Array) {
  if (bytes.byteLength !== S.WORDS * WORD_BYTES) throw new Error('Invalid render settings size');
  const u = new Uint32Array(bytes.buffer, bytes.byteOffset, S.WORDS), f = new Float64Array(bytes.buffer, bytes.byteOffset, S.WORDS / 2);
  if (u[S.STRUCT_SIZE] !== S.WORDS * WORD_BYTES || u[S.SAMPLING_PATTERN] > 2) throw new Error('Invalid render settings');
  if (!Number.isFinite(f[S.CLAMPING / 2]) || !Number.isFinite(f[S.TRANSMISSIVE_ALPHA_MIN / 2]))
    throw new Error('Clamping and transmissive alpha settings must be finite');
  const radius=new Float32Array(bytes.buffer,bytes.byteOffset+S.PHOTON_MAP_RADIUS*4,1)[0];
  if((u[S.CAUSTIC_FLAGS]&~15)||((u[S.CAUSTIC_FLAGS]&8)&&!(u[S.CAUSTIC_FLAGS]&1))||!Number.isFinite(radius)||radius<0)throw new Error('Invalid caustic settings');
  const pattern = u[S.SAMPLING_PATTERN] === 0 ? 'sobol' : u[S.SAMPLING_PATTERN] === 1 ? 'zsobol' : 'random';
  const requestedTextureBudget = f[S.TEXTURE_BUDGET_BYTES / 2];
  const textureBudgetBytes = requestedTextureBudget === 0 ? defaultSceneConfiguration().textureBudgetBytes : requestedTextureBudget;
  if (!Number.isSafeInteger(textureBudgetBytes) || textureBudgetBytes < 1024 * 1024 || textureBudgetBytes >= 2 ** 32) throw new Error('Invalid material texture budget');
  // The private wire uses -1 for auto. Every unsigned SDK count keeps its usual clamp.
  const candidates = f[S.DIRECT_LIGHT_CANDIDATES / 2];
  const flags = u[S.VARIANTS];
  const lightSampling: LightSamplingMode = flags & LIGHT_SAMPLING.TREE ? 'tree' : flags & LIGHT_SAMPLING.ALIAS ? 'alias' : 'auto';
  // Zero-initialized SDK flags keep the default. All three bits set selects adaptive sampling.
  const budget = flags & VOLUME_LIGHT.MASK;
  const volumeLightSamples: number | 'auto' = budget === VOLUME_LIGHT.MASK ? 'auto' :
    (budget >>> VOLUME_LIGHT.SHIFT) || VOLUME_LIGHT.DEFAULT;
  return {volumeLightSamples, lightSampling, textureBudgetBytes, textureDimension: u[S.TEXTURE_DIMENSION] || 16384, textureBindings: u[S.TEXTURE_BINDINGS], bounces: normalizeBounces(f[S.BOUNCES / 2]), directLightCandidates: candidates === -1 ? -1 : normalizeDirectLightCandidates(candidates),
    bevelSamples: normalizeBevelSamples(f[S.BEVEL_SAMPLES / 2]), clamping: f[S.CLAMPING / 2], transmissiveAlphaMin: f[S.TRANSMISSIVE_ALPHA_MIN / 2],
    causticFlags:u[S.CAUSTIC_FLAGS],lightPhotons:u[S.LIGHT_PHOTONS],photonMapPhotons:u[S.PHOTON_MAP_PHOTONS],photonMapRadius:new Float32Array(bytes.buffer,bytes.byteOffset+S.PHOTON_MAP_RADIUS*4,1)[0],sequenceOffset: u[S.SEQUENCE_OFFSET], sampling: traceSampling(pattern, u[S.MAX_SAMPLES], u[S.SEED]), variants: flags & ~(LIGHT_SAMPLING.TREE | LIGHT_SAMPLING.ALIAS | VOLUME_LIGHT.MASK)};
}

/** Trace-uniform fields owned by one target: size, sampling and per-render quality. */
export function writeTargetTrace(views: ReturnType<typeof copyTraceUniform>['views'],
  configuration: ReturnType<typeof defaultSceneConfiguration>, width: number, height: number, qualityFlags: number,
  autoCandidates: number, hasVolumes: boolean) {
  views.outputSize.set([width, height]); views.scaleOffset.set([1, 1, 0, 0]); views.jitter.set([0, 0]);
  writeTraceSampling(views, configuration.sampling);
  if (hasVolumes) {
    views.sceneFeatureFlags[0] = samplingFlags(views.sceneFeatureFlags[0], false, configuration.volumeLightSamples);
  }
  views.clamping[0] = configuration.clamping; views.transmissiveOutputAlphaMin[0] = configuration.transmissiveAlphaMin;
  views.sampleSequenceOffset[0] = configuration.sequenceOffset;
  writeTraceQuality(views, {bounces: configuration.bounces, bevel: !!(qualityFlags & 1), dispersionWavelengths: qualityFlags & 2 ? 3 : 1,
    directLightCandidates: configuration.directLightCandidates === -1 ? autoCandidates : configuration.directLightCandidates});
}
