import type {TemporalUpscale} from './interactiveModel.js';
import type Render from '../Render.js';

type Extent = {width: number; height: number};
export const MAX_TEMPORAL_UPSCALE = 3;

export interface InteractiveResolution {
  input: Extent;
  output: Extent;
  frame: Extent;
}

/** Fixed renders have centered raster padding. Reconstruct the padded image and crop only for presentation/readback. */
export function interactiveResolution(render: Render, upscale: TemporalUpscale = 1): InteractiveResolution {
  const input = render._temporalCaptureSize();
  const logical = render._exportCrop ?? input;
  const frame = typeof upscale === 'number' ? {
    width: Math.round(logical.width * upscale), height: Math.round(logical.height * upscale)
  } : {width: upscale.width, height: upscale.height};
  if ((typeof upscale === 'number' && (!Number.isFinite(upscale) || upscale < 1 || upscale > MAX_TEMPORAL_UPSCALE)) ||
    ![frame.width, frame.height].every(Number.isSafeInteger) || frame.width < logical.width || frame.height < logical.height ||
    frame.width > logical.width * MAX_TEMPORAL_UPSCALE || frame.height > logical.height * MAX_TEMPORAL_UPSCALE) {
    throw new RangeError('Temporal reconstruction requires a ratio between 1× and 3× and positive integer output dimensions.');
  }
  const output = {width: Math.round(frame.width * input.width / logical.width),
    height: Math.round(frame.height * input.height / logical.height)};
  if (Math.max(output.width, output.height) > render.engine.device!.limits.maxTextureDimension2D) {
    throw new RangeError('Temporal reconstruction exceeds the WebGPU texture dimension limit.');
  }
  return {input, output, frame};
}

export function sameExtent(a: Extent | undefined, b: Extent) {
  return a?.width === b.width && a.height === b.height;
}
