import type {OIDNTiling} from '../oidn.js';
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
    tiling?: OIDNTiling;
    tileOverlap?: number;
    scheduling?: 'animation-frame' | 'event-loop';
    progress?: (
      outputData: OIDNWebGPUOutputData,
      tileData: OIDNWebGPUOutputData | undefined,
      tile: { x: number; y: number; width: number; height: number },
      currentIdx: number,
      totalIdx: number
    ) => void;
  }): Promise<{output: OIDNWebGPUOutputData}>;
}

export function oidnImageOptions(schedule: DenoiseSchedule, tiling?: OIDNTiling) {
  return {
    tiling: tiling ?? (schedule === 'every-sample' ? 'none' : undefined),
    tileOverlap: schedule === 'converged' ? undefined : 80
  } as const;
}

/** Explicit private dispatch; built-ins do not implement the public custom interface. */
export type DenoiserHandle =
  | {kind: 'jnlm'; denoiser: JNLMDenoiser}
  | {kind: 'oidn'; denoiser: OIDNWeb; sceneLinear: boolean; tiling?: OIDNTiling; aux?: boolean}
  | {kind: 'custom'; denoiser: Denoiser; aovs?: readonly import('./aov.js').AovKind[]};
