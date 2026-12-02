import type {PathGuidingGrid} from './pathGuiding.wgsl.js';

// The spatial table owns the storage binding. The histogram defines the
// distribution and observation layouts and reads the cell chosen by lookup.
export const pathGuidingHistogramWords = (grid: PathGuidingGrid) =>
  2 + grid + 3 * grid * grid + grid * grid / 8;

export function pathGuidingHistogramLayout(grid: PathGuidingGrid) {
  return /* wgsl */ `
const GUIDE_GRID = ${grid}u;
const GUIDE_BINS = ${grid * grid}u;
const GUIDE_MIN_SAMPLES = 16u;
const GUIDE_FULL_SAMPLES = 96u;
const GUIDE_HISTOGRAM_HISTORY = 15u;
const GUIDE_QUANTIZATION = 256.0;
const GUIDE_MAX_WRITES = 65535u;
const GUIDE_PI = 3.141592653589793;

struct GuideDistribution {
  total: f32,
  floorWeight: f32,
  means: array<f32, GUIDE_BINS>,
  rows: array<f32, GUIDE_GRID>,
  history: array<u32, GUIDE_BINS / 8u>,
}

struct GuideObservations {
  sums: array<atomic<u32>, GUIDE_BINS>,
  counts: array<atomic<u32>, GUIDE_BINS>,
}
`;
}

export const pathGuidingHistogramSampling = /* wgsl */ `
// Clarberg 2008, Fast Equal-Area Mapping of the (Hemi)Sphere using SIMD.
// The radial coordinate is sqrt(1 - abs(z)); each triangular quadrant
// unfolds a quarter of the disc into the north or south octahedral face.
fn guideSquareToDirection(square: vec2f) -> vec3f {
  let uv = 2.0 * square - 1.0;
  let a = abs(uv);
  let signedDistance = 1.0 - a.x - a.y;
  let radius = 1.0 - abs(signedDistance);
  let angle = (GUIDE_PI * 0.25) * (1.0 + (a.y - a.x) / max(radius, 1e-8));
  let planar = radius * sqrt(2.0 - radius * radius);
  let signs = select(vec2f(-1.0), vec2f(1.0), uv >= vec2f(0.0));
  let xy = signs * planar * vec2f(cos(angle), sin(angle));
  let z = select(-1.0, 1.0, signedDistance >= 0.0) * (1.0 - radius * radius);
  return vec3f(xy, z);
}

fn guideDirectionToSquare(direction: vec3f) -> vec2f {
  let a = abs(direction.xy);
  // Derive radius from xy to retain precision around the poles.
  let radius = length(a) * inverseSqrt(1.0 + abs(direction.z));
  let angle = atan2(a.y, max(a.x, 1e-20)) * (2.0 / GUIDE_PI);
  let north = radius * vec2f(1.0 - angle, angle);
  let uv = select(1.0 - north.yx, north, direction.z >= 0.0);
  let signs = select(vec2f(-1.0), vec2f(1.0), direction.xy >= vec2f(0.0));
  return clamp(0.5 * (uv * signs + 1.0), vec2f(0.0), vec2f(1.0));
}

fn guideBin(direction: vec3f) -> u32 {
  let xy = min(vec2u(guideDirectionToSquare(direction) * f32(GUIDE_GRID)), vec2u(GUIDE_GRID - 1u));
  return xy.x + GUIDE_GRID * xy.y;
}

fn guidePdfBin(slot: u32, bin: u32) -> f32 {
  let weight = guidingCells[slot].distribution.means[bin] + guidingCells[slot].distribution.floorWeight;
  return (f32(GUIDE_BINS) / (4.0 * GUIDE_PI)) * weight / guidingCells[slot].distribution.total;
}

fn guideSample(slot: u32, random: vec2f) -> vec3f {
  var y = 0u;
  var rowTarget = random.y * guidingCells[slot].distribution.total;
  var rowWeight = guidingCells[slot].distribution.rows[0];
  while (y + 1u < GUIDE_GRID && rowTarget >= rowWeight) {
    rowTarget -= rowWeight;
    y++;
    rowWeight = guidingCells[slot].distribution.rows[y];
  }
  var x = 0u;
  var columnTarget = random.x * rowWeight;
  let floorWeight = guidingCells[slot].distribution.floorWeight;
  let row = y * GUIDE_GRID;
  var weight = guidingCells[slot].distribution.means[row] + floorWeight;
  while (x + 1u < GUIDE_GRID && columnTarget >= weight) {
    columnTarget -= weight;
    x++;
    weight = guidingCells[slot].distribution.means[row + x] + floorWeight;
  }
  let residual = min(vec2f(columnTarget / weight, rowTarget / rowWeight), vec2f(0.99999994));
  return guideSquareToDirection((vec2f(f32(x), f32(y)) + residual) / f32(GUIDE_GRID));
}

fn guidePdf(slot: u32, direction: vec3f) -> f32 {
  return guidePdfBin(slot, guideBin(direction));
}
`;

