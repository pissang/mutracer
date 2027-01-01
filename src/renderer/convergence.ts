import type Camera from '../scene/Camera.js';
import type {OfflineAdaptiveSamplingOptions, OfflineVarianceHistory} from './OfflineAdaptiveSampling.js';

/** Execution overrides for one refine call. Accumulated samples are retained. */
export interface RefineOptions {
  /** @internal A preview is not the end of the render. */ deferPrefetch?: boolean;
  /** Batch several samples in this call. Default this render's batchSamples. */ batchSamples?: boolean;
  /** @deprecated Use refineUntil. Positive finite WebGPU queue budget in milliseconds, capped by timeBudgetMs. Default timeBudgetMs. */ targetBatchTimeMs?: number;
  /** @deprecated Use refineUntil. Leave the displayed image unchanged between display frames. The next presentation or pixel read updates it once with every new sample. Default false. */ deferResolve?: boolean;
}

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

// Browsers throttle nested timers. Wake as soon as the GPU results can be
// checked, but keep checking for disposal, input changes and device loss
// even when the driver stops responding.
const maxTraceWaitMs = 50;
export function waitForTraceProgress(checks: Promise<unknown> | undefined, deadline: number, signal?: AbortSignal) {
  if (!checks) return new Promise<void>(resolve => setTimeout(resolve, 0));
  return new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', wake);
    };
    const wake = () => { cleanup(); resolve(); };
    const timer = setTimeout(wake, Math.min(deadline - performance.now(), maxTraceWaitMs));
    if (signal?.aborted) return wake();
    signal?.addEventListener('abort', wake, {once: true});
    checks.then(wake, error => { cleanup(); reject(error); });
  });
}

// Submission and publication can be separate calls when a material queue
// needs a GPU receipt. Shader waits before submission do not count.
export class OfflineBatch {
  private submittedAt?: number;
  size: number;

  constructor(private limit: number, cap: number, private targetMs?: number) {
    this.size = targetMs ? 1 : Math.min(limit, cap);
  }

  submitted(start: number, checks?: Promise<unknown>) {
    if (checks) this.submittedAt ??= start;
    return checks;
  }

  complete(start: number, count: number) {
    if (!this.targetMs) return;
    const elapsed = Math.max(1, performance.now() - (this.submittedAt ?? start));
    this.submittedAt = undefined;
    const desired = Math.round(this.targetMs * count / elapsed);
    this.size = Math.max(1, Math.min(this.limit, this.size * 2, desired));
  }
}
