/** Output enlargement relative to the input render, or exact output dimensions. */
export type TemporalUpscale = number | Readonly<{width: number; height: number}>;

export interface TemporalFrameOptions {
  /** Reconstruction scale from 1 to 3, or an exact output size in that range on each axis. Default 1. */
  upscale?: TemporalUpscale;
  /** Cancels the operation at the next safe checkpoint. Default no signal. */
  signal?: AbortSignal;
}

/** Dense top-first, tightly packed float32 guide on the rendering device. */
export interface TemporalModelGuide {
  data: GPUBuffer;
  width: number;
  height: number;
  channels: number;
  format: 'float32';
}

/** GPU inputs for a past-only temporal filter. MuTracer generates all guides automatically. */
export interface TemporalModelInputs {
  /** Scene-linear RGB and coverage alpha. Check `color.format` for the input precision. */
  color: GPUTexture;
  /** Linear diffuse reflectance, three channels. */
  diffuseAlbedo: TemporalModelGuide;
  /** Linear specular reflectance, three channels. */
  specularAlbedo: TemporalModelGuide;
  /** Resolved surface normal, three channels. */
  normal: TemporalModelGuide;
  /** Surface roughness in [0, 1], one channel. */
  roughness: TemporalModelGuide;
  /** Camera-space depth, one channel. Zero denotes background. */
  depth: TemporalModelGuide;
  /**
   * Backward motion in top-first input pixels (XY) and previous minus current depth (Z).
   * For surfaces, a nonpositive previous depth invalidates reprojection.
   * Background Z is negative except for valid OIDN background projections, where it is zero.
   */
  motion: TemporalModelGuide;
}

/** The GPU-resident interface implemented by the OIDN 3 Temporal WebGPU denoiser. */
export interface OIDNTemporalModel {
  getDevice(): GPUDevice;
  /** Creates an independent history sharing the model's weights and pipelines. */
  createInstance(): OIDNTemporalModel;
  /** Prepares the specified input and output sizes without consuming a frame. */
  prepareForImage(width: number, height: number, options: {upscale: {width: number; height: number}}): Promise<void>;
  /** Writes reconstructed RGBA32F radiance and coverage directly into output. */
  denoise(inputs: TemporalModelInputs, options: {jitter: readonly [number, number]; output: GPUTexture; signal?: AbortSignal}): Promise<unknown>;
  reset(): void;
  dispose(): void;
}

/** Dimensions of the GPU inputs and reconstructed output. */
export interface CustomTemporalPrepareContext {
  device: GPUDevice;
  inputSize: Readonly<{width: number; height: number}>;
  outputSize: Readonly<{width: number; height: number}>;
  signal: AbortSignal;
}

/** Borrowed GPU target and the current image's top-first subpixel offset. */
export interface CustomTemporalContext extends CustomTemporalPrepareContext {
  /** RGBA32F output texture; write scene-linear RGB and coverage alpha at every pixel. */
  output: GPUTexture;
  /** Current projected image shift in input pixels. Motion guides exclude this raster jitter. */
  jitter: readonly [number, number];
}

/** A caller-owned GPU temporal filter. Use one instance per independent history. */
export interface CustomTemporalFilter {
  /** Optional allocation before a frame or after a size or device change. Does not consume history. */
  prepare?(context: CustomTemporalPrepareContext): void | Promise<void>;
  /** Consume borrowed input guides and submit the complete output before resolving. Retain only caller-owned resources. */
  denoise(inputs: TemporalModelInputs, context: CustomTemporalContext): void | Promise<void>;
  /** Discard past history after a cut or cancellation. Keep compatible allocations if desired. */
  reset(): void;
}
