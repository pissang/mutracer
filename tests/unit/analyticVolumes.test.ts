import {afterEach, expect, it, vi} from 'vitest';
import {makeShaderDataDefinitions} from 'webgpu-utils';
import type {SceneVolume} from '../../src/scene/SceneVolume';
import {BOX_RECORD_FLOATS} from '../../src/renderer/volumeBox';
import {packVolumes} from '../../src/renderer/volumeData';
import {makeRayTraceUniform, makeVolumeTraceUniform, withAnalyticVolumes} from '../../src/renderer/wgpuSceneUniform';
import {volumeShaderMode, wgpuPipelineConstantKeys, wgpuShaderSource} from '../../src/renderer/wgpuShaderSource';
import {causticLightCompute} from '../../src/renderer/wgsl/causticLight.compute';
import fragment from '../../src/renderer/glsl/rayTrace.frag';
import {compactRayTrace, gpu, rayTrace, tokens} from './shaderSourceFormattingFixture';

const box: SceneVolume = {density: .125, bounds: {min: [-1, -4, -2], max: [3, 4, 0]}};
const scaled: SceneVolume = {...box, transform: [-1,0,0,0, 0,2,0,0, 0,0,3,0, 1,2,3,1]};
const constants = () => ({NUM_MAPS: 1, TLAS_STACK_SIZE: 8, BLAS_STACK_SIZE: 32, NUM_UNIFORM_LIGHTS: 1});
afterEach(() => { vi.unstubAllGlobals(); });

it('selects the single box only for positive homogeneous diagonal records', () => {
  const flags: Record<string, boolean | number> = {};
  const mode = (...volumes: SceneVolume[]) => {
    withAnalyticVolumes(makeRayTraceUniform(), packVolumes(volumes), flags, false);
    return flags.HAS_VOLUMES && volumeShaderMode(flags);
  };
  expect(mode(box)).toBe('singleBox');
  expect(mode(scaled)).toBe('singleBox');
  expect(mode({...box, transform: [1,0,0,0, 1e-8,1,0,0, 0,0,1,0, 0,0,0,1]})).toBe('analytic');
  expect(mode({...box, shape: 'ellipsoid'})).toBe('analytic');
  expect(mode({...box, heightFalloff: .01})).toBe('analytic');
  expect(mode({...box, density: 0})).toBe('analytic');
  expect(mode({...box, density: 1e-40})).toBe('analytic');
  expect(mode(box, scaled)).toBe('analytic');
  expect(mode()).toBeUndefined();
  expect(() => mode({...box, edgeFade: .1})).toThrow();
  expect(() => mode({...box, noise: {size: [1, 1, 1]}})).toThrow();
  expect(flags).toEqual({});
});

it('preserves the shared uniform prefix and separates module keys across repeated edits', () => {
  let uniform = makeRayTraceUniform(true);
  uniform.views.sequenceSeed[0] = 0xabcdef;
  uniform.views.backgroundMapRotation[15] = 7;
  const flags = constants();
  const commit = (...volumes: SceneVolume[]) => {
    uniform = withAnalyticVolumes(uniform, packVolumes(volumes), flags, true);
    expect(uniform.views.sequenceSeed[0]).toBe(0xabcdef);
    expect(uniform.views.backgroundMapRotation[15]).toBe(7);
    return wgpuPipelineConstantKeys(flags);
  };
  const empty = commit();
  const single = commit(box);
  expect(uniform.vertexLayout).toBeUndefined();
  const multi = commit(box, scaled);
  const layout = makeVolumeTraceUniform();
  const records = new Float32Array(uniform.buffer, layout.views.volumeRecords.byteOffset);
  expect(records.slice(BOX_RECORD_FLOATS, 2 * BOX_RECORD_FLOATS)).toEqual(packVolumes([scaled]).data.slice(0, BOX_RECORD_FLOATS));
  expect(multi).not.toEqual(single);
  expect(multi).not.toEqual(empty);
  expect(single).not.toEqual(empty);
  expect(commit({...box, heightFalloff: 1})).toEqual(multi);
  expect(commit(scaled)).toEqual(single);
  expect(commit()).toEqual(empty);
  expect(uniform.vertexLayout).toHaveLength(8);
  expect(flags).toEqual(constants());
});

it('keeps the trace and emitter bindings compatible through specialization and build formatting', () => {
  gpu();
  const flags = constants();
  const uniform = withAnalyticVolumes(makeRayTraceUniform(), packVolumes([box]), flags, false);
  const options = {hasVolumes: true, volumeMode: volumeShaderMode(flags), hasDisplacement: false,
    spectral: true, shareSpectralPrefix: true, hasAlpha: true, hasSceneAlpha: true};
  const compact = compactRayTrace(options);
  expect(tokens(compact)).toEqual(tokens(rayTrace(options)));
  const features = {...options, hasAnisotropyDirections: false, hasCoatNormals: false, blasLayoutMask: 1};
  for (const shader of [compact, wgpuShaderSource(flags, features), wgpuShaderSource(flags, features, true),
    causticLightCompute(flags, 1, false, 'lightTracing'), causticLightCompute(flags, 1, false, 'photonMapping')]) {
    const defs = makeShaderDataDefinitions(shader);
    expect(defs.entryPoints.main.stage).toBe(GPUShaderStage.COMPUTE);
    expect(defs.uniforms.rtUniform.size).toBe(uniform.buffer.byteLength);
  }
  expect(fragment(options).main).toBe(fragment({shareSpectralPrefix: true}).main);
});
