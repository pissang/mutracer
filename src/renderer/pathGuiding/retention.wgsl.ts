import {GUIDE_SAMPLE_SPILL, GUIDE_TRACE_RECORD_LIMIT, guideSampleSource} from './layout.js';

export const GUIDE_RETENTION_THREADS = 256;
export const GUIDE_RETENTION_BUCKETS = 256;
export const GUIDE_RETENTION_STATE_BYTES = 64;

export function guideRetentionSource(quotas: readonly number[]) {
  return guideSampleSource + /* wgsl */ `
const QUOTAS = array<u32, 4>(${quotas.map(quota => quota + 'u').join(', ')});
const THREADS = ${GUIDE_RETENTION_THREADS}u;
const BUCKETS = ${GUIDE_RETENTION_BUCKETS}u;
override SHIFT: u32;
override FINAL: bool = false;
// A trace chunk can add at most GUIDE_TRACE_RECORD_LIMIT records, so the
// next chunk still fits when this one ends at or below the high-water mark.
const HIGH_WATER = ${quotas.reduce((sum, quota) => sum + quota, 0) +
  GUIDE_SAMPLE_SPILL - GUIDE_TRACE_RECORD_LIMIT}u;

struct RetentionWorkspace {
  oldSize: u32,
  newSize: u32,
  holesFound: atomic<u32>,
  holesFilled: atomic<u32>,
  prefix: array<u32, 4>,
  rank: array<u32, 4>,
  below: array<u32, 4>,
  holes: array<u32>,
}
@group(0) @binding(0) var<storage, read_write> samples: GuideSamples;
@group(0) @binding(1) var<storage, read_write> work: RetentionWorkspace;
@group(0) @binding(2) var<storage, read_write> histogram: array<atomic<u32>, 4 * BUCKETS>;
@group(1) @binding(0) var<storage, read_write> dispatch: array<vec4u, 3>;

fn groups(count: u32) -> vec4u {
  return vec4u((count + THREADS - 1u) / THREADS, 1u, 1u, 0u);
}

@compute @workgroup_size(1)
fn begin() {
  samples.header.traceChunk++;
  work.oldSize = atomicLoad(&samples.header.count);
  let prune = FINAL || work.oldSize > HIGH_WATER;
  var overflow = false;
  for (var pool = 0u; pool < 4u; pool++) {
    let count = atomicLoad(&samples.header.pools[pool]);
    let selectRank = prune && count > QUOTAS[pool];
    // Select the first record outside the quota. Exclude its entire tie group
    // so neither append order nor how the trace was chunked can break a tie.
    overflow |= selectRank;
    work.prefix[pool] = 0u;
    work.rank[pool] = select(0u, QUOTAS[pool] + 1u, selectRank);
    work.below[pool] = 0u;
  }
  atomicStore(&work.holesFound, 0u);
  atomicStore(&work.holesFilled, 0u);
  dispatch[0] = groups(select(0u, work.oldSize, overflow));
  dispatch[2] = vec4u(u32(overflow), 1u, 1u, 0u);
}

@compute @workgroup_size(${GUIDE_RETENTION_THREADS})
fn clearHistogram(@builtin(global_invocation_id) id: vec3u) {
  for (var pool = 0u; pool < 4u; pool++) {
    atomicStore(&histogram[pool * BUCKETS + id.x], 0u);
  }
}

@compute @workgroup_size(${GUIDE_RETENTION_THREADS})
fn bin(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= work.oldSize) { return; }
  let sample = samples.records[id.x];
  let pool = guidePool(sample);
  let priority = sample.flags >> 3u;
  if (work.rank[pool] != 0u && select(priority >> ((SHIFT + 8u) & 31u), 0u, SHIFT == 24u) == work.prefix[pool]) {
    atomicAdd(&histogram[pool * BUCKETS + ((priority >> SHIFT) & 255u)], 1u);
  }
}

@compute @workgroup_size(4)
fn selectBucket(@builtin(local_invocation_index) pool: u32) {
  var rank = work.rank[pool];
  if (rank == 0u) { return; }
  for (var i = 0u; i < BUCKETS; i++) {
    let count = atomicLoad(&histogram[pool * BUCKETS + i]);
    if (rank <= count) {
      work.prefix[pool] = (work.prefix[pool] << 8u) | i;
      work.rank[pool] = rank;
      return;
    }
    rank -= count;
    work.below[pool] += count;
  }
}

@compute @workgroup_size(1)
fn publish() {
  if (dispatch[2].x == 0u) {
    dispatch[0] = groups(0u);
    dispatch[1] = groups(0u);
    return;
  }
  var size = 0u;
  for (var pool = 0u; pool < 4u; pool++) {
    if (work.rank[pool] != 0u) {
      samples.header.dropped[pool] = GUIDE_PRIORITY_RANGE - work.prefix[pool];
      atomicStore(&samples.header.pools[pool], work.below[pool]);
    }
    size += atomicLoad(&samples.header.pools[pool]);
  }
  work.newSize = size;
  atomicStore(&samples.header.count, size);
  dispatch[0] = groups(size);
  dispatch[1] = groups(work.oldSize - size);
}

fn retained(sample: GuideSample) -> bool {
  return (sample.flags >> 3u) < GUIDE_PRIORITY_RANGE - samples.header.dropped[guidePool(sample)];
}

// Only the discarded prefix entries can be written. Every moved record is
// read from the disjoint suffix, so the compacted order may vary but membership
// and the next threshold depend only on record priorities.
@compute @workgroup_size(${GUIDE_RETENTION_THREADS})
fn findHoles(@builtin(global_invocation_id) id: vec3u) {
  if (id.x < work.newSize && !retained(samples.records[id.x])) {
    work.holes[atomicAdd(&work.holesFound, 1u)] = id.x;
  }
}

@compute @workgroup_size(${GUIDE_RETENTION_THREADS})
fn compact(@builtin(global_invocation_id) id: vec3u) {
  let index = work.newSize + id.x;
  if (index >= work.oldSize) { return; }
  let sample = samples.records[index];
  if (retained(sample)) {
    samples.records[work.holes[atomicAdd(&work.holesFilled, 1u)]] = sample;
  }
}
`;
}
