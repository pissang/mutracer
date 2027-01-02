import type { DenoiseInput } from '../Render.js';
import type { Scene } from '../scene/Scene.js';
import type { TraceSettings } from './renderPipeline.js';
import type { RenderPasses } from './RenderingPipeline.js';

interface TemporalBufferCapture extends DenoiseInput {
  centerRecords?: GPUBuffer;
  reflection?: { radiance: GPUBuffer; albedo: GPUBuffer; records: GPUBuffer; samples: number };
}

/** The capture callback must submit its reads before yielding with these inputs. */
export interface TemporalRecordCapture {
  width: number;
  height: number;
  color: GPUTexture;
  albedo: GPUTexture;
  normal: GPUTexture;
  records: {center: GPUBuffer; material: GPUBufferBinding; samples: number};
  flatBackground?: boolean;
  /** Primary-hit specular radiance and beauty albedo sums, bottom row first; present with temporal reflections. */
  specular?: {radiance: GPUBuffer; albedo: GPUBuffer; samples: number};
  reflection?: never;
}

export type TemporalCaptureInput = TemporalBufferCapture | TemporalRecordCapture;

/** Backend-owned execution and outputs of one resident accumulation. */
export interface TargetPipeline extends RenderPasses {
  captureTemporalInput?(aovs: readonly import('./aov.js').AovKind[],
    capture: (input: TemporalCaptureInput) => Promise<void>, useAovRecords: boolean): Promise<void>;
  composeExternalDenoiseInput?(input: {width: number; height: number; samples: number; color: GPUBuffer; albedo: GPUBuffer; normal: GPUBuffer}, sceneLinear?: boolean): {color: GPUBuffer; albedo: GPUBuffer; normal: GPUBuffer};
  composeExternalHDRDenoisedOutput?(input: GPUBuffer, original: GPUBuffer, output: GPUBuffer, temporalCoverage?: boolean): void;
  setExternalDenoisedOutput?(input: GPUBuffer, displayLinear: boolean, encodedCodes: boolean,
    capturedBaseline?: GPUBuffer): void;
  /** Borrows an HDR reconstruction through the next presentation or accumulation restart. */
  setReconstructedHDR?(texture: GPUTexture): void;
  readOfflineGeometry?(): Promise<ArrayBuffer>;
  setTemporalReflections?(enabled: boolean): void;
  activate(): void;
  invalidateDenoisedOutput(): void;
  /** Refreshes backend timing after structural scene changes; optional without GPU timestamps. */
  invalidateTiming?(): void;
  configure(settings: TraceSettings): void;
  synchronizeBackground(background: Scene['background']): void;
  canCompleteSampleWithin(timeBudgetMs: number): boolean;
  /** Optional WebGPU throughput controls; do not alter the tile budget. */
  setRealtimeBatchBudget?(milliseconds: number): void;
  setRealtimeDeferPostProcess?(defer: boolean): void;
  getDirectLightCandidates?(): number | undefined;
  getRealtimeSampleTime?(): number | undefined;
  getRealtimeTileTime?(): number | undefined;
  /** Stable until consumed or reset. Only batches with a whole sample can wake an interactive render. */
  pendingTraceBatch?(): Promise<void> | undefined;
  /** Offline work that can wake convergence before the next polling turn. */
  pendingTraceChecks?(): Promise<unknown> | undefined;
  whenTraceAvailable?(): Promise<boolean>;
  present(): void;
  readPresentation(): Promise<{width: number; height: number; data: Float32Array}>;
  readonly presentationComplete: boolean;
  readonly presentationDenoised: boolean;
  getMemory(): {width: number; height: number; bytes: number};
}
