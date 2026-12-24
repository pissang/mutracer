import {WEBGPU_RASTER_ALIGNMENT} from '../../../src/renderer/rasterWindow';
import {MAX_TEMPORAL_UPSCALE} from '../../../src/temporal/interactiveResolution';

type Extent = {width: number; height: number};

export function oidn3TraceScale(viewport: Extent, cap: number) {
  const edges = [viewport.width, viewport.height];
  const align = WEBGPU_RASTER_ALIGNMENT;
  // The traced dimensions round up to whole raster tiles. Keep each aligned edge within the model's input range.
  const ceiling = Math.min(...edges.map(edge => Math.floor(edge / align) * align / edge));
  if (!ceiling) return;
  const floor = Math.max(1 / MAX_TEMPORAL_UPSCALE, ...edges.map(edge => {
    const minAligned = Math.ceil(edge / (MAX_TEMPORAL_UPSCALE * align)) * align;
    return (minAligned - align + 1) / edge;
  }));
  return {min: floor, max: Math.min(ceiling, Math.max(floor, cap))};
}
