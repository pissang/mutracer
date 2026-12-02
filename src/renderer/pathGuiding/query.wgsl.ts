import {GUIDE_FIELD_STRIDE, GUIDE_INVALID, GUIDE_LEAF, GUIDE_MAX_COMPONENTS, guideFieldSource, guideSampleSource} from './layout.js';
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

fn guideProduct(mu: vec3f, kappa: f32, inverseArea: f32, axis: vec3f, sharpness: f32) -> GuideProduct {
  let natural = kappa * mu + sharpness * axis;
  let norm = length(natural);
  let concentrated = norm >= 0.001;
  let newKappa = select(0.0, norm, concentrated);
  let newMean = select(mu, natural / max(norm, 0.001), concentrated);
  let newInverseArea = guideVmfNormalization(newKappa);
  let delta = mu - axis;
  let exponent = -kappa * sharpness * dot(delta, delta) / max(0.001, norm + kappa + sharpness);
  let integral = inverseArea * guideVmfNormalization(sharpness) / newInverseArea * exp(exponent);
  return GuideProduct(newMean, newKappa, integral, newInverseArea);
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

export function guideQuerySource(group: number, binding: number, recordEvents?: number) {
  const field = recordEvents === undefined ? 'guideField' : 'guideTrace.field';
  const storage = recordEvents === undefined ? /* wgsl */ `
@group(${group}) @binding(${binding}) var<storage, read> guideField: GuideField;
` : guideSampleSource + /* wgsl */ `
struct GuideTraceStorage {
  @size(${GUIDE_FIELD_STRIDE}) field: GuideField,
  header: GuideSampleHeader,
  records: array<GuideSample>,
}
@group(${group}) @binding(${binding}) var<storage, read_write> guideTrace: GuideTraceStorage;
` + guideRecordSource(recordEvents);
  return guideFieldSource + guideVmfSource + storage + /* wgsl */ `
fn guideFindRegion(position: vec3f) -> u32 {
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

struct GuideProposal {
  total: f32,
  count: u32,
  components: array<GuideProduct, ${GUIDE_MAX_COMPONENTS}>,
}

fn guidePrepare(proposal: ptr<function, GuideProposal>, position: vec3f, axis: vec3f) {
  let region = guideFindRegion(position);
  if (region == GUIDE_INVALID) { return; }
  let count = ${field}.regions[region].componentCount;
  let shift = ${field}.regions[region].pivot - position;
  var total = 0.0;
  for (var k = 0u; k < count; k++) {
    let mu = guideParallax(${field}.regions[region].means[k], ${field}.regions[region].distances[k], shift);
    var component = guideProduct(mu, ${field}.regions[region].kappas[k], ${field}.regions[region].inverseAreas[k], axis, 2.18853);
    component.mass *= ${field}.regions[region].weights[k];
    (*proposal).components[k] = component;
    total += component.mass;
  }
  (*proposal).count = count;
  (*proposal).total = total;
}

fn guidePdf(proposal: ptr<function, GuideProposal>, direction: vec3f) -> f32 {
  var result = 0.0;
  for (var k = 0u; k < (*proposal).count; k++) {
    let c = (*proposal).components[k];
    result += c.mass * guideVmfPdf(c.mean, c.kappa, c.inverseArea, direction);
  }
  return result / max(1e-30, (*proposal).total);
}

fn guideSample(proposal: ptr<function, GuideProposal>, random: vec2f) -> vec3f {
  var remaining = min(random.x, 0.99999994) * (*proposal).total;
  let count = (*proposal).count;
  for (var k = 0u; k < count; k++) {
    let c = (*proposal).components[k];
    if (c.mass > 0.0 && (remaining < c.mass || k + 1u == count)) {
      let uv = vec2f(clamp(remaining / c.mass, 0.0, 0.99999994), random.y);
      return guideVmfSample(c.mean, c.kappa, uv);
    }
    remaining -= c.mass;
  }
  return (*proposal).components[0].mean;
}
`;
}
