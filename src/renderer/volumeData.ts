import {packVolumeBox, VOLUME_FLOATS, type PackedVolumes} from './volumeBox.js';
import {create, invert} from '../math/mat4.js';
import type {Mat4} from '../types.js';
import {MAX_VOLUMES, type SceneVolume, type SceneVolumeNoise} from '../scene/SceneVolume.js';

export {VOLUME_FLOATS, type PackedVolumes} from './volumeBox.js';

const unit = (x: number) => Number.isFinite(x) && x >= 0 && x <= 1;

function normalizeNoise(noise: SceneVolumeNoise): Required<SceneVolumeNoise> {
  if (!noise) throw new RangeError('Volume noise requires a size.');
  const {size, octaves = 4, coverage = .5, softness = .3, warp = 0, offset = [0, 0, 0]} = noise;
  if (!size || size.length !== 3 || !Array.from(size).every(x => Number.isFinite(x) && Math.fround(x) > 0) ||
      !Number.isInteger(octaves) || octaves < 1 || octaves > 6 ||
      !unit(coverage) || !unit(softness) || !Number.isFinite(warp) || warp < 0 ||
      !offset || offset.length !== 3 || !Array.from(offset).every(Number.isFinite)) {
    throw new RangeError('Invalid volume noise size, octaves, coverage, softness, warp or offset.');
  }
  return {size, octaves, coverage, softness, warp, offset};
}

// Keep valid padding in unmodulated records when another volume uses tracking.
const inactiveNoise = normalizeNoise({size: [1, 1, 1]});

function volumePlacement({min, max}: SceneVolume['bounds'], ellipsoid: boolean, m: Mat4 = create()) {
  if (!m || m.length !== 16 || !Array.from(m).every(Number.isFinite) ||
      m[3] !== 0 || m[7] !== 0 || m[11] !== 0 || m[15] !== 1) {
    throw new RangeError('Volume transform must be finite and affine.');
  }
  // Normalize the local shape to [-1,1]^3 / unit sphere. Do not normalize
  // transformed ray directions: the intersection parameter stays in world units.
  const normalized = Array.from(m), center = [0, 0, 0], radius = [0, 0, 0];
  for (let j = 0; j < 3; j++) {center[j] = (min[j] + max[j]) / 2; radius[j] = (max[j] - min[j]) / 2;}
  for (let row = 0; row < 3; row++) {
    normalized[12 + row] = m[12 + row] + m[row] * center[0] + m[4 + row] * center[1] + m[8 + row] * center[2];
    for (let col = 0; col < 3; col++) normalized[col * 4 + row] *= radius[col];
  }
  const inverse = new Array<number>(16).fill(0);
  if (!invert(inverse, normalized)) throw new RangeError('Volume transform must be invertible.');
  const axesY = [normalized[1], normalized[5], normalized[9]];
  const extentY = ellipsoid ? Math.hypot(...axesY) : axesY.reduce((sum, x) => sum + Math.abs(x), 0);
  // Store the world center alongside the inverse linear transform. Applying
  // translation after scaling would cancel large float32 values in thin fog.
  for (let j = 12; j < 16; j++) inverse[j] = normalized[j];
  return {inverse, lowestY: normalized[13] - extentY};
}

function normalizeVolume(volume: SceneVolume) {
  if (!volume || !Number.isFinite(volume.density) || volume.density < 0)
    throw new RangeError('Volume density must be finite and nonnegative.');
  const {bounds, density, shape = 'box', transform, color = [1, 1, 1], anisotropy = 0,
    heightFalloff = 0, baseHeight, edgeFade = 0, noise} = volume;
  const min = bounds?.min, max = bounds?.max;
  if (!min || !max || min.length !== 3 || max.length !== 3 ||
      !Array.from(min).every((x, j) => Number.isFinite(x) && Number.isFinite(max[j]) && x < max[j]))
    throw new RangeError('Volume bounds require finite min < max on each axis.');
  if (shape !== 'box' && shape !== 'ellipsoid') throw new RangeError('Invalid volumes shape.');
  if (!color || color.length !== 3 || !Array.from(color).every(unit) ||
      !Number.isFinite(anisotropy) || Math.abs(anisotropy) > .999 ||
      !Number.isFinite(heightFalloff) || heightFalloff < 0 ||
      baseHeight !== undefined && !Number.isFinite(baseHeight))
    throw new RangeError('Invalid volumes color, anisotropy or height parameters.');
  if (!unit(edgeFade)) throw new RangeError('Volume edgeFade must be in [0, 1].');

  const noiseEnabled = noise !== undefined;
  const normalizedNoise = noiseEnabled ? normalizeNoise(noise) : inactiveNoise;
  const ellipsoid = shape === 'ellipsoid';
  const placement = ellipsoid || transform !== undefined ? volumePlacement(bounds, ellipsoid, transform) : undefined;
  return {min, max, density, color, anisotropy, heightFalloff, edgeFade, ellipsoid, noiseEnabled,
    noise: normalizedNoise, inverse: placement?.inverse, baseHeight: baseHeight ?? placement?.lowestY ?? min[1]};
}

/** Resolve and validate once, before committing any external scene edits. */
export function packVolumes(volumes: readonly SceneVolume[] = []): PackedVolumes {
  if (!Array.isArray(volumes) || volumes.length > MAX_VOLUMES)
    throw new RangeError(`Scene.volumes supports at most ${MAX_VOLUMES} volumes.`);
  const data = new Float32Array(MAX_VOLUMES * VOLUME_FLOATS);
  let hasNoise = false;
  for (let i = 0; i < volumes.length; i++) {
    const v = normalizeVolume(volumes[i]);
    const offset = i * VOLUME_FLOATS;
    if (v.inverse) {
      data.set(v.inverse, offset);
      data.set([...v.color, v.anisotropy], offset + 16);
      data.set([v.density, v.heightFalloff, v.baseHeight, +v.ellipsoid], offset + 20);
    } else {
      packVolumeBox(data, offset, Array.from(v.min), Array.from(v.max), v.color, v.density, v.anisotropy);
      data[offset + 21] = v.heightFalloff;
      data[offset + 22] = v.baseHeight;
    }
    const {noise, edgeFade, noiseEnabled} = v;
    hasNoise ||= noiseEnabled || edgeFade > 0;
    data.set([...noise.size, noise.octaves], offset + 24);
    data.set([...noise.offset, noise.coverage], offset + 28);
    data.set([noise.softness, edgeFade, +noiseEnabled, noise.warp], offset + 32);
    if (!data.subarray(offset, offset + VOLUME_FLOATS).every(Number.isFinite))
      throw new RangeError('Volume values exceed GPU float32 range.');
  }
  return {count: volumes.length, hasNoise, data};
}
