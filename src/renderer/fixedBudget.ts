import type {OfflineVarianceHistory} from './OfflineAdaptiveSampling.js';

// The first three quarters are retained as ordinary beauty and guide samples.
const minimumCount = (budget: number) => Math.ceil(budget * 0.75);
export const maximumCount = (budget: number) => 2 * budget - minimumCount(budget);

export function commonSamples(budget: number, requested?: number, minimum?: number) {
  const count = (value?: number) => Number.isFinite(value) ? Math.round(value!) : 0;
  return Math.min(budget, Math.max(minimumCount(budget), count(requested), count(minimum)));
}

export function fixedTargets(history: OfflineVarianceHistory, budget: number, pilot: number,
  visibleWidth: number, visibleHeight: number) {
  const {columns, rows, width, height, tileSize, meanLuminance, variance, sampleTargets} = history;
  if (width !== columns * tileSize || height !== rows * tileSize) throw Error('Expected whole tiles');
  const low = Math.max(pilot, minimumCount(budget));
  const high = maximumCount(budget);
  const stepSize = (low % 4 || high % 4 || budget % 4) ? 1 : 4;
  // Keep tiles touching the raster padding uniform so both the visible
  // rectangle and the full dispatch get exactly the same average budget.
  const dx = Math.ceil((width - visibleWidth) / (2 * tileSize));
  const dy = Math.ceil((height - visibleHeight) / (2 * tileSize));
  sampleTargets.fill(budget);
  const groups: number[][] = [[], []];
  for (let y = dy; y < rows - dy; y++) for (let x = dx; x < columns - dx; x++) {
    groups[(x + y) & 1].push(y * columns + x);
  }
  // Cross-fit: each checkerboard group is planned and normalized exclusively
  // from the other group's pilot data. A rare bright path cannot increase
  // the sample count at its own pixel and dilute its own contribution.
  for (const side of [0, 1]) {
    const group = groups[side], other = groups[1 - side];
    if (!group.length || !other.length) continue;
    const med = Float32Array.from(other, i => meanLuminance[i]).sort()[other.length >> 1];
    const floor = Math.max(1e-6, 0.4 * med);
    const scores = new Float64Array(columns * rows);
    const protect = new Uint8Array(columns * rows);
    // Normalize dark areas more gently than relative error. Derive the
    // transition from this view so a global exposure change cancels out.
    for (const i of other) {
      const y = Math.max(0, meanLuminance[i]);
      const sigma = Math.sqrt(variance[i]);
      protect[i] = Number(y >= Math.max(1e-6, 2 * med) || (sigma < 2 * y && y > 0.5 * med));
      scores[i] = sigma / (y + floor);
    }
    const active: number[] = [];
    const weights: number[] = [];
    const bounds: number[] = [];
    for (const i of group) {
      const x = i % columns, y = Math.floor(i / columns);
      let total = 0, n = 0, bright = false;
      const add = (j: number) => {
        if (protect[j]) bright = true;
        total += scores[j];
        n++;
      };
      if (x > dx) add(i - 1);
      if (x + dx + 1 < columns) add(i + 1);
      if (y > dy) add(i - columns);
      if (y + dy + 1 < rows) add(i + columns);
      if (!n) continue;
      bounds.push(bright ? budget : low);
      active.push(i);
      weights.push(total / n);
    }
    if (!active.length) continue;
    const mean = weights.reduce((sum, w) => sum + w, 0) / weights.length;
    if (!(mean > 0) || !Number.isFinite(mean)) continue;
    const target = active.length * budget;
    const amount = (j: number, scale: number) =>
      Math.min(high, Math.max(bounds[j], (weights[j] / mean + 0.15) * scale));
    let l = 0, h = 8 * budget;
    for (let step = 0; step < 48; step++) {
      const m = 0.5 * (l + h);
      let sum = 0;
      for (let j = 0; j < weights.length; j++) sum += amount(j, m);
      if (sum < target) l = m; else h = m;
    }
    let prefix = 0, assigned = 0;
    for (let j = 0; j < active.length; j++) {
      prefix += amount(j, h);
      const next = stepSize * Math.round(prefix / stepSize);
      sampleTargets[active[j]] = next - assigned;
      assigned = next;
    }
    if (assigned !== target) throw Error('Unbalanced sample count');
  }
  const data = new Float32Array(width * height);
  let maximum = 0;
  for (let i = 0; i < sampleTargets.length; i++) {
    const t = sampleTargets[i];
    maximum = Math.max(maximum, t);
    const pos = Math.floor(i / columns) * tileSize * width + i % columns * tileSize;
    for (let j = 0; j < tileSize; j++) data.fill(t, pos + j * width, pos + j * width + tileSize);
  }
  return {width, height, data, maximum};
}
