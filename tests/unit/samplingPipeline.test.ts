import { ADJACENT_ROWS_BIT, samplingFlags, SQRT_ROULETTE_BIT, VOLUME_SAMPLES_SHIFT, WGPU_SCENE_FEATURE_BITS } from '../../src/renderer/WGPUSceneFeatures';
import { PREVIEW_JITTER_BIT } from '../../src/renderer/previewJitter';
import { expect, it } from 'vitest';
import WGPURayTracePass, { makeRayTraceUniform } from '../../src/renderer/WGPURayTracePass';
import type { SamplingPattern } from '../../src/renderer/sampling';

it.each(['sobol','zsobol','random'] as SamplingPattern[])(
  'WebGPU track pattern %s and restart only for sequence changes', pattern => {
    const gpu: any = Object.create(WGPURayTracePass.prototype);
    gpu._constants = { SAMPLING_PATTERN: -1 };
    gpu._rtUniform = makeRayTraceUniform();
    for (const pass of [gpu]) {
      expect(pass.setSamplingPattern(pattern,64,0)).toBe(true);
      expect(pass.setSamplingPattern(pattern,64,0)).toBe(false);
      expect(pass.setSamplingPattern(pattern,64,12)).toBe(true);
      expect(pass.setSamplingPattern(pattern,128,12)).toBe(pattern.startsWith('zsobol'));
    }
    const flags = gpu._rtUniform.views.sceneFeatureFlags;
    const other = (PREVIEW_JITTER_BIT | WGPU_SCENE_FEATURE_BITS.USE_ENVMAP) >>> 0;
    flags[0] = other;
    gpu.setSampleSequenceOffset(77, true, 4);
    expect(flags[0]).toBe((other | SQRT_ROULETTE_BIT | (4 << VOLUME_SAMPLES_SHIFT)) >>> 0);
    gpu.setSampleSequenceOffset(77, false, 'auto');
    expect(flags[0]).toBe(other);
    gpu.setSampleSequenceOffset(77);
    expect(flags[0]).toBe((other | (2 << VOLUME_SAMPLES_SHIFT)) >>> 0);
    expect(gpu._rtUniform.views.sampleSequenceOffset[0]).toBe(77);
  }
);

it('public ZSobol plans the remaining budget after its independent first sample', () => {
  const gpu: any = Object.create(WGPURayTracePass.prototype);
  gpu._constants = { SAMPLING_PATTERN: -1 };
  gpu._rtUniform = makeRayTraceUniform();
  for (const [budget,log] of [[1,0],[2,0],[3,1],[17,4],[18,5],[Infinity,16]]) {
    gpu.setSamplingPattern('zsobol',budget,0);
    expect(gpu._rtUniform.views.zSobolLogSPP[0]).toBe(log);
  }
});

it.each(['stratified', 'zsobol-camera', 'zsobol-first', 'invalid'])(
  'WebGPU reject unsupported pattern %s before changing the sequence', pattern => {
    for (const Class of [WGPURayTracePass]) {
      const pass: any = Object.create(Class.prototype);
      expect(() => pass.setSamplingPattern(pattern, 64, 0)).toThrow('Unknown sampling pattern');
    }
  }
);

it('keeps adjacent queue rows local to a single dispatch', () => {
  const scene = Object.values(WGPU_SCENE_FEATURE_BITS).reduce((a, b) => a | b, 0);
  const regular = samplingFlags(scene, true, 4);
  expect(regular & ADJACENT_ROWS_BIT).toBe(0);
  const adjacent = samplingFlags(regular, true, 4, true);
  expect(adjacent).toBe(regular | ADJACENT_ROWS_BIT);
  expect(samplingFlags(adjacent, true, 4)).toBe(regular);
});
