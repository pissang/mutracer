import {workgroupScan} from '../wgsl/chunks/workgroupScan.wgsl.js';
import {
  GUIDE_INVALID, GUIDE_LEAF, GUIDE_MAX_DEPTH, GUIDE_MAX_NODES, GUIDE_MAX_REGIONS,
  GUIDE_VOLUME_SAMPLE, guideFieldSource, guideSampleSource
} from './layout.js';

export const GUIDE_REGION_BLOCKS = GUIDE_MAX_REGIONS / 256;
export const GUIDE_THREADS = 64;
export const GUIDE_DISPATCH_WIDTH = 32768;
export const GUIDE_SORT_TILE = 256;
const PARALLEL_SORT_THRESHOLD = 32768;
export const GUIDE_SORT_DISPATCH = 4;
export const GUIDE_MERGE_DISPATCH = 5;

export function guideSpatialWorkspace(capacity: number) {
  const largeBuckets = Math.max(1, Math.floor(capacity / (PARALLEL_SORT_THRESHOLD + 1)));
  const sortTiles = capacity > PARALLEL_SORT_THRESHOLD ? Math.ceil(capacity / GUIDE_SORT_TILE) + largeBuckets : 1;
  const mergeLevels = capacity > PARALLEL_SORT_THRESHOLD ? Math.ceil(Math.log2(capacity / GUIDE_SORT_TILE)) : 0;
  const headerBytes = 80;
  const bucketBytes = 96;
  const partialBytes = 64;
  const bytesBeforePartials = headerBytes + GUIDE_MAX_REGIONS * (bucketBytes + 4) + capacity * 12 + largeBuckets * 16;
  const bytes = Math.ceil(bytesBeforePartials / 16) * 16 + sortTiles * partialBytes;
  return {largeBuckets, sortTiles, mergeLevels, bytes};
}

export function guideSpatialBindings(capacity: number) {
  const {largeBuckets, sortTiles} = guideSpatialWorkspace(capacity);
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
  firstSortTile: u32,
  batch: PositionStats,
}

struct LargeBucket {
  firstTile: u32,
  region: u32,
  scratch: u32,
  count: u32,
}

