export const RADIANCE_CACHE_BINDING = 15;
export const RADIANCE_CACHE_SAMPLES = 64;
export const RADIANCE_CACHE_CAPACITY = 1 << 15;
// Four header words, an aligned vec3, and three atomic sums. The struct
// alignment rounds the storage array stride up to 48 bytes.
export const RADIANCE_CACHE_CELL_BYTES = 48;
export const RADIANCE_CACHE_UPDATE_WORKGROUP_SIZE = 64;

function cacheBindings(group: number, binding: number) {
  return /* wgsl */ `
const CACHE_TTL = 96u;
const CACHE_MAX_WRITES = 4096u;
const CACHE_FIXED_POINT_SCALE = 4096.0;

struct RadianceCacheCell {
  writeKey: atomic<u32>,
  readKey: u32,
  age: u32,
  observations: u32,
  indirect: vec3f,
  writes: atomic<u32>,
  red: atomic<u32>,
  green: atomic<u32>,
  blue: atomic<u32>,
}

@group(${group}) @binding(${binding}) var<storage, read_write> radianceCells: array<RadianceCacheCell>;
`;
}

export function radianceCacheWgsl(group: number, binding: number) {
  return cacheBindings(group, binding) + /* wgsl */ `
const CACHE_INVALID = 0xffffffffu;
const CACHE_MAX_PROBE = 8u;
const CACHE_MIN_OBSERVATIONS = 16u;
const CACHE_TRAIN_VERTICES = 3u;

struct CacheObservation {
  slot: u32,
  prefix: vec3f,
  afterNee: vec3f,
}
var<private> cacheObservations: array<CacheObservation, CACHE_TRAIN_VERTICES>;
var<private> cacheObservationCount: u32;
var<private> cacheActive: bool;
var<private> cacheTraining: bool;

fn cacheHash(value: u32) -> u32 {
  var x = value;
  x = (x ^ (x >> 16u)) * 0x7feb352du;
  x = (x ^ (x >> 15u)) * 0x846ca68bu;
  return x ^ (x >> 16u);
}

fn cacheBeginPath(rgb: bool) {
  cacheObservationCount = 0u;
  // The sequence base changes randomness without advancing accumulation.
  cacheActive = rgb && rtUniform.sampleCount - f32(rtUniform.sampleSequenceOffset) < ${RADIANCE_CACHE_SAMPLES}.0;
  cacheTraining = false;
  if (cacheActive) {
    let pixelSeed = sampleSeed(samplingPixel.x, samplingPixel.y);
    let seed = sampleSeed(pixelSeed ^ rtUniform.sequenceSeed, pixelSampleIndex);
    cacheTraining = (cacheHash(seed ^ 0x26cac8fbu) & 15u) == 0u;
  }
}

// An RGB prefix that forks carries a single channel for the rest of its path.
fn cacheDiscardPath() {
  cacheActive = false;
  cacheObservationCount = 0u;
}

fn cacheTrainingBounces() -> i32 {
  // Extend the training subset so a short preview can observe three vertices.
  return select(0, i32(CACHE_TRAIN_VERTICES) - 1, cacheTraining);
}

fn cacheNormalBucket(normal: vec3f) -> u32 {
  let a = abs(normal);
  var major = select(1u, 0u, a.x >= a.y);
  if (a.z > a[major]) { major = 2u; }
  var mask = 1u << major;
  let other1 = (major + 1u) % 3u;
  let other2 = (major + 2u) % 3u;
  let middle = select(other2, other1, a[other1] >= a[other2]);
  let edge = (a[major] + a[middle]) * 0.7071067812;
  if (edge > a[major]) { mask |= 1u << middle; }
  let corner = (a.x + a.y + a.z) * 0.5773502692;
  if (corner > max(a[major], edge)) { mask = 7u; }
  let enabledAxes = (vec3u(mask) & vec3u(1u, 2u, 4u)) != vec3u(0u);
  let digits = select(vec3u(1u), select(vec3u(0u), vec3u(2u), normal >= vec3f(0.0)), enabledAxes);
  return digits.x + 3u * digits.y + 9u * digits.z;
}

fn cacheKey(position: vec3f, face: vec3f, direction: vec3f) -> u32 {
  let axis = cacheNormalBucket(select(face, -face, dot(face, direction) > 0.0));
  let cameraDistance = distance(position, cameraUniform.viewInv[3].xyz);
  let level = u32(clamp(floor(log2(max(cameraDistance / 4.0, 1.0))), 0.0, 6.0));
  let xyz = bitcast<vec3u>(vec3i(floor(position / (0.25 * f32(1u << level)))));
  let hash = cacheHash(xyz.x ^ cacheHash(xyz.y ^ cacheHash(xyz.z ^ cacheHash(level))));
  // Keep the normal bucket in the checksum even when two positions collide.
  return (hash & 0xffffffe0u) | (axis + 1u);
}

fn cacheClaim(key: u32) -> u32 {
  let mask = arrayLength(&radianceCells) - 1u;
  let first = cacheHash(key) & mask;
  loop {
    var empty = CACHE_INVALID;
    // Eviction can leave holes. Look for a matching key before taking a hole,
    // and retry if another invocation took the first available slot.
    for (var probe = 0u; probe < CACHE_MAX_PROBE; probe++) {
      let slot = (first + probe) & mask;
      let resident = atomicLoad(&radianceCells[slot].writeKey);
      if (resident == key) { return slot; }
      if (resident == 0u && empty == CACHE_INVALID) { empty = slot; }
    }
    if (empty == CACHE_INVALID) { return CACHE_INVALID; }
    let claim = atomicCompareExchangeWeak(&radianceCells[empty].writeKey, 0u, key);
    if (claim.exchanged || claim.old_value == key) { return empty; }
  }
}

fn cacheRecordVertex(position: vec3f, face: vec3f, path: ptr<function, Path>) {
  if (cacheObservationCount >= CACHE_TRAIN_VERTICES) { return; }
  let slot = cacheClaim(cacheKey(position, face, (*path).ray.d));
  if (slot == CACHE_INVALID) { return; }
  cacheObservations[cacheObservationCount] = CacheObservation(slot, (*path).beta, (*path).li);
  cacheObservationCount++;
}

fn cacheIndirect(position: vec3f, face: vec3f, path: ptr<function, Path>) -> bool {
  let key = cacheKey(position, face, (*path).ray.d);
  let mask = arrayLength(&radianceCells) - 1u;
  let first = cacheHash(key) & mask;
  for (var probe = 0u; probe < CACHE_MAX_PROBE; probe++) {
    let slot = (first + probe) & mask;
    if (radianceCells[slot].readKey == key && radianceCells[slot].observations >= CACHE_MIN_OBSERVATIONS) {
      // Replace the remaining BSDF ray, including any light hit. An earlier
      // observation includes this term when it learns the path suffix.
      (*path).li += (*path).beta * radianceCells[slot].indirect;
      return true;
    }
  }
  return false;
}

fn cacheFinishPath(li: vec3f) {
  for (var i = 0u; i < cacheObservationCount; i++) {
    let observation = cacheObservations[i];
    let slot = observation.slot;
    let suffix = max(li - observation.afterNee, vec3f(0.0)) / max(observation.prefix, vec3f(1e-12));
    if (!all(suffix >= vec3f(0.0)) || !all(suffix < vec3f(3.402823e38))) { continue; }
    let writes = atomicAdd(&radianceCells[slot].writes, 1u);
    if (writes >= CACHE_MAX_WRITES) { continue; }
    // Fixed-point sums fit in u32 even when all accepted observations saturate.
    let value = vec3u(round(min(suffix, vec3f(128.0)) * CACHE_FIXED_POINT_SCALE));
    atomicAdd(&radianceCells[slot].red, value.x);
    atomicAdd(&radianceCells[slot].green, value.y);
    atomicAdd(&radianceCells[slot].blue, value.z);
  }
}
`;
}

