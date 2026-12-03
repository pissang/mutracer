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

function radianceTable(group: number, binding: number, normalBuckets: PathGuidingNormalBuckets) {
  return /* wgsl */ `
const GUIDE_MIN_SAMPLES = 16u;
` + pathGuidingTableWgsl(group, binding, 0, normalBuckets, cell);
}

export function radianceCacheWgsl(group: number, binding: number,
  {normalBuckets, cellSize, cacheWarmup: warmup, cacheJitter: jitter, cacheSchedule: schedule, cacheSpread: spread, cacheTail: tail}: PathGuidingShaderOptions) {
  const scheduleGuard = schedule === undefined ? '' : /* wgsl */ `  // Sequence offsets select random samples without advancing the accumulation.
  if (rtUniform.sampleCount - f32(rtUniform.sampleSequenceOffset) >= f32(${schedule})) { return false; }
`;
  return radianceTable(group, binding, normalBuckets) + /* wgsl */ `
var<private> cacheSlot: u32;
var<private> cachePrefix: vec3f;
var<private> cacheAfterNee: vec3f;
${spread === undefined ? '' : /* wgsl */ `var<private> cachePathArea: f32;

fn cacheAddSegment(segment: vec3f, pdf: f32, cosine: f32) {
  cachePathArea += dot(segment, segment) / max(pdf * cosine, 1e-8);
}
`}
fn guideBeginPath() {
  cacheSlot = GUIDE_INVALID;
${spread === undefined ? '' : '  cachePathArea = 0.0;\n'}}

${tail ? /* wgsl */ `// A bootstrapped suffix can be reused across bounce budgets.
fn radianceKey(position: vec3f, axis: u32, level: u32) -> u32 {
  return guideKey(position, axis, level, f32(${cellSize}));
}

fn cacheTailIndirect(position: vec3f, face: vec3f, path: ptr<function, Path>) -> bool {
${scheduleGuard}  let normal = select(face, -face, dot(face, (*path).ray.d) > 0.0);
  let axis = guideAxis(normal);
  let level = guideCellLevel(position, cameraUniform.viewInv[3].xyz, f32(${cellSize}));
  let slot = guideFind(radianceKey(position, axis, level), false);
  if (!guideReady(slot)) { return false; }
  // Replace the remaining BSDF ray, including any light hit. An observation
  // started at an earlier vertex includes this term in guideFinishPath.
  (*path).li += (*path).beta * guidingCells[slot].indirect;
  return true;
}` : /* wgsl */ `// A separate key for each bounce budget prevents the preview and final
// from training each other.
fn radianceKey(position: vec3f, axis: u32, level: u32) -> u32 {
  let key = guideKey(position, axis, level, f32(${cellSize}));
  return (guideHash(key ^ guideHash(u32(rtUniform.bounces))) & 0xffffffe0u) | (key & 31u);
}`}

${jitter ? /* wgsl */ `fn cacheRandom(seed: u32) -> f32 {
  return f32(guideHash(seed) >> 8u) * (1.0 / 16777216.0);
}
` : ''}
// One observation per path, at the configured bounce.
fn cacheIndirect(position: vec3f, face: vec3f, path: ptr<function, Path>) -> bool {
${scheduleGuard}  let normal = select(face, -face, dot(face, (*path).ray.d) > 0.0);
  let axis = guideAxis(normal);
  let level = guideCellLevel(position, cameraUniform.viewInv[3].xyz, f32(${cellSize}));
  let key = radianceKey(position, axis, level);
  ${warmup === undefined || jitter ? /* wgsl */ `
  let pixelSeed = sampleSeed(samplingPixel.x, samplingPixel.y);
  let seed = sampleSeed(pixelSeed ^ rtUniform.sequenceSeed, pixelSampleIndex);
` : ''}
  ${warmup === undefined ? /* wgsl */ `  // An independent subset traces the complete suffix and refreshes the cache.
  let train = (guideHash(seed ^ 0x26cac8fbu) & 7u) == 0u;` : /* wgsl */ `
  let train = rtUniform.sampleCount < ${warmup}.0;`}
  ${spread === undefined ? '' : /* wgsl */ `let cellWidth = f32(${cellSize}) * f32(1u << level);
  `}if (!train${spread === undefined ? '' : ` && cachePathArea > f32(${spread}) * (cellWidth * cellWidth)`}) {
    ${jitter ? /* wgsl */ `
    // Select one of the eight surrounding cell centres in proportion to its
    // trilinear weight. The observation is still stored in the original cell.
    let shift = vec3f(cacheRandom(seed ^ 0x0e1d65f7u), cacheRandom(seed ^ 0xb78b4eddu),
      cacheRandom(seed ^ 0x8a11b24fu)) - 0.5;
    let size = f32(${cellSize}) * f32(1u << level);
    let query = radianceKey(position + shift * size, axis, level);
` : 'let query = key;'}
    let readSlot = guideFind(query, false);
    if (guideReady(readSlot)) {
      (*path).li += (*path).beta * guidingCells[readSlot].indirect;
      return true;
    }
  }
  ${warmup === undefined ? '' : 'if (!train) { return false; }'}
  let slot = guideClaim(key, 0u, false);
  cacheSlot = slot;
  cachePrefix = (*path).beta;
  cacheAfterNee = (*path).li;
  return false;
}

fn guideFinishPath(li: vec3f) {
  let slot = cacheSlot;
  if (slot == GUIDE_INVALID) { return; }
  let suffix = max(li - cacheAfterNee, vec3f(0.0)) / max(cachePrefix, vec3f(1e-12));
  if (!all(suffix >= vec3f(0.0)) || !all(suffix < vec3f(3.402823e38))) { return; }
  let writes = atomicAdd(&guidingCells[slot].dirty, 1u);
  if (writes >= ${maxWrites}u) { return; }
  // Fixed-point sums fit in u32 even when all accepted observations saturate.
  let value = vec3u(round(min(suffix, vec3f(128.0)) * ${scale}.0));
  atomicAdd(&guidingCells[slot].red, value.x);
  atomicAdd(&guidingCells[slot].green, value.y);
  atomicAdd(&guidingCells[slot].blue, value.z);
}
`;
}

export function radianceCacheUpdateWgsl(normalBuckets: PathGuidingNormalBuckets, retention: number) {
  return radianceTable(0, 0, normalBuckets) + /* wgsl */ `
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
  let weight = select(1.0, 1.0 - f32(${retention}), guidingCells[slot].readKey == key);
  guidingCells[slot].indirect = mix(guidingCells[slot].indirect, observed, weight);
  guidingCells[slot].readKey = key;
  guidingCells[slot].age = 0u;
  guidingCells[slot].samples = min(guidingCells[slot].samples + added, 65535u);
}
`;
}
