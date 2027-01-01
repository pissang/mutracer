import {expect, it, vi} from 'vitest';
import {createHash} from 'node:crypto';
import {getOpenPbrEnergyLutData as synchronous} from '../../src/renderer/openPbrEnergyLut';

it('loads the same energy table as the synchronous decoder, byte for byte', async () => {
  const lut = await import('../../src/renderer/openPbrEnergyLut.browser');
  const first = lut.initOpenPbrEnergyLut();
  expect(lut.initOpenPbrEnergyLut()).toBe(first);
  await first;
  expect(new Uint8Array(lut.getOpenPbrEnergyLutData().buffer)).toEqual(new Uint8Array(synchronous().buffer));
  // Complete 278,656-byte Float32 table.
  expect(createHash('sha256').update(new Uint8Array(lut.getOpenPbrEnergyLutData().buffer)).digest('hex'))
    .toBe('4d7750059e920788a116296128c332ed4355c5b87433dd9806a4194e7007a418');
  expect(lut.getOpenPbrEnergyLutData()).toBe(lut.getOpenPbrEnergyLutData());
});

it('reports a decoding failure and allows a later retry', async () => {
  vi.resetModules();
  const fresh = await import('../../src/renderer/openPbrEnergyLut.browser');
  vi.stubGlobal('atob', () => {throw new Error('invalid base64');});
  try {await expect(fresh.initOpenPbrEnergyLut()).rejects.toThrow('loading failed: invalid base64');}
  finally {vi.unstubAllGlobals();}
  expect(() => fresh.getOpenPbrEnergyLutData()).toThrow('not initialized');
  await fresh.initOpenPbrEnergyLut();
  expect(new Uint8Array(fresh.getOpenPbrEnergyLutData().buffer)).toEqual(new Uint8Array(synchronous().buffer));
});

it('packs every energy lookup without crossing IOR slices or table boundaries', async () => {
  const lut = await import('../../src/renderer/openPbrEnergyLut.browser');
  await lut.initOpenPbrEnergyLut();
  const scalar = synchronous();
  const packed = lut.packedEnergyLut();
  expect(lut.packedEnergyLut()).toBe(packed);
  const width = lut.OPENPBR_ENERGY_LUT_WIDTH;
  const size = lut.OPENPBR_ENERGY_LUT_SIZE;
  const expected = new Float32Array(scalar.length * 4);
  const tables = [
    [0, size], [lut.OPENPBR_ENERGY_LUT_AVERAGE_ROW, 1], [lut.OPENPBR_METAL_ENERGY_LUT_ROW, 1],
    [lut.OPENPBR_DIELECTRIC_ENERGY_LUT_ROW, size], [lut.OPENPBR_DIELECTRIC_ENERGY_LUT_AVERAGE_ROW, 1],
    [lut.OPENPBR_DIELECTRIC_REFLECTION_RATIO_LUT_ROW, 1]
  ];
  function slice(first: number, rows: number) {
    for (let y = 0; y < rows; y++) {
      for (let x = 0; x < width; x++) {
        const p = ((first + y) * width + x) * 4;
        for (let c = 0; c < 4; c++) {
          const row = first + Math.min(y + (c >> 1), rows - 1);
          const column = Math.min(x + (c & 1), width - 1);
          expected[p + c] = scalar[row * width + column];
        }
      }
    }
  }
  for (const [start, count] of tables) {
    for (let i = 0; i < count; i++) slice(start + i * size, size);
  }
  slice(lut.OPENPBR_METAL_ENERGY_LUT_AVERAGE_ROW, 1);
  expect(packed.length).toBe(expected.length);
  expect(packed.every((value, i) => value === expected[i])).toBe(true);
});
