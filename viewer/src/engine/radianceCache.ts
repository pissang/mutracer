import type { Render } from '@meimu/mutracer';
import { internalRenderPathGuiding, type WGPUPathGuidingOptions } from '../../../src/renderer/WGPUPathGuiding.js';

const previewCache: WGPUPathGuidingOptions = {radianceCache: 1, cacheTail: true};
const finalCache: WGPUPathGuidingOptions = {radianceCache: 1, cacheSchedule: 64};

export function configureRadianceCache(render: Render, enabled: boolean, final = false) {
  if (enabled) internalRenderPathGuiding.set(render, final ? finalCache : previewCache);
  else internalRenderPathGuiding.delete(render);
}
