// Portions adapted from ray-tracing-renderer@0.10.15
// (https://github.com/hoverinc/ray-tracing-renderer).
// Copyright (c) 2019 HOVER, MIT license; see LICENSES/RayTracingRenderer-MIT.txt.
// Search until a leaf is ready, then process its triangles together with
// other lanes. Never advance past a leaf before its hits update tMax.
// Keep the next BVH2 address in a scalar.
// Only a deferred sibling needs a private stack write and read. Other BLAS
// layouts can encode leaf metadata in the sign bit, so this loop is for
// BVH2-only scenes, where all node addresses are nonnegative.
export const directBlasLoop = /* wgsl */ `      var nextNode = blasRoot;
      var blasInfo = bitcast<i32>(bvhBuffer[blasRoot + bufferOff].w);
      loop {
        var primitiveCount = 0;
        var primitiveOffset = 0;
        while ((nextNode >= 0) | (blasTop >= 0)) {
          var node = nextNode;
          if (node < 0) {
            node = blasStack[blasTop];
            blasTop--;
            blasInfo = bitcast<i32>(bvhBuffer[node + bufferOff].w);
          }
          nextNode = -1;`;

// On equal distances the original traversal visits the left child first.
// Keep that order for stochastic alpha tests.
function children(stack: 'tlas' | 'blas') {
  const next = stack === 'tlas' ? 'nextTlas' : 'nextNode';
  return /* wgsl */ `
    let leftHit = d0 > 0.0;
    let rightHit = d1 > 0.0;
    ${next} = select(select(-1, left, leftHit), right, rightHit & (!leftHit | (d0 > d1)));
    // The lower bounds already carry the child metadata in w. Forward
    // the selected word on descent. A popped sibling reloads its own word.
    ${stack}Info = select(bitcast<i32>(leftLo.w), bitcast<i32>(rightLo.w), ${next} == right);
    if (leftHit & rightHit) {
      ${stack}Top++;
      ${stack}Stack[${stack}Top] = select(right, left, d0 > d1);
    }`;
}

export const directBlasChildren = children('blas');

// Finish finding one instance per active lane before entering BLAS traversal.
// Keep the cursor live across BLAS queries. The next bounds test needs the
// updated closest distance, and alpha queries depend on reverse leaf order.
export function nextInstance(perInstanceBounds: boolean) {
  return /* wgsl */ `
var tlasTop = -1;
var nextTlas = 0;
var tlasInfo = bitcast<i32>(bvhBuffer[0].w);
var firstRecord = 0;
var remaining = 0;
loop {
  var instanceRecord: vec4f;
  loop {
    if (remaining > 0) {
      remaining--;
      instanceRecord = bvhBuffer[firstRecord + remaining];
${perInstanceBounds ? /* wgsl */ `      let box = bitcast<i32>(instanceRecord.w);
      if (intersectBox(ray.o, bvhBuffer[box].xyz, bvhBuffer[box + 1].xyz, worldInvD, tMax) <= 0.0) {
        continue;
      }
` : ''}      break;
    }

    var tlasNode = nextTlas;
    if (tlasNode < 0) {
      if (tlasTop < 0) { firstRecord = 0; break; }
      tlasNode = tlasStack[tlasTop];
      tlasTop--;
      tlasInfo = bitcast<i32>(bvhBuffer[tlasNode].w);
    }
    nextTlas = -1;
    let pointer = tlasInfo;
    if (pointer < 0) {
      firstRecord = tlasNode + 2;
      remaining = -pointer;
      continue;
    }

    // Visit the closer child first. Ties go left.
    let left = tlasNode + 2;
    let right = pointer;
    let leftLo = bvhBuffer[left];
    let rightLo = bvhBuffer[right];
    let d0 = intersectBox(ray.o, leftLo.xyz, bvhBuffer[left + 1].xyz, worldInvD, tMax);
    let d1 = intersectBox(ray.o, rightLo.xyz, bvhBuffer[right + 1].xyz, worldInvD, tMax);
${children('tlas')}
  }
  // Even the root leaf starts after the two bounds records.
  if (firstRecord == 0) { break; }`;
}

export const flatIntersectCode = function () {
  return /* wgsl */ `
let hit = intersectTriangle(o, d, tri, maxDim, shear, tMax);
if (!((hit.t > 0.0) & (hit.t <= tMax))) { continue; }
let e1 = tri.p1 - tri.p0;
let e2 = tri.p2 - tri.p0;
// Keep the candidate normal local: a culled backface must not overwrite the
// normal of the closest hit accepted so far.
let candidateNormal = normalize(cross(e1, e2));
let sideMaterialIndex = i32(unpackMaterialIndex(bitcast<i32>(insData.z)).x);
let materialDoubleSided = materialsBuffer[sideMaterialIndex].doubleSided > 0.5;
if (!doubleSided & !materialDoubleSided & (dot(candidateNormal, d) > 0.0)) {
  continue;
}

candidateT = hit.t;
candidateFaceNormal = candidateNormal;
candidateBarycentric = hit.barycentric;
`;
};
