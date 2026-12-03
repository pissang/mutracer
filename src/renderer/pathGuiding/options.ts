import {GUIDE_DEFAULT_CAPACITY, GUIDE_MAX_COMPONENTS, GUIDE_MAX_DEPTH, GUIDE_MAX_SAMPLES, GUIDE_SAMPLES_PER_LEAF} from './layout.js';

import type {GuideSurfaceSampling} from './config.js';

export const DEFAULT_GUIDE_TRAINING_SAMPLES = 128;
export const DEFAULT_GUIDE_TRAINING_UPDATE_INTERVAL = 0;
export const DEFAULT_GUIDE_SURFACE_SAMPLING: GuideSurfaceSampling = 'ris';

/** Experimental options for learning and sampling a world-space light distribution on WebGPU. */
export interface PathGuidingOptions {
  /** Guide weight in [0, 1). Sets the sampling fraction for the mixture or the radiance weight for surface RIS. Default 0.5. */
  probability?: number;
  /** Surface continuation sampler. RIS evaluates one BSDF and one guide candidate. Default 'ris'. */
  surfaceSampling?: GuideSurfaceSampling;
  /** Also guide rough reflective materials. Default true. */
  glossy?: boolean;
  /** Minimum roughness for guiding, in [0, 1]. The mixture uses specular roughness for glossy surfaces and RIS weights roughness across lobes. Default 0.05. */
  roughnessThreshold?: number;
  /** Train and sample a separate field inside scattering materials. Default true. */
  volume?: boolean;
  /** Use learned radiance and the pixel's running mean to set Russian roulette survival after 16 spp. Default false. */
  guidedRR?: boolean;
  /** Use the incoming radiance PDF to rank multiple direct-light candidates. Default false. */
  incomingRadianceRIS?: boolean;
  /** Reduce the guiding fraction on sparsely sampled or smooth glossy surfaces. Default false. */
  adaptiveAlpha?: boolean;
  /** Guide the first scattering event only. Default false. */
  firstBounceOnly?: boolean;
  /** Multiply the surface field by a cosine approximation before sampling. Default true. */
  cosineProduct?: boolean;
  /** Drop surface proposal components below this fraction of the largest component mass, in [0, 1]. Default 0. */
  minSurfaceComponentWeight?: number;
  /** Maximum directional mixture components learned per leaf, in [1, 32]. Default 32. */
  maxComponents?: number;
  /** Minimum retained positive samples in a leaf for continuation guiding, in [0, 4194304]. Default 0. */
  minGuideSamplesPerLeaf?: number;
  /** Minimum field updates before continuation guiding, in [0, 2147483647]. Default 0. */
  minGuideIterations?: number;
  /** Complete samples per pixel to train before freezing the field, in [0, 2147483647].
   * Zero trains throughout rendering. Default 128. */
  trainingSamples?: number;
  /** Publish the field every N complete spp, an integer in [0, 32].
   * Zero starts with one spp and doubles the batch length up to `trainingBatchSamples`.
   * A final partial batch is published before freezing. Default 0. */
  trainingUpdateInterval?: number;
  /** Maximum training batch length for doubling, in spp in [1, 32]. Default 32. */
  trainingBatchSamples?: number;
  /** Uniformly retain positive surface samples when a batch exceeds capacity, with separate quotas for zero-radiance and volume samples. Default true. */
  uniformOverflow?: boolean;
  /** Maximum positive surface samples per training batch with uniform retention, or total samples with arrival-order retention. An integer in [1, 4194304]. Default 1048576. */
  capacity?: number;
  /** Split a spatial leaf when its retained positive sample count exceeds this threshold, an integer in [1, 4194304]. Default 32000. */
  maxSamplesPerLeaf?: number;
  /** Maximum spatial subdivision rounds per batch, an integer in [0, 32]. Default 32. */
  maxSplitRounds?: number;
  /** Maximum EM iterations per fit, an integer in [1, 100]. Default 100. */
  emIterations?: number;
}

