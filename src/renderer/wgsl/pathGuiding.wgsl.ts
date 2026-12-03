import {GUIDE_TARGET_WORDS, pathGuidingTargetFrame} from './pathGuidingTarget.wgsl.js';
import {
  pathGuidingHistogramLayout, pathGuidingHistogramObservations, pathGuidingHistogramSampling,
  pathGuidingHistogramUpdate, pathGuidingHistogramWords
} from './pathGuidingHistogram.wgsl.js';

import {
  pathGuidingVmfAggregation, pathGuidingVmfLayout, pathGuidingVmfObservations,
  pathGuidingVmfSampling, pathGuidingVmfUpdate, pathGuidingVmfWords
} from './pathGuidingVmf.wgsl.js';

export type PathGuidingGrid = 4 | 6 | 8;
export type PathGuidingNormalBuckets = 6 | 14 | 26;
export type PathGuidingDistribution = 'histogram' | 'vmf';
export interface PathGuidingShaderOptions {
  grid: PathGuidingGrid;
  distribution: PathGuidingDistribution;
  bounces: 1 | 2;
  normalBuckets: PathGuidingNormalBuckets;
  adaptive: boolean;
  probability: number;
  coarseCapacity: number;
  cellSize: number;
  fixedBin?: number;
  bsdfMis?: boolean;
  indirectTraining?: boolean;
  diffuseShare?: boolean;
  target?: boolean;
  kappaPrior?: number;
  candidates?: 2 | 4;
  radianceCache?: 1 | 2;
  cacheWarmup?: number;
  cacheJitter?: boolean;
  cacheSchedule?: number;
  cacheTail?: boolean;
  cacheSpread?: number;
  cacheTrainDepth?: 2 | 3;
  cacheShortRay?: boolean;
  cacheProjected?: boolean;
}

// Six header words precede the directional distribution and observations.
export const pathGuidingCellBytes = (grid: PathGuidingGrid, distribution: PathGuidingDistribution = 'histogram', target = false) =>
  4 * (6 + (distribution === 'vmf' ? pathGuidingVmfWords + (target ? GUIDE_TARGET_WORDS : 0) : pathGuidingHistogramWords(grid)));
export const PATH_GUIDING_BINDING = 15;

export function pathGuidingWgsl(grid: PathGuidingGrid, group: number, binding: number, coarseCapacity = 0, normalBuckets: PathGuidingNormalBuckets = 6, includeCosineHemisphere = true, distribution: PathGuidingDistribution = 'histogram', target = false, kappaPrior = 0) {
  const vmf = distribution === 'vmf';
  target &&= vmf;
  const cell = /* wgsl */ `  distribution: GuideDistribution,
  observations: GuideObservations,
${target ? '  parentOffset: u32,\n' : ''}`;
  return (vmf ? pathGuidingVmfLayout(target) : pathGuidingHistogramLayout(grid)) +
    pathGuidingTableWgsl(group, binding, coarseCapacity, normalBuckets, cell, target) +
    (vmf ? pathGuidingVmfSampling(target, kappaPrior) + pathGuidingVmfObservations(target)
      : pathGuidingHistogramSampling(includeCosineHemisphere) + pathGuidingHistogramObservations);
}

