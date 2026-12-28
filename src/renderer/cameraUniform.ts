import type {RasterProjection} from './rasterWindow.js';

const shutterOffset = 56;
export const browserCameraFloats = shutterOffset + 16;

/** Packs the shared WGSL camera block. Matrices are column-major. */
export function packCameraUniform(
  viewProjectionInverse: Float32Array, cameraWorld: Float32Array,
  apertureRadius: number, focusDistance: number, metersPerUnit: number, projectionInverse?: Float32Array, raster?: RasterProjection,
  shutter?: Float32Array
): Float32Array {
  const values = new Float32Array(projectionInverse ? browserCameraFloats : raster ? 40 : 36);
  for (let i = 0; i < 16; i++) {
    values[i] = viewProjectionInverse[i];
    values[16 + i] = cameraWorld[i];
  }
  values[32] = apertureRadius;
  values[33] = focusDistance;
  values[34] = metersPerUnit;
  if (projectionInverse) values.set(projectionInverse, 36);
  if (raster) values.set([raster.x, raster.y, raster.fullWidth, raster.fullHeight], projectionInverse ? 52 : 36);
  if (projectionInverse && shutter) values.set(shutter, shutterOffset);
  return values;
}