export function normalizePathGuiding(value: boolean | PathGuidingOptions = false): false | Required<PathGuidingOptions> {
  if (value === false) return false;
  const options = value === true ? {} : value;
  const probability = options.probability ?? 0.5;
  const surfaceSampling = options.surfaceSampling ?? DEFAULT_GUIDE_SURFACE_SAMPLING;
  if (surfaceSampling !== 'mixture' && surfaceSampling !== 'ris') {
    throw new RangeError('Path guiding surfaceSampling must be mixture or ris.');
  }
  const roughnessThreshold = options.roughnessThreshold ?? 0.05;
  const minSurfaceComponentWeight = options.minSurfaceComponentWeight ?? 0;
  if (!Number.isFinite(probability) || !(probability >= 0 && probability < 1)) throw new RangeError('Path guiding probability must be in [0, 1).');
  if (!Number.isFinite(roughnessThreshold) || !(roughnessThreshold >= 0 && roughnessThreshold <= 1)) throw new RangeError('Path guiding roughnessThreshold must be in [0, 1].');
  if (!Number.isFinite(minSurfaceComponentWeight) || !(minSurfaceComponentWeight >= 0 && minSurfaceComponentWeight <= 1)) {
    throw new RangeError('Path guiding minSurfaceComponentWeight must be in [0, 1].');
  }
  const integer = (key: 'capacity' | 'maxSamplesPerLeaf' | 'maxSplitRounds' | 'emIterations' |
    'minGuideSamplesPerLeaf' | 'minGuideIterations' | 'trainingSamples' | 'trainingUpdateInterval' | 'trainingBatchSamples' | 'maxComponents',
    fallback: number, minimum: number, maximum: number) => {
    const option = options[key] ?? fallback;
    if (!Number.isInteger(option) || option < minimum || option > maximum) {
      throw new RangeError(`Path guiding ${key} must be an integer in [${minimum}, ${maximum}].`);
    }
    return option;
  };
  return {
    probability,
    surfaceSampling,
    glossy: options.glossy ?? true,
    roughnessThreshold,
    volume: options.volume ?? true,
    guidedRR: options.guidedRR ?? false,
    incomingRadianceRIS: options.incomingRadianceRIS ?? false,
    adaptiveAlpha: options.adaptiveAlpha ?? false,
    firstBounceOnly: options.firstBounceOnly ?? false,
    cosineProduct: options.cosineProduct ?? true,
    minSurfaceComponentWeight,
    maxComponents: integer('maxComponents', GUIDE_MAX_COMPONENTS, 1, GUIDE_MAX_COMPONENTS),
    minGuideSamplesPerLeaf: integer('minGuideSamplesPerLeaf', 0, 0, GUIDE_MAX_SAMPLES),
    minGuideIterations: integer('minGuideIterations', 0, 0, 0x7fffffff),
    trainingSamples: integer('trainingSamples', DEFAULT_GUIDE_TRAINING_SAMPLES, 0, 0x7fffffff),
    trainingUpdateInterval: integer('trainingUpdateInterval', DEFAULT_GUIDE_TRAINING_UPDATE_INTERVAL, 0, 32),
    trainingBatchSamples: integer('trainingBatchSamples', 32, 1, 32),
    uniformOverflow: options.uniformOverflow ?? true,
    capacity: integer('capacity', GUIDE_DEFAULT_CAPACITY, 1, GUIDE_MAX_SAMPLES),
    maxSamplesPerLeaf: integer('maxSamplesPerLeaf', GUIDE_SAMPLES_PER_LEAF, 1, GUIDE_MAX_SAMPLES),
    maxSplitRounds: integer('maxSplitRounds', GUIDE_MAX_DEPTH, 0, GUIDE_MAX_DEPTH),
    emIterations: integer('emIterations', 100, 1, 100)
  };
}