export function pathGuidingTableWgsl(group: number, binding: number, coarseCapacity: number,
  normalBuckets: PathGuidingNormalBuckets, cell: string, target = false) {
  return /* wgsl */ `
const GUIDE_COARSE_CAPACITY = ${coarseCapacity}u;
const GUIDE_MAX_PROBE = 8u;
const GUIDE_TTL = 96u;
const GUIDE_INVALID = 0xffffffffu;

struct GuideCell {
  writeKey: atomic<u32>,
  // Only the winning fine-slot claimant writes the parent. The aggregation
  // dispatch sees it after all trace invocations finish.
  parentKey: u32,
  readKey: u32,
  age: u32,
  samples: u32,
  dirty: atomic<u32>,
${cell}}

@group(${group}) @binding(${binding}) var<storage, read_write> guidingCells: array<GuideCell>;

fn guideAxis(normal: vec3f) -> u32 {
  let a = abs(normal);
  var major = select(1u, 0u, a.x >= a.y);
  if (a.z > a[major]) { major = 2u; }
  var mask = 1u << major;
${normalBuckets === 26 ? /* wgsl */ `  let other1 = (major + 1u) % 3u;
  let other2 = (major + 2u) % 3u;
  let middle = select(other2, other1, a[other1] >= a[other2]);
  let edge = (a[major] + a[middle]) * 0.7071067812;
  if (edge > a[major]) { mask |= 1u << middle; }
` : ''}${normalBuckets >= 14 ? /* wgsl */ `  let corner = (a.x + a.y + a.z) * 0.5773502692;
  if (corner > ${normalBuckets === 26 ? 'max(a[major], edge)' : 'a[major]'}) { mask = 7u; }
` : ''}  let enabledAxes = (vec3u(mask) & vec3u(1u, 2u, 4u)) != vec3u(0u);
  let digits = select(vec3u(1u), select(vec3u(0u), vec3u(2u), normal >= vec3f(0.0)), enabledAxes);
  return digits.x + 3u * digits.y + 9u * digits.z;
}

fn guideAxisDirection(axis: u32) -> vec3f {
  let digits = vec3u(axis, axis / 3u, axis / 9u) % 3u;
  return normalize(vec3f(digits) - 1.0);
}

fn guideAxisFromKey(key: u32) -> u32 {
  return (key & 31u) - 1u;
}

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

fn guideHash(value: u32) -> u32 {
  var x = value;
  x = (x ^ (x >> 16u)) * 0x7feb352du;
  x = (x ^ (x >> 15u)) * 0x846ca68bu;
  return x ^ (x >> 16u);
}

fn guideCellLevel(position: vec3f, camera: vec3f, baseCellSize: f32) -> u32 {
  return u32(clamp(floor(log2(max(distance(position, camera) / (16.0 * baseCellSize), 1.0))), 0.0, 6.0));
}

fn guideKey(position: vec3f, axis: u32, level: u32, baseCellSize: f32) -> u32 {
  let size = baseCellSize * f32(1u << level);
  let xyz = bitcast<vec3u>(vec3i(floor(position / size)));
  let hash = guideHash(xyz.x ^ guideHash(xyz.y ^ guideHash(xyz.z ^ guideHash(level))));
  // Keep the normal bucket in the checksum even when two positions collide.
  return (hash & 0xffffffe0u) | (axis + 1u);
}

fn guideFind(key: u32, coarse: bool) -> u32 {
  let start = select(GUIDE_COARSE_CAPACITY, 0u, coarse);
  let end = select(arrayLength(&guidingCells), GUIDE_COARSE_CAPACITY, coarse);
  let count = end - start;
  if (count == 0u) { return GUIDE_INVALID; }
  var slot = start + guideHash(key) % count;
  for (var probe = 0u; probe < min(GUIDE_MAX_PROBE, count); probe++) {
    if (guidingCells[slot].readKey == key) { return slot; }
    slot = select(slot + 1u, start, slot + 1u == end);
  }
  return GUIDE_INVALID;
}

fn guideReady(slot: u32) -> bool {
  return slot != GUIDE_INVALID && guidingCells[slot].samples >= GUIDE_MIN_SAMPLES;
}

${target ? pathGuidingTargetFrame + '\n' : ''}fn guideClaim(key: u32, parentKey: u32, coarse: bool${target ? ', parentOffset: u32' : ''}) -> u32 {
  let start = select(GUIDE_COARSE_CAPACITY, 0u, coarse);
  let end = select(arrayLength(&guidingCells), GUIDE_COARSE_CAPACITY, coarse);
  let count = end - start;
  if (count == 0u) { return GUIDE_INVALID; }
  let first = start + guideHash(key) % count;
  loop {
    var slot = first;
    var empty = GUIDE_INVALID;
    // Eviction can leave a hole in a probe sequence. Find a surviving key
    // before claiming the first hole, and retry if another key took it.
    for (var probe = 0u; probe < min(GUIDE_MAX_PROBE, count); probe++) {
      let resident = atomicLoad(&guidingCells[slot].writeKey);
      if (resident == key) { return slot; }
      if (resident == 0u && empty == GUIDE_INVALID) { empty = slot; }
      slot = select(slot + 1u, start, slot + 1u == end);
    }
    if (empty == GUIDE_INVALID) { return GUIDE_INVALID; }
    let claim = atomicCompareExchangeWeak(&guidingCells[empty].writeKey, 0u, key);
    if (claim.exchanged) {
      guidingCells[empty].parentKey = parentKey;
${target ? '      guidingCells[empty].parentOffset = parentOffset;\n' : ''}      return empty;
    }
    if (claim.old_value == key) { return empty; }
  }
  return GUIDE_INVALID;
}

fn guideSelectSlot(fineSlot: u32, coarseKey: u32) -> u32 {
  if (guideReady(fineSlot)) { return fineSlot; }
  if (GUIDE_COARSE_CAPACITY == 0u) { return GUIDE_INVALID; }
  let coarseSlot = guideFind(coarseKey, true);
  return select(GUIDE_INVALID, coarseSlot, guideReady(coarseSlot));
}
`;
}