export const pathGuidingHistogramObservations = /* wgsl */ `
// Sum only the portion of an incoming batch that fits in the fixed-point
// accumulator. At ordinary sample counts the full sum is kept exactly.
fn guideAccumulate(slot: u32, bin: u32, count: u32, quantizedSum: u32) {
  let previous = atomicAdd(&guidingCells[slot].observations.counts[bin], count);
  if (previous >= GUIDE_MAX_WRITES) { return; }
  let accepted = min(count, GUIDE_MAX_WRITES - previous);
  var value = quantizedSum;
  if (accepted != count) {
    value = u32(round(f32(quantizedSum) * (f32(accepted) / f32(count))));
  }
  atomicAdd(&guidingCells[slot].observations.sums[bin], value);
}

fn guideObserve(slot: u32, bin: u32, radiance: f32) {
  let mean = guidingCells[slot].distribution.total / f32(GUIDE_BINS);
  let limit = min(255.0, max(10.0, 8.0 * mean));
  let value = u32(round(clamp(radiance, 0.0, limit) * GUIDE_QUANTIZATION));
  guideAccumulate(slot, bin, 1u, value);
}

`;

export function pathGuidingHistogramUpdate(retention: number) {
  return /* wgsl */ `
fn guideFinalizeDistribution(slot: u32) -> u32 {
  var added = 0u;
  var sum = 0.0;
  for (var bin = 0u; bin < GUIDE_BINS; bin++) {
    let count = min(atomicExchange(&guidingCells[slot].observations.counts[bin], 0u), GUIDE_MAX_WRITES);
    let quantizedSum = atomicExchange(&guidingCells[slot].observations.sums[bin], 0u);
    if (count > 0u) {
      added += count;
      let average = f32(quantizedSum) / (GUIDE_QUANTIZATION * f32(count));
      let historyIndex = bin / 8u;
      let shift = (bin % 8u) * 4u;
      let history = guidingCells[slot].distribution.history[historyIndex];
      let previousCount = (history >> shift) & GUIDE_HISTOGRAM_HISTORY;
      let countTotal = previousCount + count;
      let weight = select(1.0 - f32(${retention}), f32(count) / f32(countTotal), previousCount < GUIDE_HISTOGRAM_HISTORY);
      let previousMean = guidingCells[slot].distribution.means[bin];
      guidingCells[slot].distribution.means[bin] = mix(previousMean, average, weight);
      guidingCells[slot].distribution.history[historyIndex] = (history & ~(GUIDE_HISTOGRAM_HISTORY << shift)) |
        (min(countTotal, GUIDE_HISTOGRAM_HISTORY) << shift);
    }
    sum += guidingCells[slot].distribution.means[bin];
  }
  if (added == 0u) { return 0u; }
  let floorWeight = max(sum * (0.015 / f32(GUIDE_BINS)), 1e-6);
  guidingCells[slot].distribution.floorWeight = floorWeight;
  var total = 0.0;
  for (var row = 0u; row < GUIDE_GRID; row++) {
    var rowSum = 0.0;
    for (var column = 0u; column < GUIDE_GRID; column++) {
      rowSum += guidingCells[slot].distribution.means[row * GUIDE_GRID + column] + floorWeight;
    }
    guidingCells[slot].distribution.rows[row] = rowSum;
    total += rowSum;
  }
  guidingCells[slot].distribution.total = total;
  return added;
}
`;
}
