import {pathGuidingTargetProposal} from './pathGuidingTarget.wgsl.js';

// Two directional moments and their weights suffice for a two-lobe vMF fit.
export const pathGuidingVmfWords = 13;

export const pathGuidingVmfLayout = (target: boolean) => /* wgsl */ `
const GUIDE_MIN_SAMPLES = 16u;
const GUIDE_FULL_SAMPLES = 96u;
const GUIDE_PI = 3.141592653589793;
const GUIDE_VMF_QUANTIZATION = 4096.0;
const GUIDE_VMF_MAX_MASS = 1073741824;

struct GuideVmfLobe {
  direction: u32,
  // Mean resultant length and decayed mass.
  moments: u32,
${target ? '  targetXY: u32,\n  targetZW: u32,\n' : ''}}
struct GuideDistribution {
  concentration: f32,
  lobes: array<GuideVmfLobe, 2>,
}
struct GuideVmfBatch {
  x: atomic<i32>,
  y: atomic<i32>,
  z: atomic<i32>,
  mass: atomic<i32>,
${target ? '  targetX: atomic<i32>,\n  targetY: atomic<i32>,\n  targetZ: atomic<i32>,\n  finiteMass: atomic<i32>,\n' : ''}}
struct GuideObservations {
  lobes: array<GuideVmfBatch, 2>,
}
`;

export const pathGuidingVmfSampling = (target: boolean, kappaPrior: number) => /* wgsl */ `
fn guidePackDirection(direction: vec3f) -> u32 {
  let oct = direction.xy / dot(abs(direction), vec3f(1.0));
  let edge = (1.0 - abs(oct.yx)) * select(vec2f(-1.0), vec2f(1.0), oct >= vec2f(0.0));
  return pack2x16snorm(select(edge, oct, direction.z >= 0.0));
}

fn guideUnpackDirection(packed: u32) -> vec3f {
  let oct = unpack2x16snorm(packed);
  let z = 1.0 - abs(oct.x) - abs(oct.y);
  let edge = (1.0 - abs(oct.yx)) * select(vec2f(-1.0), vec2f(1.0), oct >= vec2f(0.0));
  return normalize(vec3f(select(edge, oct, z >= 0.0), z));
}

fn guideVmfMoments(slot: u32, lobe: u32) -> vec2f {
  return unpack2x16float(guidingCells[slot].distribution.lobes[lobe].moments);
}

fn guideVmfDirection(slot: u32, lobe: u32, axis: vec3f) -> vec3f {
  if (guideVmfMoments(slot, lobe).y > 0.0) {
    return guideUnpackDirection(guidingCells[slot].distribution.lobes[lobe].direction);
  }
  let sign = select(-1.0, 1.0, lobe != 0u);
  return guideFrame(axis) * vec3f(sign * 0.7071067812, 0.0, 0.7071067812);
}

fn guideVmfKappa(resultant: f32) -> f32 {
  // Rational approximation to the inverse of coth(k) - 1/k on S².
  let squared = resultant * resultant;
  return clamp(resultant * (3.0 - squared) / max(1.0 - squared, 1e-4), 0.01, 80.0);
}

fn guideVmfWeight(first: f32, second: f32) -> f32 {
  if (first + second == 0.0) { return 0.5; }
  return clamp(first / (first + second), 0.01, 0.99);
}

fn guideVmfPdf(direction: vec3f, mean: vec3f, kappa: f32) -> f32 {
  // Evaluate the normalized spherical density relative to its peak.
  let normalizer = kappa / (2.0 * GUIDE_PI * (1.0 - exp(-2.0 * kappa)));
  return normalizer * exp(kappa * (min(dot(direction, mean), 1.0) - 1.0));
}

${target ? pathGuidingTargetProposal(kappaPrior) + '\n' : ''}fn guidePdf(slot: u32, direction: vec3f${target ? ', frame: GuideQueryFrame' : ''}) -> f32 {
  let axis = guideAxisDirection(guideAxisFromKey(guidingCells[slot].readKey));
  let first = guideVmfMoments(slot, 0u);
  let second = guideVmfMoments(slot, 1u);
  let weight = guideVmfWeight(first.y, second.y);
${target ? /* wgsl */ `  let proposal0 = guideVmfProposal(slot, 0u, axis, first.x, frame);
  let proposal1 = guideVmfProposal(slot, 1u, axis, second.x, frame);
  return mix(guideVmfPdf(direction, proposal1.mean, proposal1.kappa),
    guideVmfPdf(direction, proposal0.mean, proposal0.kappa), weight);` : /* wgsl */ `  return mix(guideVmfPdf(direction, guideVmfDirection(slot, 1u, axis), guideVmfKappa(second.x)),
    guideVmfPdf(direction, guideVmfDirection(slot, 0u, axis), guideVmfKappa(first.x)), weight);`}
}

fn guideSample(slot: u32, random: vec2f${target ? ', frame: GuideQueryFrame' : ''}) -> vec3f {
  let weight = guideVmfWeight(guideVmfMoments(slot, 0u).y, guideVmfMoments(slot, 1u).y);
  let lobe = u32(random.x >= weight);
  let a = min(select(random.x / weight, (random.x - weight) / (1.0 - weight), lobe == 1u), 0.99999994);
${target ? /* wgsl */ `  let axis = guideAxisDirection(guideAxisFromKey(guidingCells[slot].readKey));
  let proposal = guideVmfProposal(slot, lobe, axis, guideVmfMoments(slot, lobe).x, frame);
  let kappa = proposal.kappa;` : '  let kappa = guideVmfKappa(guideVmfMoments(slot, lobe).x);'}
  // Invert the marginal CDF of the cosine about the selected lobe axis.
  let z = clamp(1.0 + log(1.0 - a * (1.0 - exp(-2.0 * kappa))) / kappa, -1.0, 1.0);
  let radius = sqrt(max(0.0, 1.0 - z * z));
  let phi = 2.0 * GUIDE_PI * random.y;
${target ? '  let mean = proposal.mean;' : /* wgsl */ `  let axis = guideAxisDirection(guideAxisFromKey(guidingCells[slot].readKey));
  let mean = guideVmfDirection(slot, lobe, axis);`}
  return guideFrame(mean) * vec3f(radius * cos(phi), radius * sin(phi), z);
}
`;

