import type Camera from '../scene/Camera.js';
import type {OfflineAdaptiveSamplingOptions, OfflineVarianceHistory} from './OfflineAdaptiveSampling.js';

/** Deterministic offline execution options. */
export interface ConvergeOptions {
  /** Samples per pixel, an adaptive cap or the fixed-budget average. Required. */ samples: number;
  /** Camera override for this output only, copied on entry. Default committed engine camera. */ camera?: Camera;
  /**
   * On WebGPU, true keeps the requested average spp. An object sets error
   * targets unless fixedBudget is true. False or omitted uses uniform spp.
   * Default undefined.
   */
  adaptiveSampling?: boolean | Omit<OfflineAdaptiveSamplingOptions, 'maxSamples'>;
  /** WebGPU path survival. 'sqrt' keeps more indirect paths at extra cost. Default 'standard'. */ roulette?: 'standard' | 'sqrt';
  /** Sample offset. Defaults to the next unused range in a temporal sequence and 0 otherwise. */ sampleSequenceOffset?: number;
  /** Maximum samples per submission batch. Default 8. */ samplesPerBatch?: number;
  /** WebGPU target batch completion time in milliseconds. Default undefined (fixed batch size). */ targetBatchTimeMs?: number;
  /** Delay between intermediate resolved images in milliseconds. Default undefined (resolve only at the end). */ previewIntervalMs?: number;
  /** Batch progress callback. Default undefined. */ onProgress?: (progress: {stage: 'pilot' | 'final' | 'denoising'; samples: number; targetSamples: number}) => void;
  /** Cancels the task. Default undefined. */ signal?: AbortSignal;
  /** Timeout per stage in milliseconds. Default 600000. */ timeoutMs?: number;
}
/** Result of deterministic offline convergence. */
export interface ConvergeResult {
  samples: number; averageSamplesPerPixel: number; pilotSamples: number;
  varianceHistory?: OfflineVarianceHistory; adaptiveSampling: boolean;
}
