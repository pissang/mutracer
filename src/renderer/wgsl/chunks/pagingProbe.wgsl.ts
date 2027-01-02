// Isolated experiment: opaque, single-instance non-shared vertices. Six
// geometry pages, each holding an independent set of triangles. Logical triangle IDs stay in the original BVH.
export const probeDeclarations = /* wgsl */ `
struct SavedHit {
  tri: Triangle,
  position: vec3f, t: f32,
  normal: vec3f, instance: i32,
  bary: vec3f, triangle: i32,
  index: vec3i, source: i32,
  n0: vec3f, limit: f32,
  n1: vec3f, valid: u32,
  n2: vec3f, complete: u32,
}
struct Progress {
  best: SavedHit,
  cursor: u32, shadowCursor: u32, shadows: u32, shadowBits: u32,
  depth: i32, sampling: u32, bounce: u32, requested: u32,
}
struct ProbeRecord {
  path: Continuation,
  progress: Progress,
  tickets: array<u32, 6>,
  misses: vec2u,
  primary: vec4u,
  draws: vec4u,
  work: vec4u,
}
var<private> progress: Progress;
var<private> shadowNumber: u32;
var<private> pageFault: u32;
var<private> workDone: vec4u;
var<private> missCounts: vec2u;
var<private> newPrimary: bool;
fn cacheShadow(blocked: bool) -> bool {
  if (progress.shadowCursor != 0u) { atomicAdd(&queue.overflow,1u); }
  progress.shadowBits |= u32(blocked) << progress.shadows;
  progress.shadows++;
  progress.shadowCursor = 0u; missCounts.y = 0u;
  return blocked;
}
`;

export const probeHeader = /* wgsl */ `
  page: u32, vertsPerPage: u32,
  demand: array<atomic<u32>, 6>,
  mainMiss: atomic<u32>, shadowMiss: atomic<u32>,
  late: atomic<u32>, completed: atomic<u32>, overflow: atomic<u32>, touched: atomic<u32>,
  locations: array<vec4u, 6>,
  paths: array<ProbeRecord>`;

// Retry a vertex from its entrance. Shading before an interrupted shadow
// is speculative. No radiance, guides or sample count can escape that attempt.
export const suspendProbe = /* wgsl */ `
    if (pageFault != 0u) {
      progress.requested = pageFault;
      queue.paths[rasterIndex].path = checkpoint;
      queue.paths[rasterIndex].progress = progress;
      queue.paths[rasterIndex].work = workDone;
      queue.paths[rasterIndex].misses = missCounts;
      let ticket = atomicAdd(&queue.demand[pageFault-1u],1u);
      if (ticket >= arrayLength(&queue.paths)) { atomicAdd(&queue.overflow,1u); }
      else { queue.paths[ticket].tickets[pageFault-1u] = rasterIndex; }
      if (progress.depth >= 3) { atomicAdd(&queue.late,1u); }
      suspended = true;
      return vec4f(0.);
    }
`;

// Six conservative page bounds form a flat top level. The original
// binary traversal is used unmodified below each page root.
export function probePages(shadow: boolean) {
  const cursor = shadow ? 'shadowCursor' : 'cursor';
  return /* wgsl */ `
  for (var pg = progress.${cursor}; pg < 6u; pg++) {
      let box = 2u + 2u * pg;
      let lower = bvhBuffer[box];
      if (intersectBox(ray.o,lower.xyz,bvhBuffer[box+1u].xyz,worldInvD,tMax) <= 0.) {
        // An optional second conservative region belongs to the same page.
        // Never ask the host for geometry if both regions are disjoint.
        let second = u32(lower.w);
        if (second == 0u || intersectBox(ray.o,bvhBuffer[second].xyz,bvhBuffer[second+1u].xyz,worldInvD,tMax) <= 0.) { continue; }
      }
      let mapping = queue.locations[pg];
      if (mapping.x == 0u) {
        progress.${cursor} = pg;
        pageFault = pg + 1u;
        atomicAdd(&queue.${shadow ? 'shadowMiss' : 'mainMiss'}, 1u);
        missCounts.${shadow ? 'y' : 'x'}++;
        atomicMax(&queue.${shadow ? 'other' : 'medium'},missCounts.${shadow ? 'y' : 'x'});
        ${shadow ? 'return false;' : 'return;'}
      }
      progress.${cursor} = 0u;
      atomicOr(&queue.touched,1u << pg);
      let insIdx = 0; let sourceInstance = 0; let blasRoot = 0;
`;
}

export function probeTriangle(shadow: boolean) {
  return /* wgsl */ `
        let r3 = bvhBuffer[primitiveOffset + k];
        let local = bitcast<vec3i>(r3.xyz);
        let triangleIndex = i32(mapping.z) + local.x / 3;
        if ((triangleIndex == currentTriangleIndex) & (insIdx == currentInstanceIndex)) { continue; }
        workDone.${shadow ? 'y' : 'x'}++;
        let index = local + vec3i(i32(mapping.y));
`;
}
export const rememberHit = /* wgsl */ `
    progress.best = SavedHit(tri,hitPosition,hitT,hitNormal,insIdx,hitBarycentric,triangleIndex,
      index,sourceInstance,vertexNormal(index.x),tMax,vertexNormal(index.y),1u,vertexNormal(index.z),0u);
`;
export const loadHit = /* wgsl */ `
  if (progress.best.valid != 0u) {
    let saved = progress.best;
    isHit = true; nearest = saved.t; tMax = saved.limit;
    bestInstance = saved.source; bestTriangle = saved.triangle;
    (*si).rayT = saved.t; (*si).sourceOrder = saved.source; (*si).triangleIndex = saved.triangle;
    hitInsIdx = saved.instance; hitTri = saved.tri; hitIndex = saved.index;
    hitBarycentric = saved.bary; hitPosition = saved.position; hitNormal = saved.normal;
  }
  if (progress.best.complete != 0u) { break; }
`;
export const shadowPrefix = /* wgsl */ `
  if (pageFault != 0u) { return false; }
  let ordinal = shadowNumber;
  shadowNumber++;
  if (ordinal >= 32u) { atomicAdd(&queue.overflow,1u); return false; }
  if (ordinal < progress.shadows) { return (progress.shadowBits & (1u << ordinal)) != 0u; }
`;