export const pathGuidingVmfObservations = (target: boolean) => /* wgsl */ `
fn guideVmfAssign(slot: u32, direction: vec3f) -> u32 {
  let key = atomicLoad(&guidingCells[slot].writeKey);
  let axis = guideAxisDirection(guideAxisFromKey(key));
  return u32(dot(direction, guideVmfDirection(slot, 1u, axis)) > dot(direction, guideVmfDirection(slot, 0u, axis)));
}

fn guideVmfAccumulate(slot: u32, lobe: u32, batch: vec4i${target ? ', hitBatch: vec4i' : ''}) {
  let cell = &guidingCells[slot].observations.lobes[lobe];
  var accepted = 0;
  loop {
    let current = atomicLoad(&(*cell).mass);
    accepted = min(batch.w, GUIDE_VMF_MAX_MASS - current);
    if (accepted <= 0) { return; }
    if (atomicCompareExchangeWeak(&(*cell).mass, current, current + accepted).exchanged) { break; }
  }
  var moment = batch.xyz;
  if (accepted != batch.w) {
    moment = vec3i(round(vec3f(moment) * (f32(accepted) / f32(batch.w))));
  }
  atomicAdd(&(*cell).x, moment.x);
  atomicAdd(&(*cell).y, moment.y);
  atomicAdd(&(*cell).z, moment.z);
${target ? /* wgsl */ `  // Use the same reserved weight for both moments so their sums stay
  // bounded even if a bright batch saturates the fixed-point accumulator.
  let hitMoment = vec4i(round(vec4f(hitBatch) * (f32(accepted) / f32(batch.w))));
  atomicAdd(&(*cell).targetX, hitMoment.x);
  atomicAdd(&(*cell).targetY, hitMoment.y);
  atomicAdd(&(*cell).targetZ, hitMoment.z);
  atomicAdd(&(*cell).finiteMass, min(accepted, hitMoment.w));
` : ''}}

fn guideObserve(slot: u32, directionCode: u32, weightedRadiance: f32${target ? ', hitOffset: vec4f' : ''}) {
  let mass = i32(round(clamp(weightedRadiance, 0.0, 64.0) * GUIDE_VMF_QUANTIZATION));
  if (mass == 0) { return; }
  let direction = guideUnpackDirection(directionCode);
  guideVmfAccumulate(slot, guideVmfAssign(slot, direction),
    vec4i(vec3i(round(direction * f32(mass))), mass)${target ? ', vec4i(round(hitOffset * f32(mass)))' : ''});
  atomicAdd(&guidingCells[slot].dirty, 1u);
}
`;

