import {HEADER, VOLUME as V, VOLUME_TABLE as T} from './layout.js';
import {isSingleVolumeBox, packVolumeBox, BOX_RECORD_FLOATS} from '../../src/renderer/volumeBox.js';
import {makeRayTraceUniform, makeVolumeTraceUniform, type copyTraceUniform} from '../../src/renderer/wgpuSceneUniform.js';

export function readVolumes(u: Uint32Array, f: Float32Array) {
  const offset = u[HEADER.VOLUMES];
  const boxes: number[][] = [];
  if (offset) {
    for (let i = 0; i < u[offset + T.COUNT]; i++) {
      const at = offset + T.DATA + i * V.WORDS;
      if (f[at + V.DENSITY] === 0) continue;
      boxes.push(Array.from(f.subarray(at, at + V.WORDS)));
    }
  }
  return boxes;
}

export function sceneTraceUniform(boxes: number[][], constants: Record<string, boolean | number>): ReturnType<typeof copyTraceUniform> & {singleBox?: boolean} {
  if (!boxes.length) return makeRayTraceUniform();
  const rt = makeVolumeTraceUniform();
  constants.HAS_VOLUMES = true;
  rt.views.volumeCount[0] = boxes.length;
  for (let i = 0; i < boxes.length; i++) {
    const b = boxes[i];
    packVolumeBox(rt.views.volumeRecords, i * BOX_RECORD_FLOATS, b.slice(V.MIN), b.slice(V.MAX), b.slice(V.COLOR), b[V.DENSITY], b[V.ANISOTROPY]);
  }
  return {...rt, singleBox: isSingleVolumeBox({count: boxes.length, hasNoise: false, data: rt.views.volumeRecords})};
}
