// Homogeneous axis-aligned boxes use only the common prefix of VolumeRecord.
export const BOX_RECORD_FLOATS = 24;
export const VOLUME_FLOATS = BOX_RECORD_FLOATS + 12;
export interface PackedVolumes {count: number; hasNoise: boolean; data: Float32Array;}

// Inspect the packed inverse linear map. Translation, reflection and diagonal
// scaling preserve centered slabs. Subnormals can flush to zero on the GPU.
export function isSingleVolumeBox({count, hasNoise, data}: PackedVolumes) {
  const minNormal = 2 ** -126;
  if (count !== 1 || hasNoise || data[20] < minNormal || data[21] !== 0 || data[23] !== 0) return false;
  for (let col = 0; col < 3; col++) {
    for (let row = 0; row < 3; row++) {
      const value = data[col * 4 + row];
      if (row === col ? Math.abs(value) < minNormal : value !== 0) return false;
    }
  }
  return true;
}

export function packVolumeBox(data: Float32Array, offset: number, min: number[], max: number[], color: number[], density: number, anisotropy: number) {
  for (let j = 0; j < 3; j++) {
    data[offset + j * 5] = 2 / (max[j] - min[j]);
    data[offset + 12 + j] = (min[j] + max[j]) / 2;
    data[offset + 16 + j] = color[j];
  }
  data[offset + 15] = 1;
  data[offset + 19] = anisotropy;
  data[offset + 20] = density;
  data[offset + 22] = min[1];
  for (let j = 0; j < BOX_RECORD_FLOATS; j++) {
    if (!Number.isFinite(data[offset + j])) throw new RangeError('Volume values exceed GPU float32 range.');
  }
}
