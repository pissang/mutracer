import type {GuideShaderOptions} from './config.js';
import {GUIDE_FIELD_STRIDE, GUIDE_INVALID, GUIDE_LEAF, GUIDE_MAX_COMPONENTS, guideFieldSource, guideSampleSource} from './layout.js';
import {phaseOracleSource} from './phaseOracle.wgsl.js';
import {guideRecordSource} from './record.wgsl.js';

// PAVMM query, parallax and cosine product follow OpenPGL (Apache-2.0):
// https://github.com/OpenPathGuidingLibrary/openpgl/tree/6a759d09b186d69085e958a526e365444a4c366c/openpgl/directional/vmm
export const guideVmfSource = /* wgsl */ `
const GUIDE_PI = 3.141592653589793;
const GUIDE_UNIFORM_PDF = 0.07957747154594767;
const GUIDE_MAX_K = ${GUIDE_MAX_COMPONENTS}u;
const GUIDE_INVALID = ${GUIDE_INVALID}u;
const GUIDE_LEAF = ${GUIDE_LEAF}u;

fn guideVmfNormalization(kappa: f32) -> f32 {
  if (kappa < 0.001) { return GUIDE_UNIFORM_PDF; }
  return kappa / (2.0 * GUIDE_PI * (1.0 - exp(-2.0 * kappa)));
}

fn guideVmfPdf(mu: vec3f, kappa: f32, inverseArea: f32, direction: vec3f) -> f32 {
  let delta = direction - mu;
  return inverseArea * exp(-0.5 * kappa * dot(delta, delta));
}

fn guideFrame(axis: vec3f) -> mat3x3f {
  let signZ = select(-1.0, 1.0, axis.z >= 0.0);
  let factor = -1.0 / (signZ + axis.z);
  let xy = axis.x * axis.y * factor;
  return mat3x3f(
    vec3f(1.0 + signZ * axis.x * axis.x * factor, signZ * xy, -signZ * axis.x),
    vec3f(xy, signZ + axis.y * axis.y * factor, -axis.y),
    axis
  );
}

fn guideVmfSample(mu: vec3f, kappa: f32, uv: vec2f) -> vec3f {
  var z = 2.0 * uv.x - 1.0;
  var radius = sqrt(max(0.0, 1.0 - z * z));
  if (kappa >= 0.001) {
    let d = -log(max(1e-38, mix(exp(-2.0 * kappa), 1.0, uv.x))) / kappa;
    z = clamp(1.0 - d, -1.0, 1.0);
    radius = sqrt(max(0.0, d * (2.0 - d)));
  }
  let angle = 2.0 * GUIDE_PI * uv.y;
  return guideFrame(mu) * vec3f(radius * cos(angle), radius * sin(angle), z);
}

struct GuideProduct {
  mean: vec3f,
  kappa: f32,
  mass: f32,
  inverseArea: f32,
}

fn guideProductLobe(mu: vec3f, natural: vec3f, norm: f32) -> vec4f {
  let concentrated = norm >= 0.001;
  let direction = select(mu, natural / max(norm, 0.001), concentrated);
  return vec4f(direction, select(0.0, norm, concentrated));
}

fn guideProductWithNormalizer(mu: vec3f, kappa: f32, inverseArea: f32, axis: vec3f, sharpness: f32, normalizer: f32) -> GuideProduct {
  let natural = kappa * mu + sharpness * axis;
  let norm = length(natural);
  let lobe = guideProductLobe(mu, natural, norm);
  let newInverseArea = guideVmfNormalization(lobe.w);
  let delta = mu - axis;
  let exponent = -kappa * sharpness * dot(delta, delta) / max(0.001, norm + kappa + sharpness);
  let integral = inverseArea * normalizer / newInverseArea * exp(exponent);
  return GuideProduct(lobe.xyz, lobe.w, integral, newInverseArea);
}

fn guideProduct(mu: vec3f, kappa: f32, inverseArea: f32, axis: vec3f, sharpness: f32) -> GuideProduct {
  return guideProductWithNormalizer(mu, kappa, inverseArea, axis, sharpness, guideVmfNormalization(sharpness));
}

fn guideParallax(mu: vec3f, distanceToSource: f32, shift: vec3f) -> vec3f {
  let offsetToSource = mu * distanceToSource + shift;
  let lengthToSource = length(offsetToSource);
  if (distanceToSource > 0.0 && distanceToSource < 1e30 && lengthToSource > 1.1920929e-7) {
    return offsetToSource / lengthToSource;
  }
  return mu;
}
`;

