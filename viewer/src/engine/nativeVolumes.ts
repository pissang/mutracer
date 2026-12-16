import {VOLUME as V, VOLUME_SHAPE as Shape, VOLUME_TABLE as T} from '../../../native/src/layout';
import type {SceneVolume} from '../../../src/scene/SceneVolume';
import {normalizeVolumeNoise, packVolumes} from '../../../src/renderer/volumeData';

export function encodeNativeVolumes(volumes?: readonly SceneVolume[]) {
    if (volumes === undefined || (Array.isArray(volumes) && !volumes.length)) return;
    // Validate before narrowing to the float32 descriptor.
    packVolumes(volumes);
    const words = new Uint32Array(T.WORDS);
    const floats = new Float32Array(words.buffer);
    words[T.COUNT] = volumes.length;
    volumes.forEach((volume, i) => {
        const at = T.DATA + i * V.WORDS;
        floats.set(volume.bounds.min, at + V.MIN);
        floats.set(volume.bounds.max, at + V.MAX);
        floats.set(volume.color ?? [1, 1, 1], at + V.COLOR);
        floats[at + V.DENSITY] = volume.density;
        floats[at + V.ANISOTROPY] = volume.anisotropy ?? 0;
        words[at + V.SHAPE] = volume.shape === 'ellipsoid' ? Shape.ELLIPSOID : Shape.BOX;
        if (volume.transform) {
            words[at + V.HAS_TRANSFORM] = 1;
            floats.set(volume.transform, at + V.TRANSFORM);
        }
        floats[at + V.HEIGHT_FALLOFF] = volume.heightFalloff ?? 0;
        if (volume.baseHeight !== undefined) {
            words[at + V.HAS_BASE_HEIGHT] = 1;
            floats[at + V.BASE_HEIGHT] = volume.baseHeight;
        }
        floats[at + V.EDGE_FADE] = volume.edgeFade ?? 0;
        if (volume.noise) {
            const noise = normalizeVolumeNoise(volume.noise);
            words[at + V.HAS_NOISE] = 1;
            floats.set(noise.size, at + V.SIZE);
            words[at + V.OCTAVES] = noise.octaves;
            floats[at + V.COVERAGE] = noise.coverage;
            floats[at + V.SOFTNESS] = noise.softness;
            floats.set(noise.offset, at + V.OFFSET);
            floats[at + V.WARP] = noise.warp;
        }
        for (let j = 0; j < 3; j++) {
            if (!(floats[at + V.MAX + j] > floats[at + V.MIN + j]))
                throw new RangeError(`Invalid float32 bounds for volumes[${i}]`);
        }
    });
    return words;
}
