import {workgroupScan} from '../wgsl/chunks/workgroupScan.wgsl.js';
import {
  GUIDE_INVALID, GUIDE_LEAF, GUIDE_MAX_DEPTH, GUIDE_MAX_NODES, GUIDE_MAX_REGIONS,
  GUIDE_VOLUME_SAMPLE, guideFieldSource, guideSampleSource
} from './layout.js';

export const GUIDE_REGION_BLOCKS = GUIDE_MAX_REGIONS / 256;
export const GUIDE_THREADS = 64;
export const GUIDE_DISPATCH_WIDTH = 32768;

export function guideSpatialBindings(capacity: number) {
  return guideFieldSource + guideSampleSource + /* wgsl */ `
const MAX_REGIONS = ${GUIDE_MAX_REGIONS}u;
const MAX_NODES = ${GUIDE_MAX_NODES}u;
const INVALID = ${GUIDE_INVALID}u;
const LEAF = ${GUIDE_LEAF}u;
const THREADS = ${GUIDE_THREADS}u;
const DISPATCH_WIDTH = ${GUIDE_DISPATCH_WIDTH}u;
override TRAIN_VOLUME: u32 = 0u;
const REGION_BLOCKS = ${GUIDE_REGION_BLOCKS}u;
const SORT_THREADS = 256u;

struct PositionStats {
  mean: vec3f,
  count: u32,
  m2: vec3f,
  lower: vec3f,
  upper: vec3f,
}

struct GuideBucket {
  count: atomic<u32>,
  zeroCount: atomic<u32>,
  cursor: atomic<u32>,
  offset: u32,
  padded: u32,
  batch: PositionStats,
}

struct SpatialWorkspace {
  size: u32,
  reserved: u32,
  round: u32,
  mode: u32,
  positive: atomic<u32>,
  lower: array<atomic<u32>, 3>,
  upper: array<atomic<u32>, 3>,
  blockTotals: array<u32, ${GUIDE_REGION_BLOCKS}>,
  blockOffsets: array<u32, ${GUIDE_REGION_BLOCKS}>,
  buckets: array<GuideBucket, ${GUIDE_MAX_REGIONS}>,
  assignment: array<u32, ${capacity}>,
  ordered: array<u32, ${capacity * 2}>,
  fitRegions: array<u32, ${GUIDE_MAX_REGIONS}>,
}

@group(0) @binding(0) var<storage, read_write> field: GuideField;
@group(0) @binding(1) var<storage, read_write> samples: GuideSamples;
@group(0) @binding(2) var<storage, read_write> work: SpatialWorkspace;

fn guideReadSample(index: u32) -> GuideSample {
  var sample = samples.records[index];
  sample.flags &= 7u;
  return sample;
}

fn guideSampleIndex(id: vec3u) -> u32 {
  return id.y * (DISPATCH_WIDTH * THREADS) + id.x;
}

fn guideInverseKeepRate(pool: u32) -> f32 {
  return f32(GUIDE_PRIORITY_RANGE) / f32(max(1u, GUIDE_PRIORITY_RANGE - samples.header.dropped[pool]));
}

fn guideBatchOffset(region: u32) -> u32 {
  return work.buckets[region].offset + work.blockOffsets[region / 256u];
}
`;
}

