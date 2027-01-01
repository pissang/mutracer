import {
  OPENPBR_DIELECTRIC_ENERGY_LUT_ROW, OPENPBR_ENERGY_LUT_HEIGHT, OPENPBR_ENERGY_LUT_SIZE,
  OPENPBR_ENERGY_LUT_WIDTH, OPENPBR_METAL_ENERGY_LUT_AVERAGE_ROW
} from './decodeOpenPbrEnergyLut.js';
export * from './decodeOpenPbrEnergyLut.js';

let decoded: Float32Array | undefined;
let pending: Promise<void> | undefined;

/** Share the table across engines and load it alongside device initialization. */
export function initOpenPbrEnergyLut(): Promise<void> {
  return pending ??= import('./openPbrEnergyLut.js').then(module => {
    decoded = module.getOpenPbrEnergyLutData();
  }).catch(cause => {
    pending = undefined;
    throw new Error(`OpenPBR energy table loading failed: ${cause instanceof Error ? cause.message : String(cause)}`, {cause});
  });
}

/** Device initialization must finish before constructing either backend. */
export function getOpenPbrEnergyLutData(): Float32Array {
  if (!decoded) throw new Error('OpenPBR energy table is not initialized.');
  return decoded;
}

// One texel per interpolation origin. Clamp within each roughness/IOR slice
// so an edge lookup cannot read the next table, even at the final row.
const channels = 4;
let packed: Float32Array | undefined;

export function packedEnergyLut() {
  if (packed) return packed;
  const data = getOpenPbrEnergyLutData();
  const texels = new Float32Array(data.length * channels);
  const width = OPENPBR_ENERGY_LUT_WIDTH;
  for (let y = 0; y < OPENPBR_ENERGY_LUT_HEIGHT; y++) {
    const row = y < OPENPBR_DIELECTRIC_ENERGY_LUT_ROW ? y : y - OPENPBR_DIELECTRIC_ENERGY_LUT_ROW;
    const last = row % OPENPBR_ENERGY_LUT_SIZE === OPENPBR_ENERGY_LUT_SIZE - 1;
    const dy = last || y === OPENPBR_METAL_ENERGY_LUT_AVERAGE_ROW ? 0 : width;
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      const right = x === width - 1 ? i : i + 1;
      const p = i * channels;
      texels[p] = data[i];
      texels[p + 1] = data[right];
      texels[p + 2] = data[i + dy];
      texels[p + 3] = data[right + dy];
    }
  }
  return packed = texels;
}

export function createEnergyTexture(device: GPUDevice) {
  const size = {width: OPENPBR_ENERGY_LUT_WIDTH, height: OPENPBR_ENERGY_LUT_HEIGHT};
  const texture = device.createTexture({
    format: 'rgba32float',
    label: 'OpenPBR energy compensation',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    size
  });
  const bytesPerRow = size.width * channels * Float32Array.BYTES_PER_ELEMENT;
  device.queue.writeTexture({texture}, packedEnergyLut(), {bytesPerRow}, size);
  return texture;
}
