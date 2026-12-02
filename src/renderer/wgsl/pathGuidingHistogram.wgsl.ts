import {cosineHemisphereWgsl} from './chunks/sampling.wgsl.js';
import type {PathGuidingGrid} from './pathGuiding.wgsl.js';

// Each bin packs the mean and effective count into a float16 pair.
export const pathGuidingHistogramWords = (grid: PathGuidingGrid) => 4 + grid + 3 * grid * grid;

export function pathGuidingHistogramLayout(grid: PathGuidingGrid) {
  return /* wgsl */ `
const GUIDE_GRID = ${grid}u;
const GUIDE_BINS = ${grid * grid}u;
const GUIDE_MIN_SAMPLES = 16u;
const GUIDE_FULL_SAMPLES = 96u;
const GUIDE_QUANTIZATION = 4096.0;
// At most 4096 observations of 255 per bin fit in the u32 sum.
const GUIDE_MAX_WRITES = 4096u;
const GUIDE_PI = 3.141592653589793;

struct GuideDistribution {
  total: f32,
  floorWeight: f32,
  priorMean: f32,
  concentration: f32,
  bins: array<u32, GUIDE_BINS>,
  rows: array<f32, GUIDE_GRID>,
}

struct GuideObservations {
  sums: array<atomic<u32>, GUIDE_BINS>,
  counts: array<atomic<u32>, GUIDE_BINS>,
}
`;
}

export const pathGuidingHistogramSampling = (includeCosineHemisphere: boolean) => /* wgsl */ `${includeCosineHemisphere ? 'const PI = GUIDE_PI;\n' + cosineHemisphereWgsl : ''}
fn guideFrame(axis: vec3f) -> mat3x3f {
  let signZ = select(-1.0, 1.0, axis.z >= 0.0);
  let factor = -1.0 / (signZ + axis.z);
  let xy = axis.x * axis.y * factor;
  return mat3x3f(
    vec3f(1.0 + signZ * axis.x * axis.x * factor, signZ * xy, -signZ * axis.x),
    vec3f(xy, signZ + axis.y * axis.y * factor, -axis.y),
    axis
  );
}

fn guideDirectionToSquare(direction: vec3f) -> vec2f {
  let a = abs(direction.xy);
  if (max(a.x, a.y) == 0.0) { return vec2f(0.5); }
  let angle = (4.0 / GUIDE_PI) * atan2(min(a.x, a.y), max(a.x, a.y));
  let square = length(a) * select(vec2f(angle, 1.0), vec2f(1.0, angle), a.x >= a.y);
  let signedSquare = select(-square, square, direction.xy >= vec2f(0.0));
  return clamp(0.5 * (1.0 + signedSquare), vec2f(0.0), vec2f(1.0));
}

fn guideLocalBin(direction: vec3f) -> u32 {
  let xy = min(vec2u(guideDirectionToSquare(direction) * f32(GUIDE_GRID)), vec2u(GUIDE_GRID - 1u));
  return xy.x + GUIDE_GRID * xy.y;
}

fn guideBin(axis: vec3f, direction: vec3f) -> u32 {
  if (dot(axis, direction) <= 0.0) { return GUIDE_INVALID; }
  return guideLocalBin(transpose(guideFrame(axis)) * direction);
}

fn guideMean(slot: u32, bin: u32) -> f32 {
  return unpack2x16float(guidingCells[slot].distribution.bins[bin]).x;
}

fn guideWeight(slot: u32, bin: u32) -> f32 {
  let entry = unpack2x16float(guidingCells[slot].distribution.bins[bin]);
  return select(guidingCells[slot].distribution.priorMean, entry.x, entry.y > 0.0) +
    guidingCells[slot].distribution.floorWeight;
}

fn guideBinProbability(slot: u32, bin: u32) -> f32 {
  return guideWeight(slot, bin) / guidingCells[slot].distribution.total;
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
  let row = y * GUIDE_GRID;
  var weight = guideWeight(slot, row);
  while (x + 1u < GUIDE_GRID && columnTarget >= weight) {
    columnTarget -= weight;
    x++;
    weight = guideWeight(slot, row + x);
  }
  let residual = min(vec2f(columnTarget / weight, rowTarget / rowWeight), vec2f(0.99999994));
  let axis = guideAxisDirection(guideAxisFromKey(guidingCells[slot].readKey));
  let square = (vec2f(f32(x), f32(y)) + residual) / f32(GUIDE_GRID);
  return guideFrame(axis) * sampling_cosine_hemisphere(square);
}

fn guidePdf(slot: u32, direction: vec3f) -> f32 {
  let axis = guideAxisDirection(guideAxisFromKey(guidingCells[slot].readKey));
  let cosine = dot(axis, direction);
  if (cosine <= 0.0) { return 0.0; }
  let bin = guideLocalBin(transpose(guideFrame(axis)) * direction);
  // Equal projected solid angle gives each bin the same cosine-base mass.
  return (f32(GUIDE_BINS) / GUIDE_PI) * cosine * guideBinProbability(slot, bin);
}
`;

