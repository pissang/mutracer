import {expect, test} from 'vitest';
import {normalizePathGuiding} from '../../src/renderer/pathGuiding/options';

test('enabled path guiding defaults to surface RIS and accepts the mixture explicitly', () => {
  expect(normalizePathGuiding(true)).toMatchObject({surfaceSampling: 'ris'});
  expect(normalizePathGuiding({})).toMatchObject({surfaceSampling: 'ris'});
  expect(normalizePathGuiding({surfaceSampling: 'mixture'})).toMatchObject({surfaceSampling: 'mixture'});
});

test('path guiding uses doubling by default and accepts a fixed update interval', () => {
  expect(normalizePathGuiding(true)).toMatchObject({trainingUpdateInterval: 0, trainingBatchSamples: 32});
  expect(normalizePathGuiding({trainingUpdateInterval: 4})).toMatchObject({trainingUpdateInterval: 4});
  for (const trainingUpdateInterval of [-1, 1.5, 33, NaN]) {
    expect(() => normalizePathGuiding({trainingUpdateInterval})).toThrow(RangeError);
  }
});
