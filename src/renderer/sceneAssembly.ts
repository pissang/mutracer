import {writeTreeWeights} from './lightTree.js';
import type {LightHitTree} from './lightHitTree.js';
import type {AnalyticLightState} from './analyticLightState.js';
import {retainedShaderCapacity} from './shaderCapacity.js';
import {makeRayTraceUniform, packWgpuAnalyticLights} from './wgpuSceneUniform.js';
import {normalizeBounces, MAX_PATH_EVENTS_NATIVE} from './pathLimits.js';
import {normalizeDirectLightCandidates, DEFAULT_BEVEL_SAMPLES, DEFAULT_DIRECT_LIGHT_CANDIDATES} from './renderingLimits.js';
import {samplingPatternCode, zSobolLog2SPP, type SamplingPattern} from './sampling.js';
import {EMITTER_GRAPH_TEXELS, EMITTER_TEXELS} from './lightConstants.js';
import {LightChoiceBuffer, buildLightAliasTable, filteredLightTable, lightProbabilities, buildShadowCatcherLightAliasTable, estimateAnalyticLightPower, packEmissiveTriangles, packIESProfiles,
  LIGHT_CHOICE_ENVIRONMENT, LIGHT_CHOICE_ANALYTIC, LIGHT_CHOICE_EMISSIVE_TRIANGLE,
  LIGHT_DOMAIN_ENVIRONMENT, LIGHT_DOMAIN_INFINITE, LIGHT_DOMAIN_LOCAL_AND_EMISSIVE,
  type EmissiveTriangle} from './lightSampling.js';

type TraceViews = ReturnType<typeof makeRayTraceUniform>['views'];

export function initialSceneConstants(): Record<string, boolean | number> {
  return {USE_BACKGROUND: false, USE_BACKGROUND_MAP: false, USE_GROUNDED_BACKGROUND: false,
    SAMPLING_PATTERN: 0, BEVEL_SAMPLES: DEFAULT_BEVEL_SAMPLES};
}

export function sceneTraversalConstants(tlas: number, blas: number, previous: Record<string, boolean | number> = {}) {
  return {TLAS_STACK_SIZE: retainedShaderCapacity(tlas, Number(previous.TLAS_STACK_SIZE ?? 0)),
    BLAS_STACK_SIZE: retainedShaderCapacity(blas, Number(previous.BLAS_STACK_SIZE ?? 0), 32)};
}

export function writeTraceQuality(views: TraceViews, options: {bounces: number; bevel: boolean; dispersionWavelengths: 1 | 3; directLightCandidates: number}, maxPathEvents = MAX_PATH_EVENTS_NATIVE) {
  // The AOT caller retains its existing 20-event contract; WebGPU opts into 50.
  views.bounces[0] = normalizeBounces(options.bounces, maxPathEvents);
  views.bevel[0] = Number(options.bevel);
  views.dispersionWavelengths[0] = options.dispersionWavelengths;
  views.directLightCandidates[0] = normalizeDirectLightCandidates(options.directLightCandidates);
}

export function traceSampling(pattern: SamplingPattern, maxSamples: number, sequenceSeed: number) {
  const code = samplingPatternCode(pattern);
  return {code, logSPP: zSobolLog2SPP(code === 1 ? maxSamples - 1 : maxSamples), seed: sequenceSeed >>> 0};
}
export function writeTraceSampling(views: TraceViews, sampling: ReturnType<typeof traceSampling>) {
  views.sequenceSeed[0] = sampling.seed; views.zSobolLogSPP[0] = sampling.logSPP;
}

