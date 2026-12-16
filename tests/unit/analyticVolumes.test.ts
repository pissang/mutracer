import {afterEach, expect, it, vi} from 'vitest';
import {makeShaderDataDefinitions} from 'webgpu-utils';
import type {SceneVolume} from '../../src/scene/SceneVolume';
import {BOX_RECORD_FLOATS} from '../../src/renderer/volumeBox';
import {SceneChangeDetector} from '../../src/renderer/sceneChangeDetector';
import {packVolumes, VOLUME_FLOATS} from '../../src/renderer/volumeData';
import {makeRayTraceUniform, makeVolumeTraceUniform, withSceneVolumes} from '../../src/renderer/wgpuSceneUniform';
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
    withSceneVolumes(makeRayTraceUniform(), packVolumes(volumes), flags, false);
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
  expect(mode({...box, edgeFade: .1})).toBe('tracking');
  expect(mode({...box, noise: {size: [1, 1, 1]}})).toBe('tracking');
  expect(mode(box, {...box, edgeFade: .5})).toBe('tracking');
  expect(mode()).toBeUndefined();
  expect(flags).toEqual({});
});

it('defers a single box to target selection without retaining a scene specialization', () => {
  const flags = {};
  const packed = packVolumes([box]);
  const scene = withSceneVolumes(makeRayTraceUniform(), packed, flags, false);
  expect(flags).toEqual({HAS_VOLUMES: true, SINGLE_VOLUME_BOX: true});
  const target = withSceneVolumes(scene, packed, flags, false, 'target');
  expect(target.singleBox).toBe(true);
  expect(flags).toEqual({HAS_VOLUMES: true});
  expect(new Uint8Array(target.buffer)).toEqual(new Uint8Array(scene.buffer));
});

it.each([-1, 1])('accepts the float32 anisotropy endpoint for sign %i and rejects the next value', sign => {
  const endpoint = sign * Math.fround(.999);
  const packed = (anisotropy: number) => packVolumes([{...box, anisotropy}]).data;
  expect(packed(endpoint)).toEqual(packed(sign * .999));
  expect(() => packed(endpoint + sign * 2 ** -24)).toThrow(RangeError);
});

it('preserves the shared uniform prefix and separates module keys across repeated edits', () => {
  let uniform = makeRayTraceUniform(true);
  uniform.views.sequenceSeed[0] = 0xabcdef;
  uniform.views.backgroundMapRotation[15] = 7;
  const flags = constants();
  const commit = (...volumes: SceneVolume[]) => {
    uniform = withSceneVolumes(uniform, packVolumes(volumes), flags, true);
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
  const modulated: SceneVolume = {...scaled, noise: {size:[2,3,4], warp:.25}, edgeFade:.5};
  const tracking = commit(box, modulated);
  expect(tracking).not.toEqual(multi);
  expect(tracking).not.toEqual(single);
  const full = new Float32Array(uniform.buffer, layout.views.volumeRecords.byteOffset);
  expect(full).toEqual(packVolumes([box, modulated]).data);
  expect(Array.from(full.slice(VOLUME_FLOATS + BOX_RECORD_FLOATS, 2 * VOLUME_FLOATS)))
    .toEqual([2,3,4,4,0,0,0,.5,Math.fround(.3),.5,1,.25]);
  expect(commit({...box, edgeFade:.2})).toEqual(tracking);
  expect(commit(scaled)).toEqual(single);
  expect(commit()).toEqual(empty);
  expect(uniform.vertexLayout).toHaveLength(8);
  expect(flags).toEqual(constants());
});

it.each([0, .25])('keeps trace and emitter bindings compatible with edgeFade %s', edgeFade => {
  gpu();
  const flags = constants();
  const uniform = withSceneVolumes(makeRayTraceUniform(), packVolumes([{...box, edgeFade}]), flags, false);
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

it('commits noise edits in place and recovers from invalid fields', () => {
  const detector = new SceneChangeDetector();
  const medium: SceneVolume = {...box, noise: {size:[1,2,3], offset:[0,0,0]}};
  const scene = {meshes:[], lights:[], volumes:[medium]};
  const update = () => {
    const changed = detector.detect(scene).volumes;
    detector.commit();
    return !!changed;
  };
  expect(update()).toBe(true);
  expect(update()).toBe(false);
  const noise = medium.noise!;
  for (const edit of [() => noise.size[0] = 2, () => noise.offset![0] = 1,
    () => noise.coverage = .8, () => noise.octaves = 6, () => noise.warp = 1,
    () => noise.softness = .2, () => medium.edgeFade = .3]) {
    edit();
    expect(update()).toBe(true);
    expect(update()).toBe(false);
  }
  const committed = detector.volumes;
  for (const invalid of [{size:[0,1,1]}, {octaves:7}, {octaves:1.5}, {warp:-1}, {warp:Infinity},
    {offset:[0,NaN,0]}, {coverage:1.1}, {softness:-1}]) {
    medium.noise = Object.assign({...noise}, invalid);
    expect(update).toThrow(RangeError);
    expect(detector.volumes).toBe(committed);
  }
  medium.noise = noise;
  medium.edgeFade = 2;
  expect(update).toThrow(RangeError);
  medium.edgeFade = .3;
  expect(update()).toBe(false);
  delete medium.noise;
  expect(update()).toBe(true);
  expect(detector.volumes?.hasNoise).toBe(true);
  delete medium.edgeFade;
  expect(update()).toBe(true);
  expect(detector.volumes?.hasNoise).toBe(false);
});

it('packs omitted and explicit defaults identically without editing the scene', () => {
  const noise = Object.freeze({size: new Float32Array([1, 2, 3])});
  const implicit = Object.freeze({...box, noise});
  const explicit: SceneVolume = {
    ...box, shape:'box', color:[1,1,1], anisotropy:0, heightFalloff:0, baseHeight:box.bounds.min[1],
    edgeFade:0, noise:{...noise, octaves:4, coverage:.5, softness:.3, offset:[0,0,0], warp:0}
  };
  expect(packVolumes([implicit])).toEqual(packVolumes([explicit]));
  expect(packVolumes([{...box, noise:{...noise, coverage:0, softness:0}}]).data.slice(31, 33))
    .toEqual(new Float32Array([0, 0]));
  expect(packVolumes([{...box, edgeFade:0}]).hasNoise).toBe(false);
  expect(packVolumes([{...box, edgeFade:.1}]).data[34]).toBe(0);
});

it('does not treat null noise fields as omitted defaults', () => {
  for (const key of ['size', 'octaves', 'coverage', 'softness', 'offset', 'warp']) {
    const noise = {size:new Float32Array([1,2,3]), [key]:null};
    expect(() => packVolumes([{...box, noise}])).toThrow(RangeError);
  }
  for (const key of ['edgeFade', 'noise', 'color', 'anisotropy', 'heightFalloff', 'baseHeight', 'shape', 'transform']) {
    expect(() => packVolumes([{...box, [key]:null}])).toThrow(RangeError);
  }
});

it('defaults base height to the world-space bottom for transformed media', () => {
  for (const shape of ['box', 'ellipsoid'] as const) {
    const medium = {...box, shape, transform:[1,3,0,0, 0,1,0,0, 0,0,1,0, 0,10,0,1]};
    // The Y half-extents are 6 and 4, and the transformed center is at Y = 13.
    const baseHeight = 13 - (shape === 'box' ? 10 : Math.hypot(6,4));
    expect(packVolumes([medium])).toEqual(packVolumes([{...medium, baseHeight}]));
    expect(packVolumes([{...medium, baseHeight:0}]).data[22]).toBe(0);
  }
});