type GuideQueryOptions = Pick<GuideShaderOptions,
  'minGuideIterations' | 'minGuideSamplesPerLeaf' | 'cosineProduct' | 'uniformOverflow' | 'minSurfaceComponentWeight'> &
  Partial<Pick<GuideShaderOptions, 'surfaceSampling'>>;

export function guideQuerySource(group: number, binding: number, recordEvents?: number, volume = false,
  options?: GuideQueryOptions, alphaBranches = false) {
  const cosine = options?.cosineProduct !== false;
  const minSurfaceComponentWeight = options?.minSurfaceComponentWeight ?? 0;
  const truncate = minSurfaceComponentWeight > 0;
  const minimumIterations = options?.minGuideIterations ?? 0;
  const minimumSamples = options?.minGuideSamplesPerLeaf ?? 0;
  const records = recordEvents !== undefined;
  const paired = records || volume;
  const field = paired ? 'guideTrace.field' : 'guideField';
  const volumeField = 'guideTrace.volumeField';
  const storage = paired ? (records ? guideSampleSource : '') + /* wgsl */ `
struct GuideTraceStorage {
  @size(${GUIDE_FIELD_STRIDE}) field: GuideField,
${volume ? `  @size(${GUIDE_FIELD_STRIDE}) volumeField: GuideField,\n` : ''}${records ? `  header: GuideSampleHeader,
  records: array<GuideSample>,
` : ''}}
@group(${group}) @binding(${binding}) var<storage, ${records ? 'read_write' : 'read'}> guideTrace: GuideTraceStorage;
` + (records ? guideRecordSource(recordEvents, volume, options?.uniformOverflow, alphaBranches) : '') : /* wgsl */ `
@group(${group}) @binding(${binding}) var<storage, read> guideField: GuideField;
`;
  const eligible = (storage: string, index: string) =>
    (minimumIterations ? ` || ${storage}.version < ${minimumIterations}u` : '') +
    (minimumSamples ? ` || ${storage}.regions[${index}].sampleCount < ${minimumSamples}u` : '');
  return guideFieldSource + guideVmfSource + storage + regionLookup('guideFindRegion', field) + /* wgsl */ `
fn guideIncomingRadiance(position: vec3f, direction: vec3f) -> vec2f {
  let region = guideFindRegion(position);
  if (region == GUIDE_INVALID) { return vec2f(0.0); }
  let shift = ${field}.regions[region].pivot - position;
  var pdf = 0.0;
  for (var k = 0u; k < ${field}.regions[region].componentCount; k++) {
    let mu = guideParallax(${field}.regions[region].means[k], ${field}.regions[region].distances[k], shift);
    pdf += ${field}.regions[region].weights[k] * guideVmfPdf(mu, ${field}.regions[region].kappas[k],
      ${field}.regions[region].inverseAreas[k], direction);
  }
  return vec2f(pdf, ${field}.regions[region].fluence);
}

fn guideConfidence(sampleCount: u32) -> f32 {
  let count = f32(sampleCount);
  return count / (count + 128.0);
}

// Store the mass of each product for sampling. The product PDF is the
// unmodified mixture times the common cosine lobe, divided by the same mass.
struct GuideProposal {
  shift: vec3f,
  region: u32,
  axis: vec3f,
  total: f32,
  count: u32,
  sampleCount: u32,
  uniformMask: u32,
  uniformMass: f32,
  masses: array<f32, ${GUIDE_MAX_COMPONENTS}>,
${truncate ? '  retained: u32,\n' : ''}}

const GUIDE_COSINE_KAPPA = 2.18853;

fn guideSurfaceProduct(region: u32, k: u32, shift: vec3f, axis: vec3f) -> GuideProduct {
  let mu = guideParallax(${field}.regions[region].means[k], ${field}.regions[region].distances[k], shift);
  let kappa = ${field}.regions[region].kappas[k];
  let inverseArea = ${field}.regions[region].inverseAreas[k];
  var product = ${cosine ? 'guideProduct(mu, kappa, inverseArea, axis, GUIDE_COSINE_KAPPA)'
    : 'GuideProduct(mu, kappa, 1.0, inverseArea)'};
  product.mass *= ${field}.regions[region].weights[k];
  return product;
}

fn guidePrepare(proposal: ptr<function, GuideProposal>, position: vec3f, axis: vec3f) {
  let region = guideFindRegion(position);
  if (region == GUIDE_INVALID${eligible(field, 'region')}) { return; }
  let count = ${field}.regions[region].componentCount;
  let shift = ${field}.regions[region].pivot - position;
  (*proposal).region = region;
  (*proposal).shift = shift;
  (*proposal).axis = axis;
  (*proposal).sampleCount = ${field}.regions[region].sampleCount;
  (*proposal).count = count;
  var total = 0.0;
  var uniformMask = 0u;
  var uniformMass = 0.0;
${truncate ? '  var largest = 0.0;\n' : ''}  for (var k = 0u; k < count; k++) {
    let product = guideSurfaceProduct(region, k, shift, axis);
    (*proposal).masses[k] = product.mass;
${truncate ? '    largest = max(largest, product.mass);\n' : '    total += product.mass;\n'}${cosine ? `    if (product.kappa == 0.0) {
      uniformMask |= 1u << k;
${truncate ? '' : '      uniformMass += product.mass;\n'}    }
` : ''}  }
${truncate ? `  var retained = 0u;
  let threshold = largest * f32(${minSurfaceComponentWeight});
  for (var k = 0u; k < count; k++) {
    let mass = (*proposal).masses[k];
    if (mass > 0.0 && mass >= threshold) {
      retained |= 1u << k;
      total += mass;
      if ((uniformMask & (1u << k)) != 0u) { uniformMass += mass; }
    }
  }
  (*proposal).retained = retained;
` : ''}  (*proposal).total = total;
  (*proposal).uniformMask = uniformMask;
  (*proposal).uniformMass = uniformMass;
}

fn guidePdf(proposal: ptr<function, GuideProposal>, direction: vec3f) -> f32 {
  let region = (*proposal).region;
  let shift = (*proposal).shift;
  var result = 0.0;
  ${truncate ? `for (var bits = (*proposal).retained; bits != 0u; bits &= bits - 1u) {
    let k = firstTrailingBit(bits);` : 'for (var k = 0u; k < (*proposal).count; k++) {'}
${cosine ? '    if (((*proposal).uniformMask & (1u << k)) != 0u) { continue; }\n' : ''}    let mu = guideParallax(${field}.regions[region].means[k], ${field}.regions[region].distances[k], shift);
    result += ${field}.regions[region].weights[k] * guideVmfPdf(mu, ${field}.regions[region].kappas[k],
      ${field}.regions[region].inverseAreas[k], direction);
  }
${cosine ? `  let cosinePdf = guideVmfPdf((*proposal).axis, GUIDE_COSINE_KAPPA, guideVmfNormalization(GUIDE_COSINE_KAPPA), direction);
  result = result * cosinePdf + (*proposal).uniformMass * GUIDE_UNIFORM_PDF;
` : ''}  return result / max(1e-30, (*proposal).total);
}

${options?.surfaceSampling === 'ris' ? /* wgsl */ `// Continuation RIS needs both densities. Reuse each parallax-shifted lobe.
fn guideSurfacePdfs(proposal: ptr<function, GuideProposal>, direction: vec3f) -> vec2f {
  let region = (*proposal).region;
  var incoming = 0.0;
  ${cosine || truncate ? 'var product = 0.0;\n  ' : ''}for (var k = 0u; k < (*proposal).count; k++) {
    let mu = guideParallax(${field}.regions[region].means[k], ${field}.regions[region].distances[k], (*proposal).shift);
    let density = ${field}.regions[region].weights[k] * guideVmfPdf(mu, ${field}.regions[region].kappas[k],
      ${field}.regions[region].inverseAreas[k], direction);
    incoming += density;
${cosine || truncate ? `    if (${[
      ...(cosine ? ['((*proposal).uniformMask & (1u << k)) == 0u'] : []),
      ...(truncate ? ['((*proposal).retained & (1u << k)) != 0u'] : [])
    ].join(' && ')}) { product += density; }
` : ''}  }
${cosine ? `  let cosinePdf = guideVmfPdf((*proposal).axis, GUIDE_COSINE_KAPPA, guideVmfNormalization(GUIDE_COSINE_KAPPA), direction);
  product = product * cosinePdf + (*proposal).uniformMass * GUIDE_UNIFORM_PDF;
` : ''}  return vec2f(${cosine || truncate ? 'product' : 'incoming'} / max(1e-30, (*proposal).total), incoming);
}

` : ''}fn guideSample(proposal: ptr<function, GuideProposal>, random: vec2f) -> vec3f {
  var remaining = min(random.x, 0.99999994) * (*proposal).total;
  var selected = 0u;
  var uv = vec2f(0.0, random.y);
  ${truncate ? `for (var bits = (*proposal).retained; bits != 0u; bits &= bits - 1u) {
    let k = firstTrailingBit(bits);` : 'for (var k = 0u; k < (*proposal).count; k++) {'}
    let mass = (*proposal).masses[k];
    if (mass > 0.0) {
      selected = k;
      uv.x = clamp(remaining / mass, 0.0, 0.99999994);
      if (remaining < mass) { break; }
    }
    remaining -= mass;
  }
  let region = (*proposal).region;
  let mu = guideParallax(${field}.regions[region].means[selected],
    ${field}.regions[region].distances[selected], (*proposal).shift);
  let kappa = ${field}.regions[region].kappas[selected];
${cosine ? `  let natural = kappa * mu + GUIDE_COSINE_KAPPA * (*proposal).axis;
  let lobe = guideProductLobe(mu, natural, length(natural));
  return guideVmfSample(lobe.xyz, lobe.w, uv);
` : '  return guideVmfSample(mu, kappa, uv);\n'}}
` + (volume ? regionLookup('guideFindVolumeRegion', volumeField) + phaseOracleSource + volumeQuerySource(eligible(volumeField, 'r')) : '');
}

function regionLookup(name: string, field: string) {
  return /* wgsl */ `
fn ${name}(position: vec3f) -> u32 {
  if (${field}.nodesUsed == 0u || any(position < ${field}.lower) || any(position > ${field}.upper)) {
    return GUIDE_INVALID;
  }
  var index = 0u;
  for (var depth = 0u; depth <= 32u; depth++) {
    let node = ${field}.nodes[index];
    if (node.axis == GUIDE_LEAF) { return node.index; }
    index = node.index + u32(position[node.axis] >= node.split);
  }
  return GUIDE_INVALID;
}
`;
}

const volumeQuerySource = (minimum: string) => /* wgsl */ `
struct GuideVolumeProposal {
  shift: vec3f,
  region: u32,
  axis: vec3f,
  row: u32,
  mass: vec3f,
  total: f32,
}

fn guideVolumeProduct(proposal: GuideVolumeProposal, phase: u32, k: u32) -> GuideProduct {
  let r = proposal.region;
  let c = GUIDE_PHASE_TABLE[proposal.row + phase];
  let mu = guideParallax(guideTrace.volumeField.regions[r].means[k],
    guideTrace.volumeField.regions[r].distances[k], proposal.shift);
  var product = guideProductWithNormalizer(mu, guideTrace.volumeField.regions[r].kappas[k],
    guideTrace.volumeField.regions[r].inverseAreas[k], select(-proposal.axis, proposal.axis, c.y >= 0.0), abs(c.y), c.z);
  product.mass *= c.x * guideTrace.volumeField.regions[r].weights[k];
  return product;
}

fn guideVolumeLookup(position: vec3f) -> GuideVolumeProposal {
  var proposal: GuideVolumeProposal;
  let r = guideFindVolumeRegion(position);
  proposal.region = r;
  if (r == GUIDE_INVALID${minimum}) { return proposal; }
  proposal.shift = guideTrace.volumeField.regions[r].pivot - position;
  return proposal;
}

fn guideVolumePrepare(position: vec3f, direction: vec3f, g: f32) -> GuideVolumeProposal {
  var proposal: GuideVolumeProposal;
  let r = guideFindVolumeRegion(position);
  proposal.region = r;
  if (r == GUIDE_INVALID${minimum}) { return proposal; }
  proposal.axis = select(-direction, direction, g >= 0.0);
  proposal.row = min(127u, u32(abs(g) * (128.0 / 0.99))) * GUIDE_PHASE_LOBES;
  proposal.shift = guideTrace.volumeField.regions[r].pivot - position;
  for (var phase = 0u; phase < GUIDE_PHASE_LOBES; phase++) {
    for (var k = 0u; k < guideTrace.volumeField.regions[r].componentCount; k++) {
      proposal.mass[phase] += guideVolumeProduct(proposal, phase, k).mass;
    }
  }
  proposal.total = proposal.mass.x + proposal.mass.y + proposal.mass.z;
  return proposal;
}

fn guideVolumePdf(proposal: GuideVolumeProposal, direction: vec3f) -> f32 {
  if (proposal.total <= 0.0) { return 0.0; }
  var total = 0.0;
  for (var phase = 0u; phase < GUIDE_PHASE_LOBES; phase++) {
    for (var k = 0u; k < guideTrace.volumeField.regions[proposal.region].componentCount; k++) {
      let product = guideVolumeProduct(proposal, phase, k);
      total += product.mass * guideVmfPdf(product.mean, product.kappa, product.inverseArea, direction);
    }
  }
  return total / proposal.total;
}

fn guideVolumeSample(proposal: GuideVolumeProposal, uv: vec2f) -> vec3f {
  var remaining = min(uv.x, 0.99999994) * proposal.total;
  var phase = 0u;
  while (phase + 1u < GUIDE_PHASE_LOBES && remaining >= proposal.mass[phase]) {
    remaining -= proposal.mass[phase];
    phase++;
  }
  let components = guideTrace.volumeField.regions[proposal.region].componentCount;
  for (var k = 0u; k < components; k++) {
    let product = guideVolumeProduct(proposal, phase, k);
    if (product.mass > 0.0 && (remaining < product.mass || k + 1u == components)) {
      return guideVmfSample(product.mean, product.kappa,
        vec2f(clamp(remaining / product.mass, 0.0, 0.99999994), uv.y));
    }
    remaining -= product.mass;
  }
  return proposal.axis;
}

fn guideVolumeIncomingRadiance(proposal: GuideVolumeProposal, direction: vec3f) -> vec2f {
  let region = proposal.region;
  if (region == GUIDE_INVALID) { return vec2f(0.0); }
  var pdf = 0.0;
  for (var k = 0u; k < guideTrace.volumeField.regions[region].componentCount; k++) {
    let mu = guideParallax(guideTrace.volumeField.regions[region].means[k],
      guideTrace.volumeField.regions[region].distances[k], proposal.shift);
    let c = guideTrace.volumeField.regions[region].weights[k] *
      guideVmfPdf(mu, guideTrace.volumeField.regions[region].kappas[k],
        guideTrace.volumeField.regions[region].inverseAreas[k], direction);
    pdf += c;
  }
  return vec2f(pdf, guideTrace.volumeField.regions[region].fluence);
}
`;

// GuidedRussianRoulette from OpenPGL (Apache-2.0):
// https://github.com/OpenPathGuidingLibrary/openpgl/blob/6a759d09b186d69085e958a526e365444a4c366c/openpgl/include/openpgl/cpp/RussianRoulette.h
export const guideRouletteSource = /* wgsl */ `
var<private> guideAdjoint: f32;
var<private> guidePixelEstimate: vec3f;

fn guideRouletteSurvival(beta: vec3f, fallback: f32) -> f32 {
  let contributionSum = dot(guidePixelEstimate, vec3f(1.0));
  if (!(guideAdjoint > 0.0 && guideAdjoint < 1e30 &&
      contributionSum > 0.0 && contributionSum < 1e30)) { return fallback; }
  let betaSum = dot(beta, vec3f(1.0));
  let estimate = 3.0 * guideAdjoint * (betaSum / contributionSum);
  // Scalar leaf radiance and the running pixel estimate are noisy. Bound the
  // inverse survival weight to at most twice the multiplier from standard RR.
  return clamp(estimate, min(1.0, max(0.05, 0.5 * fallback)), 1.0);
}
`;