// A continuous tree interval lets stratified candidates cover the distant
// branch. Only the remaining environment and mesh choices need an alias
// table. The catcher keeps its own original environment and analytic weights.
function lightTables(choices: LightChoiceBuffer, spatial: boolean, scratch?: LightChoiceBuffer) {
  const catcher = buildShadowCatcherLightAliasTable(choices, scratch);
  const filtered = spatial ? filteredLightTable(choices, LIGHT_CHOICE_ANALYTIC) : undefined;
  const main = filtered ?? buildLightAliasTable(choices);
  const distribution = spatial ? lightProbabilities(choices) : {totalWeight: main.totalWeight, pmfs: main.pmfs};
  const catcherDistribution = spatial && !catcher ? buildLightAliasTable(choices) : catcher;
  return {main, distribution, catcherDistribution};
}

// The Web path may reuse its choice/texture scratch allocations. Native consumes
// exactly the same assembly without a GPU device, canvas or browser light facade.
export function prepareSceneLightSampling(lights: AnalyticLightState[], emissive: EmissiveTriangle[], environmentPower: number,
  maxDimension: number, choices = new LightChoiceBuffer(), scratch?: Float32Array, catcherChoices?: LightChoiceBuffer, emissiveInstanceIndices = false,
  hitTree?: LightHitTree) {
  choices.reserve(1 + lights.length + emissive.length);
  choices.push(LIGHT_CHOICE_ENVIRONMENT, 0, environmentPower);
  const beforeAnalytic = choices.count;
  for (let i = 0; i < lights.length; i++) choices.push(LIGHT_CHOICE_ANALYTIC, i, estimateAnalyticLightPower(lights[i]));
  const active = choices.count - beforeAnalytic;
  const inactive = lights.length - active;
  for (let i = 0; i < emissive.length; i++) choices.push(LIGHT_CHOICE_EMISSIVE_TRIANGLE, i, emissive[i].area * emissive[i].samplingLuminance);
  const tree = hitTree?.update(lights, active);
  const spatial = !!tree && !!hitTree?.spatial;
  const {main, distribution, catcherDistribution} = lightTables(choices, spatial, catcherChoices);
  const shadowCatcherChoiceOffset = catcherDistribution ? Math.max(main.pmfs.length, 1) : 0;
  const shadowCatcherChoiceCount = catcherDistribution ? catcherDistribution.pmfs.length : choices.count;
  const domains = {environment: {count: 0, weight: 0, pmf: 0}, infinite: {count: 0, weight: 0, pmf: 0}, localAndEmissive: {count: 0, weight: 0, pmf: 0}};
  const domainList = [domains.environment, domains.infinite, domains.localAndEmissive];
  const analyticPmfs = new Array<number>(lights.length).fill(0);
  let environmentPmf = 0;
  for (let i = 0; i < choices.count; i++) {
    const type = choices.sourceTypes[i], source = choices.sourceIndices[i], pmf = distribution.pmfs[i];
    const domainIndex = type === LIGHT_CHOICE_ENVIRONMENT ? LIGHT_DOMAIN_ENVIRONMENT :
      type === LIGHT_CHOICE_ANALYTIC && lights[source]?.type === 'DirectionalLight' ? LIGHT_DOMAIN_INFINITE : LIGHT_DOMAIN_LOCAL_AND_EMISSIVE;
    const domain = domainList[domainIndex]; domain.count++; domain.weight += choices.weights[i]; domain.pmf += pmf;
    if (type === LIGHT_CHOICE_ENVIRONMENT) environmentPmf = pmf;
    else if (type === LIGHT_CHOICE_ANALYTIC) analyticPmfs[source] = pmf;
    else emissive[source].selectionPmf = pmf;
  }
  const emissiveTexels = emissive.length * (emissiveInstanceIndices ? EMITTER_GRAPH_TEXELS : EMITTER_TEXELS);
  const choiceOffset = emissiveTexels + (tree ? tree.length / 4 : 0);
  // Keep texture dimensions, tree addresses and IES offsets stable within
  // a selection mode. Only the active entries participate in either alias table.
  const reserved = tree ? inactive * (catcherDistribution && !spatial ? 2 : 1) : 0;
  const choiceTexels = Math.max((catcherDistribution ? shadowCatcherChoiceOffset + shadowCatcherChoiceCount : choices.count) + reserved, 1);
  const profileStart = choiceOffset + choiceTexels;
  const profiles = packIESProfiles(lights, profileStart), totalTexels = Math.max(profileStart + profiles.texelCount, 1);
  const width = Math.min(maxDimension, Math.max(16, Math.ceil(Math.sqrt(totalTexels) / 16) * 16));
  const height = Math.ceil(totalTexels / width);
  if (height > maxDimension) throw new Error('Too many emissive triangles for the light sampling texture.');
  const lightData = scratch?.length === width * height * 4 ? scratch : new Float32Array(width * height * 4);
  lightData.fill(0);
  if (emissive.length) packEmissiveTriangles(emissive, lightData, emissiveInstanceIndices);
  if (tree) lightData.set(tree, emissiveTexels * 4);
  if (spatial) {
    const otherMass = distribution.totalWeight ? main.totalWeight / distribution.totalWeight : 0;
    writeTreeWeights(lightData, emissiveTexels, choiceOffset, analyticPmfs, otherMass);
  }
  new Uint32Array(lightData.buffer).set(main.choices, choiceOffset * 4);
  if (catcherDistribution && shadowCatcherChoiceCount) {
    new Uint32Array(lightData.buffer).set(catcherDistribution.choices, (choiceOffset + shadowCatcherChoiceOffset) * 4);
  }
  lightData.set(profiles.data, profileStart * 4);
  return {lightData, lightWidth: width, lightHeight: height, analyticPmfs, profiles, environmentPmf,
    choiceCount: choices.count, totalWeight: distribution.totalWeight, emissiveTexels, choiceOffset, domains,
    shadowCatcherChoiceOffset, shadowCatcherChoiceCount};
}