export const pathGuidingHistogramObservations = /* wgsl */ `
fn guideAccumulate(slot: u32, bin: u32, count: u32, quantizedSum: u32) {
  let previous = atomicAdd(&guidingCells[slot].observations.counts[bin], count);
  if (previous >= GUIDE_MAX_WRITES) { return; }
  if (previous == 0u) { atomicStore(&guidingCells[slot].dirty, 1u); }
  let accepted = min(count, GUIDE_MAX_WRITES - previous);
  var value = quantizedSum;
  if (accepted != count) {
    let proportional = f32(quantizedSum) * (f32(accepted) / f32(count));
    value = min(u32(round(proportional)), accepted * u32(255.0 * GUIDE_QUANTIZATION));
  }
  atomicAdd(&guidingCells[slot].observations.sums[bin], value);
}

fn guideObserve(slot: u32, bin: u32, radiance: f32) {
  let limit = min(255.0, max(10.0, 8.0 * guidingCells[slot].distribution.priorMean));
  let value = u32(round(clamp(radiance, 0.0, limit) * GUIDE_QUANTIZATION));
  guideAccumulate(slot, bin, 1u, value);
}
`;

export function pathGuidingHistogramUpdate(retention: number) {
  return /* wgsl */ `
fn guideFinalizeDistribution(slot: u32) -> u32 {
  var added = 0u;
  var sum = 0.0;
  var known = 0.0;
  let decay = pow(f32(${retention}), f32(guidingCells[slot].age + 1u));
  for (var bin = 0u; bin < GUIDE_BINS; bin++) {
    let count = min(atomicExchange(&guidingCells[slot].observations.counts[bin], 0u), GUIDE_MAX_WRITES);
    let quantizedSum = atomicExchange(&guidingCells[slot].observations.sums[bin], 0u);
    let previous = unpack2x16float(guidingCells[slot].distribution.bins[bin]);
    let effectiveCount = decay * previous.y + f32(count);
    var mean = previous.x;
    if (count > 0u) {
      added += count;
      mean = (previous.x * (decay * previous.y) + f32(quantizedSum) / GUIDE_QUANTIZATION) / effectiveCount;
    }
    let packed = pack2x16float(vec2f(mean, min(effectiveCount, 32768.0)));
    guidingCells[slot].distribution.bins[bin] = packed;
    let stored = unpack2x16float(packed);
    if (stored.y > 0.0) {
      sum += stored.x;
      known += 1.0;
    }
  }
  let prior = sum / max(known, 1.0);
  guidingCells[slot].distribution.priorMean = prior;
  guidingCells[slot].distribution.floorWeight = max(prior * 0.015, 1e-6);
  var total = 0.0;
  var squares = 0.0;
  for (var row = 0u; row < GUIDE_GRID; row++) {
    var rowSum = 0.0;
    for (var column = 0u; column < GUIDE_GRID; column++) {
      let weight = guideWeight(slot, row * GUIDE_GRID + column);
      rowSum += weight;
      squares += weight * weight;
    }
    guidingCells[slot].distribution.rows[row] = rowSum;
    total += rowSum;
  }
  guidingCells[slot].distribution.total = total;
  guidingCells[slot].distribution.concentration = clamp(
    1.0 - (total * total) / (f32(GUIDE_BINS) * squares), 0.0, 1.0);
  return added;
}
`;
}
