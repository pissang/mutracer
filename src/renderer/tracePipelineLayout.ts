import {GUIDE_OFFSET_BINDING} from './guideLayout.js';
import type {WGPUShaderCache} from './WGPUShaderCache.js';
import {bindlessBindGroupLayouts} from './wgpuBindlessSource.js';
import {rayTraceBindGroupLayouts} from './sceneLayoutSchema.js';
import {resourceTableLayout} from './wgpuBindless.js';
import {RADIANCE_CACHE_BINDING, RADIANCE_CACHE_LIMIT_BINDING} from './wgsl/radianceCache.wgsl.js';
import {CONTINUATION_BINDING} from './volumeContinuation.js';

/** Storage buffers per compute stage that the trace pass needs with reflection capture. */
export function reflectionCaptureStorageBuffers(bindless: boolean) { return bindless ? 11 : 10; }

export function tracePipelineLayout(cache: WGPUShaderCache, continuation: boolean, bindless: boolean, photonMapping: boolean, captureReflections: boolean, radianceCache: boolean, guide = false) {
  const descriptor = {
    label: 'Ray Trace Pipeline Layout',
    bindGroupLayouts: (bindless ? bindlessBindGroupLayouts() : rayTraceBindGroupLayouts()).map(
      (layout, index) => {
        if (index === (bindless ? 1 : 2)) layout = {
          ...layout,
          entries: Array.from(layout.entries, entry => entry.binding === 2
            ? {...entry, buffer: {type: 'read-only-storage' as const}}
            : entry)
        };
        if (photonMapping && index === (bindless ? 0 : 1))
          layout = {
            ...layout,
            entries: [
              ...layout.entries,
              ...[11, 12].map((binding) => ({
                binding: binding + (bindless ? 4 : 0),
                visibility: GPUShaderStage.COMPUTE,
                texture: {sampleType: 'uint' as const}
              }))
            ]
          };
        if (guide && index === 3) {
          layout = {...layout, entries: [...layout.entries, {
            binding: GUIDE_OFFSET_BINDING, visibility: GPUShaderStage.COMPUTE, buffer: {type: 'uniform'}
          }]};
        }
        if ((continuation || (guide && !captureReflections)) && index === 3) {
          layout = {...layout, entries: [...layout.entries, {
            binding: CONTINUATION_BINDING, visibility: GPUShaderStage.COMPUTE, buffer: {type: 'storage'}
          }]};
        }
        if (captureReflections && index === (bindless ? 2 : 3)) {
          layout = {...layout, entries: [...layout.entries, {
            binding: 14, visibility: GPUShaderStage.COMPUTE, buffer: {type: 'storage'}
          }]};
        }
        if (radianceCache && index === (bindless ? 2 : 3)) {
          layout = {...layout, entries: [
            ...layout.entries,
            {binding: RADIANCE_CACHE_BINDING, visibility: GPUShaderStage.COMPUTE, buffer: {type: 'storage'}},
            {binding: RADIANCE_CACHE_LIMIT_BINDING, visibility: GPUShaderStage.COMPUTE, buffer: {type: 'uniform'}}
          ]};
        }
        return cache.createBindGroupLayout(layout);
      }
    )
  };
  return cache.createPipelineLayout(
    bindless ? resourceTableLayout(descriptor) : descriptor
  );
}