// The choice buffer contains only sources with nonzero sampling weight.
export function autoDirectLightCandidates(lights: AnalyticLightState[], choices: LightChoiceBuffer) {
  let analyticCount = 0;
  let soleLight: AnalyticLightState | undefined;
  for (let i = 0; i < choices.count; i++) {
    if (choices.sourceTypes[i] === LIGHT_CHOICE_EMISSIVE_TRIANGLE) return DEFAULT_DIRECT_LIGHT_CANDIDATES;
    if (choices.sourceTypes[i] === LIGHT_CHOICE_ANALYTIC) {
      analyticCount++;
      soleLight = lights[choices.sourceIndices[i]];
    }
  }
  if (analyticCount === 1 && soleLight) {
    if (soleLight.type === 'DirectionalLight') return 1;
    if (choices.count === 1 && (soleLight.type === 'SphereLight' || soleLight.type === 'SpotLight') && soleLight.radius === 0) return 1;
  }
  if (analyticCount >= 16 && analyticCount === choices.count) return 8;
  return DEFAULT_DIRECT_LIGHT_CANDIDATES;
}

export function writeTraceLighting(views: TraceViews, data: {environmentPmf: number; choiceCount: number; totalWeight: number; lightWidth: number; choiceOffset: number;
  shadowCatcherChoiceOffset: number; shadowCatcherChoiceCount: number}) {
  views.envLightPmf[0] = data.environmentPmf; views.lightChoiceCount[0] = data.choiceCount;
  views.shadowCatcherChoiceOffset[0] = data.shadowCatcherChoiceOffset; views.shadowCatcherChoiceCount[0] = data.shadowCatcherChoiceCount;
  views.lightWeightTotal[0] = data.totalWeight; views.lightSamplingTextureWidth[0] = data.lightWidth;
  views.lightChoiceTexelOffset[0] = data.choiceOffset;
}

export function packSceneAnalyticLights(lights: AnalyticLightState[], textureIndices: number[], pmfs: number[], profileOffset: (index: number) => number) {
  return packWgpuAnalyticLights(lights, textureIndices, pmfs, profileOffset);
}