export function pathGuidingUpdateWgsl(grid: PathGuidingGrid, retention: number, coarseCapacity: number,
  normalBuckets: PathGuidingNormalBuckets, distribution: PathGuidingDistribution, target = false) {
  const vmf = distribution === 'vmf';
  target &&= vmf;
  const update = vmf ? pathGuidingVmfUpdate(retention, target) : pathGuidingHistogramUpdate(retention);
  return pathGuidingWgsl(grid, 0, 0, coarseCapacity, normalBuckets, true, distribution, target) + update + /* wgsl */ `
@compute @workgroup_size(64)
fn aggregateGuide(@builtin(global_invocation_id) id: vec3u) {
  let slot = GUIDE_COARSE_CAPACITY + id.x;
  if (slot >= arrayLength(&guidingCells) || atomicLoad(&guidingCells[slot].writeKey) == 0u) { return; }
  if (atomicLoad(&guidingCells[slot].dirty) == 0u) { return; }
${vmf ? pathGuidingVmfAggregation(target) : /* wgsl */ `
  var parent = GUIDE_INVALID;
  for (var bin = 0u; bin < GUIDE_BINS; bin++) {
    let count = min(atomicLoad(&guidingCells[slot].observations.counts[bin]), GUIDE_MAX_WRITES);
    if (count == 0u) { continue; }
    if (parent == GUIDE_INVALID) {
      parent = guideClaim(guidingCells[slot].parentKey, 0u, true);
      if (parent == GUIDE_INVALID) { return; }
    }
    let value = atomicLoad(&guidingCells[slot].observations.sums[bin]);
    guideAccumulate(parent, bin, count, value);
  }`}
}

@compute @workgroup_size(64)
fn updateGuide(@builtin(global_invocation_id) id: vec3u) {
  let slot = id.x;
  if (slot >= arrayLength(&guidingCells)) { return; }
  let key = atomicLoad(&guidingCells[slot].writeKey);
  if (key == 0u) { return; }
${vmf ? /* wgsl */ `  let added = atomicExchange(&guidingCells[slot].dirty, 0u);
  if (added > 0u) { guideFinalizeVmf(slot); }
` : /* wgsl */ `  var added = 0u;
  if (atomicExchange(&guidingCells[slot].dirty, 0u) != 0u) {
    added = guideFinalizeDistribution(slot);
  }
`}
  if (added == 0u) {
    guidingCells[slot].age++;
    if (guidingCells[slot].age < GUIDE_TTL) { return; }
    atomicStore(&guidingCells[slot].writeKey, 0u);
    guidingCells[slot].parentKey = 0u;
    guidingCells[slot].readKey = 0u;
    guidingCells[slot].age = 0u;
    guidingCells[slot].samples = 0u;
    guidingCells[slot].distribution = GuideDistribution();
    return;
  }
  guidingCells[slot].readKey = key;
  guidingCells[slot].age = 0u;
  guidingCells[slot].samples = min(guidingCells[slot].samples + added, GUIDE_FULL_SAMPLES);
}
`;
}

