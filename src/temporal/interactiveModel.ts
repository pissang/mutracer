/** Output enlargement relative to the input render, or exact output dimensions. */
export type TemporalUpscale = number | Readonly<{width: number; height: number}>;

export interface InteractiveTemporalFrameOptions {
  /** Reconstruction scale from 1 to 3, or an exact output size in that range on each axis. Default 1. */
  upscale?: TemporalUpscale;
}

/** Dense top-first, tightly packed float32 guide on the rendering device. */
export interface TemporalModelGuide {
  data: GPUBuffer;
  width: number;
  height: number;
  channels: number;
  format: 'float32';
}

/** GPU inputs for OIDN 3 Temporal. MuTracer generates all guides automatically. */
export interface TemporalModelInputs {
  color: GPUTexture;
  diffuseAlbedo: TemporalModelGuide;
  specularAlbedo: TemporalModelGuide;
  normal: TemporalModelGuide;
  roughness: TemporalModelGuide;
  depth: TemporalModelGuide;
  motion: TemporalModelGuide;
}

/** The GPU-resident interface implemented by the OIDN 3 Temporal WebGPU denoiser. */
export interface InteractiveTemporalModel {
  getDevice(): GPUDevice;
  /** Creates an independent history sharing the model's weights and pipelines. */
  createInstance(): InteractiveTemporalModel;
  /** Prepares the specified input and output sizes without consuming a frame. */
  prepareForImage(width: number, height: number, options: {upscale: {width: number; height: number}}): Promise<void>;
  /** Writes reconstructed RGBA32F radiance and coverage directly into output. */
  denoise(inputs: TemporalModelInputs, options: {jitter: readonly [number, number]; output: GPUTexture}): Promise<unknown>;
  reset(): void;
  dispose(): void;
}
