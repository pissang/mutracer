import {expect, test} from 'vitest';
import {expandTileCounts} from '../../src/renderer/activeTiles.js';
import {fixedTargets} from '../../src/renderer/fixedBudget.js';

function history() {
  const columns = 20, rows = 14, n = columns * rows;
  return {
    width: columns * 4, height: rows * 4, tileSize: 4, columns, rows,
    meanLuminance: Float32Array.from({length: n}, (_, i) => (i % 13) / 10),
    variance: Float32Array.from({length: n}, (_, i) => (i % 21) ** 2),
    sampleTargets: new Uint32Array(n)
  };
}

test('both visible and padded rasters keep the exact budget, including pilot samples', () => {
  const h = history();
  const plan = fixedTargets(h, 64, 8, h.width - 8, h.height);
  const data = expandTileCounts(plan);
  expect(plan.maximum).toBe(80);
  expect(h.sampleTargets.every(n => n % 4 === 0)).toBe(true);
  expect(Math.min(...data)).toBe(48);
  expect(data.reduce((a, b) => a + b, 0)).toBe(64 * data.length);
  const visible = data.filter((_, i) => i % h.width >= 4 && i % h.width < h.width - 4);
  expect(visible.reduce((a, b) => a + b, 0)).toBe(64 * visible.length);
});

test('a tile cannot change the sample count of its own checkerboard group', () => {
  const a = history(), b = history();
  b.variance[42] = 1e8;
  b.meanLuminance[42] = 0;
  for (const h of [a, b]) fixedTargets(h, 64, 8, h.width, h.height);
  expect(a.sampleTargets).not.toEqual(b.sampleTargets);
  const sameSide = (_: number, i: number) => (i % a.columns + Math.floor(i / a.columns)) % 2 === 0;
  expect(a.sampleTargets.filter(sameSide)).toEqual(b.sampleTargets.filter(sameSide));
});

test('flat pilots and exhausted budgets keep uniform counts', () => {
  const h = history();
  expect(fixedTargets(h, 8, 8, h.width, h.height).maximum).toBe(8);
  h.variance.fill(0);
  expect(fixedTargets(h, 64, 8, h.width, h.height).counts.every(t => t === 64)).toBe(true);
});

test('protects bright neighbors without changing the budget or locking the entire image', () => {
  const h = history();
  h.meanLuminance.fill(1);
  h.variance.fill(16);
  const i = h.columns * 5 + 6;
  h.meanLuminance.fill(0.1, i - 2 * h.columns, i + 2 * h.columns);
  h.variance.fill(0, i - 2 * h.columns, i + 2 * h.columns);
  h.meanLuminance[i] = 10;
  fixedTargets(h, 64, 48, h.width, h.height);
  for (const j of [i - 1, i + 1, i - h.columns, i + h.columns]) {
    expect(h.sampleTargets[j]).toBeGreaterThanOrEqual(64);
  }
  expect(h.sampleTargets.some(n => n < 64)).toBe(true);
  expect(h.sampleTargets.reduce((a, b) => a + b, 0)).toBe(h.sampleTargets.length * 64);
});

test('non-aligned budgets and late pilots also keep the exact total', () => {
  for (const [budget, pilot] of [[63, 49], [17, 14], [3, 3], [64, 63]]) {
    const h = history();
    fixedTargets(h, budget, pilot, h.width, h.height);
    expect(Math.min(...h.sampleTargets)).toBeGreaterThanOrEqual(pilot);
    expect(h.sampleTargets.reduce((a, b) => a + b, 0)).toBe(h.sampleTargets.length * budget);
  }
});