export function pathGuidingTrainingWgsl(bounces: 1 | 2, vmf: boolean, indirectTraining = false, target = false, cellSize = 0.25) {
  return /* wgsl */ `
struct GuideVertex {
  liAfterNee: vec3f,
  slot: u32,
  betaAfter: vec3f,
  bin: u32,
${vmf ? '  massFactor: f32,\n' : ''}}

// Invocation-local state keeps the shared Path layout unchanged. Coverage
// branches reset and flush their own records before combining radiance.
var<private> guidePoints: array<GuideVertex, ${bounces}>;
var<private> guidePointMask: u32;
${indirectTraining ? 'var<private> guideLastPoint: u32;\n' : ''}
${target ? /* wgsl */ `var<private> guideTargetFrames: array<vec4f, ${bounces}>;
var<private> guideTargetOffsets: array<vec4f, ${bounces}>;
var<private> guidePendingTarget: u32;

fn guideCaptureTarget(position: vec3f) {
  if (guidePendingTarget >= ${bounces}u) { return; }
  let frame = guideTargetFrames[guidePendingTarget];
  let offset = (position - frame.xyz) * frame.w;
  if (dot(offset, offset) <= 1.0) { guideTargetOffsets[guidePendingTarget] = vec4f(offset, 1.0); }
  guidePendingTarget = GUIDE_INVALID;
}

` : ''}fn guideBeginPath() {
  guidePointMask = 0u;
${target ? '  guidePendingTarget = GUIDE_INVALID;\n' : ''}${indirectTraining ? '  guideLastPoint = GUIDE_INVALID;\n' : ''}}
${indirectTraining ? /* wgsl */ `
// Direct emission at the vertex after a guided one is left to NEE.
fn guideExcludeEmission(value: vec3f) {
  if (guideLastPoint < ${bounces}u) { guidePoints[guideLastPoint].liAfterNee += value; }
}
` : ''}
fn guideRecord(slot: u32, bin: u32, li: vec3f, beta: vec3f${vmf ? ', pdf: f32' : ''}${target ? ', position: vec3f' : ''}) {
${vmf ? /* wgsl */ `  let axis = guideAxisDirection(guideAxisFromKey(atomicLoad(&guidingCells[slot].writeKey)));
  let massFactor = max(dot(axis, guideUnpackDirection(bin)), 0.0) / max(pdf, 1e-10);
` : ''}  guidePoints[samplingBounce] = GuideVertex(li, slot, beta, bin${vmf ? ', massFactor' : ''});
  guidePointMask |= 1u << samplingBounce;
${target ? /* wgsl */ `  let level = guideCellLevel(position, cameraUniform.viewInv[3].xyz, f32(${cellSize}));
  let size = f32(${cellSize}) * f32(1u << level);
  guideTargetFrames[samplingBounce] = vec4f(guideCellCenter(position, size), 1.0 / (GUIDE_TARGET_RANGE * size));
  guideTargetOffsets[samplingBounce] = vec4f(0.0);
  guidePendingTarget = samplingBounce;
` : ''}${indirectTraining ? '  guideLastPoint = samplingBounce;\n' : ''}}

fn guideFinishPath(li: vec3f) {
  for (var i = 0u; i < ${bounces}u; i++) {
    if ((guidePointMask & (1u << i)) == 0u) { continue; }
    let point = guidePoints[i];
    let contributing = point.betaAfter > vec3f(1e-12);
    let incident = max(li - point.liAfterNee, vec3f(0.0)) / max(point.betaAfter, vec3f(1e-12));
    let measured = dot(select(vec3f(0.0), vec3f(1.0), contributing), luminance);
    let suffix = dot(select(vec3f(0.0), incident, contributing), luminance) / max(measured, 1e-8);
    if (suffix >= 0.0 && any(contributing)) { guideObserve(point.slot, point.bin, suffix${vmf ? " * point.massFactor" : ""}${target ? ", guideTargetOffsets[i]" : ""}); }
  }
}
`;
}
