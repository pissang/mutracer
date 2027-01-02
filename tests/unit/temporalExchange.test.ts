import {expect, it} from 'vitest';
import {compressionLookback} from '../../src/renderer/WGPUTemporalExchange';

it('uses only contiguous past taps in the active shot, up to three frames', () => {
  expect(compressionLookback(0, [1, 2])).toBe(0);
  expect(compressionLookback(8, [9, 6])).toBe(0);
  expect(compressionLookback(8, [7, 9, 5])).toBe(1);
  expect(compressionLookback(8, [7, 6])).toBe(2);
  expect(compressionLookback(8, [7, 9, 6, 10, 5, 11, 4])).toBe(3);
});
