import {WEBGPU_RASTER_ALIGNMENT} from '../../../src/renderer/rasterWindow';
import {MAX_TEMPORAL_UPSCALE} from '../../../src/temporal/interactiveResolution';

export type Extent = {width: number; height: number};

export interface PreviewResolution {
  scale: number;
  outputScale: number;
  input: Extent;
  output: Extent;
}

const align = WEBGPU_RASTER_ALIGNMENT;
const rasterEdge = (edge: number, scale: number) => Math.ceil(Math.max(1, Math.round(edge * scale)) / align) * align;

/** Highest scale that fits raster tiles inside both viewport edges. */
export function traceCeiling(viewport: Extent) {
  return Math.min(...[viewport.width, viewport.height].map(edge => Math.floor(edge / align) * align / edge));
}

/** The trace target rounds up to raster tiles. Intermediate outputs also use tiles, except at the viewport boundary. */
export function oidn3Resolution(viewport: Extent, scale: number, outputScale: number): PreviewResolution | undefined {
  const input = {width: rasterEdge(viewport.width, scale), height: rasterEdge(viewport.height, scale)};
  const output = {
    width: Math.min(viewport.width, rasterEdge(viewport.width, outputScale)),
    height: Math.min(viewport.height, rasterEdge(viewport.height, outputScale)),
  };
  if (output.width < input.width || output.height < input.height ||
      output.width > input.width * MAX_TEMPORAL_UPSCALE || output.height > input.height * MAX_TEMPORAL_UPSCALE) return;
  return {scale, outputScale, input, output};
}

export function sameExtent(a: Extent, b: Extent) { return a.width === b.width && a.height === b.height; }
export function pixels(size: Extent) { return size.width * size.height; }
