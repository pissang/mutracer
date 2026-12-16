import {expect, it} from 'vitest';
import {HEADER, RAY_UNIFORM, VOLUME, VOLUME_TABLE} from '../../native/src/layout.js';
import {readVolumes, sceneTraceUniform} from '../../native/src/volumes.js';
import {copyTraceUniform, makeRayTraceUniform} from '../../src/renderer/wgpuSceneUniform.js';
import {BOX_RECORD_FLOATS} from '../../src/renderer/volumeBox.js';

// Build the wire records independently of the box packer. Values on each axis
// differ so a swapped corner or a missing stride changes the local coordinates.
function scene(densities: number[]) {
  const words = new Uint32Array(HEADER.WORDS + VOLUME_TABLE.WORDS);
  const values = new Float32Array(words.buffer);
  if (densities.length) {
    words[HEADER.VOLUMES] = HEADER.WORDS;
    words[HEADER.WORDS + VOLUME_TABLE.COUNT] = densities.length;
    densities.forEach((density, i) => {
      const base = HEADER.WORDS + VOLUME_TABLE.DATA + i * VOLUME.WORDS;
      values.set([-1, -4, -2, 3, 4, 0, .5, .75, 1, density, i / 10], base);
    });
  }
  const constants: Record<string, boolean | number> = {};
  const rt = sceneTraceUniform(readVolumes(words, values), constants);
  return {rt, constants};
}

it('keeps the ordinary uniform and shader for absent or disabled fog', () => {
  for (const densities of [[], [0, 0]]) {
    const {rt, constants} = scene(densities);
    expect(rt.buffer.byteLength).toBe(makeRayTraceUniform().buffer.byteLength);
    expect(constants.HAS_VOLUMES).toBeUndefined();
  }
});

it('compacts active boxes and preserves their parameters across target edits', () => {
  const {rt, constants} = scene([0, .125, 0, .25]);
  expect(constants.HAS_VOLUMES).toBe(true);
  expect(rt.buffer.byteLength).toBe(RAY_UNIFORM.VOLUME_BYTES);
  const copy = copyTraceUniform(rt.buffer);
  copy.views.bounces[0] = 3;
  expect(rt.views.bounces[0]).toBe(0);
  expect(new Int32Array(copy.buffer, RAY_UNIFORM.VOLUME_COUNT, 1)[0]).toBe(2);
  const records = new Float32Array(copy.buffer, RAY_UNIFORM.VOLUME_RECORDS);
  expect(Array.from(records.subarray(0, 16))).toEqual([.5,0,0,0, 0,.25,0,0, 0,0,1,0, 1,0,-1,1]);
  for (const [index, g, density] of [[0, .1, .125], [1, .3, .25]]) {
    const start = index * BOX_RECORD_FLOATS + 16;
    expect(Array.from(records.subarray(start, start + 8))).toEqual([.5,.75,1,Math.fround(g), density,0,-4,0]);
  }
});

it('rejects unknown shapes, nonzero reserved words and truncated tables before skipping disabled media', () => {
  const words = new Uint32Array(HEADER.WORDS + VOLUME_TABLE.WORDS);
  words[HEADER.VOLUMES] = HEADER.WORDS;
  words[HEADER.WORDS + VOLUME_TABLE.COUNT] = 2;
  const second = HEADER.WORDS + VOLUME_TABLE.DATA + VOLUME.WORDS;
  const values = new Float32Array(words.buffer);
  expect(readVolumes(words, values)).toEqual([]);
  expect(() => readVolumes(words.subarray(0, -1), values)).toThrow(/table/);
  words[second + VOLUME.SHAPE] = 2;
  expect(() => readVolumes(words, values)).toThrow(/shape/);
  words[second + VOLUME.SHAPE] = 0;
  for (let j = VOLUME.RESERVED; j < VOLUME.WORDS; j++) {
    words[second + j] = 1;
    expect(() => readVolumes(words, values)).toThrow(/reserved/i);
    words[second + j] = 0;
  }
});
