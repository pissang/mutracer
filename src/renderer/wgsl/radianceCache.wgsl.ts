import {pathGuidingTableWgsl, type PathGuidingNormalBuckets, type PathGuidingShaderOptions} from './pathGuiding.wgsl.js';

const cell = /* wgsl */ `  indirect: vec3f,
  red: atomic<u32>,
  green: atomic<u32>,
  blue: atomic<u32>,
`;
// The six hash-table header words are followed by an aligned vec3 and three
// u32 sums. The storage array stride is rounded up to the vec3 alignment.
export const radianceCacheCellBytes = 64;
const scale = 4096;
const maxWrites = 4096;

function radianceTable(group: number, binding: number, normalBuckets: PathGuidingNormalBuckets, coarseCapacity: number) {
  return /* wgsl */ `
const GUIDE_MIN_SAMPLES = 16u;
` + pathGuidingTableWgsl(group, binding, coarseCapacity, normalBuckets, cell);
}

export function radianceCacheWgsl(group: number, binding: number,
  {normalBuckets, coarseCapacity, cellSize, cacheWarmup: warmup, cacheJitter: jitter, cacheSchedule: schedule, cacheSpread: spread, cacheTail: tail, cacheTrainDepth: trainDepth,
    cacheShortRay: shortRay, cacheProjected: projected}: PathGuidingShaderOptions) {
  const scheduleGuard = schedule === undefined ? '' : /* wgsl */ `  // Sequence offsets select random samples without advancing the accumulation.
  if (rtUniform.sampleCount - f32(rtUniform.sampleSequenceOffset) >= f32(${schedule})) { return false; }
`;
  const seedCode = /* wgsl */ `  let pixelSeed = sampleSeed(samplingPixel.x, samplingPixel.y);
  let seed = sampleSeed(pixelSeed ^ rtUniform.sequenceSeed, pixelSampleIndex);
`;
  const training = warmup === undefined
    ? `(guideHash(seed ^ 0x26cac8fbu) & ${trainDepth ? 15 : 7}u) == 0u`
    : `rtUniform.sampleCount < ${warmup}.0`;
  const coarse = coarseCapacity > 0;
  const shortRayArgument = shortRay ? ', shortSegment' : '';
  const classifySegment = shortRay
    ? '  let shortSegment = distance(position, (*path).ray.o) < cacheCellWidth(level);\n' : '';
  return radianceTable(group, binding, normalBuckets, coarseCapacity) + /* wgsl */ `
${trainDepth ? /* wgsl */ `struct CacheObservation {
  slot: u32,
  prefix: vec3f,
  afterNee: vec3f,
${coarse ? '  parentSlot: u32,\n' : ''}}
var<private> cacheObservations: array<CacheObservation, ${trainDepth}>;
var<private> cacheObservationCount: u32;
var<private> cacheTraining: bool;
` : /* wgsl */ `var<private> cacheSlot: u32;
var<private> cachePrefix: vec3f;
var<private> cacheAfterNee: vec3f;
`}${coarse && !trainDepth ? 'var<private> cacheParentSlot: u32;\n' : ''}${spread === undefined ? '' : /* wgsl */ `var<private> cachePathArea: f32;

fn cacheAddSegment(segment: vec3f, pdf: f32, cosine: f32) {
  cachePathArea += dot(segment, segment) / max(pdf * cosine, 1e-8);
}
`}
fn guideBeginPath() {
${trainDepth ? /* wgsl */ `  cacheObservationCount = 0u;
${warmup === undefined ? seedCode : ''}  cacheTraining = ${training}${schedule === undefined ? '' :
    ` && rtUniform.sampleCount - f32(rtUniform.sampleSequenceOffset) < f32(${schedule})`};
` : '  cacheSlot = GUIDE_INVALID;\n'}${coarse && !trainDepth ? '  cacheParentSlot = GUIDE_INVALID;\n' : ''}${spread === undefined ? '' : '  cachePathArea = 0.0;\n'}}

fn cacheCellLevel(position: vec3f) -> u32 {
${projected ? /* wgsl */ `  let inverseProjection = cameraUniform.viewProjectionInv;
  let perspective = inverseProjection[2].w != 0.0;
  let depth = select(1.0, distance(position, cameraUniform.viewInv[3].xyz), perspective);
  let verticalPixelSize = 2.0 * length(inverseProjection[1].xyz) / max(rtUniform.outputSize.y, 1.0);
  let width = depth * verticalPixelSize * 8.0;
  return u32(clamp(floor(log2(max(width, exp2(-20.0)))), -20.0, 20.0) + 20.0);
` : `  return guideCellLevel(position, cameraUniform.viewInv[3].xyz, f32(${cellSize}));\n`}}

fn cacheCellWidth(level: u32) -> f32 {
  return ${projected ? 'exp2(f32(level) - 20.0)' : `f32(${cellSize}) * f32(1u << level)`};
}

fn radianceKey(position: vec3f, axis: u32, level: u32${shortRay ? ', shortSegment: bool' : ''}) -> u32 {
${projected ? /* wgsl */ `  let xyz = bitcast<vec3u>(vec3i(floor(position / cacheCellWidth(level))));
  let hash = guideHash(xyz.x ^ guideHash(xyz.y ^ guideHash(xyz.z ^ guideHash(level))));
  let spatialKey = (hash & 0xffffffe0u) | (axis + 1u);
` : `  let spatialKey = guideKey(position, axis, level, f32(${cellSize}));\n`}${tail ? '' : /* wgsl */ `  // A separate key for each bounce budget keeps their suffixes separate.
  let hashedKey = (guideHash(spatialKey ^ guideHash(u32(rtUniform.bounces))) & 0xffffffe0u) | (spatialKey & 31u);
`}  return ${shortRay ? `(${tail ? 'spatialKey' : 'hashedKey'} & 0xffffffdfu) | (u32(shortSegment) << 5u)` :
    tail ? 'spatialKey' : 'hashedKey'};
}

${coarse ? /* wgsl */ `fn cacheParentKey(position: vec3f, axis: u32, level: u32${shortRay ? ', shortSegment: bool' : ''}) -> u32 {
  return radianceKey(position, axis, level + 1u${shortRayArgument});
}
` : ''}
${tail ? /* wgsl */ `// A bootstrapped suffix can be reused across bounce budgets.
fn cacheTailIndirect(position: vec3f, face: vec3f, path: ptr<function, Path>) -> bool {
${scheduleGuard}  let normal = select(face, -face, dot(face, (*path).ray.d) > 0.0);
  let axis = guideAxis(normal);
  let level = cacheCellLevel(position);
${classifySegment}  let slot = guideFind(radianceKey(position, axis, level${shortRayArgument}), false);
${coarse ? `  let selected = guideSelectSlot(slot, cacheParentKey(position, axis, level${shortRayArgument}));\n` : ''}  if (!guideReady(${coarse ? 'selected' : 'slot'})) { return false; }
  // Replace the remaining BSDF ray, including any light hit. An observation
  // started at an earlier vertex includes this term in guideFinishPath.
  (*path).li += (*path).beta * guidingCells[${coarse ? 'selected' : 'slot'}].indirect;
  return true;
}` : ''}
${trainDepth ? /* wgsl */ `
fn cacheTrainingBounces() -> i32 {
  // Only the training subset extends the suffix, so a two-bounce preview can
  // still collect several vertices before the final lookup bootstraps the path.
  return select(0, ${trainDepth - 1}, cacheTraining);
}

fn cacheRecordVertex(position: vec3f, face: vec3f, path: ptr<function, Path>) {
  if (cacheObservationCount >= ${trainDepth}u) { return; }
  let normal = select(face, -face, dot(face, (*path).ray.d) > 0.0);
  let axis = guideAxis(normal);
  let level = cacheCellLevel(position);
${classifySegment}  let slot = guideClaim(radianceKey(position, axis, level${shortRayArgument}), 0u, false);
${coarse ? /* wgsl */ `  let parent = guideClaim(cacheParentKey(position, axis, level${shortRayArgument}), 0u, true);
` : ''}  if (slot == GUIDE_INVALID${coarse ? ' && parent == GUIDE_INVALID' : ''}) { return; }
  cacheObservations[cacheObservationCount] = CacheObservation(slot, (*path).beta, (*path).li${coarse ? ', parent' : ''});
  cacheObservationCount++;
}
` : ''}
${jitter ? /* wgsl */ `fn cacheRandom(seed: u32) -> f32 {
  return f32(guideHash(seed) >> 8u) * (1.0 / 16777216.0);
}
` : ''}
// The regular lookup starts at the configured bounce.
fn cacheIndirect(position: vec3f, face: vec3f, path: ptr<function, Path>) -> bool {
${scheduleGuard}  let normal = select(face, -face, dot(face, (*path).ray.d) > 0.0);
  let axis = guideAxis(normal);
  let level = cacheCellLevel(position);
${classifySegment}  let key = radianceKey(position, axis, level${shortRayArgument});
${(!trainDepth && warmup === undefined) || jitter ? seedCode : ''}  let train = ${trainDepth ? 'cacheTraining' : training};
  ${spread === undefined ? '' : /* wgsl */ `let cellWidth = cacheCellWidth(level);
  `}if (!train${spread === undefined ? '' : ` && cachePathArea > f32(${spread}) * (cellWidth * cellWidth)`}) {
    ${jitter ? /* wgsl */ `
    // Select one of the eight surrounding cell centres in proportion to its
    // trilinear weight. The observation is still stored in the original cell.
    let shift = vec3f(cacheRandom(seed ^ 0x0e1d65f7u), cacheRandom(seed ^ 0xb78b4eddu),
      cacheRandom(seed ^ 0x8a11b24fu)) - 0.5;
    let size = cacheCellWidth(level);
    let queryPosition = position + shift * size;
    let query = radianceKey(queryPosition, axis, level${shortRayArgument});
` : 'let query = key;'}
    let readSlot = ${coarse ? `guideSelectSlot(guideFind(query, false), cacheParentKey(${jitter ? 'queryPosition' : 'position'}, axis, level${shortRayArgument}))` :
      'guideFind(query, false)'};
    if (guideReady(readSlot)) {
      (*path).li += (*path).beta * guidingCells[readSlot].indirect;
      return true;
    }
  }
${trainDepth ? '' : /* wgsl */ `  ${warmup === undefined ? '' : 'if (!train) { return false; }'}
  let slot = guideClaim(key, 0u, false);
  cacheSlot = slot;
${coarse ? `  cacheParentSlot = guideClaim(cacheParentKey(position, axis, level${shortRayArgument}), 0u, true);\n` : ''}  cachePrefix = (*path).beta;
  cacheAfterNee = (*path).li;
`}  return false;
}

fn cacheWriteObservation(slot: u32, prefix: vec3f, afterNee: vec3f, li: vec3f) {
  if (slot == GUIDE_INVALID) { return; }
  let suffix = max(li - afterNee, vec3f(0.0)) / max(prefix, vec3f(1e-12));
  if (!all(suffix >= vec3f(0.0)) || !all(suffix < vec3f(3.402823e38))) { return; }
  let writes = atomicAdd(&guidingCells[slot].dirty, 1u);
  if (writes >= ${maxWrites}u) { return; }
  // Fixed-point sums fit in u32 even when all accepted observations saturate.
  let value = vec3u(round(min(suffix, vec3f(128.0)) * ${scale}.0));
  atomicAdd(&guidingCells[slot].red, value.x);
  atomicAdd(&guidingCells[slot].green, value.y);
  atomicAdd(&guidingCells[slot].blue, value.z);
}

fn guideFinishPath(li: vec3f) {
${trainDepth ? /* wgsl */ `  for (var i = 0u; i < cacheObservationCount; i++) {
    let observation = cacheObservations[i];
    cacheWriteObservation(observation.slot, observation.prefix, observation.afterNee, li);
${coarse ? '    cacheWriteObservation(observation.parentSlot, observation.prefix, observation.afterNee, li);\n' : ''}  }
` : `  cacheWriteObservation(cacheSlot, cachePrefix, cacheAfterNee, li);
${coarse ? '  cacheWriteObservation(cacheParentSlot, cachePrefix, cacheAfterNee, li);\n' : ''}`}}
`;
}

