import type {RenderRegion} from '../Render.js';
import type Camera from '../scene/Camera.js';

type Size = {width: number; height: number};
export type OutputCrop = Size & {x?: number; y?: number};

/** Local origin in the full ray grid, counted from the bottom row. */
export interface RasterProjection extends Size {
  x: number;
  y: number;
  fullWidth: number;
  fullHeight: number;
}

/** The projection window and requested top-first output crop. */
export interface RasterWindow extends RasterProjection {
  crop: RenderRegion;
}

export const WEBGPU_RASTER_ALIGNMENT = 16;
// Keep the phase of the 16-pixel tiles and the coarsest display motion grid
// (3 pixels at 1/8 resolution). Match native RenderRegion::window.
const WEBGPU_REGION_ORIGIN_ALIGNMENT = 48;

export function validateRegion(region: RenderRegion, full: Size): Readonly<RenderRegion> {
  if (!region || ![full.width, full.height, region.x, region.y, region.width, region.height].every(Number.isSafeInteger) ||
      region.x < 0 || region.y < 0 || region.width < 1 || region.height < 1 ||
      region.x + region.width > full.width || region.y + region.height > full.height) {
    throw new RangeError('region must be an integer rectangle inside the fixed render dimensions.');
  }
  return Object.freeze({x: region.x, y: region.y, width: region.width, height: region.height});
}

export function rasterWindow(full: Size, region: Readonly<RenderRegion>, margin: number, backend: 'webgpu' | 'webgl'): RasterWindow {
  const alignment = backend === 'webgpu' ? WEBGPU_RASTER_ALIGNMENT : 1;
  const originAlignment = backend === 'webgpu' ? WEBGPU_REGION_ORIGIN_ALIGNMENT : 1;
  const roundUp = (value: number) => Math.ceil(value / alignment) * alignment;
  const roundDown = (value: number) => Math.floor(value / originAlignment) * originAlignment;
  const fullWidth = roundUp(full.width), fullHeight = roundUp(full.height);
  const left = region.x + Math.floor((fullWidth - full.width) / 2);
  const top = region.y + Math.floor((fullHeight - full.height) / 2);
  const x = Math.max(0, roundDown(left - margin));
  const y = Math.max(0, roundDown(top - margin));
  const width = Math.min(fullWidth, roundUp(left + region.width + margin)) - x;
  const height = Math.min(fullHeight, roundUp(top + region.height + margin)) - y;
  return {x, y: fullHeight - y - height, width, height, fullWidth, fullHeight,
    crop: {x: left - x, y: top - y, width: region.width, height: region.height}};
}

/** Map full-frame clip coordinates to the local grid used by motion and history. */
export function windowProjection(camera: Camera, window: RasterProjection) {
  const matrix = camera.getProjectionMatrix(window.fullWidth / window.fullHeight);
  const sx = window.fullWidth / window.width, sy = window.fullHeight / window.height;
  const tx = sx - 1 - 2 * window.x / window.width, ty = sy - 1 - 2 * window.y / window.height;
  for (let column = 0; column < 16; column += 4) {
    matrix[column] = sx * matrix[column] + tx * matrix[column + 3];
    matrix[column + 1] = sy * matrix[column + 1] + ty * matrix[column + 3];
  }
  return matrix;
}
