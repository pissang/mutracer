// The target variant extends each lobe by two packed words and four atomics,
// and records the fine cell's position within its parent in one header word.
export const GUIDE_TARGET_WORDS = 2 * (2 + 4) + 1;
export const GUIDE_TARGET_RANGE = 64;

export const pathGuidingTargetFrame = /* wgsl */ `
const GUIDE_TARGET_RANGE = ${GUIDE_TARGET_RANGE}.0;

fn guideCellCenter(position: vec3f, size: f32) -> vec3f {
  return (floor(position / size) + 0.5) * size;
}

fn guideParentOffsetCode(position: vec3f, size: f32) -> u32 {
  let subcell = bitcast<vec3u>(vec3i(floor(position / size))) & vec3u(3u);
  return subcell.x | (subcell.y << 2u) | (subcell.z << 4u);
}

// Convert the sum from its fine frame into its parent's frame. The fourth
// component is finite mass. Direction-only observations do not translate.
fn guideParentMoment(encoded: u32, batch: vec4i) -> vec4i {
  let subcell = (vec3u(encoded) >> vec3u(0u, 2u, 4u)) & vec3u(3u);
  let translation = (vec3f(subcell) - 1.5) / (4.0 * GUIDE_TARGET_RANGE);
  return vec4i(vec3i(round(vec3f(batch.xyz) * 0.25 + translation * f32(batch.w))), batch.w);
}
`;

export function pathGuidingTargetProposal(kappaPrior: number) {
  return /* wgsl */ `
struct GuideQueryFrame {
  origin: vec3f,
  normal: vec3f,
  center: vec3f,
  size: f32,
}

fn guideStoredTarget(slot: u32, lobe: u32) -> vec4f {
  let xy = unpack2x16snorm(guidingCells[slot].distribution.lobes[lobe].targetXY);
  let zw = unpack2x16snorm(guidingCells[slot].distribution.lobes[lobe].targetZW);
  return vec4f(xy, zw);
}

struct GuideVmfProposal {
  mean: vec3f,
  kappa: f32,
}

// World-space reprojection and distance prior follow Alber, Hanika and
// Dachsbacher (2025), doi:10.1145/3728296.
fn guideVmfProposal(slot: u32, lobe: u32, axis: vec3f, resultant: f32, frame: GuideQueryFrame) -> GuideVmfProposal {
  let stored = guideStoredTarget(slot, lobe);
  if (stored.w > 0.5) {
    let displacement = (frame.center - frame.origin) + stored.xyz * (GUIDE_TARGET_RANGE * frame.size);
    let distanceSquared = dot(displacement, displacement);
    if (distanceSquared >= 0.25 * frame.size * frame.size && dot(displacement, frame.normal) > 0.0) {
${kappaPrior > 0 ? /* wgsl */ `      let samples = f32(guidingCells[slot].samples);
      let evidence = samples * samples * distanceSquared;
      let corrected = resultant * (evidence / (evidence + f32(${kappaPrior})));
` : ''}      return GuideVmfProposal(displacement * inverseSqrt(distanceSquared), guideVmfKappa(${kappaPrior > 0 ? 'corrected' : 'resultant'}));
    }
  }
  return GuideVmfProposal(guideVmfDirection(slot, lobe, axis), guideVmfKappa(resultant));
}
`;
}
