import {expect, test} from 'vitest';
import {normalizePathGuiding} from '../../src/renderer/pathGuiding/options';

test('enabled path guiding defaults to surface RIS and accepts the mixture explicitly', () => {
  expect(normalizePathGuiding(true)).toMatchObject({surfaceSampling: 'ris'});
  expect(normalizePathGuiding({})).toMatchObject({surfaceSampling: 'ris'});
  expect(normalizePathGuiding({surfaceSampling: 'mixture'})).toMatchObject({surfaceSampling: 'mixture'});
});