struct SpatialWorkspace {
  size: u32,
  largeCount: u32,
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
  largeBuckets: array<LargeBucket, ${largeBuckets}>,
  sortPartials: array<PositionStats, ${sortTiles}>,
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
  const {mergeLevels} = guideSpatialWorkspace(capacity);
  return guideSpatialBindings(capacity) + workgroupScan + /* wgsl */ `
override MAX_SAMPLES_PER_LEAF: u32;
override MAX_SPLIT_ROUNDS: u32;
const MAX_DEPTH = ${GUIDE_MAX_DEPTH}u;
const VOLUME_FLAG = ${GUIDE_VOLUME_SAMPLE}u;
const SORT_TILE = ${GUIDE_SORT_TILE}u;
const SORT_TILE_SHIFT = ${Math.log2(GUIDE_SORT_TILE)}u;
const PARALLEL_SORT_THRESHOLD = ${PARALLEL_SORT_THRESHOLD}u;
const SORT_DISPATCH = ${GUIDE_SORT_DISPATCH}u;
const MERGE_DISPATCH = ${GUIDE_MERGE_DISPATCH}u;
const MERGE_LEVELS = ${mergeLevels}u;
@group(1) @binding(0) var<storage, read_write> dispatch: array<vec4u, ${GUIDE_MERGE_DISPATCH + mergeLevels}>;
@group(1) @binding(1) var<uniform> mergeSpan: u32;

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
  return guideSampleLess(guideReadSample(left), guideReadSample(right));
}

fn guideSampleLess(a: GuideSample, b: GuideSample) -> bool {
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
var<workgroup> tileSamples: array<GuideSample, ${GUIDE_SORT_TILE}>;
var<workgroup> tileOrder: array<u32, ${GUIDE_SORT_TILE}>;
var<workgroup> tileIndices: array<u32, ${GUIDE_SORT_TILE}>;
var<workgroup> mergeCuts: array<u32, 2>;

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

// Pack only large buckets into the parallel dispatch. Scatter's assignment
// array is dead until the next round, so use it as the merge destination.
@compute @workgroup_size(1)
fn prepareLargeSort() {
  var tiles = 0u;
  var scratch = 0u;
  var largest = 0u;
  work.largeCount = 0u;
  if (work.mode != 0u) {
    for (var region = 0u; region < field.regionsUsed; region++) {
      let padded = work.buckets[region].padded;
      if (padded <= PARALLEL_SORT_THRESHOLD) { continue; }
      let count = atomicLoad(&work.buckets[region].count);
      work.largeBuckets[work.largeCount] = LargeBucket(tiles, region, scratch, count);
      work.buckets[region].firstSortTile = tiles;
      work.largeCount++;
      tiles += (count + SORT_TILE - 1u) / SORT_TILE;
      scratch += count;
      largest = max(largest, padded);
    }
  }
  dispatch[SORT_DISPATCH] = vec4u(tiles, 1u, 1u, 0u);
  for (var level = 0u; level < MERGE_LEVELS; level++) {
    let run = SORT_TILE << level;
    dispatch[MERGE_DISPATCH + level] = vec4u(select(0u, tiles, run < largest), 1u, 1u, 0u);
  }
}

fn largeBucketForTile(tile: u32) -> LargeBucket {
  var lo = 0u;
  var hi = work.largeCount;
  while (hi - lo > 1u) {
    let mid = (lo + hi) / 2u;
    if (work.largeBuckets[mid].firstTile <= tile) { lo = mid; }
    else { hi = mid; }
  }
  return work.largeBuckets[lo];
}

fn tileLess(left: u32, right: u32) -> bool {
  if (left == INVALID || right == INVALID) { return left < right; }
  return guideSampleLess(tileSamples[left], tileSamples[right]);
}

@compute @workgroup_size(128)
fn sortLargeTiles(@builtin(local_invocation_index) lane: u32, @builtin(workgroup_id) group: vec3u) {
  let bucket = largeBucketForTile(group.x);
  let count = bucket.count;
  let start = (group.x - bucket.firstTile) * SORT_TILE;
  let base = guideBatchOffset(bucket.region) + start;
  for (var index = lane; index < SORT_TILE; index += 128u) {
    tileOrder[index] = INVALID;
    if (start + index < count) {
      let sampleIndex = work.ordered[base + index];
      tileIndices[index] = sampleIndex;
      tileSamples[index] = guideReadSample(sampleIndex);
      tileOrder[index] = index;
    }
  }
  workgroupBarrier();
  for (var span = 2u; span <= SORT_TILE; span *= 2u) {
    for (var stride = span / 2u; stride > 0u; stride /= 2u) {
      let a = (lane / stride) * 2u * stride + lane % stride;
      let b = a + stride;
      let left = tileOrder[a];
      let right = tileOrder[b];
      if (tileLess(right, left) == ((a & span) == 0u)) {
        tileOrder[a] = right;
        tileOrder[b] = left;
      }
      workgroupBarrier();
    }
  }
  for (var index = lane; index < SORT_TILE && start + index < count; index += 128u) {
    work.assignment[bucket.scratch + start + index] = tileIndices[tileOrder[index]];
  }
}

fn readMergeIndex(bucket: LargeBucket, base: u32, index: u32, fromScratch: bool) -> u32 {
  if (fromScratch) { return work.assignment[bucket.scratch + index]; }
  return work.ordered[base + index];
}

// Locate the two input prefixes for an output rank. Equal keys come from the
// left run first, so neighboring workgroups use disjoint input slices.
fn mergePartition(bucket: LargeBucket, base: u32, fromScratch: bool,
    start: u32, mid: u32, end: u32, diagonal: u32) -> u32 {
  var lo = diagonal - min(diagonal, end - mid);
  var hi = min(diagonal, mid - start);
  while (lo < hi) {
    let left = (lo + hi) / 2u;
    let right = diagonal - left - 1u;
    if (!guideLess(readMergeIndex(bucket, base, mid + right, fromScratch),
        readMergeIndex(bucket, base, start + left, fromScratch))) {
      lo = left + 1u;
    } else {
      hi = left;
    }
  }
  return lo;
}

@compute @workgroup_size(64)
fn mergeLargeTiles(@builtin(local_invocation_index) lane: u32, @builtin(workgroup_id) group: vec3u) {
  let bucket = largeBucketForTile(group.x);
  if (lane == 0u) { batchPadded = work.buckets[bucket.region].padded; }
  if (mergeSpan > workgroupUniformLoad(&batchPadded)) { return; }
  let base = guideBatchOffset(bucket.region);
  let tileStart = (group.x - bucket.firstTile) * SORT_TILE;
  let tileSize = min(SORT_TILE, bucket.count - tileStart);
  let fromScratch = ((firstLeadingBit(mergeSpan) - SORT_TILE_SHIFT) & 1u) != 0u;
  let start = (tileStart / mergeSpan) * mergeSpan;
  let mid = min(bucket.count, start + mergeSpan / 2u);
  let end = min(bucket.count, start + mergeSpan);
  let diagonal = tileStart - start;
  if (lane < 2u) {
    mergeCuts[lane] = mergePartition(bucket, base, fromScratch, start, mid, end, diagonal + lane * tileSize);
  }
  workgroupBarrier();
  let leftStart = start + mergeCuts[0];
  let rightStart = mid + diagonal - mergeCuts[0];
  let leftSize = mergeCuts[1] - mergeCuts[0];
  // Each sample is loaded once. The lane partitions and comparisons below
  // operate on this workgroup's two slices in shared memory.
  for (var index = lane; index < tileSize; index += THREADS) {
    let input = select(rightStart + index - leftSize, leftStart + index, index < leftSize);
    let sampleIndex = readMergeIndex(bucket, base, input, fromScratch);
    tileIndices[index] = sampleIndex;
    tileSamples[index] = guideReadSample(sampleIndex);
  }
  workgroupBarrier();
  let index = lane * (SORT_TILE / THREADS);
  if (index >= tileSize) { return; }
  var lo = index - min(index, tileSize - leftSize);
  var hi = min(index, leftSize);
  while (lo < hi) {
    let left = (lo + hi) / 2u;
    let right = leftSize + index - left - 1u;
    if (!tileLess(right, left)) { lo = left + 1u; }
    else { hi = left; }
  }
  var left = lo;
  var right = leftSize + index - lo;
  for (var offset = index; offset < min(index + SORT_TILE / THREADS, tileSize); offset++) {
    let takeLeft = right >= tileSize || (left < leftSize && !tileLess(right, left));
    let next = tileIndices[select(right, left, takeLeft)];
    if (takeLeft) {
      left++;
    } else {
      right++;
    }
    if (fromScratch) { work.ordered[base + tileStart + offset] = next; }
    else { work.assignment[bucket.scratch + tileStart + offset] = next; }
  }
}

fn reducePositions(lane: u32) {
  workgroupBarrier();
  for (var stride = THREADS / 2u; stride > 0u; stride /= 2u) {
    if (lane < stride) {
      positionReduction[lane] = mergePositions(positionReduction[lane], positionReduction[lane + stride]);
    }
    workgroupBarrier();
  }
}

@compute @workgroup_size(64)
fn reduceLargeTiles(@builtin(local_invocation_index) lane: u32, @builtin(workgroup_id) group: vec3u) {
  let bucket = largeBucketForTile(group.x);
  let count = bucket.count;
  let padded = work.buckets[bucket.region].padded;
  let fromScratch = ((firstLeadingBit(padded) - SORT_TILE_SHIFT) & 1u) == 0u;
  let base = guideBatchOffset(bucket.region);
  let start = (group.x - bucket.firstTile) * SORT_TILE;
  var local: PositionStats;
  for (var index = start + lane; index < min(count, start + SORT_TILE); index += THREADS) {
    let sampleIndex = readMergeIndex(bucket, base, index, fromScratch);
    if (fromScratch) { work.ordered[base + index] = sampleIndex; }
    let position = guideReadSample(sampleIndex).position;
    local = mergePositions(local, PositionStats(position, 1u, vec3f(0.0), position, position));
  }
  positionReduction[lane] = local;
  reducePositions(lane);
  if (lane == 0u) { work.sortPartials[group.x] = positionReduction[0]; }
}

fn orderLeaf(lane: u32, region: u32, parallel: bool) {
  if (lane == 0u) {
    batchCount = atomicLoad(&work.buckets[region].count);
    batchPadded = work.buckets[region].padded;
  }
  let count = workgroupUniformLoad(&batchCount);
  let padded = workgroupUniformLoad(&batchPadded);
  if (parallel && padded > PARALLEL_SORT_THRESHOLD) {
    let first = work.buckets[region].firstSortTile;
    let tiles = (count + SORT_TILE - 1u) / SORT_TILE;
    if (lane < THREADS) {
      var local: PositionStats;
      for (var index = lane; index < tiles; index += THREADS) {
        local = mergePositions(local, work.sortPartials[first + index]);
      }
      positionReduction[lane] = local;
    }
    reducePositions(lane);
    if (lane == 0u) { work.buckets[region].batch = positionReduction[0]; }
    return;
  }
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
  reducePositions(lane);
  if (lane == 0u) { work.buckets[region].batch = positionReduction[0]; }
}

@compute @workgroup_size(256)
fn orderAndReduce(@builtin(local_invocation_index) lane: u32, @builtin(workgroup_id) group: vec3u) {
  orderLeaf(lane, group.x, true);
}

@compute @workgroup_size(256)
fn orderAndReduceSerial(@builtin(local_invocation_index) lane: u32, @builtin(workgroup_id) group: vec3u) {
  orderLeaf(lane, group.x, false);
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