export const pathGuidingVmfAggregation = (target: boolean) => /* wgsl */ `
  let parent = guideClaim(guidingCells[slot].parentKey, 0u, true${target ? ', 0u' : ''});
  if (parent == GUIDE_INVALID) { return; }
  for (var lobe = 0u; lobe < 2u; lobe++) {
    let cell = &guidingCells[slot].observations.lobes[lobe];
    let mass = atomicLoad(&(*cell).mass);
    if (mass == 0) { continue; }
    let moment = vec3i(atomicLoad(&(*cell).x), atomicLoad(&(*cell).y), atomicLoad(&(*cell).z));
    let assigned = guideVmfAssign(parent, vec3f(moment));
${target ? /* wgsl */ `    let hitBatch = vec4i(atomicLoad(&(*cell).targetX), atomicLoad(&(*cell).targetY),
      atomicLoad(&(*cell).targetZ), atomicLoad(&(*cell).finiteMass));
    let parentBatch = guideParentMoment(guidingCells[slot].parentOffset, hitBatch);
` : ''}    guideVmfAccumulate(parent, assigned, vec4i(moment, mass)${target ? ', parentBatch' : ''});
  }
  atomicAdd(&guidingCells[parent].dirty, atomicLoad(&guidingCells[slot].dirty));
`;

export function pathGuidingVmfUpdate(retention: number, target: boolean) {
  return /* wgsl */ `
fn guideFinalizeVmf(slot: u32) {
  let decay = pow(f32(${retention}), f32(guidingCells[slot].age + 1u));
  let axis = guideAxisDirection(guideAxisFromKey(atomicLoad(&guidingCells[slot].writeKey)));
  var combined = vec3f(0.0);
  var total = 0.0;
  var next: array<vec4f, 2>;
  var largestMass = 0.0;
  for (var lobe = 0u; lobe < 2u; lobe++) {
    let cell = &guidingCells[slot].observations.lobes[lobe];
    let mass = f32(atomicExchange(&(*cell).mass, 0));
    let moment = vec3f(f32(atomicExchange(&(*cell).x, 0)), f32(atomicExchange(&(*cell).y, 0)),
      f32(atomicExchange(&(*cell).z, 0)));
    let previous = guideVmfMoments(slot, lobe);
    let previousMass = previous.y * decay;
    let retained = guideVmfDirection(slot, lobe, axis) * (previousMass * previous.x);
    let combinedMass = previousMass + mass / GUIDE_VMF_QUANTIZATION;
    let combinedMoment = retained + moment / GUIDE_VMF_QUANTIZATION;
${target ? /* wgsl */ `    let stored = guideStoredTarget(slot, lobe);
    let previousFinite = stored.w * previousMass;
    let hitBatch = vec4f(f32(atomicExchange(&(*cell).targetX, 0)), f32(atomicExchange(&(*cell).targetY, 0)),
      f32(atomicExchange(&(*cell).targetZ, 0)), f32(atomicExchange(&(*cell).finiteMass, 0))) / GUIDE_VMF_QUANTIZATION;
    let finiteMass = previousFinite + hitBatch.w;
    let hitMean = (stored.xyz * previousFinite + hitBatch.xyz) / max(finiteMass, 1e-10);
    guidingCells[slot].distribution.lobes[lobe].targetXY = pack2x16snorm(hitMean.xy);
    guidingCells[slot].distribution.lobes[lobe].targetZW = pack2x16snorm(vec2f(hitMean.z, finiteMass / max(combinedMass, 1e-10)));
` : ''}    next[lobe] = vec4f(combinedMoment, combinedMass);
    total += combinedMass;
    combined += combinedMoment;
    largestMass = max(largestMass, combinedMass);
  }
  let scale = min(1.0, 32768.0 / max(largestMass, 1.0));
  for (var lobe = 0u; lobe < 2u; lobe++) {
    let proposal = next[lobe];
    let resultant = length(proposal.xyz);
    if (resultant > 0.0 && proposal.w > 0.0) {
      guidingCells[slot].distribution.lobes[lobe].direction = guidePackDirection(proposal.xyz / resultant);
    }
    let packed = pack2x16float(vec2f(min(resultant / max(proposal.w, 1e-10), 1.0), proposal.w * scale));
    guidingCells[slot].distribution.lobes[lobe].moments = packed;
  }
  // The ideal cosine product under uniform radiance has E[omega] = 2/3 axis.
  let anisotropy = length(combined / max(total, 1e-10) - (2.0 / 3.0) * axis);
  guidingCells[slot].distribution.concentration = min(1.0, 1.75 * anisotropy);
}
`;
}