export function radianceCacheUpdateWgsl() {
  return cacheBindings(0, 0) + /* wgsl */ `
@compute @workgroup_size(${RADIANCE_CACHE_UPDATE_WORKGROUP_SIZE})
fn updateRadianceCache(@builtin(global_invocation_id) id: vec3u) {
  let slot = id.x;
  if (slot >= arrayLength(&radianceCells)) { return; }
  let key = atomicLoad(&radianceCells[slot].writeKey);
  if (key == 0u) { return; }
  let added = min(atomicExchange(&radianceCells[slot].writes, 0u), CACHE_MAX_WRITES);
  if (added == 0u) {
    radianceCells[slot].age++;
    if (radianceCells[slot].age < CACHE_TTL) { return; }
    atomicStore(&radianceCells[slot].writeKey, 0u);
    radianceCells[slot].readKey = 0u;
    radianceCells[slot].age = 0u;
    radianceCells[slot].observations = 0u;
    radianceCells[slot].indirect = vec3f(0.0);
    return;
  }
  let r = atomicExchange(&radianceCells[slot].red, 0u);
  let g = atomicExchange(&radianceCells[slot].green, 0u);
  let b = atomicExchange(&radianceCells[slot].blue, 0u);
  let observed = vec3f(f32(r), f32(g), f32(b)) / (f32(added) * CACHE_FIXED_POINT_SCALE);
  let weight = select(1.0, 1.0 - 0.88, radianceCells[slot].readKey == key);
  radianceCells[slot].indirect = mix(radianceCells[slot].indirect, observed, weight);
  radianceCells[slot].readKey = key;
  radianceCells[slot].age = 0u;
  // The count is a readiness threshold. EMA weights do not depend on it.
  radianceCells[slot].observations = min(radianceCells[slot].observations + added, 16u);
}
`;
}
