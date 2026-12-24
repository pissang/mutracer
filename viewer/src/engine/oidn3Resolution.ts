import {WEBGPU_RASTER_ALIGNMENT} from '../../../src/renderer/rasterWindow';

type Extent = {width: number; height: number};

const COPY_ROW_ALIGNMENT = 256;
const RGBA32_BYTES = 16;
const MAX_RECONSTRUCTION_RATIO = 3;

export function oidn3TraceScale(viewport: Extent, cap: number) {
  const edges = [viewport.width, viewport.height];
  const align = WEBGPU_RASTER_ALIGNMENT;
  // The traced dimensions round up to whole raster tiles. Keep each aligned edge within the model's input range.
  const ceiling = Math.min(...edges.map(edge => Math.floor(edge / align) * align / edge));
  if (!ceiling) return;
  const floor = Math.max(1 / MAX_RECONSTRUCTION_RATIO, ...edges.map(edge => {
    const minAligned = Math.ceil(edge / (MAX_RECONSTRUCTION_RATIO * align)) * align;
    return (minAligned - align + 1) / edge;
  }));
  return {min: floor, max: Math.min(ceiling, Math.max(floor, cap))};
}

export function oidn3OutputLayout(input: Extent, viewport: Extent, limits: Pick<GPUSupportedLimits,
  'maxTextureDimension2D' | 'maxBufferSize' | 'maxStorageBufferBindingSize'>) {
  const {width, height} = viewport;
  if (width < input.width || height < input.height || width > input.width * MAX_RECONSTRUCTION_RATIO ||
      height > input.height * MAX_RECONSTRUCTION_RATIO) throw new Error('Viewport reconstruction requires a ratio between 1× and 3×.');
  const rowStride = Math.ceil(width * RGBA32_BYTES / COPY_ROW_ALIGNMENT) * COPY_ROW_ALIGNMENT;
  const bytes = rowStride * height;
  if (Math.max(width, height) > limits.maxTextureDimension2D || bytes > Math.min(limits.maxBufferSize, limits.maxStorageBufferBindingSize)) {
    throw new Error('OIDN 3 reconstruction at viewport size exceeds WebGPU limits.');
  }
  return {width, height, rowStride, bytes};
}
