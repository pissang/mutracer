import type {OIDNPriority} from '../oidn.js';
import type {DenoiseSchedule, Denoiser} from '../Render.js';
import type {JNLMDenoiser} from './jnlm.js';

export interface OIDNWebGPUData {
  data: GPUBuffer | GPUTexture;
  width: number;
  height: number;
}
export interface OIDNWebGPUOutputData {
  data: GPUBuffer;
  width: number;
  height: number;
}

export interface OIDNWeb {
  auxiliaryDenoisers?: {
    albedo: OIDNWeb;
    normal: OIDNWeb;
  };
  denoise(inputs: {
    color: OIDNWebGPUData;
    albedo?: OIDNWebGPUData;
    normal?: OIDNWebGPUData;
  }, options: {
    signal: AbortSignal;
    denoiseAlpha?: boolean;
    priority?: OIDNPriority;
    scheduling?: 'animation-frame' | 'event-loop';
    progress?: (part: {output: OIDNWebGPUOutputData; index: number; count: number}) => void;
  }): Promise<{output: OIDNWebGPUOutputData}>;
}

export function oidnImageOptions(schedule: DenoiseSchedule, priority?: OIDNPriority) {
  return {priority: priority ?? (schedule === 'every-sample' ? 'throughput' : 'responsive')} as const;
}

/** Explicit private dispatch; built-ins do not implement the public custom interface. */
export type DenoiserHandle =
  | {kind: 'jnlm'; denoiser: JNLMDenoiser}
  | {kind: 'oidn'; denoiser: OIDNWeb; sceneLinear: boolean; priority?: OIDNPriority; aux?: boolean}
  | {kind: 'custom'; denoiser: Denoiser; aovs?: readonly import('./aov.js').AovKind[]};