// Split placement and history inheritance follow OpenPGL's KDTreeBuilder (Apache-2.0):
// https://github.com/OpenPathGuidingLibrary/openpgl/blob/6a759d09b186d69085e958a526e365444a4c366c/openpgl/spatial/kdtree/KDTreeBuilder.h
export function guideSpatialSource(capacity: number) {
  return guideSpatialBindings(capacity) + workgroupScan + /* wgsl */ `
override MAX_SAMPLES_PER_LEAF: u32;
override MAX_SPLIT_ROUNDS: u32;
const MAX_DEPTH = ${GUIDE_MAX_DEPTH}u;
const VOLUME_FLAG = ${GUIDE_VOLUME_SAMPLE}u;
@group(1) @binding(0) var<storage, read_write> dispatch: array<vec4u, 4>;

fn orderedFloat(x: f32) -> u32 {
  let bits = bitcast<u32>(x);
  return bits ^ select(0x80000000u, 0xffffffffu, x < 0.0);
}

fn fromOrderedFloat(x: u32) -> f32 {
  return bitcast<f32>(x ^ select(0xffffffffu, 0x80000000u, x >= 0x80000000u));
}

fn chooseDispatch(run: bool) {
  work.mode = u32(run);
  let groups = (work.size + THREADS - 1u) / THREADS;
  dispatch[0] = vec4u(select(0u, min(groups, DISPATCH_WIDTH), run),
    max(1u, (groups + DISPATCH_WIDTH - 1u) / DISPATCH_WIDTH), 1u, 0u);
  dispatch[1] = vec4u(select(0u, field.regionsUsed, run), 1u, 1u, 0u);
  dispatch[2] = vec4u(select(0u, REGION_BLOCKS, run), 1u, 1u, 0u);
  dispatch[3] = vec4u(select(0u, 1u, run), 1u, 1u, 0u);
}

@compute @workgroup_size(1)
fn begin() {
  work.size = min(atomicLoad(&samples.header.count), ${capacity}u);
  work.round = 0u;
  atomicStore(&work.positive, 0u);
  for (var i = 0u; i < 3u; i++) {
    atomicStore(&work.lower[i], 0xffffffffu);
    atomicStore(&work.upper[i], 0u);
  }
  chooseDispatch(work.size > 0u && field.nodesUsed == 0u);
}

fn accepts(sample: GuideSample) -> bool {
  return u32((sample.flags & VOLUME_FLAG) != 0u) == TRAIN_VOLUME;
}

@compute @workgroup_size(64)
fn bounds(@builtin(global_invocation_id) id: vec3u) {
  let index = guideSampleIndex(id);
  if (index >= work.size) { return; }
  let sample = guideReadSample(index);
  if (sample.weight <= 0.0 || !accepts(sample)) { return; }
  atomicAdd(&work.positive, 1u);
  for (var i = 0u; i < 3u; i++) {
    let ordered = orderedFloat(select(sample.position[i], 0.0, sample.position[i] == 0.0));
    atomicMin(&work.lower[i], ordered);
    atomicMax(&work.upper[i], ordered);
  }
}

@compute @workgroup_size(1)
fn root() {
  if (field.nodesUsed == 0u && atomicLoad(&work.positive) > 0u) {
    for (var i = 0u; i < 3u; i++) {
      let a = fromOrderedFloat(atomicLoad(&work.lower[i]));
      let b = fromOrderedFloat(atomicLoad(&work.upper[i]));
      let center = a + (b - a) * 0.5;
      let radius = (b - a) * 1.5;
      field.lower[i] = center - radius;
      field.upper[i] = center + radius;
    }
    field.nodes[0] = GuideNode(LEAF, 0.0, 0u, 0u);
    field.nodesUsed = 1u;
    field.regionsUsed = 1u;
  }
  chooseDispatch(work.size > 0u && field.nodesUsed > 0u);
}

@compute @workgroup_size(256)
fn clearBuckets(@builtin(global_invocation_id) id: vec3u) {
  let region = id.x;
  atomicStore(&work.buckets[region].count, 0u);
  atomicStore(&work.buckets[region].zeroCount, 0u);
  atomicStore(&work.buckets[region].cursor, 0u);
}

fn descend(position: vec3f) -> u32 {
  var index = 0u;
  for (var depth = 0u; depth <= MAX_DEPTH; depth++) {
    let node = field.nodes[index];
    if (node.axis == LEAF) { return node.index; }
    index = node.index + u32(position[node.axis] >= node.split);
  }
  return INVALID;
}

@compute @workgroup_size(64)
fn assign(@builtin(global_invocation_id) id: vec3u) {
  let index = guideSampleIndex(id);
  if (index >= work.size) { return; }
  let sample = guideReadSample(index);
  work.assignment[index] = INVALID;
  if (!accepts(sample)) { return; }
  let region = descend(sample.position);
  if (region == INVALID) { return; }
  if (sample.weight > 0.0) {
    work.assignment[index] = region;
    atomicAdd(&work.buckets[region].count, 1u);
  } else {
    atomicAdd(&work.buckets[region].zeroCount, 1u);
  }
}

@compute @workgroup_size(256)
fn scanBlocks(@builtin(local_invocation_index) lane: u32, @builtin(workgroup_id) group: vec3u) {
  let region = group.x * 256u + lane;
  let count = atomicLoad(&work.buckets[region].count);
  let padded = select(1u << (32u - countLeadingZeros(max(count, 2u) - 1u)), count, count < 2u);
  let prefix = inclusiveScan(lane, padded);
  work.buckets[region].padded = padded;
  work.buckets[region].offset = prefix - padded;
  if (lane == 255u) { work.blockTotals[group.x] = prefix; }
}

@compute @workgroup_size(256)
fn scanSums(@builtin(local_invocation_index) lane: u32) {
  var total = 0u;
  if (lane < REGION_BLOCKS) { total = work.blockTotals[lane]; }
  let prefix = inclusiveScan(lane, total);
  if (lane < REGION_BLOCKS) { work.blockOffsets[lane] = prefix - total; }
}

@compute @workgroup_size(64)
fn scatter(@builtin(global_invocation_id) id: vec3u) {
  let index = guideSampleIndex(id);
  if (index >= work.size) { return; }
  let region = work.assignment[index];
  if (region != INVALID) {
    let cursor = atomicAdd(&work.buckets[region].cursor, 1u);
    work.ordered[guideBatchOffset(region) + cursor] = index;
  }
}

fn guideLess(left: u32, right: u32) -> bool {
  if (left == INVALID || right == INVALID) { return left < right; }
  let a = guideReadSample(left);
  let b = guideReadSample(right);
  if (a.weight != b.weight) { return a.weight < b.weight; }
  if (a.pdf != b.pdf) { return a.pdf < b.pdf; }
  if (a.distanceToSource != b.distanceToSource) { return a.distanceToSource < b.distanceToSource; }
  for (var axis = 0u; axis < 3u; axis++) {
    if (a.position[axis] != b.position[axis]) { return a.position[axis] < b.position[axis]; }
  }
  if (a.direction != b.direction) {
    let da = guideUnpackDirection(a.direction);
    let db = guideUnpackDirection(b.direction);
    for (var axis = 0u; axis < 3u; axis++) {
      if (da[axis] != db[axis]) { return da[axis] < db[axis]; }
    }
  }
  return a.flags < b.flags;
}

var<workgroup> batchCount: u32;
var<workgroup> batchPadded: u32;
var<workgroup> positionReduction: array<PositionStats, ${GUIDE_THREADS}>;

fn mergePositions(a: PositionStats, b: PositionStats) -> PositionStats {
  if (a.count == 0u) { return b; }
  if (b.count == 0u) { return a; }
  let count = a.count + b.count;
  let ratio = f32(b.count) / f32(count);
  let delta = b.mean - a.mean;
  return PositionStats(a.mean + delta * ratio, count,
    a.m2 + b.m2 + delta * delta * (f32(a.count) * ratio),
    min(a.lower, b.lower), max(a.upper, b.upper));
}

@compute @workgroup_size(256)
fn orderAndReduce(@builtin(local_invocation_index) lane: u32, @builtin(workgroup_id) group: vec3u) {
  let region = group.x;
  if (lane == 0u) {
    batchCount = atomicLoad(&work.buckets[region].count);
    batchPadded = work.buckets[region].padded;
  }
  let count = workgroupUniformLoad(&batchCount);
  let padded = workgroupUniformLoad(&batchPadded);
  let base = guideBatchOffset(region);
  // Atomic scatter only determines the initial permutation. Canonical ordering
  // before reduction makes equivalent bags of samples independent of lane arrival.
  for (var index = count + lane; index < padded; index += SORT_THREADS) {
    work.ordered[base + index] = INVALID;
  }
  storageBarrier();
  for (var span = 2u; span <= padded; span *= 2u) {
    for (var stride = span / 2u; stride > 0u; stride /= 2u) {
      for (var index = lane; index < padded / 2u; index += SORT_THREADS) {
        let a = (index / stride) * 2u * stride + index % stride;
        let b = a + stride;
        let left = work.ordered[base + a];
        let right = work.ordered[base + b];
        let ascending = (a & span) == 0u;
        if (guideLess(right, left) == ascending) {
          work.ordered[base + a] = right;
          work.ordered[base + b] = left;
        }
      }
      storageBarrier();
    }
  }
  // Keep the existing 64-lane reduction order while more lanes sort large buckets.
  if (lane < THREADS) {
    var local: PositionStats;
    for (var index = lane; index < count; index += THREADS) {
      let position = guideReadSample(work.ordered[base + index]).position;
      local = mergePositions(local, PositionStats(position, 1u, vec3f(0.0), position, position));
    }
    positionReduction[lane] = local;
  }
  workgroupBarrier();
  for (var stride = THREADS / 2u; stride > 0u; stride /= 2u) {
    if (lane < stride) {
      positionReduction[lane] = mergePositions(positionReduction[lane], positionReduction[lane + stride]);
    }
    workgroupBarrier();
  }
  if (lane == 0u) { work.buckets[region].batch = positionReduction[0]; }
}

fn mergedRegionStats(region: u32) -> PositionStats {
  return mergePositions(PositionStats(field.regions[region].positionMean, field.regions[region].sampleCount,
    field.regions[region].positionM2, field.regions[region].lower, field.regions[region].upper),
    work.buckets[region].batch);
}

fn widest(a: vec3f) -> u32 {
  if (a.x > a.y) { return select(2u, 0u, a.x > a.z); }
  return select(2u, 1u, a.y > a.z);
}

@compute @workgroup_size(1)
fn split() {
  if (work.mode == 0u) { return; }
  var changed = false;
  work.round += 1u;
  let last = field.nodesUsed;
  for (var index = 0u; index < last; index++) {
    let node = field.nodes[index];
    if (node.axis != LEAF || node.depth >= MAX_DEPTH || work.round > MAX_SPLIT_ROUNDS ||
        work.buckets[node.index].batch.count == 0u) { continue; }
    let region = node.index;
    let stats = mergedRegionStats(region);
    let extent = stats.upper - stats.lower;
    if (stats.count <= MAX_SAMPLES_PER_LEAF || !any(extent > vec3f(0.0))) { continue; }
    if (field.nodesUsed + 2u > MAX_NODES || field.regionsUsed == MAX_REGIONS) {
      field.saturated = 1u;
      continue;
    }
    let m2 = stats.m2;
    var axis = widest(m2);
    if (m2.x == m2.y && m2.y == m2.z) {
      axis = widest(extent);
      if (extent.x == extent.y && extent.y == extent.z) {
        axis = (field.regions[region].parentAxis + 1u) % 3u;
      }
    }
    let pivot = stats.mean[axis];
    let left = field.nodesUsed;
    let rightRegion = field.regionsUsed;
    field.regions[region].sampleCount = 0u;
    field.regions[region].parentAxis = axis;
    field.regions[region].splits += 1u;
    field.regions[rightRegion] = field.regions[region];
    field.nodes[index] = GuideNode(axis, pivot, left, node.depth);
    field.nodes[left] = GuideNode(LEAF, 0.0, region, node.depth + 1u);
    field.nodes[left + 1u] = GuideNode(LEAF, 0.0, rightRegion, node.depth + 1u);
    field.nodesUsed += 2u;
    field.regionsUsed += 1u;
    changed = true;
  }
  chooseDispatch(changed);
}

@compute @workgroup_size(64)
fn commitPositions(@builtin(global_invocation_id) id: vec3u) {
  let region = id.x;
  if (work.size == 0u || region >= field.regionsUsed) { return; }
  let stats = mergedRegionStats(region);
  field.regions[region].sampleCount = stats.count;
  field.regions[region].positionMean = stats.mean;
  field.regions[region].positionM2 = stats.m2;
  field.regions[region].lower = stats.lower;
  field.regions[region].upper = stats.upper;
  field.regions[region].zeroCount += atomicLoad(&work.buckets[region].zeroCount);
}

@compute @workgroup_size(1)
fn selectFit() {
  var count = 0u;
  if (work.size > 0u) {
    for (var region = 0u; region < field.regionsUsed; region++) {
      if (work.buckets[region].batch.count != 0u || field.regions[region].splits != 0u ||
          atomicLoad(&work.buckets[region].zeroCount) != 0u) {
        work.fitRegions[count] = region;
        count++;
      }
    }
  }
  dispatch[1] = vec4u(count, 1u, 1u, 0u);
  field.version += u32(count > 0u);
}
`;
}
