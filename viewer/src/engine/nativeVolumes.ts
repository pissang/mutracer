import {VOLUME as V, VOLUME_TABLE as T} from '../../../native/src/layout';
import type {SceneVolume} from '../../../src/scene/SceneVolume';
import {packVolumes} from '../../../src/renderer/volumeData';

export function encodeNativeVolumes(volumes?: readonly SceneVolume[]) {
    if (volumes === undefined || (Array.isArray(volumes) && !volumes.length)) return;
    // Use the same validation as the WebGPU volume path before narrowing to the native ABI.
    packVolumes(volumes);
    const words = new Uint32Array(T.WORDS);
    const floats = new Float32Array(words.buffer);
    words[T.COUNT] = volumes.length;
    volumes.forEach((box, i) => {
        for (const key of Object.keys(box)) {
            if (key === 'shape' && box.shape === 'box') continue;
            if (!['bounds', 'color', 'density', 'anisotropy'].includes(key))
                throw new Error(`Unsupported native volume field volumes[${i}].${key}`);
        }
        const at = T.DATA + i * V.WORDS;
        floats.set(box.bounds.min, at + V.MIN);
        floats.set(box.bounds.max, at + V.MAX);
        floats.set(box.color ?? [1, 1, 1], at + V.COLOR);
        floats[at + V.DENSITY] = box.density;
        floats[at + V.ANISOTROPY] = box.anisotropy ?? 0;
        for (let j = 0; j < 3; j++) {
            const extent = floats[at + V.MAX + j] - floats[at + V.MIN + j];
            if (!(extent > 0 && Number.isFinite(Math.fround(2 / extent))))
                throw new RangeError(`Invalid float32 bounds for volumes[${i}]`);
        }
    });
    return words;
}
