import { afterEach, describe, expect, it, vi } from 'vitest';
import { mat4 } from 'gl-matrix';
import { packCameraUniform } from '../../src/renderer/cameraUniform.js';
import { cameraParameters, materialParameters } from '../../native/src/render-core.js';
import { makeShaderDataDefinitions } from 'webgpu-utils';
import rayTraceCore from '../../src/renderer/wgsl/chunks/rayTraceCore.wgsl';

afterEach(() => { vi.unstubAllGlobals(); });

describe('shared native/browser camera block', () => {
  const world = new Float32Array(16);
  mat4.targetTo(world, [0, 2.4, 6], [0, .4, -.3], [0, 1, 0]);
  const projection = mat4.perspective(new Float32Array(16), 40 * Math.PI / 180, 1.5, .1, 100);
  const inverse = new Float32Array(16);
  mat4.invert(inverse, projection);
  mat4.mul(inverse, world, inverse);

  it('packs the matrices, lens and scene scale followed by zero padding', () => {
    const expected = new Float32Array([...inverse, ...world, .025, 7.5, .01, 0]);
    const actual = packCameraUniform(inverse, world, .025, 7.5, .01);
    expect(new Uint8Array(actual.buffer)).toEqual(new Uint8Array(expected.buffer));
  });

  it('appends the browser inverse projection without changing the native block', () => {
    vi.stubGlobal('GPUShaderStage', {VERTEX: 1, FRAGMENT: 2, COMPUTE: 4});
    const projectionInverse = new Float32Array(16);
    mat4.invert(projectionInverse, projection);
    const legacy = packCameraUniform(inverse, world, .025, 7.5, .01);
    const raster = {x: 48, y: 32, fullWidth: 640, fullHeight: 480, width: 192, height: 128,
      crop: {x: 3, y: 5, width: 180, height: 116}};
    const browser = packCameraUniform(inverse, world, .025, 7.5, .01, projectionInverse, raster);
    const layouts = [false, true].map(cameraProjectionInverse =>
      makeShaderDataDefinitions(rayTraceCore({cameraProjectionInverse})).structs.CameraUniform);
    expect(legacy.byteLength).toBe(layouts[0].size);
    expect(browser.byteLength).toBe(layouts[1].size);
    expect(layouts[1].fields.projectionInv.offset).toBe(legacy.byteLength);
    expect(layouts[0].fields.metersPerUnit.offset).toBe(34 * Float32Array.BYTES_PER_ELEMENT);
    expect(browser.slice(0, 36)).toEqual(legacy);
    expect(browser.slice(36, 52)).toEqual(projectionInverse);
    expect(layouts[1].fields.rasterWindow.offset).toBe(52 * Float32Array.BYTES_PER_ELEMENT);
    const motion = Float32Array.from({length: 16}, (_, i) => i + 1);
    const moving = packCameraUniform(inverse, world, .025, 7.5, .01, projectionInverse, raster, motion);
    for (const [i, name] of ['openRotation', 'openTranslation', 'closeRotation', 'closeTranslation'].entries()) {
      const first = layouts[1].fields[name].offset / Float32Array.BYTES_PER_ELEMENT;
      expect(browser.slice(first, first+4)).toEqual(new Float32Array(4));
      expect(moving.slice(first, first+4)).toEqual(motion.slice(i*4, i*4+4));
    }
    expect([...browser.slice(52, 56)]).toEqual([48, 32, 640, 480]);
    expect([...packCameraUniform(inverse, world, .025, 7.5, .01, projectionInverse).slice(52, 56)]).toEqual([0, 0, 0, 0]);
  });

  it('packs the native window after the unchanged full-frame camera block', () => {
    vi.stubGlobal('GPUShaderStage', {VERTEX: 1, FRAGMENT: 2, COMPUTE: 4});
    const base = packCameraUniform(inverse, world, .025, 7.5, .01);
    const window = {x: 48, y: 32, fullWidth: 640, fullHeight: 480, width: 192, height: 128};
    const regional = packCameraUniform(inverse, world, .025, 7.5, .01, undefined, window);
    const layout = makeShaderDataDefinitions(rayTraceCore({rasterWindow: true})).structs.CameraUniform;
    expect(regional.byteLength).toBe(layout.size);
    expect(layout.fields.rasterWindow.offset).toBe(base.byteLength);
    expect(regional.slice(0, base.length)).toEqual(base);
    expect([...regional.slice(base.length)]).toEqual([48, 32, 640, 480]);
  });

  it('translates in world space and preserves the lens parameters', () => {
    const base = packCameraUniform(inverse, world, .025, 7.5, .01);
    const actual = new Float32Array(cameraParameters(new Uint8Array(base.buffer), .7, .2, -.4).buffer);
    const translated = mat4.clone(world);
    translated[12] += .7; translated[13] += .2; translated[14] -= .4;
    const expectedInverse = new Float32Array(16);
    mat4.invert(expectedInverse, projection);
    mat4.mul(expectedInverse, translated, expectedInverse);
    const expected = packCameraUniform(expectedInverse, new Float32Array(translated), .025, 7.5, .01);
    actual.forEach((value, index) => expect(value).toBeCloseTo(expected[index], 5));
    expect(base[28]).toBe(world[12]);
  });

  it('preserves the material patch values in the wire format', () => {
    const actual = materialParameters(.1, .8, .2, .9);
    expect([...new Float32Array(actual.buffer)]).toEqual([...new Float32Array([.1, .8, .2, .9])]);
  });
});
