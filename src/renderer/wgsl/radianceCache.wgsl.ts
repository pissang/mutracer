export const RADIANCE_CACHE_BINDING = 15;
export const RADIANCE_CACHE_LIMIT_BINDING = 16;
export const RADIANCE_CACHE_CAPACITY = 1 << 15;
// Four header words, an aligned vec3, and three atomic sums. The struct
// alignment rounds the storage array stride up to 48 bytes.
export const RADIANCE_CACHE_CELL_BYTES = 48;
export const RADIANCE_CACHE_UPDATE_WORKGROUP_SIZE = 64;
export const RADIANCE_CACHE_UPDATE_BINDING = 0;

function cacheBindings(group: number, binding: number) {
  return /* wgsl */ `
const CACHE_TTL = 96u;
const CACHE_MAX_WRITES = 4096u;
const CACHE_MIN_OBSERVATIONS = 16u;
const CACHE_FIREFLY_RATIO = 1024.0;

struct RadianceCacheCell {
  writeKey: atomic<u32>,
  readKey: u32,
  age: u32,
  observations: u32,
  indirect: vec3f,
  writes: atomic<u32>,
  sum: array<atomic<u32>, 3>,
}

@group(${group}) @binding(${binding}) var<storage, read_write> radianceCells: array<RadianceCacheCell>;
`;
}

export function radianceCacheWgsl(group: number, binding: number) {
  return cacheBindings(group, binding) + /* wgsl */ `
@group(${group}) @binding(${RADIANCE_CACHE_LIMIT_BINDING}) var<uniform> radianceCacheSampleLimit: u32;

const CACHE_INVALID = 0xffffffffu;
const CACHE_MAX_PROBE = 8u;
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
// Footprint of the path at the current vertex, in world units.
var<private> cacheSpread: f32;
// Set once the path has made its mid-path lookup.
var<private> cacheLookedUp: bool;

fn cacheHash(value: u32) -> u32 {
  var x = value;
  x = (x ^ (x >> 16u)) * 0x7feb352du;
  x = (x ^ (x >> 15u)) * 0x846ca68bu;
  return x ^ (x >> 16u);
}

fn cacheBeginPath(rgb: bool) {
  cacheObservationCount = 0u;
  cacheSpread = 0.0;
  cacheLookedUp = false;
  // Undo the random sequence offset in u32 so large bases preserve the cutoff.
  cacheActive = rgb && pixelSampleIndex - rtUniform.sampleSequenceOffset < radianceCacheSampleLimit;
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

// Cells are 0.25 m wide within 4 m of the camera and double with each
// doubling of the distance, up to 16 m at 256 m.
fn cacheLevel(position: vec3f) -> u32 {
  let meters = distance(position, cameraUniform.viewInv[3].xyz) * cameraUniform.metersPerUnit;
  return u32(clamp(floor(log2(max(meters / 4.0, 1.0))), 0.0, 6.0));
}

fn cacheCellSize(level: u32) -> f32 {
  return 0.25 * f32(1u << level) / cameraUniform.metersPerUnit;
}

// Widen the footprint by the solid angle of the scattering that reached this
// vertex (Mueller et al. 2021, path spread). Near-specular events add almost
// nothing, so a vertex seen through glass or a mirror keeps a narrow footprint.
fn cacheAdvanceSpread(position: vec3f, face: vec3f, path: ptr<function, Path>) {
  let pdf = (*path).scatteringPdf;
  if ((*path).scatteringIsDelta || !(pdf > 0.0)) { return; }
  let d = distance(position, (*path).ray.o);
  let cosine = max(abs(dot(face, (*path).ray.d)), 1e-4);
  cacheSpread += sqrt(d * d / (pdf * cosine));
}

// A cell averages its contents, so only paths at least as wide as the cell
// can read it without exposing the cell boundaries.
fn cacheResolves(position: vec3f) -> bool {
  return cacheSpread >= cacheCellSize(cacheLevel(position));
}

// Look up once at the first vertex whose footprint covers its cell, and at
// the tail. A miss keeps tracing to the tail.
fn cacheLookup(position: vec3f, face: vec3f, path: ptr<function, Path>, atBounceLimit: bool) -> bool {
  if (!cacheResolves(position) || (cacheLookedUp && !atBounceLimit)) { return false; }
  cacheLookedUp = true;
  return cacheIndirect(position, face, path);
}

fn cacheKey(position: vec3f, face: vec3f, direction: vec3f) -> u32 {
  let axis = cacheNormalBucket(select(face, -face, dot(face, direction) > 0.0));
  let level = cacheLevel(position);
  let xyz = bitcast<vec3u>(vec3i(floor(position / cacheCellSize(level))));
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

fn cacheAtomicAdd(slot: u32, channel: u32, value: f32) {
  if (value == 0.0) { return; }
  var bits = atomicLoad(&radianceCells[slot].sum[channel]);
  loop {
    let next = bitcast<u32>(bitcast<f32>(bits) + value);
    let result = atomicCompareExchangeWeak(&radianceCells[slot].sum[channel], bits, next);
    if (result.exchanged) { return; }
    bits = result.old_value;
  }
}

fn cacheFinishPath(li: vec3f) {
  for (var i = 0u; i < cacheObservationCount; i++) {
    let observation = cacheObservations[i];
    let slot = observation.slot;
    let suffix = max(li - observation.afterNee, vec3f(0.0)) / max(observation.prefix, vec3f(1e-12));
    if (!all(suffix >= vec3f(0.0)) || !all(suffix < vec3f(3.402823e38))) { continue; }
    let writes = atomicAdd(&radianceCells[slot].writes, 1u);
    if (writes >= CACHE_MAX_WRITES) { continue; }
    var value = suffix;
    if (radianceCells[slot].observations >= CACHE_MIN_OBSERVATIONS) {
      let mean = radianceCells[slot].indirect;
      let limit = CACHE_FIREFLY_RATIO * max(mean.x, max(mean.y, mean.z));
      let peak = max(suffix.x, max(suffix.y, suffix.z));
      // Preserve chromaticity and let empty or black cells learn new radiance.
      if (limit > 0.0 && peak > limit) { value *= limit / peak; }
    }
    cacheAtomicAdd(slot, 0u, value.x);
    cacheAtomicAdd(slot, 1u, value.y);
    cacheAtomicAdd(slot, 2u, value.z);
  }
}
`;
}

export function radianceCacheUpdateWgsl() {
  return cacheBindings(0, RADIANCE_CACHE_UPDATE_BINDING) + /* wgsl */ `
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
  let r = bitcast<f32>(atomicExchange(&radianceCells[slot].sum[0], 0u));
  let g = bitcast<f32>(atomicExchange(&radianceCells[slot].sum[1], 0u));
  let b = bitcast<f32>(atomicExchange(&radianceCells[slot].sum[2], 0u));
  let observed = vec3f(r, g, b) / f32(added);
  // A sum outside the f32 range must not poison the learned mean.
  if (!all(observed <= vec3f(3.402823e38))) { return; }
  let weight = select(1.0, 1.0 - 0.88, radianceCells[slot].readKey == key);
  radianceCells[slot].indirect = mix(radianceCells[slot].indirect, observed, weight);
  radianceCells[slot].readKey = key;
  radianceCells[slot].age = 0u;
  // The count is a readiness threshold. EMA weights do not depend on it.
  radianceCells[slot].observations = min(radianceCells[slot].observations + added, CACHE_MIN_OBSERVATIONS);
}
`;
}