export function radianceCacheUpdateWgsl(normalBuckets: PathGuidingNormalBuckets, retention: number, maxSamples?: number, coarseCapacity = 0) {
  const weight = maxSamples === undefined
    ? `select(1.0, 1.0 - f32(${retention}), guidingCells[slot].readKey == key)`
    : 'f32(added) / f32(guidingCells[slot].samples + added)';
  return radianceTable(0, 0, normalBuckets, coarseCapacity) + /* wgsl */ `
@compute @workgroup_size(64)
fn updateGuide(@builtin(global_invocation_id) id: vec3u) {
  let slot = id.x;
  if (slot >= arrayLength(&guidingCells)) { return; }
  let key = atomicLoad(&guidingCells[slot].writeKey);
  if (key == 0u) { return; }
  let added = min(atomicExchange(&guidingCells[slot].dirty, 0u), ${maxWrites}u);
  if (added == 0u) {
    guidingCells[slot].age++;
    if (guidingCells[slot].age < GUIDE_TTL) { return; }
    atomicStore(&guidingCells[slot].writeKey, 0u);
    guidingCells[slot].readKey = 0u;
    guidingCells[slot].age = 0u;
    guidingCells[slot].samples = 0u;
    guidingCells[slot].indirect = vec3f(0.0);
    return;
  }
  let r = atomicExchange(&guidingCells[slot].red, 0u);
  let g = atomicExchange(&guidingCells[slot].green, 0u);
  let b = atomicExchange(&guidingCells[slot].blue, 0u);
  let observed = vec3f(f32(r), f32(g), f32(b)) / (f32(added) * ${scale}.0);
  let weight = ${weight};
  guidingCells[slot].indirect = mix(guidingCells[slot].indirect, observed, weight);
  guidingCells[slot].readKey = key;
  guidingCells[slot].age = 0u;
  guidingCells[slot].samples = min(guidingCells[slot].samples + added, ${maxSamples ?? 65535}u);
}
`;
}
