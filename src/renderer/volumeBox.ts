// Homogeneous axis-aligned boxes use only the common prefix of VolumeRecord.
export const BOX_RECORD_FLOATS = 24;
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
